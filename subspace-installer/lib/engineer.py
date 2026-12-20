#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing, contextmanager
from dataclasses import dataclass, replace
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

from engineer_journal import Journal
from engineer_model import (API_CHECK, APP, BUSY, BUSY_REASON, CONFIG, DEPENDENT_CHECKS, ERRORS, ETC, FLEET,
                            FLEET_WIDE, GATEWAY, HELD_ALERTED, HELD_LIMIT, HELD_SINCE, INCOMPLETE, INSTALL_LOCK,
                            INSTALLER, IRC_CHECK, LADDER, LAST_PASS, OBSERVED, PROXY, REAPPLY, REAPPLY_ALERTED,
                            REJECTED, REPORT_NEXT_STEP, REPORTED_CHECKS, SELF, SETUP_LOCK, SYSTEMCTL_VERBS,
                            UNCONFIRMED, UNCONFIRMED_LIMIT, Action, Clear, Climb, Fault, LockState, Outcome,
                            ReapplyUnit, Repair, RepairStatus, ScanResult, Turn, UnitState)
from engineer_probes import INVALID_LOAD, SKIP, Probes, classify, fleet_input, irc_reachable, live_units, timer_jobs
from engineer_reapplier import Reapplier
from engineer_report import fleet_line, report_line
from fleet_validate import UNIT, Invalid, absolute, fleet_slug, mapping, require
from irc_client import IrcError, IrcRejected, IrcSettings, connection


# Guided setup's copy of the setup payload: the installer tree a reapply runs when engineer.json names no other
# checkout. Either tree must match the installed payload's manifest before it runs.
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SYSTEMCTL = "/usr/bin/systemctl"
SUDO = ("/usr/bin/sudo", "-n")
# Take a lock without waiting. 75 (EX_TEMPFAIL) is also what install.sh --no-wait exits with when its lock is held.
TRY_LOCK = ("/usr/bin/flock", "-n", "-E", "75")
INSTALLER_LOCKS = (*TRY_LOCK, SETUP_LOCK, *TRY_LOCK, INSTALL_LOCK)
# Run under INSTALLER_LOCKS, it says it holds them, then keeps them until its input closes (Fleet.lease).
LEASE = "echo held; exec cat >/dev/null"
# A unit repair under the installer locks: $1 is the unit whose failed state to reset first, or empty for none, and
# the rest is the systemctl command. Use positional arguments throughout and leave 75 exclusively to flock, even if
# systemctl itself returns it.
LOCKED_REPAIR = ('reset=$1; shift; if [ -n "$reset" ]; then "$1" reset-failed -- "$reset"; fi; '
                 '"$@"; code=$?; if [ "$code" -eq 75 ]; then exit 1; fi; exit "$code"')
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,"
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec,TriggeredBy")
SHA = re.compile(r"[0-9a-f]{40}")  # As runtime.py writes a pin.
# How long a repaired unit must keep its restart count and state-change time before it counts as restored, and how
# long it may take to open its sockets first.
SETTLE_SECONDS, STARTUP_GRACE = 10, 2
REPORT_REFUSALS = 5  # After this many refusals of one report, it is held as rejected rather than retried.
NOTHING = ScanResult({}, {}, None, {})


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


@dataclass(frozen=True)
class EngineerConfig:
    """The settings the Engineer uses, from engineer.json, which the installer writes for it."""
    state_dir: Path
    fleet_config: str
    interval: int
    irc: IrcSettings
    checkout: Path | None  # components.subspace.checkout, for a reapply.
    units: tuple
    skipped_units: tuple


