#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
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

from engineer_journal import Journal, Pending
from engineer_model import (API_CHECK, APP, BUSY, CONFIG, DEPENDENT_CHECKS, ERRORS, ETC, FLEET, FLEET_WIDE, GATEWAY,
                            INSTALL_LOCK, INSTALLER, IRC_CHECK, LADDER, OBSERVED, PROXY, REAPPLY, REPORT_NEXT_STEP,
                            REPORTED_CHECKS, SELF, SETUP_LOCK, SYSTEMCTL_VERBS, WAITING, Action, Fault, LockState,
                            Outcome, Repair, RepairStatus, ScanResult, UnitState, reapply_unit)
from engineer_probes import INVALID_LOAD, SKIP, Probes, classify, fleet_input, irc_reachable, live_units, timer_jobs
from engineer_report import report_line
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
# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25). After UNCONFIRMED_LIMIT such launches in a row, the Engineer reports it.
LAUNCH_GRACE, UNCONFIRMED_LIMIT = 60, 3
# After this long with an installer's lock held across passes, the Engineer reports it once.
HELD_LIMIT = 30 * 60
REJECTED = "ircRejected"  # The status key of IRC's last refusal of the Engineer's sign-in, and when to try again.
REPORT_REFUSALS = 5  # After this many refusals of one report, it is held as rejected rather than retried.
UNCONFIRMED = "reapplyUnconfirmed"  # The status key of the unconfirmed reapply launches in a row.
LEFTOVER = "reapplyLeftover"  # The status key of the last finished reapply unit unloaded after its run settled.
INCOMPLETE = "installer reapply did not complete"
WAITING_REAPPLY, LAUNCHED = "waiting", "launched"  # Why a pass stops for a reapply.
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

    def __init__(self, config, run=command, irc_probe=irc_reachable, clock=time.monotonic, sleep=time.sleep):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe
        self.clock = clock
        self.sleep = sleep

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
            return Repair(RepairStatus.BUSY, "installer busy")
        return Repair(RepairStatus.APPLIED if code == 0 else RepairStatus.FAILED)

    def reapply_state(self, unit):
        """A reapply unit's UnitState until it finishes, then the Repair it made. Result says how it ended: only a
        normal exit with an exit-code result is read for the unit's own status (busy, or a refusal), so a signal, a
        failure to start or a mismatch between the two is never taken for one."""
        result = self.run(SYSTEMCTL, "show", "--property=LoadState,ActiveState,Job,Result,ExecMainCode,ExecMainStatus",
                          "--", unit, capture=True)
        props = flags(result.stdout)
        state, code, status = props.get("ActiveState"), props.get("ExecMainCode"), props.get("ExecMainStatus", "")
        if props.get("LoadState") == "not-found" and props.get("Job", "0") in {"", "0"}:
            return UnitState.ABSENT  # Said outright, even if systemctl also exits non-zero for a missing unit.
        if result.returncode or state is None:
            return UnitState.UNREADABLE
        if props.get("Job", "0") not in {"", "0"}:
            return UnitState.QUEUED if state == "inactive" else UnitState.RUNNING
        if state in {"activating", "deactivating", "reloading"}:
            return UnitState.RUNNING
        if state == "inactive" and code in {None, "0"}:
            return UnitState.ABSENT
        if props.get("Result") == "success":
            return Repair(RepairStatus.APPLIED)
        if props.get("Result") != "exit-code" or code not in {"1", "exited"} or not status.isdecimal():
            return Repair(RepairStatus.FAILED, INCOMPLETE)
        exit_status = int(status)
        return (Repair(RepairStatus.BUSY, "installer busy") if exit_status == BUSY else
                Repair(RepairStatus.FAILED, ERRORS.get(exit_status, INCOMPLETE)))

    def loaded_reapplies(self):
        """The runs whose reapply units systemd has loaded."""
        listed = self.run(SYSTEMCTL, "list-units", "--all", "--plain", "--no-legend", "--full", REAPPLY + "-*.service",
                          capture=True).stdout or ""
        pattern = re.compile(re.escape(REAPPLY) + r"-([0-9]{1,18})\.service")
        return [int(match[1]) for line in listed.splitlines() if (match := pattern.fullmatch(line.split(" ")[0]))]

    def release(self, unit):
        """Unload a finished reapply unit, whose result was kept only until its run was settled."""
        for verb in ("stop", "reset-failed"):
            self.root(SYSTEMCTL, verb, "--", unit)

    def installer_lock(self):
        code = self.root(*INSTALLER_LOCKS, "/usr/bin/true").returncode
        return {0: LockState.FREE, BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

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
    """A minute, doubling with each earlier try, up to an hour: every backoff and cooldown the Engineer sets."""
    return min(3600, 60 * 2 ** min(tries, 6))


def not_restored(action):
    return f"{action.value} did not restore the unit"


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record and the Fleet does the work. Every run is for a list of units: a
    fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config = fleet, config
        self.connect, self.clock = connect, clock
        self.journal = Journal(db, clock)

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
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        outcome = (Outcome.DEFERRED if deferred else Outcome.OBSERVED if fault.action in OBSERVED else
                   Outcome.UNRESOLVED if unrestored else Outcome.RESTORED)
        if fault.key == FLEET:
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

    def report(self, run, fault, outcome, after, scan, repair=None, results=None):
        unverified = [check for key in results or (fault.key,) for check in DEPENDENT_CHECKS.get(key, ())
                      if check not in scan.endpoints]
        return report_line(run, fault, outcome, after, scan, self.config.irc.channel, REPORT_NEXT_STEP[outcome],
                           repair.reason if repair else None, unverified, results if fault.key == FLEET else None)

    def record(self, run, action, outcome, verification, report=None, climbs=(), cooldown=None, status=None):
        """End run with its report, ladder rows (target, Outcome, delay), a fleet-wide cooldown (attempts, delay) and
        a status (key, value) that goes with it, in one transaction."""
        now = self.journal.now()
        with self.journal.transaction():
            self.journal.finish_run(run, outcome, verification, report)
            if status is not None:
                self.journal.put_status(*status)
            for target, result, delay in climbs:
                self.journal.climb(target, action.value, self.journal.attempts(target, action.value) + 1, now + delay,
                                   result)
                if result is Outcome.RESTORED:
                    self.journal.clear_ladder(target, action.value)
            if cooldown is not None:
                self.journal.set_cooldown(action.value, cooldown[0], now + cooldown[1])

    def settle(self, run, fault, units, scan, repair=None, recovered=False, status=None):
        """Settle a run from the pass after it, returning whether it was deferred. A fleet-wide run is restored only
        if every unit is; each unit's own ladder records how it ended for that unit, due at once, and the action's
        cooldown grows until a run restores them all. Any other run backs off on its target's ladder."""
        outcome, results, after, verification = self.verdict(fault, units, scan, repair)
        if outcome is Outcome.DEFERRED:
            self.record(run, fault.action, outcome, verification, status=status)
            return True
        report = self.report(run, fault, outcome, after, scan, repair, results)
        if fault.key == FLEET:
            attempts = 0 if outcome is Outcome.RESTORED else self.journal.fleet_attempts(fault.action) + 1
            self.record(run, fault.action, outcome, verification, report, [(unit, result, 0) for unit, result in
                                                                           results.items()],
                        (attempts, 60 if outcome is Outcome.RESTORED else exponential(attempts - 1)), status)
        else:
            delay = 60 if recovered else exponential(self.journal.attempts(fault.key, fault.action.value))
            self.record(run, fault.action, outcome, verification, report, [(fault.key, outcome, delay)],
                        status=status)
        return False

    def reconcile(self, scan):
        """Settle the synchronous runs a crash interrupted, from scan alone: no action is replayed or verified again.
        The pending reapply is settle_reapply's."""
        pending = self.journal.pending(Action.REAPPLY)
        for run, fault, units in self.journal.recover():
            if pending is None or run != pending.run:
                self.settle(run, fault, units, scan, recovered=True)

    def settle_reapply(self):
        """The pending reapply's turn, first in each pass: WAITING_REAPPLY while its unit is queued, running or
        unreadable (or not yet seen, within LAUNCH_GRACE of its run's start). A finished one is settled and unloaded,
        and the pass goes on with the verified scan it returns, so a unit seen unsteady stays faulty. An unconfirmed
        launch is settled without an attempt, and the pass goes on (None), as it does without a pending reapply."""
        pending = self.journal.pending(Action.REAPPLY)
        if pending is None:
            return None
        unit, state = reapply_unit(pending.run), self.fleet.reapply_state(reapply_unit(pending.run))
        if state in WAITING or state is UnitState.ABSENT and self.journal.now() - pending.started < LAUNCH_GRACE:
            self.wait_reapply(pending)
            return WAITING_REAPPLY
        if state is UnitState.ABSENT:
            # systemd never showed it. A short cooldown without an attempt stops a loop; repeated, it is reported.
            count = (self.journal.status(UNCONFIRMED) or 0) + 1
            alert = Fault(FLEET, f"{count} reapply launches unconfirmed", "systemd never showed the unit",
                          Action.REAPPLY)
            report = self.report(pending.run, alert, Outcome.DEFERRED, "not started", NOTHING)
            self.record(pending.run, Action.REAPPLY, Outcome.DEFERRED, {"launch": "unconfirmed", "inARow": count},
                        report if count == UNCONFIRMED_LIMIT else None,
                        cooldown=(self.journal.fleet_attempts(Action.REAPPLY), 60), status=(UNCONFIRMED, count))
            return None
        scan = self.fleet.verify(pending.fault, state, pending.units)
        self.settle(pending.run, pending.fault, pending.units, scan, state, status=(UNCONFIRMED, None))
        self.fleet.release(unit)
        return scan

    def sweep(self):
        """Unload any finished reapply unit left loaded after its run was settled, as after a crash, and record it."""
        for run in self.fleet.loaded_reapplies():
            if self.journal.settled(run) and isinstance(self.fleet.reapply_state(reapply_unit(run)), Repair):
                self.fleet.release(reapply_unit(run))
                self.journal.set_status(LEFTOVER, {"run": run, "at": self.journal.now()})

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def next_fault(self, fault):
        """The fault with the first action on its ladder (LADDER) that has not already failed for its target. A
        reapply that did not restore the unit is the end of its ladder, however its fault looks now; a fault outside
        any ladder, such as a failed timer job, is only observed."""
        if not fault.ladder:
            return fault
        failed = self.journal.failed_actions(fault.key)
        if Action.REAPPLY.value in failed and fault.action is not Action.ESCALATE:
            return replace(fault, cause=not_restored(Action.REAPPLY), action=Action.ESCALATE)
        action, previous = fault.action, None
        while action in LADDER and action.value in failed:
            previous, action = action, LADDER[action]
        return fault if previous is None else replace(fault, cause=not_restored(previous), action=action)

    def carry_out(self, fault, scan, units):
        """Repair fault now, and the pass after it, verified for units."""
        repair = self.fleet.repair(fault)
        return repair, scan if repair.status is RepairStatus.BUSY else self.fleet.verify(fault, repair, units)

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        if self.journal.blocked(target) or action in OBSERVED and self.journal.attempts(target, action.value):
            return scan, False
        run = self.journal.begin(fault, [target])
        repair = None
        if action in OBSERVED:
            self.novel_fault(fault)
        else:
            repair, scan = self.carry_out(fault, scan, [target])
        return scan, self.settle(run, fault, [target], scan, repair)

    def attempt_fleet(self, action, faults, scan):
        """One run of a fleet-wide action for every unit in faults, with one attempt and cooldown for them all, its
        units recorded before anything is done. Returns the latest scan and why the pass stops, if it does: a reapply
        now runs on its own (LAUNCHED), or the installer was busy (True)."""
        if self.journal.cooling(action):
            return scan, None
        units = sorted(fault.key for fault in faults)
        fault = Fault(FLEET, f"{len(units)} units", "; ".join(sorted({fault.cause for fault in faults})), action)
        run = self.journal.begin(fault, units)
        if action is Action.REAPPLY:
            self.fleet.launch_reapply(reapply_unit(run))
            self.wait_reapply(Pending(run, self.journal.now(), units, fault))
            return scan, LAUNCHED
        repair, scan = self.carry_out(fault, scan, units)
        return scan, self.settle(run, fault, units, scan, repair) or None

    def wait_reapply(self, pending):
        """A pass the Engineer's own reapply holds off: nothing is repaired, reports still go out, and the run is
        reported once if it is still waiting HELD_LIMIT after it began."""
        now = self.journal.now()
        if now - pending.started >= HELD_LIMIT:
            alert = Fault(FLEET, f"reapply #{pending.run} running for {(now - pending.started) // 60} min",
                          "the installer reapply has not finished")
            self.journal.alert_once(f"reapply {pending.run}", alert, {"reapplyRun": pending.run},
                                    lambda run: self.report(run, alert, Outcome.OBSERVED, "not finished", NOTHING))
        self.journal.set_status("lastPass", {"at": now, "deferred": "installer reapply running",
                                             "reapplyRun": pending.run})
        self.flush()

    def record_pass(self, scan, **extra):
        self.journal.set_status("lastPass", {"at": int(self.clock()), "checks": scan.checks(),
                                             "faults": list(scan.faults), **extra})

    def observe_only(self, fault, config_ok=None, **extra):
        """Record fault without changing anything, report it once, and send any queued reports."""
        scan, _ = self.attempt(fault, ScanResult({}, {}, config_ok, {fault.key: fault}))
        self.record_pass(scan, **extra)
        self.flush()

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

    def defer(self):
        """A pass another installer or maintenance holds off. Held across passes past HELD_LIMIT, it is reported
        once; the time it was first seen held stays in status until it is free."""
        now = int(self.clock())
        since = self.journal.status("installerHeldSince") or now
        self.journal.set_status("installerHeldSince", since)
        held = {"deferred": "installer lock held", "heldSince": since}
        if now - since >= HELD_LIMIT:
            minutes = (now - since) // 60
            fault = Fault(INSTALLER, f"held for {minutes} min", "an installer or maintenance has held its lock "
                          "across passes")
            self.observe_only(fault, **held)
        else:
            self.journal.set_status("lastPass", {"at": now, **held})
            self.flush()  # Reports queued before the lock was taken still go out.

    def check(self):
        verified = self.settle_reapply()
        if verified == WAITING_REAPPLY:
            return
        lock = self.fleet.installer_lock()
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"))
            return
        if lock is LockState.HELD:
            self.defer()
            return
        scan = verified if isinstance(verified, ScanResult) else self.fleet.scan()
        self.reconcile(scan)
        self.sweep()
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once for every unit that needs it. Re-scan after each action so one repair cannot
        # cause redundant restarts of other affected units, and attempt each later fault as the latest scan sees it.
        for action in FLEET_WIDE:
            planned = [self.next_fault(fault) for fault in scan.faults.values()]
            if group := [fault for fault in planned if fault.action is action and not self.journal.blocked(fault.key)]:
                scan, stop = self.attempt_fleet(action, group, scan)
                if stop is True:
                    self.defer()
                if stop:
                    return
        for key in list(scan.faults):
            current = scan.faults.get(key)
            if current is not None and (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, busy = self.attempt(fault, scan)
                if busy:
                    self.defer()
                    return
        self.journal.set_status("installerHeldSince", None)
        self.journal.expire(scan.faults)
        self.record_pass(scan)
        if scan.endpoints.get(IRC_CHECK):
            self.flush()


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
                engineer.observe_only(Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"),
                                      config_ok=False)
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
