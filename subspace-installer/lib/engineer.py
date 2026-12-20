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
import sqlite3
import subprocess
import sys
import time
import traceback

from engineer_journal import (HELD_ALERTED, HELD_SINCE, LAST_PASS, REAPPLY_ALERTED, REJECTED, UNCONFIRMED_COUNT,
                              Journal)
from engineer_model import (API_CHECK, BUSY, BUSY_REASON, COMMAND_TIMEOUT, CONFIG, ENGINEER_CONFIG, FLEET, GATEWAY,
                            GATEWAY_CHECK, INSTALL_LOCK, INSTALLER, IRC_CHECK, LADDER, OBSERVED, OFFICER_CHECK,
                            PASS_CHECK, PROXY, PROXY_CHECK, REPORT_NEXT_STEP, REPORTED_CHECKS, SETUP_LOCK, SUDO,
                            STOPPED_ON_PURPOSE, SYSTEMCTL, SYSTEMCTL_VERBS, Action, Clear, Climb, CommandResult, Fault,
                            LockState, Outcome, PassResult, Repair, RepairStatus, ScanResult, Settlement, reapply_paths, runs)
from engineer_probes import (Probe, Probes, classify, completed_run, fleet_input, irc_reachable, is_timer_job,
                             number, officer_applies, start_expired, targets, timer_jobs)
import engineer_reapplier as reapplier
from engineer_report import fleet_line, report_line, restored_count
from fleet_validate import UNIT, Invalid, absolute, fleet_slug, mapping, require
from irc_client import IrcError, IrcRejected, IrcSettings, connection
from systemd_show import show_blocks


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
# How long a repaired unit must keep its restart count and state-change time before it counts as restored, and how
# long it may take to open its sockets first.
SETTLE_SECONDS, STARTUP_GRACE = 10, 2
VERIFICATION_LIMIT = 5 * 60  # A known transition cannot hold its repair indefinitely.
STARTUP_OVERDUE = "still starting past the verification deadline"
STOP_OVERDUE = "still stopping past the verification deadline"
SWEEP_ERROR = "reapplySweepError"
# A refused report is retried, at most hourly, until this long after its first refusal, then held as rejected.
REFUSAL_WINDOW = 24 * 3600
# After this long held, by another installer or the Engineer's own reapply, a pass reports it once; and the
# unconfirmed reapply launches in a row before one is reported.
HELD_LIMIT, UNCONFIRMED_LIMIT = 30 * 60, 3
# Actions that act on the whole fleet, not one unit: configuration first, then systemd's definitions.
FLEET_WIDE = (Action.REAPPLY, Action.RELOAD)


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