class Fleet:
    """The Engineer's view of the VM: systemd, installed inputs and endpoints in, repairs out."""

    def __init__(self, config, run=command, irc_probe=irc_reachable, clock=time.monotonic, sleep=time.sleep,
                 spawn=subprocess.Popen):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe
        self.clock = clock
        self.sleep = sleep
        self.spawn = spawn

    def root(self, *args, **kwargs):
        return self.run(*SUDO, *map(str, args), **kwargs)

    def unit_properties(self, name):
        result = self.run(SYSTEMCTL, "show", "--property=" + PROPERTIES, "--", name, capture=True)
        props = flags(result.stdout)
        return props if result.returncode == 0 or props.get("LoadState") in INVALID_LOAD else {}

    def scan(self):
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units = probes.read(ETC / "units", live_units, "units", missing=self.config.units) or ()
        unit_probes = {GATEWAY: probes.gateway, PROXY: lambda: probes.proxy(installed)}
        faults, health, endpoints = {}, {}, {}
        now, jobs = self.clock(), timer_jobs((*units, *self.config.units))
        for unit in units:
            props = self.unit_properties(unit)
            fault = classify(unit, props, now, unit in jobs)
            if fault is SKIP:
                continue
            if unit in unit_probes:
                probe = unit_probes[unit]()
                endpoints[probe.check] = probe.ok
                if props.get("ActiveState") != "activating":
                    fault = fault or probe.fault
            health[unit] = fault is None
            if fault:
                faults[unit] = fault
        if installed and installed.api:
            endpoints[API_CHECK] = api_ok = probes.http(installed.api + "/health")
            # An enrolled officer's request goes through the gateway, so it is checked only once the gateway is up.
            if (api_ok and (health.get(GATEWAY, False) or not installed.enrolment)
                    and (officer := probes.officer(installed)) is not None):
                endpoints[officer.check] = officer.ok
        endpoints[IRC_CHECK] = self.irc_probe(self.config.irc)
        for check in REPORTED_CHECKS:
            if endpoints.get(check) is False:
                faults[check] = Fault(check, "unreachable", "request did not succeed")
        if probes.invalid:
            faults[CONFIG] = Fault(CONFIG, "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return ScanResult(dict(sorted(health.items())), endpoints, not probes.invalid, faults)

    def repair(self, fault):
        if fault.action not in SYSTEMCTL_VERBS:
            raise ValueError(f"No repair carries out {fault.action.value}: it only records and reports.")
        # A daemon-reload takes no unit; every other repair acts on its unit and resets its failed state first.
        verb = SYSTEMCTL_VERBS[fault.action]
        if fault.action is Action.RELOAD:
            reset, args = "", (SYSTEMCTL, verb)
        else:
            reset, args = fault.key, (SYSTEMCTL, verb, "--", fault.key)
        code = self.root(*INSTALLER_LOCKS, "/bin/sh", "-c", LOCKED_REPAIR, "engineer-unit-repair", reset, *args,
                         timeout=65).returncode
        if code == BUSY:
            return Repair(RepairStatus.BUSY, BUSY_REASON)
        return Repair(RepairStatus.APPLIED if code == 0 else RepairStatus.FAILED)

    def reapply_state(self, unit):
        """A reapply unit's ReapplyUnit: its state, and once FINISHED the Repair it made. Result says how it ended:
        only a normal exit (ExecMainCode 1, CLD_EXITED) with an exit-code result is read for the unit's own status
        (busy, or a refusal), so a signal, a failure to start or a mismatch between the two is never taken for one."""
        result = self.run(SYSTEMCTL, "show", "--property=LoadState,ActiveState,Job,Result,ExecMainCode,ExecMainStatus",
                          "--", unit, capture=True)
        props = flags(result.stdout)
        state, code, status = props.get("ActiveState"), props.get("ExecMainCode"), props.get("ExecMainStatus", "")
        if props.get("LoadState") == "not-found" and props.get("Job", "0") in {"", "0"}:
            return ReapplyUnit(UnitState.ABSENT)  # Said outright, even if systemctl also exits non-zero for it.
        if result.returncode or state is None:
            return ReapplyUnit(UnitState.UNREADABLE)
        if props.get("Job", "0") not in {"", "0"}:
            return ReapplyUnit(UnitState.QUEUED if state == "inactive" else UnitState.RUNNING)
        if state in {"activating", "deactivating", "reloading"}:
            return ReapplyUnit(UnitState.RUNNING)
        if state == "inactive" and code in {None, "0"}:
            return ReapplyUnit(UnitState.ABSENT)
        if props.get("Result") == "success":
            repair = Repair(RepairStatus.APPLIED)
        elif props.get("Result") != "exit-code" or code != "1" or not status.isdecimal():
            repair = Repair(RepairStatus.FAILED, INCOMPLETE)
        elif int(status) == BUSY:
            repair = Repair(RepairStatus.BUSY, BUSY_REASON)
        else:
            repair = Repair(RepairStatus.FAILED, ERRORS.get(int(status), INCOMPLETE))
        return ReapplyUnit(UnitState.FINISHED, repair)

    def loaded_reapplies(self):
        """The names of the reapply units systemd has loaded."""
        listed = self.run(SYSTEMCTL, "list-units", "--all", "--plain", "--no-legend", "--full", REAPPLY + "-*.service",
                          capture=True).stdout or ""
        return [line.split(" ")[0] for line in listed.splitlines() if line.strip()]

    def release(self, unit):
        """Unload a finished reapply unit, whose result was kept only until its run was settled."""
        for verb in ("stop", "reset-failed"):
            self.root(SYSTEMCTL, verb, "--", unit)

    def installer_lock(self):
        code = self.root(*INSTALLER_LOCKS, "/usr/bin/true").returncode
        return {0: LockState.FREE, BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

    @contextmanager
    def lease(self):
        """Both installer locks, held by a root child until the block ends, so no installer starts in between:
        True once they are held, False if another installer holds one or the child could not take them."""
        try:
            holder = self.spawn([*SUDO, *INSTALLER_LOCKS, "/bin/sh", "-c", LEASE], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        except OSError:
            yield False
            return
        with holder:  # Leaving it closes the child's input and waits: cat ends, and with it the locks.
            yield holder.stdout.readline() == "held\n"

    def verify(self, fault, repair, units):
        """The pass after a repair for units. Units can start before their sockets open, so an applied repair gets a
        short grace period first. Each of them that is up must also stay up over one shared settle interval: if one
        does not, the pass says so, so the verdict, status and report all see the same failure."""
        applied = repair.status is RepairStatus.APPLIED
        if applied:
            self.sleep(STARTUP_GRACE)
        scan = self.scan()
        up = [unit for unit in units if applied and scan.units.get(unit) and unit not in scan.faults]
        for unit in self.unsteady(up):
            scan = scan.with_fault(Fault(unit, "restarted again", "unit did not stay up after the repair",
                                         fault.action))
        return scan

    def unsteady(self, units):
        """The units that do not keep running over one shared settle interval: their restart count or state-change
        time moves, or they stop."""
        if not units:
            return []
        keys = ("ActiveState", "NRestarts", "StateChangeTimestampMonotonic")
        before = {unit: self.unit_properties(unit) for unit in units}
        self.sleep(SETTLE_SECONDS)
        after = {unit: self.unit_properties(unit) for unit in units}
        return [unit for unit in units if after[unit].get("ActiveState") != "active"
                or any(before[unit].get(key) != after[unit].get(key) for key in keys)]

    def launch_reapply(self, unit):
        """Queue the installer reapply as unit and return without waiting for it. Its unit takes both installer
        locks, checks the installer tree against the installed payload with them held and runs that tree
        (engineer_reapply.py). Guided setup is not run (it can resolve newer releases): the installed inputs are,
        without pruning. A oneshot has no start deadline, so a slow installer is never stopped mid-write, and
        RemainAfterExit keeps its result for the pass that settles it. Its output goes to the fleet's root-only journal
        namespace, never a report. Whether systemd took it is read from the unit, not this call, which can time out
        after the job was queued."""
        tree = self.config.checkout or BOOTSTRAP_CHECKOUT
        self.root("/usr/bin/systemd-run", "--quiet", "--no-block", "--unit=" + unit, "--service-type=oneshot",
                  "--property=RemainAfterExit=yes", "--property=LogNamespace=subspace-fleet",
                  "--property=StandardOutput=journal", "--property=StandardError=journal", "/usr/bin/python3",
                  "-B", APP / "lib/engineer_reapply.py", tree, self.config.fleet_config, timeout=30)


def exponential(tries):
    """A minute, doubling with each earlier try, up to an hour: every backoff the Engineer sets."""
    return min(3600, 60 * 2 ** min(tries, 6))


def not_restored(action):
    return f"{action.value} did not restore the unit"


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config = fleet, config
        self.connect, self.clock = connect, clock
        self.journal = Journal(db, clock)
        self.reapplies = Reapplier(fleet, self.journal)

    @staticmethod
    def restored(unit, scan):
        """Whether scan saw unit, a unit or a check, healthy, with the checks it depends on."""
        return (unit not in scan.faults and scan.covers(unit)
                and not any(scan.endpoints.get(check) is False for check in DEPENDENT_CHECKS.get(unit, ())))

    def verdict(self, fault, units, scan, repair=None):
        """(outcome, {unit: Outcome}, what was seen after, verification) for a run on fault for units, from the pass
        after it alone."""
        results = {unit: Outcome.RESTORED if self.restored(unit, scan) else Outcome.UNRESOLVED for unit in units}
        unrestored = [unit for unit, result in results.items() if result is Outcome.UNRESOLVED]
        deferred = repair is not None and repair.status in {RepairStatus.BUSY, RepairStatus.UNCONFIRMED}
        outcome = (Outcome.DEFERRED if deferred else Outcome.OBSERVED if fault.action in OBSERVED else
                   Outcome.UNRESOLVED if unrestored else Outcome.RESTORED)
        if fault.key not in units:
            after = f"{len(units) - len(unrestored)}/{len(units)} restored"
        else:
            after = (scan.faults[fault.key].observed if fault.key in scan.faults else
                     "not checked" if not scan.covers(fault.key) else "responding")
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied,
                        "units": {unit: result.value for unit, result in results.items()}}
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, fault, outcome, after, scan=NOTHING, repair=None, results=None, next_step=None):
        unverified = [check for key in results or (fault.key,) for check in DEPENDENT_CHECKS.get(key, ())
                      if check not in scan.endpoints]
        args = (scan, self.config.irc.channel, next_step or REPORT_NEXT_STEP[outcome],
                repair.reason if repair else None, unverified)
        if results is not None and fault.key not in results:
            return fleet_line(run, fault, outcome, results, *args)
        return report_line(run, fault, outcome, after, *args)

    def settle(self, run, scan, repair=None, recovered=False):
        """Settle run from the pass after it, and return its outcome: the one place a run's rows are decided.
        Each of its units' ladders records how it ended for that unit, due at once, and the run's own target (one of
        them, or the fleet) backs off on its row, by the same exponential index everywhere. A busy installer changes
        no row; an unconfirmed launch uses no attempt but waits a minute, so it cannot loop, and is reported once
        it has happened UNCONFIRMED_LIMIT times in a row."""
        fault, action, now = run.fault, run.fault.action, self.journal.now()
        outcome, results, after, verification = self.verdict(fault, run.units, scan, repair)
        status = {UNCONFIRMED: None} if run.fleet_wide and action is Action.REAPPLY else {}
        prior = self.journal.attempts(fault.key, action.value)
        report, climbs, clear = None, [], []
        if repair is not None and repair.status is RepairStatus.UNCONFIRMED:
            count = status[UNCONFIRMED] = (self.journal.status(UNCONFIRMED) or 0) + 1
            verification = {"launch": "unconfirmed", "inARow": count}
            climbs = [Climb(fault.key, action, prior, now + 60, outcome)]
            if count == UNCONFIRMED_LIMIT:
                alert = Fault(FLEET, f"{count} reapply launches unconfirmed", repair.reason, action)
                report = self.report(run.id, alert, outcome, "not started", next_step="check the reapply launch")
        elif outcome is not Outcome.DEFERRED:
            climbs = [Climb(unit, action, self.journal.attempts(unit, action.value) + 1, now, result)
                      for unit, result in results.items() if unit != fault.key]
            climbs.append(Climb(fault.key, action, prior + 1, now + (60 if recovered else exponential(prior)), outcome))
            clear = [Clear(unit, action) for unit, result in results.items()
                     if result is Outcome.RESTORED and outcome is not Outcome.OBSERVED]
            report = self.report(run.id, fault, outcome, after, scan, repair, results)
        self.journal.settle(run.id, outcome, verification, report, climbs, clear, status)
        return outcome

    def reconcile(self, scan):
        """Settle the synchronous runs a crash interrupted, from scan alone: no action is replayed or verified
        again."""
        for run in self.journal.recover():
            self.settle(run, scan, recovered=True)

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def next_fault(self, fault):
        """The fault with the first action on its ladder (LADDER) that has not already failed for its target. A
        reapply that did not restore the unit is the end of its ladder, however its fault looks now; a watched fault,
        a failed timer job, never enters it."""
        if fault.action is Action.WATCH:
            return fault
        failed = self.journal.failed_actions(fault.key)
        if Action.REAPPLY.value in failed and fault.action is not Action.ESCALATE:
            return replace(fault, cause=not_restored(Action.REAPPLY), action=Action.ESCALATE)
        action, previous = fault.action, None
        while action in LADDER and action.value in failed:
            previous, action = action, LADDER[action]
        return fault if previous is None else replace(fault, cause=not_restored(previous), action=action)

    def verified(self, fault, repair, units):
        """The pass after repair for units: verified, or only scanned if the installer was busy."""
        return self.fleet.scan() if repair.status is RepairStatus.BUSY else self.fleet.verify(fault, repair, units)

    def settled(self, run, scan, repair):
        """(scan, turn) once run is settled: the pass stops for a deferred one."""
        return scan, Turn.DEFER if self.settle(run, scan, repair) is Outcome.DEFERRED else Turn.CONTINUE

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        if self.journal.blocked(target) or action in OBSERVED and self.journal.attempts(target, action.value):
            return scan, Turn.CONTINUE
        run = self.journal.begin(fault, [target])
        if action in OBSERVED:
            self.novel_fault(fault)
            return self.settled(run, scan, None)
        repair = self.fleet.repair(fault)
        return self.settled(run, self.verified(fault, repair, run.units), repair)

    def attempt_fleet(self, action, faults, scan):
        """One run of a fleet-wide action for every unit in faults, with one backoff row for them all, its units
        recorded before anything is done. A reapply then runs on its own, and holds the pass."""
        if self.journal.blocked(FLEET, action.value):
            return scan, Turn.CONTINUE
        units = sorted(fault.key for fault in faults)
        fault = Fault(FLEET, f"{len(units)} units", "; ".join(sorted({fault.cause for fault in faults})), action)
        if action is Action.REAPPLY:
            self.reapplies.launch(fault, units)
            return scan, Turn.HOLD
        run = self.journal.begin(fault, units)
        repair = self.fleet.repair(fault)
        return self.settled(run, self.verified(fault, repair, units), repair)

    def settle_reapply(self, run, repair):
        """(scan, turn) after settling the finished reapply run with repair: the pass goes on with the scan that
        verified it, if any. Its verification and the journal commit are under one lease on both installer locks, so
        no installer can change the VM in between; it defers if the lease cannot be taken, and the unit is unloaded
        only after the lease ends."""
        unconfirmed = repair.status is RepairStatus.UNCONFIRMED
        with self.fleet.lease() as held:
            if not held:
                return None, Turn.DEFER
            scan = None if unconfirmed else self.verified(run.fault, repair, run.units)
            self.settle(run, scan or NOTHING, repair)
        if not unconfirmed:
            self.reapplies.release(run)
        return scan, Turn.CONTINUE

    def hold(self, run):
        """The status of a pass the reapply holds, reported once if it is still running HELD_LIMIT after it began."""
        now = self.journal.now()
        if now - run.started >= HELD_LIMIT:
            alert = Fault(FLEET, f"reapply #{run.id} running for {(now - run.started) // 60} min",
                          "the installer reapply has not finished")
            self.journal.alert_once(REAPPLY_ALERTED, run.id, alert, {"reapplyRun": run.id},
                                    lambda alerted: self.report(alerted, alert, Outcome.OBSERVED, "not finished"))
        return {"deferred": "installer reapply running", "reapplyRun": run.id}

    def observe_only(self, fault, config_ok=None):
        """(turn, status) after recording fault without changing anything; it is reported once."""
        scan, _ = self.attempt(fault, ScanResult({}, {}, config_ok, {fault.key: fault}))
        return Turn.HOLD, {"checks": scan.checks(), "faults": list(scan.faults)}

    def flush(self):
        refused = self.journal.status(REJECTED) or {}
        if self.clock() < refused.get("retryAfter", 0) or not (queued := self.journal.pending_reports()):
            return
        config = self.config.irc
        try:
            with self.connect(config, "Subspace Chief Engineer") as irc:
                self.journal.set_status(REJECTED, None)
                for run, message, refusals in queued:
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    self.journal.mark_report(run, "sending")
                    try:
                        irc.announce(config.channel, message)
                    except IrcRejected:
                        # Refused, so not published: it waits for its own retry time and the others go on.
                        state = "rejected" if refusals + 1 >= REPORT_REFUSALS else "queued"
                        self.journal.refuse_report(run, refusals + 1, self.journal.now() + exponential(refusals), state)
                        continue
                    self.journal.mark_report(run, "sent")
        except IrcRejected:
            # Refused at sign-in or JOIN, before any report was sent: the connection backs off on its own.
            now, failures = self.journal.now(), refused.get("failures", 0) + 1
            self.journal.set_status(REJECTED, {"at": now, "failures": failures,
                                               "retryAfter": now + exponential(failures - 1)})
        except (OSError, IrcError):
            self.journal.mark_report(None, "uncertain")

    def check(self):
        self.record(*self.run_pass())

    def record(self, turn, status):
        """Record a pass that ended with turn as the last pass, and send any queued reports unless it saw IRC down.
        A pass another installer or maintenance held off (DEFER) keeps when that was first seen, and is reported
        once when held past HELD_LIMIT; a pass that saw the lock free ends that episode."""
        now, values = int(self.clock()), {}
        if turn is Turn.DEFER:
            since = values[HELD_SINCE] = self.journal.status(HELD_SINCE) or now
            status = {**status, "deferred": "installer lock held", "heldSince": since}
            if now - since >= HELD_LIMIT:
                fault = Fault(INSTALLER, f"held for {(now - since) // 60} min", "an installer or maintenance has "
                              "held its lock across passes")
                self.journal.alert_once(HELD_ALERTED, since, fault, {"heldSince": since},
                                        lambda run: self.report(run, fault, Outcome.OBSERVED, "held"))
        elif status.get("installerLock") == LockState.FREE.value:
            values[HELD_SINCE] = None
        self.journal.set_statuses({**values, LAST_PASS: {"at": now, **status}})
        if status.get("checks", {}).get(IRC_CHECK) is not False:
            self.flush()

    def run_pass(self):
        """One pass, returning how it ended (CONTINUE once done, DEFER for another installer, HOLD for the
        Engineer's own reapply or an unknown lock) and the status to record for it."""
        lock = self.fleet.installer_lock()
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            turn, status = self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"))
            return turn, {"installerLock": lock.value, **status}
        status = {"installerLock": lock.value}
        pending = self.reapplies.poll(lock is LockState.FREE)
        if pending.turn is Turn.HOLD:
            return Turn.HOLD, {**status, **self.hold(pending.run)}
        if pending.turn is Turn.DEFER:
            return Turn.DEFER, status
        scan = None
        if pending.run is not None:
            scan, turn = self.settle_reapply(pending.run, pending.repair)
            if turn is Turn.DEFER:
                return turn, status
        scan = self.fleet.scan() if scan is None else scan
        self.reconcile(scan)
        self.reapplies.sweep()
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once for every unit that needs it. Re-scan after each action so one repair cannot
        # cause redundant restarts of other affected units, and attempt each later fault as the latest scan sees it.
        for action in FLEET_WIDE:
            planned = [self.next_fault(fault) for fault in scan.faults.values()]
            if group := [fault for fault in planned if fault.action is action and not self.journal.blocked(fault.key)]:
                scan, turn = self.attempt_fleet(action, group, scan)
                if turn is not Turn.CONTINUE:
                    return self.stopped(turn, status)
        for key in list(scan.faults):
            current = scan.faults.get(key)
            if current is not None and (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, turn = self.attempt(fault, scan)
                if turn is not Turn.CONTINUE:
                    return self.stopped(turn, status)
        self.journal.expire(scan.faults, any(key in scan.units and fault.action is not Action.WATCH
                                             for key, fault in scan.faults.items()))
        return Turn.CONTINUE, {**status, "checks": scan.checks(), "faults": list(scan.faults)}

    def stopped(self, turn, status):
        """(turn, status) for a pass a step stopped: a busy installer, or the reapply it launched."""
        if turn is Turn.HOLD:
            return turn, {**status, **self.hold(self.journal.pending(Action.REAPPLY))}
        return turn, status


def load_config(path):
    """The Engineer's settings. engineer.json's other keys, such as its model and deployment repository, are not
    the repair service's and are left to whatever reads them. Every component's ref is checked: engineer.json gives
    each as a full commit SHA or null."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    state_dir, fleet_config = (absolute(data.get(key), key) for key in ("stateDir", "fleetConfig"))
    components = mapping(data.get("components"), "components")
    require("subspace" in components, "components must include subspace")
    checkout = None
    for name, component in components.items():
        component = mapping(component, f"components.{name}")
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and SHA.fullmatch(ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        if component.get("checkout") is not None:
            path = Path(absolute(component["checkout"], f"components.{name}.checkout"))
            if name == "subspace":
                require(path != path.parent and ".." not in path.parts,
                        "components.subspace.checkout must name a non-root directory without '..'")
                checkout = path
    irc_settings = IrcSettings.from_mapping(data.get("irc"))
    fleet_slug(irc_settings.account, "irc.account")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    return EngineerConfig(Path(state_dir), fleet_config, interval, irc_settings, checkout,
                          tuple(unit for unit in supported if unit not in SELF), skipped)


def run_passes(engineer, lock, once=False, sleep=time.sleep):
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if once:
                print("Engineer pass already running.")
                return
        else:
            try:
                engineer.check()
            except (KeyError, TypeError, ValueError):
                # Never expose malformed input or let it end supervision. As any other fault, it is reported once
                # and then backs off until a pass succeeds.
                engineer.record(*engineer.observe_only(
                    Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"), config_ok=False))
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if once:
                return
        sleep(engineer.config.interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=("run", "check", "status"))
    parser.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
    args = parser.parse_args()
    os.umask(0o077)
    config = load_config(args.config)
    directory = config.state_dir
    database = directory / "engineer.sqlite3"
    if args.verb == "status":
        print(json.dumps({"skippedUnits": list(config.skipped_units), **Journal.summary_at(database)}))
        return
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "check.lock").open("a") as lock, closing(sqlite3.connect(database)) as db:
        run_passes(Engineer(db, Fleet(config), config), lock, once=args.verb == "check")


if __name__ == "__main__":
    try:
        main()
    except Invalid as error:
        sys.exit(f"Engineer configuration: {str(error).rstrip('.')}.")
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
