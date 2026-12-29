#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from collections import namedtuple
from contextlib import closing, contextmanager
import engineer_requests as intake
from dataclasses import dataclass, replace
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import traceback

import re
import engineer_jobs as jobs
from engineer_launcher import check_model_settings
import engineer_config
import engineer_deploy_status as deploy_status
import engineer_status_export as status_export
import engineer_survey as survey
import engineer_update_entry as updates
from engineer_journal import (HELD_ALERTED, HELD_SINCE, LAST_PASS, REAPPLY_ALERTED, REJECTED, UNCONFIRMED_COUNT,
                              Journal)
from engineer_model import (API_CHECK, BUSY, BUSY_REASON, COMMAND_TIMEOUT, CONFIG, ENGINEER_CONFIG, FLEET, GATEWAY,
                            GATEWAY_CHECK, INSTALL_LOCK, INSTALLER, INSTALLER_CHECK, IRC_CHECK, LADDER, OBSERVED, OFFICER_CHECK,
                            PASS_CHECK, PROPERTIES, PROXY, PROXY_CHECK, REPORT_NEXT_STEP, REPORTED_CHECKS, SETUP_LOCK,
                            SUDO, SWEEP_CHECK, SWEEP_INCOMPLETE, SYSTEMCTL, SYSTEMCTL_VERBS, Action, BootTime, CommandResult,
                            Evidence, Fault, LockState, Outcome, PassResult, Repair, RepairStatus, ScanResult,
                            Settlement, cooldown_row, exponential, ladder_rows, not_restored, observed_settlement,
                            reapply_paths, recheck_changes, refused_sign_in, runs, sample_stability,
                            verification_record, verification_scan)
from engineer_probes import (Probe, Probes, classify, completed_run, fleet_input, irc_reachable, is_timer_job,
                             officer_applies, targets, timer_jobs)
import engineer_reapplier as reapplier
from engineer_report import fleet_line, report_line
from fleet_validate import IRC_ACCOUNT, UNIT, Invalid, checked_name, require
from irc_client import IrcError, IrcRejected, IrcSettings, connection
from systemd_show import queued_job, show_blocks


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

def boot_time():
    """The elapsed clock, including suspend, and the boot that clock belongs to."""
    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    return BootTime(boot_id, time.clock_gettime(time.CLOCK_BOOTTIME))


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
    pins: dict[str, str | None] | None = None
    status_group: int | None = None
    status_fleet: str | None = None

    @property
    def database(self):
        return self.state_dir / "engineer.sqlite3"

    @property
    def check_lock(self):
        return self.state_dir / "check.lock"


class Fleet:
    """The Engineer's view of the VM: systemd, installed inputs and endpoints in, repairs out."""

    def __init__(self, config, run=command, irc_probe=irc_reachable, clock=time.monotonic, sleep=time.sleep,
                 spawn=subprocess.Popen, *, boot_clock=boot_time):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe
        self.clock = clock
        self.boot_clock = boot_clock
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

    def recent_error_ids(self, unit):
        """Message IDs of unit's recent errors: identifiers only. The output has no free text, only these and
        journalctl's fixed cursor, timestamp and boot ID fields."""
        if not unit or not UNIT.fullmatch(unit):
            return []
        result = self.root("/usr/bin/journalctl", "--namespace=subspace-fleet", "-u", unit, "-n", "8",
                           "--since=-15min", "-p", "err", "--output=json", "--output-fields=MESSAGE_ID", capture=True)
        return re.findall(r'"MESSAGE_ID"\s*:\s*"([a-f0-9]{32})"', result.stdout or "") if result.returncode == 0 else []

    def scan(self):
        """One pass's observations, timestamped before systemd or endpoint I/O can delay the sample."""
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units, listed = probes.inventory(self.config.units)
        return self.probe_endpoints(probes, installed, self.observe_units(units, listed))

    def observe_units(self, units, listed):
        """Timestamp the earliest possible systemd observation, before requesting the batch."""
        sampled_at, now = self.boot_clock(), self.clock()
        properties = self.show_all(units, PROPERTIES)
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
        return {unit: entry[1] for unit, (job, name) in queued.items()
                if (entry := listed.get(job)) is not None and entry[0] == name}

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
            api_ok, why = probes.http(installed.api + "/health", privileged=True)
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
        verified, failures = sample_stability(baseline, scan.properties, candidates, scan.assessments)
        return scan.after_repair(units, verified | definitions, failures)


