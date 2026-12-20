"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
from functools import partial
import sys
import time

from engineer_launcher import active_attempt, discard_attempt, model_run, recover_attempt
from engineer_model import BAD_INPUT, Action, Fault, JobKind, LockState, ModelStatus, Outcome, ScanResult
from engineer_report import report
from engineer_settlement import retirement, scan_retry_after, settlement_for
from fleet_validate import UNIT


PRELAUNCH_DELAY = 60
POLL_INTERVAL = 3
LAUNCH_GRACE = 15  # Bridge the short interval between a durable claim and systemd admitting its unit.


def overlaps(job, fault):
    """Only a unit-scoped job can be safely concurrent with repairs to other units."""
    return (not job.target or not UNIT.fullmatch(job.target) or job.target == fault.key
            or fault.action in {Action.REAPPLY, Action.RELOAD})


def retire(journal, scan):
    """Close the open fault jobs scan shows need no attempt (engineer_settlement.retirement)."""
    for job in journal.open_jobs():
        if reason := retirement(job, scan):
            journal.retire_job(job, reason)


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
        return {"target": job.target, "operatorRequest": job.request, "fault": asdict(fault) if fault else None,
                "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == job.target},
                "recentRuns": self.journal.recent(job.target), "recentJournalMessageIds": self.fleet.recent_error_ids(job.target),
                "installedPins": self.config.pins}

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
        settlement = settlement_for(job, result, scan)
        checks = scan or ScanResult({}, {}, None, {})
        verification = {"job": job.id, "sessionVerified": result.status is ModelStatus.VERIFIED,
                        "retryAfterSeconds": settlement.delay, "checks": checks.checks()}
        after = "responding" if settlement.outcome in {Outcome.RESTORED, Outcome.CLEARED} else "not verified healthy"
        # A fault's outcome is reported to the channel; a request's goes only to whoever asked.
        line = None if job.kind is JobKind.REQUEST else partial(
            report, fault=Fault(job.target, settlement.observed, settlement.cause, Action.MODEL),
            outcome=settlement.outcome, after=after, scan=checks, channel=self.config.irc.channel)
        if self.journal.settle_job(job, settlement, verification, report_for=line):
            if scan is not None:
                retire(self.journal, scan)
            self.discard(job)

    def reconcile(self, job):
        if job.started is not None and self.journal.now() - job.started < LAUNCH_GRACE:
            return
        result = recover_attempt(self.config.state_dir, job.id, run=self.fleet.run)
        if result is not None:
            self.complete(job, result, self.scan())
        elif not active_attempt(self.fleet.run, job.id):
            self.journal.requeue_unstarted(job, PRELAUNCH_DELAY)

    def step(self):
        running = self.journal.running_jobs()
        job = running[0] if running else self.journal.due_job()
        if job is None or self.fleet.installer_lock() is not LockState.FREE or self.fleet.reapply_busy():
            return
        if running:
            self.reconcile(job)
            return
        scan = self.scan()
        if scan is None:
            self.journal.defer_after_scan_failure(job, scan_retry_after(job))
            return
        if job.kind is JobKind.FAULT and job.target not in scan.faults:
            if not scan.covers(job.target):
                retire(self.journal, scan)
            self.journal.defer_job(job, PRELAUNCH_DELAY)
            return
        if not self.discard(job):
            self.journal.defer_job(job, PRELAUNCH_DELAY)
            return
        context = self.context(job, scan)
        if (claimed := self.journal.claim(job)) is not None:
            result = self.invoke(self.settings, self.config.state_dir, context, claimed.id, self.fleet.root)
            self.complete(claimed, result, self.scan())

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
