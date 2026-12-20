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
import select
import sqlite3
import subprocess
import sys
import time

from engineer_journal import (HELD_ALERTED, HELD_SINCE, LAST_PASS, REAPPLY_ALERTED, REJECTED, UNCONFIRMED_COUNT,
                              Journal)
from engineer_model import (API_CHECK, APP, BUSY, CONFIG, DEPENDENT_CHECKS, ETC, FLEET, GATEWAY, INSTALL_LOCK,
                            INSTALLER, IRC_CHECK, LADDER, OBSERVED, PROXY, REAPPLY, REPORT_NEXT_STEP,
                            REPORTED_CHECKS, SELF, SETUP_LOCK, SYSTEMCTL_VERBS, Action, Clear, Climb, Fault,
                            LockState, Outcome, PassResult, ReapplyUnit, Repair, RepairStatus, ScanResult, Turn,
                            UnitState)
from engineer_probes import INVALID_LOAD, SKIP, Probes, classify, fleet_input, irc_reachable, live_units, timer_jobs
from engineer_reapplier import Hold, Reapplier, exited
from engineer_report import alert_line, fleet_line, report_line, restored_count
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
# A refused report is retried, at most hourly, until this long after its first refusal, then held as rejected.
REFUSAL_WINDOW = 24 * 3600
# How long the lease helper may take to say it holds the locks, or to exit once its input closes. A live lease has
# no deadline: it lasts as long as the verification and commit it covers.
LEASE_TIMEOUT = 10
BUSY_REASON = "installer busy"
# After this long held, by another installer or the Engineer's own reapply, a pass reports it once; and the
# unconfirmed reapply launches in a row before one is reported.
HELD_LIMIT, UNCONFIRMED_LIMIT = 30 * 60, 3
# Actions that act on the whole fleet, not one unit: configuration first, then systemd's definitions.
FLEET_WIDE = (Action.REAPPLY, Action.RELOAD)