@dataclass(frozen=True)
class EngineerConfig:
    """The settings the Engineer uses, from engineer.json, which the installer writes for it."""
    state_dir: Path
    fleet_config: str
    interval: int
    irc: IrcSettings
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

    def show(self, name, properties):
        """(systemctl show's {property: value} for unit name, whether it answered)."""
        shown, code = self._show([name], properties)
        return shown.get(name, {}), code == 0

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
        return self._show(names, properties)[0] if names else {}

    def _show(self, names, properties):
        result = self.run(SYSTEMCTL, "show", "--property=Id,Names," + properties, "--", *names, capture=True)
        blocks = show_blocks(result.stdout or "", partial=result.returncode == COMMAND_TIMEOUT)
        aliases = {name: props for props in blocks.values() for name in props.get("Names", "").split()}
        by_name = {**aliases, **blocks}
        return {name: by_name[name] for name in names if name in by_name}, result.returncode

    def scan(self):
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units, listed = probes.inventory(self.config.units)
        properties = self.show_all(units, PROPERTIES)
        unit_probes = {GATEWAY: probes.gateway, PROXY: lambda: probes.proxy(installed)}
        faults, health, endpoints, endpoint_faults, unavailable = {}, {}, {}, {}, {}

        def record(probe):
            if probe.ok is not None:
                endpoints[probe.check] = probe.ok
            elif probe.why:
                unavailable[probe.check] = probe.why

        jobs, runs_read, starting, stopping, unread, stopped = (set() for _ in range(6))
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
                stopped.add(unit)
                continue
            if assessment.starting:
                starting.add(unit)
            if assessment.stopping:
                stopping.add(unit)
            if assessment.unread:
                unread.add(unit)
            fault = assessment.fault
            if unit in unit_probes and not assessment.stopping:
                probe = unit_probes[unit]()
                record(probe)
                if probe.fault is not None:
                    endpoint_faults[probe.fault.key] = probe.fault
            health[unit] = (None if assessment.starting or assessment.stopping or assessment.unread else
                            (job or props.get("ActiveState") == "active") and (fault is None or fault.key != unit))
            if fault:
                faults[fault.key] = fault
        # The officer check applies wherever officers request through the gateway, and while fleet.json cannot be
        # read, as it may: then a gateway is restored only once it is made and passes.
        required = {OFFICER_CHECK} if installed is None or officer_applies(installed) else set()
        required.update({GATEWAY_CHECK, PROXY_CHECK})
        if installed and installed.api:
            api_ok, why = probes.http(installed.api + "/health")
            record(Probe(API_CHECK, api_ok, why=why))
            # An enrolled officer's request goes through the gateway, so it is checked only once the gateway is up.
            gateway_up = health.get(GATEWAY, False) and endpoints.get(GATEWAY_CHECK) is True
            if api_ok and officer_applies(installed) and (gateway_up or not installed.enrolment):
                record(probes.officer(installed))
        endpoints[IRC_CHECK] = self.irc_probe(self.config.irc)
        for check in REPORTED_CHECKS:
            if endpoints.get(check) is False:
                endpoint_faults[check] = Fault(check, "unreachable", "request did not succeed")
        if probes.invalid:
            faults[CONFIG] = Fault(CONFIG, "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return ScanResult(dict(sorted(health.items())), endpoints, not probes.invalid, faults, jobs=frozenset(jobs),
                          listed=listed, runs_read=frozenset(runs_read), required=frozenset(required), properties=properties,
                          starting=frozenset(starting), unread=frozenset(unread), endpoint_faults=endpoint_faults,
                          unavailable=unavailable, stopped=frozenset(stopped), stopping=frozenset(stopping), observed_at=now)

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
        return reapplier.Lease(self.spawn)

    def verify(self, units, *, sample: bool):
        """Verify a repair against a systemd baseline and one scan after the settle interval. The final scan
        supplies both systemd and endpoint verdicts; no endpoint pass can predate the settle window."""
        if not sample:
            return self.scan().after_repair(units, None, {})
        self.sleep(STARTUP_GRACE)
        baseline = self.show_all(units, PROPERTIES)
        if units:
            self.sleep(SETTLE_SECONDS)
        scan = self.scan()
        candidates, definitions = scan.stability_candidates(units)
        verified, failures = sample_stability(baseline, scan.properties, candidates)
        return scan.after_repair(units, verified | definitions, failures)


# What settling the finished reapply left (Engineer.settle_reapply): the scan that verified it, if any, the lock the
# pass goes on with, whether its lease found both locks free, and why settlement is held, if applicable.
Settled = namedtuple("Settled", "scan lock freed hold_reason", defaults=(None,))
Written = namedtuple("Written", "outcome escalations")


def uncounted(lock):
    """lock as a pass counts it when it may be the Engineer's own reapply's: never as another installer's."""
    return lock if lock is LockState.FREE else LockState.UNKNOWN


def failure_reason(unit, scan):
    """The failed observation, or the check which could not be made."""
    found = scan.fault_of(unit, include_unread=True)
    if found:
        return found.observed
    failing = [f"{check} {'failing' if scan.endpoints.get(check) is False else 'not checked'}"
               for check in scan.failing_dependents(unit)]
    return ", ".join(failing) or "not checked"