# What settling the finished reapply left (Engineer.settle_reapply), unless a reapplier.Hold holds the pass instead:
# the scan that verified it, if any, the lock the pass goes on with, and whether its lease found both locks free.
Settled = namedtuple("Settled", "scan lock freed")


def uncounted(lock):
    """lock as a pass counts it when it may be the Engineer's own reapply's: never as another installer's."""
    return lock if lock is LockState.FREE else LockState.UNKNOWN


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record, the Fleet does the work and the Reapplier says when its reapply is
    to be settled. Every run is for a list of units: a fleet-wide run for several, any other for its own target."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config, self.connect = fleet, config, connect
        self.journal = Journal(db, clock)
        self.skipped = []
        self.reapplies = reapplier.Reapplier(fleet, self.journal, config.state_dir)
        # Whether reapply staging needs a sweep: at startup, and after each settled reapply, until one completes.
        self.sweep_due = True

    def verdict(self, run, scan, since, started, repair=None, expired=False):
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
            verification["verificationClock"] = {"bootId": started.boot_id, "boottime": started.seconds}
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, results, after, verification

    def report(self, run, outcome, after, scan, error, results, *, fault=None, next_step=None):
        """The report line of run, settled, rechecked or observed (as fault, run's own by default), with error, its
        repair's, if any."""
        unverified = [] if scan is None else [check for key in run.units if results.get(key) is not Outcome.REMOVED
                                              for check in scan.failing_dependents(key) if check not in scan.endpoints]
        channel, next_step = self.config.irc.channel, next_step or REPORT_NEXT_STEP[outcome]
        if run.fleet_wide and fault is None:
            return fleet_line(run.id, run.fault, outcome, results, scan, channel, next_step, error, unverified)
        return report_line(run.id, fault or run.fault, outcome, after, scan, channel, next_step, error, unverified)

    def write_observation(self, run, fault, after, verification, *, scan=None, outcome=Outcome.OBSERVED, climbs=(),
                          status=None, report=True, next_step=None):
        """Settle run, an observation of fault (or an unconfirmed launch, DEFERRED), in the caller's transaction: its
        report, unless report is False, with what was seen after and the pass's scan if it has one, its ladder rows
        (climbs) and status values. The one writer of every observation."""
        results = dict.fromkeys(run.units, outcome)
        line = (self.report(run, outcome, after, scan, None, results, fault=fault, next_step=next_step)
                if report else None)
        self.journal.write_settlement(run.id, observed_settlement(run, after, verification, line, climbs=climbs,
                                                                  outcome=outcome), status)

    def alert(self, slot, episode, fault, after, verification):
        """Report fault once for episode, kept in status slot, as an observed run with no pass to show: the check, the
        run, its report and the mark are one transaction."""
        with self.journal.transaction():
            if self.journal.status(slot) == episode:
                return
            self.write_observation(self.journal.insert_run(fault, []), fault, after, verification,
                                   status={slot: episode})

    def settlement(self, run, scan, repair=None, recovered=False):
        """The Settlement of run from the pass after it."""
        fault, action = run.fault, run.fault.action
        now = self.journal.now()
        since = scan.verifying_since if scan.verifying_since is not None else now
        started = scan.verification_start or scan.sampled_at
        expired, deadline = False, {}
        if repair is None or repair.status is not RepairStatus.BUSY:
            scan, expired, deadline = self.judged(scan, started, run.units)
        outcome, results, after, verification = self.verdict(run, scan, since, started, repair, expired)
        attempts = {target: self.journal.attempts(target, action.value) for target in {fault.key, *run.units}}
        climbs, clears = ladder_rows(run, outcome, results, attempts, now, recovered)
        report = (None if outcome is Outcome.DEFERRED else
                  self.report(run, outcome, after, scan, repair and repair.reason, results))
        return Settlement(outcome, verification, report, climbs, clears, results, deadline)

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
        self.journal.queue_escalation(fault)
        self.write_observation(escalated, fault, fault.observed, {"escalates": run.id, "evidence": evidence},
                               climbs=self.observed_climbs(escalated))

    def observed_climbs(self, run):
        """The ladder row an observation of run's target writes: one more try, backing off by exponential()."""
        key, action = run.fault.key, run.fault.action
        results = dict.fromkeys(run.units, Outcome.OBSERVED)
        return ladder_rows(run, Outcome.OBSERVED, results, {key: self.journal.attempts(key, action.value)},
                           self.journal.now())[0]

    def write_observed(self, fault, scan):
        """Insert and settle an observation in the caller's transaction."""
        run = self.journal.insert_run(fault, [fault.key])
        if fault.action is Action.ESCALATE:
            self.journal.queue_escalation(fault)
        self.write_observation(run, fault, fault.observed, {"checks": scan.checks()}, scan=scan,
                               climbs=self.observed_climbs(run))

    def record_observed(self, fault, scan):
        with self.journal.transaction():
            self.write_observed(fault, scan)
        self.novel_fault(fault)

    def settle_unconfirmed(self, run, repair):
        """Settle a reapply launch that left no receipt, so ran nothing: no attempt is used, but the fleet waits a
        minute, and it is reported once it has happened UNCONFIRMED_LIMIT times in a row. Staging is swept after it,
        as after any settled reapply (sweep_due)."""
        count, action = (self.journal.status(UNCONFIRMED_COUNT) or 0) + 1, run.fault.action
        alert = Fault(FLEET, f"{count} reapply launches unconfirmed", repair.reason, action)
        verification = {"launch": "unconfirmed", "inARow": count, "repairError": repair.reason}
        with self.journal.transaction():
            cooldown = cooldown_row(run, self.journal.attempts(FLEET, action.value), self.journal.now())
            self.write_observation(run, alert, "not started", verification, outcome=Outcome.DEFERRED, climbs=[cooldown],
                                   status={UNCONFIRMED_COUNT: count}, report=count == UNCONFIRMED_LIMIT,
                                   next_step="check the reapply launch")
        self.sweep_due = True

    def verified(self, units, *, sample=True):
        """A new verification of units: the verify scan, whose pending evidence is its own run's alone. The pass goes
        on with its carrying() view."""
        since = self.journal.now()
        started = self.fleet.boot_clock()
        return replace(self.fleet.verify(units, sample=sample),
                       verifying_since=since, verification_start=started)

    @staticmethod
    def judged(scan, since, participants):
        """(verification_scan's scan, whether expired, the failures its deadline added) for a verdict: the added ones
        go with the Settlement, never into status before it commits (accept)."""
        with_deadline, expired = verification_scan(scan, since, participants)
        return with_deadline, expired, {unit: fault for unit, fault in with_deadline.stability_failures.items()
                                        if unit not in scan.stability_failures}

    def settle_outstanding(self, scan, started, awaiting):
        """Sample interrupted and pending repairs once, then settle all their evidence together without replay."""
        units = ({unit for run in started for unit in run.units}
                 | {unit for _, verification in awaiting for unit in verification["verificationPending"]})
        verified = self.verified(sorted(units))
        _, accepted = self.accept(verified.carrying(scan), evidence=verified,
                                  settle=((run, {"recovered": True}) for run in started),
                                  sampled={run.id for run, _ in awaiting})
        return accepted

    def pending(self):
        """{unit: why} for the journal's participants still awaiting verification, of any run: the one source of
        pending status. Any key blocks fleet-wide work; each key blocks local work only on its own unit."""
        return {unit: why for _, evidence in self.journal.awaiting()
                for unit, why in evidence["verificationPending"].items()}

    def recheck(self, run, verification, scan, *, sampled=True):
        """(the Settlement that updates run, {unit: Outcome} resolved now) when a participant settles or its
        pending reason changes. The outcome and what was seen after come from every participant's
        result again (aggregate); the verification keeps its first checks and records the evidence that resolved each
        participant; a still-queued report is replaced. Only pending ladder rows still owned by this run take the
        new outcome: the journal's guarded update decides that (write_update), from the intended changes."""
        waiting = dict(verification["verificationPending"])
        now = self.journal.now()
        clock = verification.get("verificationClock", {})
        interrupted = sampled and scan.sampled_at.boot_id != clock.get("bootId")
        expired, deadline = interrupted, {}
        if sampled and not interrupted:
            started = BootTime(clock.get("bootId"), clock.get("boottime"))
            scan, expired, deadline = self.judged(scan, started, waiting)
        basis = (Evidence.INTERRUPTED if interrupted else Evidence.FULL if sampled else
                 Evidence.FAILURES if run.fault.action is Action.REAPPLY else Evidence.TERMINAL)
        earlier = {unit: Outcome(value) for unit, value in verification["units"].items()}
        outcome, results, reasons, after, pending = verification_record(
            run, scan, waiting, earlier, verification.get("unitReasons", {}), evidence=basis, expired=expired,
            repair_ran=verification.get("repairRan", True))
        resolved = {unit: results[unit] for unit in waiting if unit not in pending}
        if not resolved and pending == waiting:
            return None
        checks = scan.checks()
        updated = {**verification, "after": after, "units": {unit: result.value for unit, result in results.items()},
                   "unitReasons": reasons}
        if pending:
            updated["verificationPending"] = pending
        else:
            for key in ("verificationPending", "verifyingSince", "verificationClock"):
                updated.pop(key, None)
        changes, clears = (), ()
        if resolved:
            resolved_evidence = {unit: {"outcome": result.value, "at": now, "check": checks.get(unit)}
                                 for unit, result in resolved.items()}
            updated["resolved"] = {**verification.get("resolved", {}), **resolved_evidence}
            changes, clears = recheck_changes(run, resolved, outcome)
        report = self.report(run, outcome, after, scan, verification.get("repairError"), results)
        return Settlement(outcome, updated, report, (), clears, results, deadline, changes), resolved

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

    def accept(self, scan, *, evidence=None, settle=(), sampled=()):
        """Commit rechecks, removals, settlements (run, options) and timer episodes together. Return the new runs'
        outcomes by ID and the scan with committed deadline failures; report novel faults only after commit."""
        evidence = scan if evidence is None else evidence
        outcomes, deadline_faults, novel = {}, {}, []
        with self.journal.transaction():
            for run, verification in self.journal.awaiting():
                if recheck := self.recheck(run, verification, evidence, sampled=run.id in sampled):
                    settlement, resolved = recheck
                    self.journal.write_update(run.id, settlement)
                    deadline_faults.update(settlement.deadline_faults)
                    novel.extend(self.escalate(run, resolved, settlement.verification))
            self.journal.write_drop([(target, action) for target, action, _ in self.journal.retry_rows()
                                     if action is not Action.WATCH and scan.terminal_reason(target) is not None])
            for run, options in settle:
                settlement = self.settlement(run, evidence, repair=options.get("repair"),
                                             recovered=options.get("recovered", False))
                self.journal.write_settlement(run.id, settlement, options.get("status"))
                outcomes[run.id] = settlement.outcome
                deadline_faults.update(settlement.deadline_faults)
                novel.extend(self.escalate(run, settlement.results, settlement.verification))
            novel[:0] = self.observe_timers(scan)
        scan = scan.carried(deadline_faults)
        for fault in novel:
            self.novel_fault(fault)
        return outcomes, scan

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
        if jobs.conflicts(self.journal, self.fleet):
            self.journal.withdraw(run)
            self.skipped.extend(units)
            return scan, False
        repair = self.fleet.repair(fault)
        if repair.status is RepairStatus.BUSY:
            # Nothing changed and this scan was already accepted. Record the deferral, not its evidence twice.
            self.journal.settle(run.id, self.settlement(run, scan, repair))
            return scan, True
        # The run settles from its own verification; the pass goes on with earlier stability failures carried.
        verified = self.verified(units, sample=repair.needs_stability_check)
        outcomes, scan = self.accept(verified.carrying(scan), evidence=verified, settle=((run, {"repair": repair}),))
        return scan, outcomes[run.id] is Outcome.DEFERRED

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

    def settle_reapply(self, run):
        """Settle run, which the poll chose to try, as a Settled step (the pass goes on, lock FREE, with the scan that
        verified it, if any), or a reapplier.Hold. Only the resolution under one lease on both installer locks
        commits, so no installer can change the VM in between: the unit and receipt as they are then, a receipt or
        unit that appeared since the poll included, and the lock is the lease's fresh one, never the reapply's own
        before it ended. Nothing is settled if the lease is not taken, and the unit is unloaded only after it ends. A
        lease that never arrives, though no installer was seen holding a lock, holds the pass as a running reapply
        does (with the lease's reason), never as another installer's contention."""
        with self.fleet.lease() as lease:
            if lease.lock is LockState.UNKNOWN:
                return self.reapplies.held(run, lease.why or reapplier.LEASE_UNAVAILABLE)
            if lease.lock is not LockState.FREE:
                return Settled(None, lease.lock, False)
            match self.reapplies.resolve(run):
                case reapplier.Hold() as hold:
                    return hold._replace(freed=True)
                case reapplier.Settle(_, repair) if repair.status is RepairStatus.UNCONFIRMED:
                    self.settle_unconfirmed(run, repair)
                    scan = None
                case reapplier.Settle(_, repair):
                    verified = (self.fleet.scan() if repair.status is RepairStatus.BUSY else
                                self.verified(run.units, sample=repair.needs_stability_check))
                    _, scan = self.accept(verified.carrying(), evidence=verified,
                                          settle=((run, {"repair": repair, "status": {UNCONFIRMED_COUNT: None}}),))
        self.sweep_due = True  # The free pass sweeps (run_pass).
        # A lease child left running may still hold the locks: the pass cannot tell, so it repairs nothing more.
        return Settled(scan, lease.lock if lease.released else LockState.UNKNOWN, True)

    def hold(self, held):
        """Report the reapply holding the pass (a reapplier.Hold) once, if it is still running HELD_LIMIT after it
        began: on the boot clock it launched from (Hold.elapsed), else on wall time."""
        run, reason = held.run, held.reason
        elapsed = held.elapsed if held.elapsed is not None else self.journal.now() - run.started
        if elapsed >= HELD_LIMIT:
            state = "pending" if reason else "running"
            alert = Fault(FLEET, f"reapply #{run.id} {state} for {int(elapsed) // 60} min",
                          reason or "the installer reapply has not finished")
            self.alert(REAPPLY_ALERTED, run.id, alert, "not finished", {"reapplyRun": run.id})

    def wait_for_reapply(self, held, checked):
        self.hold(held)
        # A held lock may be the Engineer's own reapply's, never counted as another installer's; a lease that found
        # both locks free still ends a held episode (freed).
        return PassResult(checked, uncounted(checked), reapply_run=held.run, reapply_error=held.reason,
                          freed=held.freed)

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
        """The pass that records fault without changing anything, and reads nothing to do it: it is reported once."""
        scan, _ = self.attempt(fault, ScanResult.observation(fault))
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
        self.skipped.clear()
        previous = self.journal.status(HELD_SINCE)
        checked = self.fleet.installer_lock()
        try:
            result = self.run_pass(checked)
        except Exception:
            traceback.print_exc()
            result = self.observe_only(Fault(PASS_CHECK, "check failed", "unexpected error during the repair pass"),
                                       checked, uncounted(checked))
        self.record(result, previous)
        status_export.after_pass(self.config)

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
        pending = self.pending()
        now, status = self.journal.now(), result.to_status(pending=pending)
        if result.scan is not None:
            jobs.retire(self.journal, result.scan)
        if self.skipped:
            status["skippedRepairs"] = self.skipped
        since = self.held_since(result, previous, now)
        self.expire_refused()
        if since is not None:
            status["heldSince"] = since
            if result.lock is LockState.HELD and now - since >= HELD_LIMIT:
                self.alert(HELD_ALERTED, since, Fault(INSTALLER, f"held for {(now - since) // 60} min",
                                                      "an installer or maintenance has held its lock across passes"),
                           "held", {"heldSince": since})
        self.journal.set_statuses({HELD_SINCE: since, LAST_PASS: {"at": now, "lastRunID": self.journal.last_run_id(), **status}})
        if result.scan is None or result.scan.endpoints.get(IRC_CHECK) is not False:
            self.flush()

    def run_pass(self, checked):
        """One pass after the installer lock check saw checked, as a PassResult. The pending reapply settles first,
        before anything else the journal left started (settle_outstanding)."""
        if checked is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            return self.observe_only(Fault(INSTALLER_CHECK, "check failed", "could not check the installer locks"), checked,
                                     checked)
        # A held lock is also a successful probe, even if this pass cannot scan or repair the fleet.
        if (self.journal.attempts(INSTALLER_CHECK, Action.OBSERVE.value)
                and not self.journal.blocked(INSTALLER_CHECK, Action.OBSERVE.value)):
            self.journal.drop([(INSTALLER_CHECK, Action.OBSERVE)])
        awaiting = self.journal.awaiting()  # A repair settled this pass is rechecked on a later pass.
        # The poll only decides whether to try settlement; settle_reapply resolves the run again under its lease.
        match self.reapplies.poll():
            case reapplier.Settle(run, _):
                step = self.settle_reapply(run)
            case reapplier.Hold() as held:
                step = held
            case None:
                step = Settled(None, checked, False)
        if isinstance(step, reapplier.Hold):
            return self.wait_for_reapply(step, checked)
        scan, lock, freed = step
        if lock is not LockState.FREE:
            return PassResult(checked, lock, scan, freed=freed)
        self.journal.recover_reports()
        started = self.journal.started_runs()
        if started or awaiting:
            scan = self.settle_outstanding(scan, started, awaiting)
        if scan is None:
            _, scan = self.accept(self.fleet.scan())
        if self.sweep_due:
            self.sweep_reapplies()
        return self.plan_repairs(scan, checked=checked, lock=lock, freed=freed)

    def plan_repairs(self, scan, *, checked, lock, freed):
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # A fleet-wide action runs once, triggered by any unit that needs it and is not backing off, for every unit
        # already at that action on its ladder. Re-scan after each action so one repair cannot cause redundant
        # restarts of other affected units, and attempt each later fault as the latest scan sees it.
        gated = self.pending().keys()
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
                launched = self.reapplies.launch(fault, units)
                if launched is None:
                    self.skipped.extend(units)
                return PassResult(checked, lock, scan, launched, freed)
            scan, deferred = self.carry_out(fault, units, scan)
            if deferred:
                return PassResult(checked, LockState.HELD, scan, freed=freed)
            gated = self.pending().keys()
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
                gated = self.pending().keys()
        self.expire(scan)
        return PassResult(checked, lock, scan, freed=freed)

    def expire(self, scan):
        """End restored ladders after backoff, except those the journal still needs for verification."""
        now = self.journal.now()
        pending = set(self.pending())
        if pending:
            pending.add(FLEET)
        self.journal.drop([(target, action) for target, action, after in self.journal.retry_rows()
                           if action is not Action.WATCH and target not in pending and after <= now
                           and self.ended(target, scan)])

    @staticmethod
    def ended(target, scan):
        """Whether target's ladder row ends with scan: only on what scan positively saw, never on what it missed. The
        fleet's ends once its inputs, the unit list included, were read and all remaining units are restored; the
        installer's once a pass got through; any other when its target was restored or positively ended."""
        if target == FLEET:
            return scan.fleet_restored()
        if target in (INSTALLER, PASS_CHECK):
            return True
        return scan.terminal_reason(target) is not None or scan.restored(target)


