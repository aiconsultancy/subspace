#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from collections import namedtuple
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
import traceback

from engineer_journal import (HELD_ALERTED, HELD_SINCE, LAST_PASS, REAPPLY_ALERTED, REJECTED, UNCONFIRMED_COUNT,
                              Journal)
from engineer_model import (API_CHECK, BUSY, BUSY_REASON, CONFIG, ENGINEER_CONFIG, FLEET, GATEWAY, INSTALL_LOCK, INSTALLER,
                            IRC_CHECK, LADDER, OBSERVED, OFFICER_CHECK, PASS_CHECK, PROXY, PROXY_CHECK, REPORT_NEXT_STEP,
                            REPORTED_CHECKS, SETUP_LOCK, SYSTEMCTL, SYSTEMCTL_VERBS, Action, Clear, Climb, Fault,
                            LockState, Outcome, PassResult, Repair, RepairStatus, ScanResult, Settlement, reapply_paths, runs)
from engineer_probes import (Probes, classify, completed_run, fleet_input, irc_reachable, is_timer_job, number,
                             officer_applies, targets, timer_jobs)
import engineer_reapplier as reapplier
from engineer_report import fleet_line, report_line, restored_count
from fleet_validate import UNIT, Invalid, absolute, fleet_slug, mapping, require
from irc_client import IrcError, IrcRejected, IrcSettings, connection
from systemd_show import show_blocks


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
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec,TriggeredBy,Result,"
              "ExecMainExitTimestampMonotonic,ExecMainCode,ExecMainStatus")
SHA = re.compile(r"[0-9a-f]{40}")  # As runtime.py writes a pin.
# How long a repaired unit must keep its restart count and state-change time before it counts as restored, and how
# long it may take to open its sockets first.
SETTLE_SECONDS, STARTUP_GRACE = 10, 2
# A refused report is retried, at most hourly, until this long after its first refusal, then held as rejected.
REFUSAL_WINDOW = 24 * 3600
# After this long held, by another installer or the Engineer's own reapply, a pass reports it once; and the
# unconfirmed reapply launches in a row before one is reported.
HELD_LIMIT, UNCONFIRMED_LIMIT = 30 * 60, 3
# Actions that act on the whole fleet, not one unit: configuration first, then systemd's definitions.
FLEET_WIDE = (Action.REAPPLY, Action.RELOAD)
COMMAND_TIMEOUT = 125


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str | bytes | None
    started: bool = True


def command(*args, timeout=8, capture=False, input=None, text=True):
    try:
        result = subprocess.run(args, timeout=timeout, check=False, input=input, text=text,
                                stdin=subprocess.DEVNULL if input is None else None,
                                stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
                                errors="replace" if text else None)
        return CommandResult(result.returncode, result.stdout)
    except subprocess.TimeoutExpired as error:
        output = error.stdout or ("" if text else b"")
        if text and isinstance(output, bytes):  # TimeoutExpired can carry bytes even in text mode.
            output = output.decode("utf-8", errors="replace")
        return CommandResult(COMMAND_TIMEOUT, output)
    except OSError:
        return CommandResult(COMMAND_TIMEOUT, "" if text else b"", started=False)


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


# Run under INSTALLER_LOCKS, it says it holds them, then keeps them until its input closes (Fleet.lease).
LEASE = "echo held; exec cat >/dev/null"
# How long the lease helper may take to say it holds the locks, or to exit once its input closes. A live lease has
# no deadline: it lasts as long as the verification and commit it covers.
LEASE_TIMEOUT = 10


def readable(stream, timeout):
    """Whether stream has something to read, or has closed, within timeout seconds."""
    return bool(select.select([stream], [], [], timeout)[0])


class LeaseLost(Exception):
    """The installer locks could not be confirmed at settlement's commit boundary."""


