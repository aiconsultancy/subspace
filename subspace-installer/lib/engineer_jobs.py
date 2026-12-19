"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
from enum import Enum
from functools import partial
import json
import re
import sys
import time

from engineer_launcher import ModelResult, active_attempt, discard_attempt, model_run, recover_attempt
from engineer_model import BAD_INPUT, Action, Fault, JobState, LockState, ModelStatus, Outcome, ScanResult, Settlement
from engineer_report import report
from fleet_validate import UNIT


BACKOFF = (300, 900, 3600)
POLL_INTERVAL = 3
LAUNCH_GRACE = 15  # Bridge the short interval between a durable claim and systemd admitting its unit.


class Skip(Enum):
    INTERRUPTED = "model attempt interrupted; not replayed"


def settle(job, result, scan):
    """The job transitions, with no I/O. Only a claimed, retryable model failure uses the provider backoff."""
    healthy = job.request is None and scan is not None and scan.restored(job.target)
    if isinstance(result, Skip):
        return Settlement(JobState.HELD, 0, Outcome.CLEARED if healthy else Outcome.UNRESOLVED,
                          result.value, record_started=False)
    verified = result.status is ModelStatus.VERIFIED
    message = "model " + result.status.value.replace("_", " ")
    if scan is None:
        message += "; fleet re-scan failed"
    if job.request is not None and verified:
        return Settlement(JobState.DONE, 0, Outcome.ANSWERED, result.answer or message)
    if healthy:
        return Settlement(JobState.HELD, 0, Outcome.RESTORED if verified else Outcome.CLEARED, message)
    if result.status.retryable and 0 < job.attempts <= len(BACKOFF):
        return Settlement(JobState.QUEUED, BACKOFF[job.attempts - 1], Outcome.BACKOFF, message)
    return Settlement(JobState.HELD, 0, Outcome.UNRESOLVED, message)


def overlaps(job, fault):
    """Only a unit-scoped job can be safely concurrent with repairs to other units."""
    return (not job.target or not UNIT.fullmatch(job.target) or job.target == fault.key
            or fault.action in {Action.REAPPLY, Action.RELOAD})


def conflicts(journal, fleet, fault):
    return any(overlaps(job, fault) and ((job.started is not None and journal.now() - job.started < LAUNCH_GRACE)
                                         or active_attempt(fleet.run, job.id))
               for job in journal.running_jobs())


class ModelWorker:
    def __init__(self, journal, fleet, config, settings, invoke=model_run):
        self.journal, self.fleet, self.config, self.settings, self.invoke = journal, fleet, config, settings, invoke

    def scan(self):
        try:
            return self.fleet.scan()
        except BAD_INPUT:
            return None

    def context(self, job, scan):
        fault = scan.faults.get(job.target)
        ids = []
        if job.target and UNIT.fullmatch(job.target):
            result = self.fleet.root("/usr/bin/journalctl", "--namespace=subspace-fleet", "-u", job.target,
                                     "-n", "8", "--since=-15min", "-p", "err", "--output=json",
                                     "--output-fields=MESSAGE_ID,PRIORITY", capture=True)
            if result.returncode == 0:
                for line in (result.stdout or "").splitlines()[-8:]:
                    try:
                        value = json.loads(line).get("MESSAGE_ID", "")
                        if re.fullmatch(r"[a-f0-9]{32}", value):
                            ids.append(value)
                    except (AttributeError, TypeError, ValueError):
                        pass
        return {"target": job.target, "operatorRequest": job.request, "fault": asdict(fault) if fault else None,
                "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == job.target},
                "recentRuns": self.journal.recent(job.target), "recentJournalMessageIds": ids,
                "installedPins": {name: info["ref"] for name, info in self.config.components.items()
                                  if name in {"subspace", "stargate", "irc"}}}

    def discard(self, job):
        if active_attempt(self.fleet.run, job.id):
            return False
        if not discard_attempt(self.config.state_dir, job.id):
            print("Engineer could not remove private model state", file=sys.stderr, flush=True)
            return False
        return True

    def complete(self, job, result, scan):
        if active_attempt(self.fleet.run, job.id):
            return  # Do not release a live or unconfirmed attempt, even if its launcher call failed.
        settlement = settle(job, result, scan)
        checks = scan or ScanResult({}, {}, None, {})
        healthy = scan is not None and scan.restored(job.target)
        cause = "model verified" if settlement.outcome is Outcome.ANSWERED else settlement.message
        fault = Fault(job.target or "operator request", "model repair", cause, Action.MODEL)
        verified = isinstance(result, ModelResult) and result.status is ModelStatus.VERIFIED
        verification = {"job": job.id, "sessionVerified": verified, "retryAfterSeconds": settlement.delay,
                        "checks": checks.checks()}
        line = None if job.request is not None else partial(
            report, fault=fault, outcome=settlement.outcome, after="responding" if healthy else "not verified healthy",
            scan=checks, channel=self.config.irc.channel)
        if self.journal.settle_job(job, settlement, fault, verification, line):
            if job.request is None and healthy:
                self.journal.retire_jobs(scan, only_job=job.id)
            self.discard(job)

    def run(self, job, context):
        try:
            return self.invoke(self.settings, self.config.state_dir, context, job.id, self.fleet.root)
        except (OSError, *BAD_INPUT):
            return ModelResult(ModelStatus.STOPPED)

    def reconcile(self, job):
        if job.started is not None and self.journal.now() - job.started < LAUNCH_GRACE:
            return
        result = recover_attempt(self.config.state_dir, job.id, run=self.fleet.run)
        self.complete(job, result if result is not None else Skip.INTERRUPTED, self.scan())

    def step(self):
        job = self.journal.due_job()
        if job is None or self.fleet.installer_lock() is not LockState.FREE or self.fleet.reapply_busy():
            return
        if job.state is JobState.RUNNING:
            self.reconcile(job)
            return
        scan = self.scan()
        if scan is None:
            self.journal.defer_job(job, BACKOFF[min(job.scan_failures, len(BACKOFF) - 1)], scan_failed=True)
            return
        if job.request is None and job.target not in scan.faults:
            self.journal.defer_job(job, 60)
            return
        context = self.context(job, scan)
        if (claimed := self.journal.claim(job)) is not None:
            if self.discard(claimed):
                self.complete(claimed, self.run(claimed, context), self.scan())
            else:
                self.journal.defer_job(claimed, 60)

    def loop(self, sleep=time.sleep):
        failures = 0
        while True:
            try:
                self.step()
                failures = 0
            except Exception:
                failures += 1
                print("Engineer model worker could not complete its pass", file=sys.stderr, flush=True)
            sleep(POLL_INTERVAL * 2 ** min(failures, 4))