def load_config(path):
    """The Engineer's settings. engineer.json's other keys, such as its model and deployment repository, are not
    the repair service's and are left to whatever reads them. Every component's ref is checked: engineer.json gives
    each as a full commit SHA or null."""
    data = engineer_config.check(engineer_config.decode(path.read_text(), str(path)))
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    paths = reapply_paths(data)
    irc_settings = IrcSettings.from_mapping(data.get("irc"))
    checked_name(irc_settings.account, IRC_ACCOUNT, "irc.account")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    group = data.get("statusGroup")
    return EngineerConfig(paths.state, paths.config, interval, irc_settings, targets(supported),
                          skipped, {name: spec.get("ref") for name, spec in data["components"].items()},
                          status_group=group if type(group) is int and group > 0 else None,
                          status_fleet=data.get("fleet") if isinstance(data.get("fleet"), str) else None)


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


@contextmanager
def opened(path):
    """What run, check and model-worker share: the configuration at the resolved path and its journal."""
    config = load_config(path)
    config.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(config.database)) as db:
        yield config, db


STATUS_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, KeyError, RecursionError)


def update_status(journal, result):
    try:
        from engineer_updates import status as planner_status

        result["update"].update(planner_status(journal.db))
    except (*STATUS_ERRORS, ImportError) as error:
        result["updateError"] = f"Engineer update status unavailable ({type(error).__name__})"