def escalation(unit, scan, reason=None):
    """The escalation of unit, which a reapply did not restore."""
    observed = reason or failure_reason(unit, scan)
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


def recheck_rows(run, resolved, outcome, rows):
    """Write only rows still pending from this run; a recheck never clears a different action's rows."""
    updates = {**resolved, FLEET: outcome} if run.fleet_wide else resolved
    return [Climb(target, run.fault.action, row.attempts, row.after, result)
            for target, result in updates.items() if (row := rows[target]) is not None
            and row.run == run.id and row.outcome is Outcome.PENDING]


def aggregate(results, pending, fleet_wide, *, deferred=False, observed=False):
    """(outcome, after) of a run's participants: results ({unit: Outcome}), the ones still pending ({unit: why}), for
    a fleet-wide run or not. DEFERRED for an installer lock, REMOVED once every participant is, OBSERVED for
    observations, UNRESOLVED if any failed, PENDING while any awaits verification, else RESTORED. after counts
    restored units and those awaiting verification for a fleet-wide run; otherwise its own target describes it.
    The same rule is used for settlement (Engineer.verdict) and every later recheck (Engineer.recheck)."""
    present = [result for result in results.values() if result is not Outcome.REMOVED]
    outcome = (Outcome.DEFERRED if deferred or Outcome.DEFERRED in present else
               Outcome.REMOVED if results and not present else
               Outcome.OBSERVED if observed or Outcome.OBSERVED in present else
               Outcome.UNRESOLVED if Outcome.UNRESOLVED in present else
               Outcome.PENDING if Outcome.PENDING in present else Outcome.RESTORED)
    after = None
    if fleet_wide:
        after = f"{restored_count(results)} restored" + (f"; {len(pending)} awaiting verification" if pending else "")
    return outcome, after


def sample_stability(baseline, final, units):
    """Units that stayed up and confirmed failures. A changed timestamp alone proves neither."""
    stable, failures = set(), {}
    stamp, restarts = "StateChangeTimestampMonotonic", "NRestarts"
    for unit in units:
        old, fresh = baseline.get(unit, {}), final.get(unit, {})
        service = unit.endswith(".service")
        then, now = (number(props.get(stamp)) for props in (old, fresh))
        first, last = (number(props.get(restarts)) for props in (old, fresh))
        before_state, final_state = old.get("ActiveState"), fresh.get("ActiveState")
        counted = first is not None and last is not None
        if before_state == "active" and final_state in {"failed", "inactive"}:
            failures[unit] = final_state
        elif service and before_state and final_state and counted and first != last:
            failures[unit] = "restarted again"
        elif before_state == final_state == "active" and then and then == now and (not service or counted):
            stable.add(unit)
    return stable, failures


def seen_after(run, outcome, counted, pending, reasons):
    """The run summary from its recorded participant results and reasons, not a later observation."""
    if outcome is Outcome.REMOVED:
        return (STOPPED_ON_PURPOSE if all(reasons.get(unit) == STOPPED_ON_PURPOSE for unit in run.units)
                else "removed")
    if run.fleet_wide:
        return counted
    return pending.get(run.fault.key) or reasons.get(run.fault.key, "not checked")


def participant(scan, unit, *, terminal_only=False) -> Outcome | None:
    """The verdict supported by this evidence, or None when verification still needs evidence."""
    if scan.terminal_reason(unit) is not None:
        return Outcome.REMOVED
    if not terminal_only:
        if scan.fault_of(unit, include_unread=False) is not None:
            return Outcome.UNRESOLVED
        if scan.restored(unit):
            return Outcome.RESTORED
    return None


def participant_reason(scan, unit, result):
    if result is Outcome.REMOVED:
        return scan.terminal_reason(unit)
    if result is Outcome.DEFERRED:
        return "repair not run"
    if result is Outcome.UNRESOLVED:
        return failure_reason(unit, scan)
    return "responding"


