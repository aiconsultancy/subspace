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
                            PASS_CHECK, PROPERTIES, PROXY, PROXY_CHECK, REPORT_NEXT_STEP, REPORTED_CHECKS, SETUP_LOCK,
                            SUDO, SWEEP_CHECK, SWEEP_INCOMPLETE, SYSTEMCTL, SYSTEMCTL_VERBS, Action, CommandResult,
                            Evidence, Fault, LockState, Outcome, PassResult, Repair, RepairStatus, ScanResult,
                            Settlement, cooldown_row, exponential, ladder_rows, not_restored, observed_settlement,
                            reapply_paths, recheck_rows, refused_sign_in, runs, sample_stability, verification_record,
                            verification_scan)
from engineer_probes import (Probe, Probes, classify, completed_run, fleet_input, irc_reachable, is_timer_job,
                             officer_applies, queued_job, targets, timer_jobs)
import engineer_reapplier as reapplier
from engineer_report import fleet_line, report_line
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
# How long a repaired unit must keep its restart count and state-change time before it counts as restored, and how
# long it may take to open its sockets first.
SETTLE_SECONDS, STARTUP_GRACE = 10, 2
# The status slot of a sweep that did not finish (Engineer.sweep_reapplies), and its one episode: it is reported once
# and ends only when a sweep completes.
SWEEP_ERROR, SWEEP_UNFINISHED = "reapplySweepError", "until a sweep completes"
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

    def scan(self, stamp=None):
        """One pass's observations. stamp, the journal's clock if given, times the systemd sample as it is taken
        (ScanResult.sampled_at), before any endpoint probe can take time."""
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units, listed = probes.inventory(self.config.units)
        return self.probe_endpoints(probes, installed, self.observe_units(units, listed, stamp))

    def observe_units(self, units, listed, stamp):
        """The systemd sample, taken and timestamped before any endpoint is probed."""
        properties = self.show_all(units, PROPERTIES)
        # The sample's times, both taken with it: the journal's (sampled_at) and the monotonic one systemd's own
        # deadlines are judged against (now), before list-jobs can take time.
        sampled_at, now = (stamp() if stamp is not None else None), self.clock()
        job_types = self.job_types(properties)
        faults, health = {}, {}
        jobs, runs_read, assessments = set(), set(), {}
        installed_jobs = timer_jobs(units)
        for unit in units:
            props = properties.get(unit, {})
            job = is_timer_job(props, unit in installed_jobs)
            assessments[unit] = assessment = classify(unit, props, now, job, job_types.get(unit))
            if job:
                jobs.add(unit)
                if completed_run(props):
                    runs_read.add(runs(unit))
            if assessment.skipped:
                continue
            fault = assessment.fault
            # The raw sample: ScanResult.health gives a transitioning or unread unit none.
            health[unit] = (job or props.get("ActiveState") == "active") and (fault is None or fault.key != unit)
            if fault:
                faults[fault.key] = fault
        return ScanResult(dict(sorted(health.items())), {}, None, faults, jobs=frozenset(jobs), listed=listed,
                          runs_read=frozenset(runs_read), properties=properties, assessments=assessments,
                          sampled_at=sampled_at)

    def job_types(self, properties):
        """{unit: the type of the job systemd queued for it} for each of properties' units with a queued job
        (queued_job) that systemctl list-jobs names with the same ID. list-jobs is asked for, and matched on, each
        unit's canonical name (show's Id), as it names units, then mapped back to the inventory's name, an alias
        included. A unit it does not name is left out, its direction unknown."""
        queued = {unit: (job, props.get("Id") or unit) for unit, props in properties.items()
                  if (job := queued_job(props))}
        if not queued:
            return {}
        canonical = sorted({name for _, name in queued.values()})
        result = self.run(SYSTEMCTL, "list-jobs", "--no-legend", "--full", "--", *canonical, capture=True)
        if result.returncode != 0 or not isinstance(result.stdout, str):
            return {}
        listed = {}
        for line in result.stdout.splitlines():
            fields = line.split()
            if len(fields) >= 4:
                listed[fields[0]] = (fields[1], fields[2])  # JOB UNIT TYPE STATE
        return {unit: listed[job][1] for unit, (job, name) in queued.items() if listed.get(job, (None,))[0] == name}

    def probe_endpoints(self, probes, installed, scan):
        """Use the same unit endpoint table for observations and for the checks restoration requires."""
        unit_probes = {GATEWAY: (GATEWAY_CHECK, probes.gateway), PROXY: (PROXY_CHECK, lambda: probes.proxy(installed))}
        endpoints, endpoint_faults, unavailable = {}, {}, {}

        def record(probe):
            if probe.ok is not None:
                endpoints[probe.check] = probe.ok
            elif probe.why:
                unavailable[probe.check] = probe.why
            if probe.fault is not None:
                endpoint_faults[probe.fault.key] = probe.fault

        for unit, (check, probe) in unit_probes.items():
            if unit not in scan.units:
                continue
            if transition := scan.assessments[unit].transition:
                unavailable[check] = f"{unit} {transition.value}"
            else:
                record(probe())
        # Officers of an enrolled fleet request through the gateway, so their check is one the gateway is restored
        # only once it is made and passes, and so is it while fleet.json cannot be read, as it may be enrolled. An
        # agent listener is not the gateway's: its check is a reported check of its own (REPORTED_CHECKS).
        required = {unit: (check,) for unit, (check, _) in unit_probes.items()}
        if installed is None or installed.enrolment:
            required[GATEWAY] += (OFFICER_CHECK,)
        if installed and installed.api:
            api_ok, why = probes.http(installed.api + "/health")
            record(Probe(API_CHECK, api_ok, why=why))
            # An enrolled officer's request goes through the gateway, so it is checked only once the gateway is up.
            gateway_up = scan.units.get(GATEWAY, False) and endpoints.get(GATEWAY_CHECK) is True
            if api_ok and officer_applies(installed) and (installed.agent_url or gateway_up):
                record(probes.officer(installed))
        endpoints[IRC_CHECK] = self.irc_probe(self.config.irc)
        for check in REPORTED_CHECKS:
            if endpoints.get(check) is False:
                endpoint_faults[check] = Fault(check, "unreachable", "request did not succeed")
        faults = dict(scan.system_faults)
        if probes.invalid:
            faults[CONFIG] = Fault(CONFIG, "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return replace(scan, endpoints=endpoints, config_ok=not probes.invalid, system_faults=faults,
                       required=required, endpoint_faults=endpoint_faults, unavailable=unavailable)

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

    def verify(self, units, *, sample: bool, stamp=None):
        """Verify a repair against a systemd baseline and one scan after the settle interval. The final scan
        supplies both systemd and endpoint verdicts; no endpoint pass can predate the settle window. stamp times its
        systemd sample (scan)."""
        if not sample:
            return self.scan(stamp).after_repair(units, None, {})
        self.sleep(STARTUP_GRACE)
        baseline = self.show_all(units, PROPERTIES)
        if units:
            self.sleep(SETTLE_SECONDS)
        scan = self.scan(stamp)
        candidates, definitions = scan.stability_candidates(units)
        verified, failures = sample_stability(baseline, scan.properties, candidates, scan.assessments)
        return scan.after_repair(units, verified | definitions, failures)