def status(args):
    """Print the last pass, run, reports, model jobs and local intake, reading the journal without creating it. The
    intake is shown whatever else fails; a summary that cannot be read or serialised is reported as unavailable."""
    result = {"localIntake": intake.describe(), "update": {"enabled": updates.UPDATE_ENABLED}}
    try:
        result["update"]["plannerInstalled"] = updates.installed_planner()
    except (*STATUS_ERRORS, RuntimeError) as error:
        result["updateError"] = f"Engineer update status unavailable ({type(error).__name__})"
    try:
        config = load_config(args.config.resolve())
    except (OSError, ValueError, RecursionError, RuntimeError) as error:  # RuntimeError: a symlink loop.
        result.update(configError=f"Engineer configuration unavailable ({type(error).__name__})",
                      summaryError="Engineer journal summary unavailable without a valid configuration")
    else:
        result["skippedUnits"] = list(config.skipped_units)
        result["inventory"] = survey.latest(config.state_dir)  # The survey unit's latest stored summary.
        try:
            with jobs.snapshot(config.database) as journal:
                try:
                    summary = jobs.summary(journal)
                    json.dumps(summary)  # What the summary holds must serialise, or it is unavailable.
                except STATUS_ERRORS as error:
                    result["summaryError"] = f"Engineer journal summary unavailable ({type(error).__name__})"
                else:
                    result.update(summary)
                if journal is not None and "updateError" not in result:
                    update_status(journal, result)
        except STATUS_ERRORS as error:
            result["summaryError"] = f"Engineer journal summary unavailable ({type(error).__name__})"
        try:  # The deploy record's status (SUB-DOC-10 §4), read only, next to SUB-174's update status.
            with closing(sqlite3.connect(config.database.absolute().as_uri() + "?mode=ro", uri=True)) as db:
                result["deploy"] = deploy_status.snapshot(db, engineer_config.decode(args.config.read_text(), "config"))
        except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError) as error:
            result["deployError"] = f"Engineer deploy status unavailable ({type(error).__name__})"
    print(json.dumps(result))