def readable(stream, timeout):
    """Whether stream has something to read, or has closed, within timeout seconds."""
    return bool(select.select([stream], [], [], timeout)[0])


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
        faults, health, endpoints, jobs = {}, {}, {}, set()
        now, installed_jobs = self.clock(), timer_jobs((*units, *self.config.units))
        for unit in units:
            props = self.unit_properties(unit)
            fault, job = classify(unit, props, now, unit in installed_jobs)
            if job:
                jobs.add(unit)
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
        return ScanResult(dict(sorted(health.items())), endpoints, not probes.invalid, faults, frozenset(jobs))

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
        job = props.get("Job", "0") not in {"", "0"}
        if props.get("LoadState") == "not-found" and not job:
            return ReapplyUnit(UnitState.ABSENT)  # Said outright, even if systemctl also exits non-zero for it.
        if result.returncode or state is None:
            return ReapplyUnit(UnitState.UNREADABLE)
        if job:
            return ReapplyUnit(UnitState.QUEUED if state == "inactive" else UnitState.RUNNING)
        if state in {"activating", "deactivating", "reloading"}:
            return ReapplyUnit(UnitState.RUNNING)
        if state == "inactive" and code in {None, "0"}:
            return ReapplyUnit(UnitState.ABSENT)
        if props.get("Result") == "success":
            repair = Repair(RepairStatus.APPLIED)
        elif props.get("Result") != "exit-code" or code != "1" or not status.isdecimal():
            repair = exited(None)
        elif int(status) == BUSY:
            repair = Repair(RepairStatus.BUSY, BUSY_REASON)
        else:
            repair = exited(int(status))
        return ReapplyUnit(UnitState.FINISHED, repair)

    def loaded_reapplies(self):
        """The names of the reapply units systemd has loaded."""
        listed = self.run(SYSTEMCTL, "list-units", "--all", "--plain", "--no-legend", "--full", REAPPLY + "-*.service",
                          capture=True).stdout or ""
        return [line.split(" ")[0] for line in listed.splitlines() if line.strip()]

    def reapply_receipt(self, unit):
        """The receipt engineer_reapply.py wrote for unit, as a dict, {} if it cannot be read, or None if there is
        none: the installer never started for it."""
        try:
            receipt = json.loads((self.receipts() / f"{unit}.json").read_text())
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            return {}
        return receipt if isinstance(receipt, dict) else {}

    def receipts(self):
        """The root-owned directory engineer_reapply.py keeps its receipts in, beside the Engineer's state."""
        return self.config.state_dir / "reapply"

    def release(self, unit):
        """Unload a finished reapply unit, whose result was kept only until its run was settled."""
        for verb in ("stop", "reset-failed"):
            self.root(SYSTEMCTL, verb, "--", unit)

    def installer_lock(self):
        code = self.root(*INSTALLER_LOCKS, "/usr/bin/true").returncode
        return {0: LockState.FREE, BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

    @contextmanager
    def lease(self):
        """Both installer locks, held by a root child until the block ends, so no installer starts in between. It
        yields the lock as found: FREE once the child holds it, HELD if another installer does, UNKNOWN if the child
        could not say within LEASE_TIMEOUT. The child is reaped on the way out, stopped if it does not exit."""
        try:
            holder = self.spawn([*SUDO, *INSTALLER_LOCKS, "/bin/sh", "-c", LEASE], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        except OSError:
            yield LockState.UNKNOWN
            return
        try:
            yield self.leased(holder)
        finally:
            end_lease(holder)

    @staticmethod
    def leased(holder):
        if not readable(holder.stdout, LEASE_TIMEOUT):
            return LockState.UNKNOWN
        if holder.stdout.readline() == "held\n":
            return LockState.FREE
        try:
            return LockState.HELD if holder.wait(timeout=LEASE_TIMEOUT) == BUSY else LockState.UNKNOWN
        except subprocess.TimeoutExpired:
            return LockState.UNKNOWN

    def verify(self, fault, repair, units):
        """The pass after a repair for units. Units can start before their sockets open, so an applied repair gets a
        short grace period first. Each of them that is up must also stay up over one shared settle interval: if one
        does not, the pass says so, so the verdict, status and report all see the same failure."""
        applied = repair.status is RepairStatus.APPLIED
        if applied:
            self.sleep(STARTUP_GRACE)
        scan = self.scan()
        # A timer job, restored once its definition loads and is valid, is not expected to stay active.
        up = [unit for unit in units if applied and scan.units.get(unit) and unit not in scan.faults
              and unit not in scan.jobs]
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
        locks, checks the installer tree against the installed payload with them held and runs that tree, recording
        the run in its receipt first (engineer_reapply.py). Guided setup is not run (it can resolve newer releases):
        the installed inputs are, without pruning. A oneshot has no start deadline, so a slow installer is never
        stopped mid-write, and RemainAfterExit keeps its result for the pass that settles it. Its output goes to the
        fleet's root-only journal namespace, never a report. Whether systemd took it is read from the unit, not this
        call, which can time out after the job was queued."""
        tree = self.config.checkout or BOOTSTRAP_CHECKOUT
        self.root("/usr/bin/systemd-run", "--quiet", "--no-block", "--unit=" + unit, "--service-type=oneshot",
                  "--property=RemainAfterExit=yes", "--property=LogNamespace=subspace-fleet",
                  "--property=StandardOutput=journal", "--property=StandardError=journal", "/usr/bin/python3",
                  "-B", APP / "lib/engineer_reapply.py", tree, self.config.fleet_config,
                  self.receipts() / f"{unit}.json", timeout=30)


def end_lease(holder):
    """Close the lease child's input and reap it: wait for it, ask it to stop, wait again, kill it, then wait for it
    however long that takes."""
    try:
        holder.stdin.close()
    except OSError:
        pass
    for stop in (holder.terminate, holder.kill):
        try:
            holder.wait(timeout=LEASE_TIMEOUT)
            break
        except subprocess.TimeoutExpired:
            stop()
    else:
        holder.wait()
    holder.stdout.close()


def exponential(tries):
    """A minute, doubling with each earlier try, up to an hour: every backoff the Engineer sets."""
    return min(3600, 60 * 2 ** min(tries, 6))


def not_restored(action):
    return f"{action.value} did not restore the unit"


def ladder_rows(run, outcome, results, attempts, now, recovered=False):
    """(climbs, clears) a settled run writes, decided here alone; attempts maps each target, the run's own and its
    units, to its tries of the run's action so far. Each unit's ladder records how the run ended for it, due at once,
    and the run's own target (a unit, or the fleet) backs off on its row by the same exponential index everywhere. A
    busy installer changes no row."""
    target, action = run.fault.key, run.fault.action
    prior = attempts.get(target, 0)
    if outcome is Outcome.DEFERRED:
        return [], []
    climbs = [Climb(unit, action, attempts.get(unit, 0) + 1, now, result)
              for unit, result in results.items() if unit != target]
    climbs.append(Climb(target, action, prior + 1, now + (60 if recovered else exponential(prior)), outcome))
    clears = [Clear(unit, action) for unit, result in results.items()
              if result is Outcome.RESTORED and outcome is not Outcome.OBSERVED]
    return climbs, clears


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config, self.connect = fleet, config, connect
        self.journal = Journal(db, clock)  # The one clock: journal.now().
        self.reapplies = Reapplier(fleet, self.journal)

    @staticmethod
    def restored(unit, scan, definition=True):
        """Whether scan saw unit, a unit or a check, healthy, with the checks it depends on. For a repair of its
        definition (definition), a timer job is restored once it loads and is valid: a failed run of it is its own
        WATCH fault, reported apart."""
        fault = scan.faults.get(unit)
        watched = definition and unit in scan.jobs and fault is not None and fault.action is Action.WATCH
        return ((fault is None or watched) and scan.covers(unit)
                and not any(scan.endpoints.get(check) is False for check in DEPENDENT_CHECKS.get(unit, ())))

    def verdict(self, run, scan, repair=None):
        """(outcome, {unit: Outcome}, what was seen after, verification) for run, from the pass after it alone."""
        fault = run.fault
        definition = fault.action is not Action.WATCH
        results = {unit: Outcome.RESTORED if self.restored(unit, scan, definition) else Outcome.UNRESOLVED
                   for unit in run.units}
        unrestored = [unit for unit, result in results.items() if result is Outcome.UNRESOLVED]
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        outcome = (Outcome.DEFERRED if deferred else Outcome.OBSERVED if fault.action in OBSERVED else
                   Outcome.UNRESOLVED if unrestored else Outcome.RESTORED)
        if run.fleet_wide:
            after = f"{restored_count(results)} restored"
        else:
            after = (scan.faults[fault.key].observed if fault.key in scan.faults else
                     "not checked" if not scan.covers(fault.key) else "responding")
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied,
                        "units": {unit: result.value for unit, result in results.items()}}
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, outcome, after, scan, repair, results):
        unverified = [check for key in run.units for check in DEPENDENT_CHECKS.get(key, ())
                      if check not in scan.endpoints]
        channel, next_step, error = self.config.irc.channel, REPORT_NEXT_STEP[outcome], repair and repair.reason
        if run.fleet_wide:
            return fleet_line(run.id, run.fault, outcome, results, scan, channel, next_step, error, unverified)
        return report_line(run.id, run.fault, outcome, after, scan, channel, next_step, error, unverified)

    def alert(self, slot, episode, fault, after, verification):
        """Report fault once for episode (Journal.alert_once), as an observed run with no pass to show."""
        self.journal.alert_once(slot, episode, fault, verification, lambda run: alert_line(
            run, fault, Outcome.OBSERVED, after, self.config.irc.channel, REPORT_NEXT_STEP[Outcome.OBSERVED]))

    def settle(self, run, scan, repair=None, recovered=False, status=None):
        """Settle run from the pass after it, with its rows (ladder_rows), report and any status values, and return
        its outcome."""
        fault, action = run.fault, run.fault.action
        outcome, results, after, verification = self.verdict(run, scan, repair)
        attempts = {target: self.journal.attempts(target, action.value) for target in {fault.key, *run.units}}
        climbs, clears = ladder_rows(run, outcome, results, attempts, self.journal.now(), recovered)
        report = None if outcome is Outcome.DEFERRED else self.report(run, outcome, after, scan, repair, results)
        self.journal.settle(run.id, outcome, verification, report, climbs, clears, status)
        return outcome

    def settle_unconfirmed(self, run, repair):
        """Settle a reapply launch systemd never showed and that left no receipt: no attempt is used, but the fleet
        waits a minute so it cannot loop, and it is reported once it has happened UNCONFIRMED_LIMIT times in a row."""
        count = (self.journal.status(UNCONFIRMED_COUNT) or 0) + 1
        now, action = self.journal.now(), run.fault.action
        climb = Climb(FLEET, action, self.journal.attempts(FLEET, action.value), now + 60, Outcome.DEFERRED)
        report = None
        if count == UNCONFIRMED_LIMIT:
            alert = Fault(FLEET, f"{count} reapply launches unconfirmed", repair.reason, action)
            report = alert_line(run.id, alert, Outcome.DEFERRED, "not started", self.config.irc.channel,
                                "check the reapply launch")
        self.journal.settle(run.id, Outcome.DEFERRED, {"launch": "unconfirmed", "inARow": count}, report, [climb],
                            status={UNCONFIRMED_COUNT: count})

    def reconcile(self, scan, exclude_id):
        """Settle the synchronous runs a crash interrupted, from scan alone: no action is replayed or verified
        again. The pending reapply (exclude_id) is its unit's to settle."""
        for run in self.journal.recover(exclude_id):
            self.settle(run, scan, recovered=True)

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def next_fault(self, fault):
        """The fault with the first action on its ladder (LADDER) that has not already failed for its target. A
        reapply that did not restore the unit is the end of its ladder, however its fault looks now: the one place
        that says so. A watched fault, a failed timer job, never enters it."""
        if fault.action is Action.WATCH:
            return fault
        failed = self.journal.failed_actions(fault.key)
        if Action.REAPPLY.value in failed and fault.action is not Action.ESCALATE:
            return replace(fault, cause=not_restored(Action.REAPPLY), action=Action.ESCALATE)
        action, previous = fault.action, None
        while action in LADDER and action.value in failed:
            previous, action = action, LADDER[action]
        return fault if previous is None else replace(fault, cause=not_restored(previous), action=action)

    def verified(self, fault, repair, units, scan=None):
        """The pass after repair for units: verified, or, if the installer was busy and nothing changed, the scan
        before it (a fresh one if there is none)."""
        if repair.status is RepairStatus.BUSY:
            return scan or self.fleet.scan()
        return self.fleet.verify(fault, repair, units)

    def carry_out(self, run, scan):
        """(scan, turn) after doing what run's fault needs for its units, verifying it and settling the run: the
        pass stops for a deferred one."""
        repair = None
        if run.fault.action in OBSERVED:
            self.novel_fault(run.fault)
        else:
            repair = self.fleet.repair(run.fault)
            scan = self.verified(run.fault, repair, run.units, scan)
        return scan, Turn.DEFER if self.settle(run, scan, repair) is Outcome.DEFERRED else Turn.CONTINUE

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        if self.journal.blocked(target) or action in OBSERVED and self.journal.attempts(target, action.value):
            return scan, Turn.CONTINUE
        return self.carry_out(self.journal.begin(fault, [target]), scan)

    @staticmethod
    def fleet_fault(action, faults):
        """The fault of one fleet-wide run of action for every unit in faults, and those units."""
        units = sorted(fault.key for fault in faults)
        return Fault(FLEET, f"{len(units)} units", "; ".join(sorted({fault.cause for fault in faults})), action), units

    def settle_reapply(self, run, repair):
        """(scan, lock) after settling the finished reapply run with repair, the lock as the lease found it: the
        pass goes on (FREE) with the scan that verified it, if any. A launch never shown is settled at once
        (settle_unconfirmed). Otherwise its verification and the journal commit are under one lease on both installer
        locks, so no installer can change the VM in between; nothing is settled if the lease is not taken, and the
        unit is unloaded only after the lease ends."""
        if repair.status is RepairStatus.UNCONFIRMED:
            self.settle_unconfirmed(run, repair)
            return None, LockState.FREE
        with self.fleet.lease() as lock:
            if lock is not LockState.FREE:
                return None, lock
            scan = self.verified(run.fault, repair, run.units)
            self.settle(run, scan, repair, status={UNCONFIRMED_COUNT: None})
        self.reapplies.release(run)
        return scan, lock

    def hold(self, run):
        """Report the reapply holding the pass once, if it is still running HELD_LIMIT after it began."""
        now = self.journal.now()
        if now - run.started >= HELD_LIMIT:
            alert = Fault(FLEET, f"reapply #{run.id} running for {(now - run.started) // 60} min",
                          "the installer reapply has not finished")
            self.alert(REAPPLY_ALERTED, run.id, alert, "not finished", {"reapplyRun": run.id})

    def observe_only(self, fault, lock, config_ok=None):
        """The pass that records fault without changing anything; it is reported once."""
        scan, _ = self.attempt(fault, ScanResult({}, {}, config_ok, {fault.key: fault}))
        return PassResult(Turn.STOP, lock, scan)

    def flush(self):
        """Send the due queued reports. A refused report past REFUSAL_WINDOW is held as rejected first, whether or
        not IRC is up."""
        self.journal.reject_refused(self.journal.now() - REFUSAL_WINDOW)
        refused = self.journal.status(REJECTED) or {}
        if self.journal.now() < refused.get("retryAfter", 0) or not (queued := self.journal.pending_reports()):
            return
        config = self.config.irc
        try:
            with self.connect(config, "Subspace Chief Engineer") as irc:
                self.journal.set_status(REJECTED, None)
                for run_id, message, refusals, first in queued:
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    self.journal.mark_report(run_id, "sending")
                    try:
                        irc.announce(config.channel, message)
                    except IrcRejected:
                        # Refused, so not published: it waits for its own retry time and the others go on, until
                        # REFUSAL_WINDOW after its first refusal.
                        now = self.journal.now()
                        first = now if first is None else first
                        state = "rejected" if now - first >= REFUSAL_WINDOW else "queued"
                        self.journal.refuse_report(run_id, refusals + 1, now + exponential(refusals), state, first)
                        continue
                    self.journal.mark_report(run_id, "sent")
        except IrcRejected:
            # Refused at sign-in or JOIN, before any report was sent: the connection backs off on its own.
            now, failures = self.journal.now(), refused.get("failures", 0) + 1
            self.journal.set_status(REJECTED, {"at": now, "failures": failures,
                                               "retryAfter": now + exponential(failures - 1)})
        except (OSError, IrcError):
            self.journal.mark_report(None, "uncertain")

    def check(self):
        """One pass, recorded. Malformed input never ends supervision: as any other fault, it is reported once and
        then backs off until a pass succeeds; a free lock seen before it still ends a held episode, and a held one
        starts none."""
        previous = self.journal.status(HELD_SINCE)
        lock = self.fleet.installer_lock()
        try:
            result = self.run_pass(lock)
        except (KeyError, TypeError, ValueError):
            result = self.observe_only(Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"),
                                       lock if lock is LockState.FREE else LockState.UNKNOWN, config_ok=False)
        self.record(replace(result, checked=lock), previous)

    @staticmethod
    def held_since(result, previous, now):
        """When another installer was first seen holding its lock, after result, a pass that began with the episode
        at previous: a free lock confirmed at the pass's first check or last clears it; a held one keeps it or starts
        it now; an unknown one leaves it."""
        since = None if result.checked is LockState.FREE else previous
        if result.lock is LockState.FREE:
            return None
        return (now if since is None else since) if result.lock is LockState.HELD else since

    def record(self, result, previous):
        """Record the pass as the last pass with the held time (held_since), report an episode held past HELD_LIMIT
        once, and send any queued reports unless the pass saw IRC down."""
        now, status = self.journal.now(), result.to_status()
        since = self.held_since(result, previous, now)
        if since is not None:
            status["heldSince"] = since
            if result.lock is LockState.HELD and now - since >= HELD_LIMIT:
                self.alert(HELD_ALERTED, since, Fault(INSTALLER, f"held for {(now - since) // 60} min",
                                                      "an installer or maintenance has held its lock across passes"),
                           "held", {"heldSince": since})
        self.journal.set_statuses({HELD_SINCE: since, LAST_PASS: {"at": now, **status}})
        if result.scan is None or result.scan.endpoints.get(IRC_CHECK) is not False:
            self.flush()

    def run_pass(self, lock):
        """One pass after the installer lock check saw lock, as a PassResult."""
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            return self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"), lock)
        pending = self.reapplies.poll()
        if isinstance(pending, Hold):
            self.hold(pending.run)
            # A held lock may be the Engineer's own reapply's, never counted as another installer's.
            return PassResult(Turn.HOLD, lock if lock is LockState.FREE else LockState.UNKNOWN,
                              reapply_run=pending.run)
        if lock is LockState.HELD:
            return PassResult(Turn.DEFER, lock)
        scan = None
        if pending is not None:
            scan, lock = self.settle_reapply(pending.run, pending.repair)
            if lock is not LockState.FREE:
                return PassResult(Turn.DEFER if lock is LockState.HELD else Turn.STOP, lock)
        scan = self.fleet.scan() if scan is None else scan
        self.reconcile(scan, pending and pending.run.id)
        self.reapplies.sweep()
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once, triggered by any unit that needs it and is not backing off, for every unit
        # already at that action on its ladder. Re-scan after each action so one repair cannot cause redundant
        # restarts of other affected units, and attempt each later fault as the latest scan sees it.
        for action in FLEET_WIDE:
            planned = [self.next_fault(fault) for fault in scan.faults.values()]
            group = [fault for fault in planned if fault.action is action]
            if all(self.journal.blocked(fault.key) for fault in group) or self.journal.blocked(FLEET, action.value):
                continue
            fault, units = self.fleet_fault(action, group)
            if action is Action.REAPPLY:
                return PassResult(Turn.HOLD, lock, reapply_run=self.reapplies.launch(fault, units))
            scan, turn = self.carry_out(self.journal.begin(fault, units), scan)
            if turn is Turn.DEFER:
                return PassResult(turn, LockState.HELD, scan)
        for key in list(scan.faults):
            current = scan.faults.get(key)
            if current is not None and (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, turn = self.attempt(fault, scan)
                if turn is Turn.DEFER:
                    return PassResult(turn, LockState.HELD, scan)
        # The fleet's backoff lasts while any unit, not a check or a watched timer job's run, is faulty.
        units_faulty = any(key in scan.units and fault.action is not Action.WATCH for key, fault in scan.faults.items())
        self.journal.expire({*scan.faults, *([FLEET] if units_faulty else [])})
        return PassResult(Turn.CONTINUE, lock, scan)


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