# What settling the finished reapply left (Engineer.settle_reapply): the scan that verified it, if any, the lock the
# pass goes on with, whether its lease found both locks free, and why settlement is held, if applicable.
Settled = namedtuple("Settled", "scan lock freed hold_reason", defaults=(None,))
# What writing settlements leaves the pass: the outcome (one run's, else None), the escalations to report, and the
# confirmed failures their verification deadlines added (Settlement.deadline_faults).
Written = namedtuple("Written", "outcome escalations deadline_faults")


class Accepted:
    """What one accepting() transaction collected: the novel faults to report once it commits, the deadline failures
    of the verdicts written in it, and the pass's scan, which takes those failures only once it has committed."""

    def __init__(self, scan):
        self.scan, self.novel, self.deadline_faults = scan, [], {}

    def add(self, written):
        self.novel.extend(written.escalations)
        self.deadline_faults.update(written.deadline_faults)


def uncounted(lock):
    """lock as a pass counts it when it may be the Engineer's own reapply's: never as another installer's."""
    return lock if lock is LockState.FREE else LockState.UNKNOWN


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config, self.connect = fleet, config, connect
        self.journal = Journal(db, clock)  # The one clock: journal.now().
        self.reapplies = reapplier.Reapplier(fleet, self.journal, config.state_dir)
        # Whether reapply staging needs a sweep: at startup, and after each settled reapply, until one completes.
        self.sweep_due = True

    def verdict(self, run, scan, since, repair=None, expired=False):
        """(outcome, {unit: Outcome}, what was seen after, verification) for run, from the pass after it alone, whose
        verification began at since and has expired or not (verification_scan): verification_record with every
        participant pending. A unit the live inventory no longer lists, or systemd shows intentionally stopped, is
        REMOVED: neither restored nor failed."""
        evidence = Evidence.DEFERRED if repair is not None and repair.status is RepairStatus.BUSY else Evidence.FULL
        ran = evidence is not Evidence.DEFERRED and (repair is None or repair.needs_stability_check)
        waiting = {unit: scan.verification_pending.get(unit, "unit health unavailable after the repair")
                   for unit in run.units}
        outcome, results, reasons, after, pending = verification_record(run, scan, waiting, evidence=evidence,
                                                                        expired=expired, repair_ran=ran)
        applied = None if repair is None or evidence is Evidence.DEFERRED else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied,
                        "units": {unit: result.value for unit, result in results.items()}, "unitReasons": reasons}
        if not ran:
            verification["repairRan"] = False  # So a recheck says what was seen after by the same rule.
        if pending:
            verification["verificationPending"] = pending
            verification["verifyingSince"] = since
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, outcome, after, scan, error, results):
        """The report line of run, settled or rechecked, with error, its repair's, if any."""
        unverified = [check for key in run.units if results.get(key) is not Outcome.REMOVED
                      for check in scan.failing_dependents(key) if check not in scan.endpoints]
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
            settlement = observed_settlement(run, after, verification, report)
            self.journal.write_settlement(run.id, settlement, status={slot: episode})

    def settlement(self, run, scan, repair=None, recovered=False):
        """The Settlement of run from the pass after it."""
        fault, action = run.fault, run.fault.action
        now = self.journal.now()
        since, expired, deadline = scan.verifying_since if scan.verifying_since is not None else now, False, {}
        if repair is None or repair.status is not RepairStatus.BUSY:
            scan, expired, deadline = self.judged(scan, since, run.units)
        outcome, results, after, verification = self.verdict(run, scan, since, repair, expired)
        attempts = {target: self.journal.attempts(target, action.value) for target in {fault.key, *run.units}}
        climbs, clears = ladder_rows(run, outcome, results, attempts, now, recovered)
        report = (None if outcome is Outcome.DEFERRED else
                  self.report(run, outcome, after, scan, repair and repair.reason, results))
        return Settlement(outcome, verification, report, climbs, clears, results, deadline)

    def write_result(self, run, scan, repair=None, recovered=False, status=None):
        """Write the verdict and any unresolved reapply escalations in the caller's transaction (Written)."""
        settlement = self.settlement(run, scan, repair, recovered)
        self.journal.write_settlement(run.id, settlement, status)
        return Written(settlement.outcome, self.escalate(run, settlement.results, settlement.verification),
                       settlement.deadline_faults or {})

    def escalate(self, run, results, verification):
        """Record each unresolved reapply participant among results once, in the caller's transaction, from the
        evidence that resolved it (verification, the run's as just written): its outcome, reason and check, never a
        fresh assessment of a scan."""
        if run.fault.action is not Action.REAPPLY:
            return []
        escalations = []
        reasons, checks, resolved = verification["unitReasons"], verification["checks"], verification.get("resolved", {})
        for unit, result in results.items():
            if result is Outcome.UNRESOLVED and not self.recorded(unit, Action.ESCALATE):
                fault = Fault(unit, reasons[unit], not_restored(Action.REAPPLY), Action.ESCALATE)
                evidence = resolved.get(unit, {"outcome": result.value, "check": checks.get(unit)})
                self.write_escalation(run, fault, {**evidence, "reason": reasons[unit]})
                escalations.append(fault)
        return escalations

    def write_escalation(self, run, fault, evidence):
        """Insert and settle the escalation of fault, observed from run's evidence, in the caller's transaction."""
        escalated = self.journal.insert_run(fault, [fault.key])
        verification = {"escalates": run.id, "evidence": evidence}
        report = report_line(escalated.id, fault, Outcome.OBSERVED, fault.observed, None, self.config.irc.channel,
                             REPORT_NEXT_STEP[Outcome.OBSERVED])
        settlement = observed_settlement(escalated, fault.observed, verification, report,
                                         climbs=self.observed_climbs(escalated))
        self.journal.write_settlement(escalated.id, settlement)

    def observed_climbs(self, run):
        """The ladder row an observation of run's target writes: one more try, backing off by exponential()."""
        key, action = run.fault.key, run.fault.action
        results = dict.fromkeys(run.units, Outcome.OBSERVED)
        return ladder_rows(run, Outcome.OBSERVED, results, {key: self.journal.attempts(key, action.value)},
                           self.journal.now())[0]

    def accept_settlement(self, run, verified, scan, repair=None, status=None):
        """(outcome, the pass's scan as it goes on) after accepting scan, the pass's, and settling run from its own
        verification, in one transaction."""
        with self.accepting(scan, evidence=verified) as accepted:
            result = self.write_result(run, verified, repair, status=status)
            accepted.add(result)
        return result.outcome, accepted.scan

    def write_observed(self, fault, scan):
        """Insert and settle an observation in the caller's transaction."""
        run = self.journal.insert_run(fault, [fault.key])
        report = self.report(run, Outcome.OBSERVED, fault.observed, scan, None, {fault.key: Outcome.OBSERVED})
        settlement = observed_settlement(run, fault.observed, {"checks": scan.checks()}, report,
                                         climbs=self.observed_climbs(run))
        self.journal.write_settlement(run.id, settlement)

    def record_observed(self, fault, scan):
        with self.journal.transaction():
            self.write_observed(fault, scan)
        self.novel_fault(fault)

    def settle_unconfirmed(self, run, repair):
        """Settle a reapply launch that left no receipt, so ran nothing: no attempt is used, but the fleet waits a
        minute, and it is reported once it has happened UNCONFIRMED_LIMIT times in a row."""
        count, action = (self.journal.status(UNCONFIRMED_COUNT) or 0) + 1, run.fault.action
        report = None
        if count == UNCONFIRMED_LIMIT:
            alert = Fault(FLEET, f"{count} reapply launches unconfirmed", repair.reason, action)
            report = report_line(run.id, alert, Outcome.DEFERRED, "not started", None, self.config.irc.channel,
                                 "check the reapply launch")
        verification = {"launch": "unconfirmed", "inARow": count, "repairError": repair.reason}
        cooldown = cooldown_row(run, self.journal.attempts(FLEET, action.value), self.journal.now())
        settlement = observed_settlement(run, "not started", verification, report, climbs=[cooldown],
                                         outcome=Outcome.DEFERRED)
        self.journal.settle(run.id, settlement, status={UNCONFIRMED_COUNT: count})

    def verified(self, units, *, sample=True):
        """A new verification of units: the verify scan, whose pending evidence is its own run's alone. The pass goes
        on with its carrying() view."""
        since = self.journal.now()
        return replace(self.fleet.verify(units, sample=sample, stamp=self.journal.now), verifying_since=since)

    @staticmethod
    def judged(scan, since, participants):
        """(verification_scan's scan, whether expired, the failures its deadline added) for a verdict: the added ones
        go with the Settlement, never into status before it commits (accepting)."""
        judged, expired = verification_scan(scan, since, participants)
        return judged, expired, {unit: fault for unit, fault in judged.stability_failures.items()
                                 if unit not in scan.stability_failures}

    def settle_outstanding(self, scan, started, awaiting):
        """Sample interrupted and pending repairs once, then settle all their evidence together without replay."""
        units = ({unit for run in started for unit in run.units}
                 | {unit for _, verification in awaiting for unit in verification["verificationPending"]})
        verified = self.verified(sorted(units))
        with self.accepting(verified.carrying(scan), evidence=verified,
                            sampled={run.id for run, _ in awaiting}) as accepted:
            for run in started:
                accepted.add(self.write_result(run, verified, recovered=True))
        return accepted.scan

    def write_rechecks(self, scan, sampled=()):
        """Resolve all positive stops/removals; only reapplies use incidental failure evidence. Written, with no one
        outcome."""
        novel, deadline = [], {}
        for run, verification in self.journal.awaiting():
            if recheck := self.recheck(run, verification, scan, sampled=run.id in sampled):
                settlement, resolved = recheck
                self.journal.write_update(run.id, settlement)
                novel.extend(self.escalate(run, resolved, settlement.verification))
                deadline.update(settlement.deadline_faults or {})
        return Written(None, novel, deadline)

    def pending(self):
        """{unit: why} for the journal's participants still awaiting verification, of any run: the one source of
        pending status, and the planner's one authority (pending_units)."""
        return {unit: why for _, evidence in self.journal.awaiting()
                for unit, why in evidence["verificationPending"].items()}

    def pending_units(self):
        """The journal's pending participants (pending): any blocks fleet-wide work, which can restart every unit; each
        blocks local work on its own unit only."""
        return set(self.pending())

    def status_view(self, scan):
        """The pass's scan as status shows it: as it went on, with what its committed verdicts added (accepting), and
        the journal's pending participants (pending), metadata that never hides a confirmed failure."""
        return replace(scan, verification_pending=self.pending())

    def recheck(self, run, verification, scan, *, sampled=True):
        """(the Settlement that updates run, {unit: Outcome} resolved now) once scan resolves any participant its
        verification still awaits, else None. The outcome and what was seen after come from every participant's
        result again (aggregate); the verification keeps its first checks and records the evidence that resolved each
        participant; a still-queued report is replaced. Only pending ladder rows still owned by this run take the
        new outcome."""
        waiting = dict(verification["verificationPending"])
        now = self.journal.now()
        since, expired, deadline = verification.get("verifyingSince", now), False, {}
        if sampled:
            scan, expired, deadline = self.judged(scan, since, waiting)
        evidence = (Evidence.FULL if sampled else
                    Evidence.FAILURES if run.fault.action is Action.REAPPLY else Evidence.TERMINAL)
        earlier = {unit: Outcome(value) for unit, value in verification["units"].items()}
        outcome, results, reasons, after, pending = verification_record(
            run, scan, waiting, earlier, verification.get("unitReasons", {}), evidence=evidence, expired=expired,
            repair_ran=verification.get("repairRan", True))
        resolved = {unit: results[unit] for unit in waiting if unit not in pending}
        if not resolved:
            return None
        action, checks = run.fault.action, scan.checks()
        evidence = {unit: {"outcome": result.value, "at": now, "check": checks.get(unit)}
                    for unit, result in resolved.items()}
        updated = {key: value for key, value in verification.items()
                   if key not in {"verificationPending", "verifyingSince"}}
        updated.update(after=after, units={unit: result.value for unit, result in results.items()}, unitReasons=reasons,
                       resolved={**verification.get("resolved", {}), **evidence})
        if pending:
            updated["verificationPending"] = pending
            updated["verifyingSince"] = since
        owners = {*resolved, FLEET} if run.fleet_wide else resolved
        rows = {target: self.journal.ladder(target, action) for target in owners}
        climbs, clears = recheck_rows(run, resolved, outcome, rows)
        report = self.report(run, outcome, after, scan, verification.get("repairError"), results)
        return Settlement(outcome, updated, report, climbs, clears, results, deadline), resolved

    def accept_scan(self):
        with self.accepting(self.fleet.scan()) as accepted:
            pass
        return accepted.scan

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
        """Commit a scan's removals, settlements and timer episodes together (Accepted). Only once they have committed
        does the pass's scan (accepted.scan) take the deadline failures of the verdicts written, by carrying's one
        carry-forward rule, so a later verified restoration clears them; a failed write shows none."""
        accepted = Accepted(scan)
        with self.journal.transaction():
            accepted.add(self.write_rechecks(scan if evidence is None else evidence, sampled))
            self.journal.write_drop([(target, action) for target, action, _ in self.journal.retry_rows()
                                     if action is not Action.WATCH and scan.terminal_reason(target) is not None])
            yield accepted
            accepted.novel[:0] = self.observe_timers(scan)
        if accepted.deadline_faults:
            accepted.scan = scan.carrying(replace(scan, stability_failures=accepted.deadline_faults))
        for fault in accepted.novel:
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
        verified = self.verified(units, sample=repair.needs_stability_check)
        outcome, scan = self.accept_settlement(run, verified, verified.carrying(scan), repair)
        return scan, outcome is Outcome.DEFERRED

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
            self.sweep_due = True
            return Settled(None, checked, False)
        with self.fleet.lease() as lease:
            if lease.lock is LockState.UNKNOWN:
                return Settled(None, lease.lock, False, lease.why or reapplier.LEASE_UNAVAILABLE)
            if lease.lock is not LockState.FREE:
                return Settled(None, lease.lock, False)
            verified = (self.fleet.scan() if repair.status is RepairStatus.BUSY else
                        self.verified(run.units, sample=repair.needs_stability_check))
            _, scan = self.accept_settlement(run, verified, verified.carrying(), repair,
                                             status={UNCONFIRMED_COUNT: None})
        self.sweep_due = True  # The free pass sweeps (run_pass).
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
        """The one owner of reapply cleanup, on a free pass once it is due (sweep_due), at most once a pass. Only a
        complete sweep clears it, never an earlier one; BUSY is retried silently on a later free pass, and any other
        end, an incomplete one included, is reported once and retried the same way."""
        code = self.reapplies.sweep()
        if code == 0:
            self.sweep_due = False
            if self.journal.status(SWEEP_ERROR):
                self.journal.set_status(SWEEP_ERROR, None)
        elif code != BUSY:
            observed = "incomplete: unit states unconfirmed" if code == SWEEP_INCOMPLETE else f"exit {code}"
            fault = Fault(SWEEP_CHECK, observed, "could not finish reapply cleanup")
            self.alert(SWEEP_ERROR, SWEEP_UNFINISHED, fault, "not completed", {"exit": code})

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
        if result.scan is not None:
            result = replace(result, scan=self.status_view(result.scan))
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
        if self.sweep_due:
            self.sweep_reapplies()
        return self.plan_repairs(scan, checked=checked, lock=lock, freed=freed)

    def plan_repairs(self, scan, *, checked, lock, freed):
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once, triggered by any unit that needs it and is not backing off, for every unit
        # already at that action on its ladder. Re-scan after each action so one repair cannot cause redundant
        # restarts of other affected units, and attempt each later fault as the latest scan sees it.
        gated = self.pending_units()
        for action in FLEET_WIDE:
            if gated:
                break  # Unit-local repairs of other units stay eligible below.
            planned = [self.next_fault(fault) for fault in scan.faults.values() if fault.action is not Action.WATCH]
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
            gated = self.pending_units()
        # A currently healthy unit can develop a fresh fault after another repair. Consider each target in this
        # scan's cohort once, when a current diagnosis exists, rather than freezing just the initial faults.
        remaining = set(scan.units) | scan.faults.keys()
        while current := next((fault for key, fault in scan.faults.items()
                              if key in remaining and fault.action is not Action.WATCH), None):
            remaining.remove(current.key)
            if current.key in gated:
                continue
            if (fault := self.next_fault(current)).action not in FLEET_WIDE:
                scan, deferred = self.attempt(fault, scan)
                if deferred:
                    return PassResult(checked, LockState.HELD, scan, freed=freed)
                gated = self.pending_units()
        self.expire(scan)
        return PassResult(checked, lock, scan, freed=freed)

    def expire(self, scan):
        """End restored ladders after backoff, except those the journal still needs for verification."""
        now = self.journal.now()
        pending = self.pending_units()
        if pending:
            pending.add(FLEET)
        self.journal.drop([(target, action) for target, action, after in self.journal.retry_rows()
                           if action is not Action.WATCH and target not in pending and after <= now
                           and self.ended(target, scan)])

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