def passes(args, once):
    """Run repair passes under the check lock. Only the long-running service starts local request intake."""
    with opened(args.config.resolve()) as (config, db), (config.state_dir / "check.lock").open("a") as lock:
        if not once:
            intake.start(config.database)
        run_passes(Engineer(db, Fleet(config), config), lock, once=once)


def model_worker(args):
    path = args.config.resolve()
    with opened(path) as (config, db):
        check_model_settings(path)  # Only the worker needs the model settings.
        jobs.ModelWorker(Journal(db), Fleet(config), config, path).loop()


VERBS = {"run": lambda args: passes(args, once=False), "check": lambda args: passes(args, once=True),
         "status": status, "model-worker": model_worker}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=VERBS)
    parser.add_argument("--config", type=Path, default=ENGINEER_CONFIG)
    parser.add_argument("--json", action="store_true", help="accepted for status, which always prints JSON")
    args = parser.parse_args(argv)
    os.umask(0o077)
    if args.verb != "status":
        require(args.config == ENGINEER_CONFIG and not ENGINEER_CONFIG.is_symlink(),
                f"Engineer repairs require the installed configuration at {ENGINEER_CONFIG}")
    VERBS[args.verb](args)


if __name__ == "__main__":
    try:
        main()
    except Invalid as error:
        sys.exit(f"Engineer configuration: {str(error).rstrip('.')}.")
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