def verification_scan(scan, since, now):
    """Turn an observed overdue transition into evidence for this run, not for incidental rechecks."""
    expired = now - since >= VERIFICATION_LIMIT
    failures = dict(scan.stability_failures)
    for unit in scan.starting | scan.stopping:
        if scan.fault_of(unit, include_unread=False) is not None:
            continue
        if unit in scan.starting and (expired or start_expired(scan.properties.get(unit, {}), scan.observed_at)):
            failures[unit] = Fault(unit, STARTUP_OVERDUE, "verification deadline elapsed")
        elif unit in scan.stopping and expired:
            failures[unit] = Fault(unit, STOP_OVERDUE, "verification deadline elapsed")
    return scan.with_stability_failures(failures)


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config, self.connect = fleet, config, connect
        self.journal = Journal(db, clock)  # The one clock: journal.now().
        self.reapplies = reapplier.Reapplier(fleet, self.journal, config.state_dir)
        self.swept_at_startup = False

    def verdict(self, run, scan, repair=None):
        """(outcome, {unit: Outcome}, what was seen after, verification) for run, from the pass after it alone. A unit
        the live inventory no longer lists, or systemd shows intentionally stopped, is REMOVED: neither restored nor failed."""
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        pending, results = {}, {}
        for unit in run.units:
            result = participant(scan, unit, terminal_only=deferred)
            if deferred and result is None:
                result = Outcome.DEFERRED
            if result is None:
                pending[unit] = scan.verification_pending.get(unit, "unit health unavailable after the repair")
                result = Outcome.PENDING
            results[unit] = result
        outcome, counted = aggregate(results, pending, run.fleet_wide, deferred=deferred,
                                     observed=run.fault.action in OBSERVED)
        reasons = {unit: participant_reason(scan, unit, result) for unit, result in results.items()
                   if result is not Outcome.PENDING}
        not_run = deferred or (repair is not None and not repair.needs_stability_check)
        after = "repair not run" if not_run else seen_after(run, outcome, counted, pending, reasons)
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied,
                        "units": {unit: result.value for unit, result in results.items()}, "unitReasons": reasons}
        if pending:
            verification["verificationPending"] = pending
            verification["verifyingSince"] = (scan.verifying_since if scan.verifying_since is not None
                                              else self.journal.now())
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, outcome, after, scan, error, results):
        """The report line of run, settled or rechecked, with error, its repair's, if any."""
        unverified = [check for key in run.units if results.get(key) is not Outcome.REMOVED for check in scan.failing_dependents(key)
                      if check not in scan.endpoints]
        channel, next_step = self.config.irc.channel, REPORT_NEXT_STEP[outcome]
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
        now = self.journal.now()
        since = scan.verifying_since if scan.verifying_since is not None else now
        if action not in OBSERVED:
            scan = verification_scan(scan, since, now)
        outcome, results, after, verification = self.verdict(run, scan, repair)
        attempts = {target: self.journal.attempts(target, action.value) for target in {fault.key, *run.units}}
        climbs, clears = ladder_rows(run, outcome, results, attempts, now, recovered)
        report = (None if outcome is Outcome.DEFERRED else
                  self.report(run, outcome, after, scan, repair and repair.reason, results))
        return Settlement(outcome, verification, report, climbs, clears, results)

    def write_result(self, run, scan, repair=None, recovered=False, status=None):
        """Write the verdict and any unresolved reapply escalations in the caller's transaction."""
        settlement = self.settlement(run, scan, repair, recovered)
        self.journal.write_settlement(run.id, settlement, status)
        return Written(settlement.outcome, self.escalate(run, settlement.results, scan, settlement.verification["unitReasons"]))

    def escalate(self, run, results, scan, reasons):
        """Record each unresolved reapply participant once, in the caller's transaction."""
        escalations = []
        if run.fault.action is Action.REAPPLY:
            for unit, result in results.items():
                if result is Outcome.UNRESOLVED and not self.recorded(unit, Action.ESCALATE):
                    fault = escalation(unit, scan, reasons[unit])
                    self.write_observed(fault, scan)
                    escalations.append(fault)
        return escalations

    def accept_settlement(self, run, verified, scan, repair=None, status=None):
        """Accept scan, the pass's, and settle run from its own verification, in one transaction."""
        with self.accepting(scan, evidence=verified) as novel:
            result = self.write_result(run, verified, repair, status=status)
            novel.extend(result.escalations)
        return result.outcome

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
        verification = {"launch": "unconfirmed", "inARow": count, "repairError": repair.reason,
                        "units": dict.fromkeys(run.units, Outcome.DEFERRED.value)}
        self.journal.settle(run.id, Settlement(Outcome.DEFERRED, verification, report, [climb]),
                            status={UNCONFIRMED_COUNT: count})

    def verified(self, units, scan, *, sample=True):
        """The new verification and the pass's scan that carries earlier evidence."""
        since = self.journal.now()
        verified = replace(self.fleet.verify(units, sample=sample), verifying_since=since)
        return verified, verified if scan is None else verified.carrying(scan)

    def settle_outstanding(self, scan, started, awaiting):
        """Sample interrupted and pending repairs once, then settle all their evidence together without replay."""
        units = ({unit for run in started for unit in run.units}
                 | {unit for _, verification in awaiting for unit in verification["verificationPending"]})
        verified, scan = self.verified(sorted(units), scan)
        with self.accepting(scan, evidence=verified, sampled={run.id for run, _ in awaiting}) as novel:
            for run in started:
                novel.extend(self.write_result(run, verified, recovered=True).escalations)
            pending = {unit for _, evidence in self.journal.awaiting() for unit in evidence["verificationPending"]}
        return replace(scan, verification_pending={unit: why for unit, why in scan.verification_pending.items()
                                                   if unit in pending})

    def write_rechecks(self, scan, sampled=()):
        """Resolve all positive stops/removals; only reapplies use incidental failure evidence."""
        novel = []
        for run, verification in self.journal.awaiting():
            if recheck := self.recheck(run, verification, scan, sampled=run.id in sampled):
                settlement, resolved = recheck
                self.journal.write_update(run.id, settlement)
                novel.extend(self.escalate(run, resolved, scan, settlement.verification["unitReasons"]))
        return novel

    def pending_reapply_units(self):
        """Journal-owned participants that must settle before the planner can give them another action."""
        return {unit for run, evidence in self.journal.awaiting() if run.fault.action is Action.REAPPLY
                for unit in evidence["verificationPending"]}

    def recheck(self, run, verification, scan, *, sampled=True):
        """(the Settlement that updates run, {unit: Outcome} resolved now) once scan resolves any participant its
        verification still awaits, else None. The outcome and what was seen after come from every participant's
        result again (aggregate); the verification keeps its first checks and records the evidence that resolved each
        participant; a still-queued report is replaced. Only pending ladder rows still owned by this run take the
        new outcome."""
        pending = dict(verification["verificationPending"])
        now = self.journal.now()
        since = verification.get("verifyingSince", now)
        if sampled:
            scan = verification_scan(scan, since, now)
        terminal_only = not sampled and run.fault.action is not Action.REAPPLY
        resolved = {unit: result for unit in pending if (result := participant(scan, unit, terminal_only=terminal_only))
                    is not None and (sampled or result is not Outcome.RESTORED)}
        if not resolved:
            return None
        reasons = {**verification.get("unitReasons", {}),
                   **{unit: participant_reason(scan, unit, result) for unit, result in resolved.items()}}
        for unit in resolved:
            del pending[unit]
        results = {unit: Outcome(value) for unit, value in verification["units"].items()} | resolved
        outcome, counted = aggregate(results, pending, run.fleet_wide)
        after = seen_after(run, outcome, counted, pending, reasons)
        action, checks = run.fault.action, scan.checks()
        evidence = {unit: {"outcome": result.value, "at": now, "check": checks.get(unit)}
                    for unit, result in resolved.items()}
        updated = {key: value for key, value in verification.items() if key != "verificationPending"}
        updated.update(after=after, units={unit: result.value for unit, result in results.items()}, unitReasons=reasons,
                       resolved={**verification.get("resolved", {}), **evidence})
        if pending:
            updated["verificationPending"] = pending
        targets = {*resolved, FLEET} if run.fleet_wide else resolved
        rows = {target: self.journal.ladder(target, action) for target in targets}
        climbs = recheck_rows(run, resolved, outcome, rows)
        report = self.report(run, outcome, after, scan, verification.get("repairError"), results)
        return Settlement(outcome, updated, report, climbs, results=results), resolved

    def accept_scan(self):
        scan = self.fleet.scan()
        with self.accepting(scan):
            pass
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
    def accepting(self, scan, *, evidence=None, sampled=()):
        """Commit a scan's removals, settlements and timer episodes together."""
        with self.journal.transaction():
            novel = self.write_rechecks(scan if evidence is None else evidence, sampled)
            self.journal.write_drop([(target, action) for target, action, _ in self.journal.retry_rows()
                                     if action is not Action.WATCH and scan.terminal_reason(target) is not None])
            yield novel
            novel[:0] = self.observe_timers(scan)
        for fault in novel:
            self.novel_fault(fault)

    def observe_timers(self, scan):
        """The one owner of timer-run episodes (WATCH), on every scan a pass accepts: an episode ends once scan sees
        its job complete a run that did not fail, or the live inventory no longer lists it, and a failed run opens one,
        journalled and reported once, so failure, success and failure within a pass are two episodes."""
        self.journal.write_drop([(target, Action.WATCH) for target in self.journal.targets(Action.WATCH)
                                 if target not in scan.faults and (scan.terminal_reason(target) is not None
                                                                   or target in scan.runs_read)])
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
        """The Settled step: the pass goes on (lock FREE) with the scan that verified the run,
        if any. A launch that ran nothing is settled at once (settle_unconfirmed), with the lock as checked and no
        lease. Otherwise its verification and the journal commit are under one lease on both installer locks, so no
        installer can change the VM in between, and the lock is the lease's fresh one, never the reapply's own before
        it ended; nothing is settled if the lease is not taken, and the unit is unloaded only after it ends. A lease
        that never arrives, though no installer was seen holding a lock, holds the pass as a running reapply does
        (reapplier.Hold, with the lease's reason), never as another installer's contention."""
        if repair.status is RepairStatus.UNCONFIRMED:
            self.settle_unconfirmed(run, repair)
            if checked is LockState.FREE:
                self.sweep_reapplies()
            return Settled(None, checked, False)
        with self.fleet.lease() as lease:
            if lease.lock is LockState.UNKNOWN:
                return Settled(None, lease.lock, False, lease.why or reapplier.LEASE_UNAVAILABLE)
            if lease.lock is not LockState.FREE:
                return Settled(None, lease.lock, False)
            scan = (self.fleet.scan() if repair.status is RepairStatus.BUSY else
                    self.verified(run.units, None, sample=repair.needs_stability_check)[0])
            self.accept_settlement(run, scan, scan, repair, status={UNCONFIRMED_COUNT: None})
        self.reapplies.release(reapplier.unit(run))
        if lease.released:
            self.sweep_reapplies()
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

    def wait_for_reapply(self, run, reason, checked):
        self.hold(run, reason)
        # A held lock may be the Engineer's own reapply's, never counted as another installer's.
        return PassResult(checked, uncounted(checked), reapply_run=run, reapply_error=reason)

    def sweep_reapplies(self):
        self.swept_at_startup = True
        code = self.reapplies.sweep()
        if code not in {0, BUSY}:
            fault = Fault("reapply staging sweep", f"exit {code}", "could not clean up reapply staging")
            self.alert(SWEEP_ERROR, True, fault, "not completed", {"exit": code})
        elif code == 0 and self.journal.status(SWEEP_ERROR):
            self.journal.set_status(SWEEP_ERROR, None)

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
        before anything else the journal left started (settle_outstanding)."""
        if checked is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            return self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"), checked,
                                     checked)
        awaiting = self.journal.awaiting()  # A repair settled this pass is rechecked on a later pass.
        match self.reapplies.poll():
            case reapplier.Hold(run, reason):
                return self.wait_for_reapply(run, reason, checked)
            case reapplier.Settle(run, repair):
                step = self.settle_reapply(run, repair, checked)
                if step.hold_reason is not None:
                    return self.wait_for_reapply(run, step.hold_reason, checked)
            case None:
                step = Settled(None, checked, False)
        scan, lock, freed, _ = step
        if lock is not LockState.FREE:
            return PassResult(checked, lock, scan, freed=freed)
        self.journal.recover_reports()
        started = self.journal.started_runs()
        if started or awaiting:
            scan = self.settle_outstanding(scan, started, awaiting)
        if scan is None:
            scan = self.accept_scan()
        if not self.swept_at_startup:
            self.sweep_reapplies()
        return self.plan_repairs(scan, checked=checked, lock=lock, freed=freed)

    def plan_repairs(self, scan, *, checked, lock, freed):
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once, triggered by any unit that needs it and is not backing off, for every unit
        # already at that action on its ladder. Re-scan after each action so one repair cannot cause redundant
        # restarts of other affected units, and attempt each later fault as the latest scan sees it.
        gated = self.pending_reapply_units()
        for action in FLEET_WIDE:
            waiting = gated | scan.verification_pending.keys()
            planned = [self.next_fault(fault) for fault in scan.faults.values()
                       if fault.action is not Action.WATCH and fault.key not in waiting]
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
            gated = self.pending_reapply_units()
        # A currently healthy unit can develop a fresh fault after another repair. Consider each target in this
        # scan's cohort once, when a current diagnosis exists, rather than freezing just the initial faults.
        remaining = set(scan.units) | scan.faults.keys()
        while current := next((fault for key, fault in scan.faults.items()
                              if key in remaining and fault.action is not Action.WATCH), None):
            remaining.remove(current.key)
            waiting = gated | scan.verification_pending.keys()
            if current.key in waiting:
                continue
            if (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, deferred = self.attempt(fault, scan)
                if deferred:
                    return PassResult(checked, LockState.HELD, scan, freed=freed)
                gated = self.pending_reapply_units()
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
        fleet's ends once its inputs, the unit list included, were read and all remaining units are restored; the
        installer locks' once a pass got through; any other when its target was restored or positively ended."""
        if target == FLEET:
            return scan.fleet_restored()
        if target in (INSTALLER, PASS_CHECK):
            return True
        return scan.terminal_reason(target) is not None or scan.restored(target)


def load_config(path):
    """The Engineer's settings. engineer.json's other keys, such as its model and deployment repository, are not
    the repair service's and are left to whatever reads them. Every component's ref is checked: engineer.json gives
    each as a full commit SHA or null."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    paths = reapply_paths(data)
    for name, component in paths.components.items():
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and re.fullmatch(r"[0-9a-f]{40}", ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        if name != "subspace" and component.get("checkout") is not None:
            absolute(component["checkout"], f"components.{name}.checkout")
    irc_settings = IrcSettings.from_mapping(data.get("irc"))
    fleet_slug(irc_settings.account, "irc.account")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    return EngineerConfig(paths.state, paths.config, interval, irc_settings, targets(supported),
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