class Lease:
    """Both installer locks, held by a root child for a with block, so no installer starts in between. Entered, its
    lock is as found: FREE once the child holds it, HELD if another installer does, UNKNOWN if the child could not
    say within LEASE_TIMEOUT. On the way out the child is reaped, stopped if it does not exit, and released says
    whether it was, so the locks are surely free again."""

    def __init__(self, spawn):
        self.spawn, self.holder, self.lock, self.released = spawn, None, LockState.UNKNOWN, False

    def __enter__(self):
        try:
            self.holder = self.spawn([*SUDO, *INSTALLER_LOCKS, "/bin/sh", "-c", LEASE], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        except OSError:
            self.released = True
            return self
        try:
            self.lock = self.found()
        except BaseException:
            end_lease(self.holder)
            raise
        return self

    def __exit__(self, *_):
        if self.holder is not None:
            self.released = end_lease(self.holder)

    def found(self):
        if not readable(self.holder.stdout, LEASE_TIMEOUT):
            return LockState.UNKNOWN
        if self.holder.stdout.readline() == "held\n":
            return LockState.FREE
        try:
            return LockState.HELD if self.holder.wait(timeout=LEASE_TIMEOUT) == BUSY else LockState.UNKNOWN
        except subprocess.TimeoutExpired:
            return LockState.UNKNOWN

    def holding(self):
        """The child acknowledged both locks and its handshake pipe is still open, without waiting."""
        try:
            return (self.lock is LockState.FREE and not self.holder.stdin.closed and self.holder.poll() is None
                    and not readable(self.holder.stdout, 0))
        except (OSError, ValueError):
            return False


def end_lease(holder):
    """Close the lease child's input and reap it, every wait bounded: wait, ask it to stop and wait, kill it and wait.
    A child that cannot be signalled (root's, through sudo) or still runs is left: its cat ends once its input
    closes, and with it the locks. Returns whether it was reaped."""
    try:
        holder.stdin.close()
    except OSError:
        pass
    try:
        for stop in (lambda: None, holder.terminate, holder.kill):
            stop()
            try:
                holder.wait(timeout=LEASE_TIMEOUT)
                return True
            except subprocess.TimeoutExpired:
                continue
    except (PermissionError, ProcessLookupError):
        pass
    finally:
        holder.stdout.close()
    return False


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

    def show(self, name, properties):
        """(systemctl show's {property: value} for unit name, whether it answered)."""
        result = self.run(SYSTEMCTL, "show", "--property=" + properties, "--", name, capture=True)
        return flags(result.stdout), result.returncode == 0

    def list_units(self, pattern):
        """The names of the units systemd has loaded that match pattern."""
        listed = self.run(SYSTEMCTL, "list-units", "--all", "--plain", "--no-legend", "--full", pattern,
                          capture=True).stdout or ""
        return [line.split(" ")[0] for line in listed.splitlines() if line.strip()]

    @staticmethod
    def read(path):
        return Path(path).read_bytes()

    def show_all(self, names, properties):
        """{unit: systemctl show's properties} for each of names it answered for, from one batched systemctl show
        within one timeout. Match the canonical Id or an explicit alias, never the order of the blocks."""
        if not names:
            return {}
        result = self.run(SYSTEMCTL, "show", "--property=Id,Names," + properties, "--", *names, capture=True)
        blocks = show_blocks(result.stdout or "", partial=result.returncode == COMMAND_TIMEOUT)
        aliases = {name: props for props in blocks.values() for name in props.get("Names", "").split()}
        by_name = {**aliases, **blocks}
        return {name: by_name[name] for name in names if name in by_name}

    def scan(self):
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units, listed = probes.inventory(self.config.units)
        properties = self.show_all(units, PROPERTIES)
        unit_probes = {GATEWAY: probes.gateway, PROXY: lambda: probes.proxy(installed)}
        faults, health, endpoints, endpoint_faults = {}, {}, {}, {}
        jobs, runs_read, starting, unread = set(), set(), set(), set()
        now, installed_jobs = self.clock(), timer_jobs(units)
        for unit in units:
            props = properties.get(unit, {})
            job = is_timer_job(props, unit in installed_jobs)
            assessment = classify(unit, props, now, job)
            if job:
                jobs.add(unit)
                if completed_run(props):
                    runs_read.add(runs(unit))
            if assessment.skipped:
                continue
            if assessment.starting:
                starting.add(unit)
            if assessment.unread:
                unread.add(unit)
            fault = assessment.fault
            if unit in unit_probes:
                probe = unit_probes[unit]()
                if probe.ok is not None:
                    endpoints[probe.check] = probe.ok
                if probe.fault is not None:
                    endpoint_faults[probe.fault.key] = probe.fault
            health[unit] = (job or props.get("ActiveState") == "active") and (fault is None or fault.key != unit)
            if fault:
                faults[fault.key] = fault
        # The officer check applies wherever officers request through the gateway, and while fleet.json cannot be
        # read, as it may: then a gateway is restored only once it is made and passes.
        required = {OFFICER_CHECK} if installed is None or officer_applies(installed) else set()
        required.add(PROXY_CHECK)
        if installed and installed.api:
            endpoints[API_CHECK] = api_ok = probes.http(installed.api + "/health")
            # An enrolled officer's request goes through the gateway, so it is checked only once the gateway is up.
            gateway_up = health.get(GATEWAY, False) and GATEWAY not in endpoint_faults
            if api_ok and officer_applies(installed) and (gateway_up or not installed.enrolment):
                officer = probes.officer(installed)
                endpoints[officer.check] = officer.ok
        endpoints[IRC_CHECK] = self.irc_probe(self.config.irc)
        for check in REPORTED_CHECKS:
            if endpoints.get(check) is False:
                endpoint_faults[check] = Fault(check, "unreachable", "request did not succeed")
        if probes.invalid:
            faults[CONFIG] = Fault(CONFIG, "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return ScanResult(dict(sorted(health.items())), endpoints, not probes.invalid, faults, jobs=frozenset(jobs),
                          listed=listed, runs_read=frozenset(runs_read), required=frozenset(required), properties=properties,
                          starting=frozenset(starting), unread=frozenset(unread), endpoint_faults=endpoint_faults)

    def repair(self, fault):
        if fault.action not in SYSTEMCTL_VERBS:
            raise ValueError(f"No repair carries out {fault.action.value}: it only records and reports.")
        # A daemon-reload takes no unit; every other repair acts on its unit and resets its failed state first.
        verb = SYSTEMCTL_VERBS[fault.action]
        if fault.action is Action.RELOAD:
            reset, args = "", (SYSTEMCTL, verb)
        else:
            reset, args = fault.key, (SYSTEMCTL, verb, "--", fault.key)
        result = self.root(*INSTALLER_LOCKS, "/bin/sh", "-c", LOCKED_REPAIR, "engineer-unit-repair", reset, *args,
                           timeout=65)
        if result.returncode == BUSY:
            return Repair(RepairStatus.BUSY, BUSY_REASON)
        if result.returncode == 0:
            return Repair(RepairStatus.APPLIED)
        return Repair(RepairStatus.FAILED, may_have_changed=result.started)

    def installer_lock(self):
        code = self.root(*INSTALLER_LOCKS, "/usr/bin/true").returncode
        return {0: LockState.FREE, BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

    def lease(self):
        """A Lease on both installer locks, for a with block."""
        return Lease(self.spawn)

    def verify(self, units, *, sample: bool):
        """The scan after a repair, with the units that passed verification. A repair that may have changed the
        fleet gets a short grace period for sockets to open. Running units must stay up over the settle interval."""
        if not sample:
            return self.scan().after_repair(units, None, {})
        self.sleep(STARTUP_GRACE)
        scan = self.scan()
        candidates, definitions = scan.stability_candidates(units)
        verified, failures = self.sample_stability(scan, candidates)
        return scan.after_repair(units, verified | definitions, failures)

    def sample_stability(self, scan, units):
        """(units that stayed up, confirmed failures) in one batched settle interval. A missing sample says neither."""
        stable, failures = set(), {}
        if not units:
            return stable, failures
        stamp = "StateChangeTimestampMonotonic"
        restarts = "NRestarts"
        self.sleep(SETTLE_SECONDS)
        after = self.show_all(units, PROPERTIES)
        for unit in units:
            old, fresh = scan.properties.get(unit, {}), after.get(unit, {})
            service = unit.endswith(".service")
            then, now = (number(props.get(stamp)) for props in (old, fresh))
            first, last = (number(props.get(restarts)) for props in (old, fresh))
            before, after_state = old.get("ActiveState"), fresh.get("ActiveState")
            sampled = bool(then and now)
            changed = sampled and then != now
            counted = first is not None and last is not None
            restarted = service and counted and first != last
            if before == "active" and after_state in {"failed", "inactive", "deactivating"}:
                failures[unit] = after_state
            elif changed or restarted:
                failures[unit] = "restarted again"
            elif before == after_state == "active" and sampled and (not service or counted):
                stable.add(unit)
        return stable, failures


# What settling the finished reapply left (Engineer.settle_reapply): the scan that verified it, if any, the lock the
# pass goes on with, and whether its lease found both locks free (freed), as PassResult.freed.
Settled = namedtuple("Settled", "scan lock freed")


def uncounted(lock):
    """lock as a pass counts it when it may be the Engineer's own reapply's: never as another installer's."""
    return lock if lock is LockState.FREE else LockState.UNKNOWN


def escalation(unit, scan):
    """The escalation of unit, which a reapply did not restore, as scan saw it."""
    found = scan.assessment_fault(unit)
    failing = [f"{check} {'failing' if scan.endpoints.get(check) is False else 'not checked'}"
               for check in scan.failing_dependents(unit)]
    observed = found.observed if found else ", ".join(failing) or "not checked"
    return Fault(unit, observed, not_restored(Action.REAPPLY), Action.ESCALATE)


def exponential(tries):
    """A minute, doubling with each earlier try, up to an hour: every backoff the Engineer sets."""
    return min(3600, 60 * 2 ** min(tries, 6))


def not_restored(action):
    return f"{action.value} did not restore the unit"


def refused_sign_in(previous: dict | None, now: int) -> dict:
    """The status value after IRC refused the Engineer's sign-in: the refusals in a row, and when to try again."""
    failures = (previous or {}).get("failures", 0) + 1
    return {"at": now, "failures": failures, "retryAfter": now + exponential(failures - 1)}


def ladder_rows(run, outcome, results, attempts, now, recovered=False):
    """The (climbs, clears) a settled run writes; attempts counts earlier tries for its target and units.
    A deferred run charges no attempts. Each remaining participant apart from the target gets a row due at once;
    the target (a unit or the fleet) backs off by exponential(attempts), or a minute after a crash. A restored unit
    clears its rows for other actions; removals are handled by accepting the scan."""
    target, action = run.fault.key, run.fault.action
    prior = attempts.get(target, 0)
    if outcome is Outcome.DEFERRED:
        return [], []
    climbs = [Climb(unit, action, attempts.get(unit, 0) + 1, now, result)
              for unit, result in results.items() if unit != target and result is not Outcome.REMOVED]
    if run.fleet_wide or outcome is not Outcome.REMOVED:
        climbs.append(Climb(target, action, prior + 1, now + (60 if recovered else exponential(prior)), outcome))
    clears = [Clear(unit, action) for unit, result in results.items()
              if result is Outcome.RESTORED and outcome is not Outcome.OBSERVED]
    return climbs, clears


def participant(scan, unit, *, deferred=False):
    if scan.gone(unit):
        return Outcome.REMOVED
    if deferred:
        return Outcome.DEFERRED
    if unit in scan.verification_pending:
        return Outcome.PENDING
    return Outcome.RESTORED if scan.restored(unit) else Outcome.UNRESOLVED


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config, self.connect = fleet, config, connect
        self.journal = Journal(db, clock)  # The one clock: journal.now().
        self.reapplies = reapplier.Reapplier(fleet, self.journal, config.state_dir)

    @staticmethod
    def verdict(run, scan, repair=None):
        """(outcome, {unit: Outcome}, what was seen after, verification) for run, from the pass after it alone. A unit
        the live inventory no longer lists (ScanResult.gone) is REMOVED: neither restored nor a failure."""
        fault = run.fault
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        results = {unit: participant(scan, unit, deferred=deferred) for unit in run.units}
        unrestored = [unit for unit, result in results.items() if result is Outcome.UNRESOLVED]
        pending = {unit: scan.verification_pending[unit] for unit, result in results.items() if result is Outcome.PENDING}
        removed = bool(results) and all(result is Outcome.REMOVED for result in results.values())
        outcome = (Outcome.DEFERRED if deferred else Outcome.REMOVED if removed else
                   Outcome.OBSERVED if fault.action in OBSERVED else
                   Outcome.UNRESOLVED if unrestored else Outcome.PENDING if pending else Outcome.RESTORED)
        not_run = deferred or (repair is not None and not repair.needs_stability_check)
        if not_run:
            after = "repair not run"
        elif outcome is Outcome.REMOVED:
            after = "removed"
        elif run.fleet_wide:
            after = f"{restored_count(results)} restored"
            if pending:
                after += f"; {len(pending)} awaiting verification"
        elif fault.key in pending:
            after = pending[fault.key]
        elif fault.key in scan.starting:
            after = "starting"
        elif found := scan.assessment_fault(fault.key):
            after = found.observed
        else:
            after = "responding" if scan.covers(fault.key) else "not checked"
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied,
                        "units": {unit: result.value for unit, result in results.items()}}
        if pending:
            verification["verificationPending"] = pending
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, outcome, after, scan, repair, results):
        unverified = [check for key in run.units for check in scan.failing_dependents(key)
                      if check not in scan.endpoints]
        channel, next_step, error = self.config.irc.channel, REPORT_NEXT_STEP[outcome], repair and repair.reason
        if run.fleet_wide:
            return fleet_line(run.id, run.fault, outcome, results, scan, channel, next_step, error, unverified)
        return report_line(run.id, run.fault, outcome, after, scan, channel, next_step, error, unverified)

    def alert(self, slot, episode, fault, after, verification):
        """Report fault once for episode, kept in status slot, as an observed run with no pass to show: the check, the
        run, its report and the mark are one transaction."""
        with self.journal.transaction():
            if self.journal.status(slot) == episode:
                return
            run = self.journal.insert_run(fault, [])
            report = report_line(run.id, fault, Outcome.OBSERVED, after, None, self.config.irc.channel,
                                 REPORT_NEXT_STEP[Outcome.OBSERVED])
            self.journal.write_settlement(run.id, Settlement(Outcome.OBSERVED, verification, report),
                                          status={slot: episode})

    def settlement(self, run, scan, repair=None, recovered=False):
        """The Settlement of run from the pass after it."""
        fault, action = run.fault, run.fault.action
        outcome, results, after, verification = self.verdict(run, scan, repair)
        attempts = {target: self.journal.attempts(target, action.value) for target in {fault.key, *run.units}}
        climbs, clears = ladder_rows(run, outcome, results, attempts, self.journal.now(), recovered)
        report = None if outcome is Outcome.DEFERRED else self.report(run, outcome, after, scan, repair, results)
        return Settlement(outcome, verification, report, climbs, clears, results)

    def write_result(self, run, scan, repair=None, recovered=False, status=None):
        """Write the verdict and any unresolved reapply escalations in the caller's transaction."""
        settlement = self.settlement(run, scan, repair, recovered)
        escalations = []
        if run.fault.action is Action.REAPPLY and settlement.outcome is not Outcome.DEFERRED:
            escalations = [escalation(unit, scan) for unit, result in settlement.results.items()
                           if result is Outcome.UNRESOLVED and not self.recorded(unit, Action.ESCALATE)]
        self.journal.write_settlement(run.id, settlement, status)
        for fault in escalations:
            self.write_observed(fault, scan)
        return settlement.outcome, escalations

    def accept_settlement(self, run, verified, scan, repair=None, status=None, *, lease=None):
        """Accept scan, the pass's, and settle run from its own verification, in one transaction."""
        with self.accepting(scan, lease) as novel:
            outcome, escalations = self.write_result(run, verified, repair, status=status)
            novel.extend(escalations)
        return outcome

    def write_observed(self, fault, scan):
        """Insert and settle an observation in the caller's transaction."""
        run = self.journal.insert_run(fault, [fault.key])
        self.journal.write_settlement(run.id, self.settlement(run, scan))

    def record_observed(self, fault, scan):
        with self.journal.transaction():
            self.write_observed(fault, scan)
        self.novel_fault(fault)

    def settle_unconfirmed(self, run, repair):
        """Settle a reapply launch that left no receipt, so ran nothing: no attempt is used, but the fleet waits a
        minute, and it is reported once it has happened UNCONFIRMED_LIMIT times in a row."""
        count, action = (self.journal.status(UNCONFIRMED_COUNT) or 0) + 1, run.fault.action
        climb = Climb(FLEET, action, self.journal.attempts(FLEET, action.value), self.journal.now() + 60, Outcome.DEFERRED)
        report = None
        if count == UNCONFIRMED_LIMIT:
            alert = Fault(FLEET, f"{count} reapply launches unconfirmed", repair.reason, action)
            report = report_line(run.id, alert, Outcome.DEFERRED, "not started", None, self.config.irc.channel,
                                 "check the reapply launch")
        verification = {"launch": "unconfirmed", "inARow": count, "repairError": repair.reason}
        self.journal.settle(run.id, Settlement(Outcome.DEFERRED, verification, report, [climb]),
                            status={UNCONFIRMED_COUNT: count})

    def verified(self, units, scan, *, sample=True):
        """The new verification and the pass's scan that carries earlier evidence."""
        verified = self.fleet.verify(units, sample=sample)
        return verified, verified if scan is None else verified.carrying(scan)

    def reconcile(self, scan, started):
        """Verify interrupted repairs together without replay, then accept the scan and settle each run."""
        verified, scan = self.verified(sorted({unit for run in started for unit in run.units}), scan)
        with self.accepting(scan) as novel:
            for run in started:
                novel.extend(self.write_result(run, verified, recovered=True)[1])
        return scan

    def accept_scan(self):
        scan = self.fleet.scan()
        with self.accepting(scan):
            pass
        return scan

    def recheck(self, scan, pending):
        """Accept new evidence for charged repairs. Only confirmed failed reapplies escalate."""
        verified, scan = self.verified(sorted({unit for unit, _ in pending}), scan)
        with self.accepting(scan) as novel:
            for unit, action in pending:
                result = participant(verified, unit)
                if result in {Outcome.PENDING, Outcome.REMOVED}:
                    continue
                if (self.journal.write_verification(unit, action, result) and action is Action.REAPPLY
                        and result is Outcome.UNRESOLVED and not self.recorded(unit, Action.ESCALATE)):
                    fault = escalation(unit, verified)
                    self.write_observed(fault, scan)
                    novel.append(fault)
        return scan

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def recorded(self, target, action):
        """Whether action, one only recorded such as an escalation, was already recorded for target in its current
        ladder: it is recorded once per ladder."""
        return self.journal.attempts(target, action.value) > 0

    def next_fault(self, fault):
        """The fault with the first action on its ladder (LADDER) that has not already failed for its target. After a
        reapply that did not restore the unit, the ladder's only step left is ESCALATE, however its fault looks now:
        this is the gate a later pass meets, and settle records the escalation itself."""
        failed = self.journal.failed_actions(fault.key)
        if Action.REAPPLY.value in failed and fault.action is not Action.ESCALATE:
            return replace(fault, cause=not_restored(Action.REAPPLY), action=Action.ESCALATE)
        action, previous = fault.action, None
        while action in LADDER and action.value in failed:
            previous, action = action, LADDER[action]
        return fault if previous is None else replace(fault, cause=not_restored(previous), action=action)

    @contextmanager
    def accepting(self, scan, lease=None):
        """Commit a scan's removals, settlements and timer episodes together, only while any lease still holds."""
        novel = []
        with self.journal.transaction():
            if scan.listed is not None:
                self.journal.write_drop([(target, action) for target, action, _ in self.journal.retry_rows()
                                         if action is not Action.WATCH and scan.gone(target)])
            yield novel
            novel[:0] = self.observe_timers(scan)
            if lease is not None and not lease.holding():
                raise LeaseLost
        for fault in novel:
            self.novel_fault(fault)

    def observe_timers(self, scan):
        """The one owner of timer-run episodes (WATCH), on every scan a pass accepts: an episode ends once scan sees
        its job complete a run that did not fail, or the live inventory no longer lists it, and a failed run opens one,
        journalled and reported once, so failure, success and failure within a pass are two episodes."""
        self.journal.write_drop([(target, Action.WATCH) for target in self.journal.targets(Action.WATCH)
                                 if target not in scan.faults and (scan.gone(target) or target in scan.runs_read)])
        observed = []
        for fault in scan.faults.values():
            if fault.action is Action.WATCH and not self.recorded(fault.key, Action.WATCH):
                self.write_observed(fault, scan)
                observed.append(fault)
        return observed

    def carry_out(self, fault, units, scan):
        """(scan, deferred) after doing what run's fault needs for its units, verifying it and settling the run: the
        pass stops for a deferred one."""
        if fault.action in OBSERVED:
            self.record_observed(fault, scan)
            return scan, False
        run = self.journal.begin(fault, units)
        repair = self.fleet.repair(fault)
        if repair.status is RepairStatus.BUSY:
            # Nothing changed and this scan was already accepted. Record the deferral, not its evidence twice.
            self.journal.settle(run.id, self.settlement(run, scan, repair))
            return scan, True
        # The run settles from its own verification; the pass goes on with earlier stability failures carried.
        verified, scan = self.verified(units, scan, sample=repair.needs_stability_check)
        return scan, self.accept_settlement(run, verified, scan, repair) is Outcome.DEFERRED

    def attempt(self, fault, scan):
        """(scan, deferred) after attempting fault. A repair waits out its target's backoff; a fault only recorded,
        such as an escalation, is recorded at once and then once per ladder, whatever backoff another action left."""
        target, action = fault.key, fault.action
        waiting = self.recorded(target, action) if action in OBSERVED else self.journal.blocked(target)
        if waiting:
            return scan, False
        return self.carry_out(fault, [target], scan)

    @staticmethod
    def fleet_fault(action, faults):
        """The fault of one fleet-wide run of action for every unit in faults, and those units."""
        units = sorted(fault.key for fault in faults)
        return Fault(FLEET, f"{len(units)} units", "; ".join(sorted({fault.cause for fault in faults})), action), units

    def settle_reapply(self, run, repair, checked):
        """The Settled reapply run, finished with repair: the pass goes on (lock FREE) with the scan that verified it,
        if any. A launch that ran nothing is settled at once (settle_unconfirmed), with the lock as checked and no
        lease. Otherwise its verification and the journal commit are under one lease on both installer locks, so no
        installer can change the VM in between, and the lock is the lease's fresh one, never the reapply's own before
        it ended; nothing is settled if the lease is not taken, and the unit is unloaded only after it ends."""
        if repair.status is RepairStatus.UNCONFIRMED:
            self.settle_unconfirmed(run, repair)
            return Settled(None, checked, False)
        with self.fleet.lease() as lease:
            if lease.lock is not LockState.FREE:
                return Settled(None, lease.lock, False)
            scan = (self.fleet.scan() if repair.status is RepairStatus.BUSY else
                    self.fleet.verify(run.units, sample=repair.needs_stability_check))
            try:
                self.accept_settlement(run, scan, scan, repair, status={UNCONFIRMED_COUNT: None}, lease=lease)
            except LeaseLost:
                return Settled(None, LockState.UNKNOWN, True)
        self.reapplies.release(reapplier.unit(run))
        # A lease child left running may still hold the locks: the pass cannot tell, so it repairs nothing more.
        return Settled(scan, lease.lock if lease.released else LockState.UNKNOWN, True)

    def hold(self, run, reason=None):
        """Report the reapply holding the pass once, if it is still running HELD_LIMIT after it began."""
        now = self.journal.now()
        if now - run.started >= HELD_LIMIT:
            state = "pending" if reason else "running"
            alert = Fault(FLEET, f"reapply #{run.id} {state} for {(now - run.started) // 60} min",
                          reason or "the installer reapply has not finished")
            self.alert(REAPPLY_ALERTED, run.id, alert, "not finished", {"reapplyRun": run.id})

    def observe_only(self, fault, checked, lock):
        """The pass that records fault without changing anything; it is reported once."""
        scan, _ = self.attempt(fault, ScanResult({}, {}, None, {fault.key: fault}))
        return PassResult(checked, lock, scan)

    def flush(self):
        """Send the due queued reports, each refused one only while REFUSAL_WINDOW has not passed since its first
        refusal (expire_refused)."""
        refused = self.journal.status(REJECTED) or {}
        if self.journal.now() < refused.get("retryAfter", 0) or not (queued := self.journal.pending_reports()):
            return
        config = self.config.irc
        try:
            with self.connect(config, "Subspace Chief Engineer") as irc:
                self.journal.set_status(REJECTED, None)
                for run_id, message, refusals, first in queued:
                    if self.expire_refused(run_id):  # Its window may have passed while the others were sent.
                        continue
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    self.journal.mark_report(run_id, "sending")
                    try:
                        irc.announce(config.channel, message)
                    except IrcRejected:
                        # Refused, so not published: it waits for its own retry time and the others go on.
                        now = self.journal.now()
                        self.journal.refuse_report(run_id, refusals + 1, now + exponential(refusals),
                                                   now if first is None else first)
                        continue
                    self.journal.mark_report(run_id, "sent")
        except IrcRejected:
            # Refused at sign-in or JOIN, before any report was sent: the connection backs off on its own.
            self.journal.set_status(REJECTED, refused_sign_in(refused, self.journal.now()))
        except (OSError, IrcError):
            self.journal.mark_report(None, "uncertain")

    def expire_refused(self, run_id=None):
        """Hold as rejected every refused report, or run_id's, whose window has passed: the one deadline check, on
        every pass and before each send. Returns whether any was."""
        return self.journal.reject_refused(self.journal.now() - REFUSAL_WINDOW, run_id)

    def check(self):
        """One pass, recorded. Malformed input never ends supervision: as any other fault, it is reported once and
        then backs off until a pass succeeds; a free lock seen before it still ends a held episode, and a held one
        starts none."""
        previous = self.journal.status(HELD_SINCE)
        checked = self.fleet.installer_lock()
        try:
            result = self.run_pass(checked)
        except Exception:
            traceback.print_exc()
            result = self.observe_only(Fault(PASS_CHECK, "check failed", "unexpected error during the repair pass"),
                                       checked, uncounted(checked))
        self.record(result, previous)

    @staticmethod
    def held_since(result, previous, now):
        """When another installer was first seen holding its lock, after result, a pass that began with the episode
        at previous: a free lock seen at any step of the pass (its first check, or freed, as by a lease) clears it; a
        held one last keeps it or starts it now; an unknown one leaves it."""
        since = None if result.checked is LockState.FREE or result.freed else previous
        if result.lock is LockState.FREE:
            return None
        return (now if since is None else since) if result.lock is LockState.HELD else since

    def record(self, result, previous):
        """Record the pass as the last pass with the held time (held_since), report an episode held past HELD_LIMIT
        once, and send any queued reports unless the pass saw IRC down."""
        now, status = self.journal.now(), result.to_status()
        since = self.held_since(result, previous, now)
        self.expire_refused()
        if since is not None:
            status["heldSince"] = since
            if result.lock is LockState.HELD and now - since >= HELD_LIMIT:
                self.alert(HELD_ALERTED, since, Fault(INSTALLER, f"held for {(now - since) // 60} min",
                                                      "an installer or maintenance has held its lock across passes"),
                           "held", {"heldSince": since})
        self.journal.set_statuses({HELD_SINCE: since, LAST_PASS: {"at": now, **status}})
        if result.scan is None or result.scan.endpoints.get(IRC_CHECK) is not False:
            self.flush()

    def run_pass(self, checked):
        """One pass after the installer lock check saw checked, as a PassResult. The pending reapply settles first,
        before anything else the journal left started (reconcile)."""
        if checked is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            return self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"), checked,
                                     checked)
        pending = self.reapplies.poll()
        if isinstance(pending, reapplier.Hold):
            self.hold(pending.run, pending.reason)
            # A held lock may be the Engineer's own reapply's, never counted as another installer's.
            return PassResult(checked, uncounted(checked), reapply_run=pending.run, reapply_error=pending.reason)
        if pending is None and checked is LockState.HELD:
            return PassResult(checked, checked)
        awaiting = self.journal.pending_verification()  # A repair settled this pass is rechecked on a later pass.
        settled = Settled(None, checked, False)
        if pending is not None:
            settled = self.settle_reapply(pending.run, pending.repair, checked)
        scan, lock, freed = settled
        if lock is not LockState.FREE:
            return PassResult(checked, lock, scan, freed=freed)
        self.journal.recover_reports()
        if started := self.journal.started_runs():
            # Reapply already committed its scan. Recover from a fresh scan off the lease.
            scan = self.reconcile(scan, started)
        if awaiting:
            scan = self.recheck(scan, awaiting)
        if scan is None:
            scan = self.accept_scan()
        self.reapplies.sweep()
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once, triggered by any unit that needs it and is not backing off, for every unit
        # already at that action on its ladder. Re-scan after each action so one repair cannot cause redundant
        # restarts of other affected units, and attempt each later fault as the latest scan sees it.
        for action in FLEET_WIDE:
            planned = [self.next_fault(fault) for fault in scan.faults.values()
                       if fault.action is not Action.WATCH and fault.key not in scan.verification_pending]
            group = [fault for fault in planned if fault.action is action]
            if (not group or all(self.journal.blocked(item.key) for item in group)
                    or self.journal.blocked(FLEET, action.value)):
                continue
            fault, units = self.fleet_fault(action, group)
            if action is Action.REAPPLY:
                # The reapply changes the VM after this pass, which saw the lock free: what it saw counts first.
                self.expire(scan)
                return PassResult(checked, lock, scan, self.reapplies.launch(fault, units), freed)
            scan, deferred = self.carry_out(fault, units, scan)
            if deferred:
                return PassResult(checked, LockState.HELD, scan, freed=freed)
        # A currently healthy unit can develop a fresh fault after another repair. Consider each target in this
        # scan's cohort once, when a current diagnosis exists, rather than freezing just the initial faults.
        remaining = set(scan.units) | scan.faults.keys()
        while current := next((fault for key, fault in scan.faults.items()
                              if key in remaining and fault.action is not Action.WATCH), None):
            remaining.remove(current.key)
            if current.key in scan.verification_pending:
                continue
            if (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, deferred = self.attempt(fault, scan)
                if deferred:
                    return PassResult(checked, LockState.HELD, scan, freed=freed)
        self.expire(scan)
        return PassResult(checked, lock, scan, freed=freed)

    def expire(self, scan):
        """End expired, restored targets after backoff. Removals and WATCH have separate owners."""
        now = self.journal.now()
        self.journal.drop([(target, action) for target, action, after in self.journal.retry_rows()
                           if action is not Action.WATCH and after <= now and self.ended(target, scan)])

    @staticmethod
    def ended(target, scan):
        """Whether target's ladder row ends with scan: only on what scan positively saw, never on what it missed. The
        fleet's ends once its inputs, the unit list included, were read and every unit is restored, and the
        installer locks' once a pass got through; any other once scan.restored judges its target restored."""
        if target == FLEET:
            return scan.fleet_restored()
        if target in (INSTALLER, PASS_CHECK):
            return True
        return scan.restored(target)


def load_config(path):
    """The Engineer's settings. engineer.json's other keys, such as its model and deployment repository, are not
    the repair service's and are left to whatever reads them. Every component's ref is checked: engineer.json gives
    each as a full commit SHA or null."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    state_dir, fleet_config, checkout = reapply_paths(data)
    components = data["components"]
    for name, component in components.items():
        component = mapping(component, f"components.{name}")
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and SHA.fullmatch(ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        if name != "subspace" and component.get("checkout") is not None:
            absolute(component["checkout"], f"components.{name}.checkout")
    irc_settings = IrcSettings.from_mapping(data.get("irc"))
    fleet_slug(irc_settings.account, "irc.account")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    return EngineerConfig(state_dir, fleet_config, interval, irc_settings, checkout, targets(supported),
                          skipped)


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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=("run", "check", "status"))
    parser.add_argument("--config", type=Path, default=ENGINEER_CONFIG)
    args = parser.parse_args(argv)
    os.umask(0o077)
    if args.verb != "status":
        require(args.config == ENGINEER_CONFIG and not ENGINEER_CONFIG.is_symlink(),
                f"Engineer repairs require the installed configuration at {ENGINEER_CONFIG}")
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
