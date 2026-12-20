"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
import sys
import time

from engineer_launcher import active_attempt, discard_attempt, model_run, recover_attempt
from engineer_model import BAD_INPUT, PROXY, PROXY_CHECK, Action, Fault, JobKind, LockState, ModelStatus
from engineer_report import report
from engineer_settlement import retirement, scan_retry_after, settlement_for
from fleet_validate import UNIT


PRELAUNCH_DELAY = 60
POLL_INTERVAL = 3
LAUNCH_GRACE = 15  # Bridge the short interval between a durable claim and systemd admitting its unit.


def retire(journal, scan):
    """Close the open fault jobs scan shows need no attempt (engineer_settlement.retirement)."""
    for job in journal.open_jobs():
        if reason := retirement(job, scan):
            journal.retire_job(job, reason)


def attempt_live(journal, run, job):
    """Whether job's attempt may be running: claimed within LAUNCH_GRACE, or its unit not yet stopped."""
    return (job.started is not None and journal.now() - job.started < LAUNCH_GRACE) or active_attempt(run, job.id)


def conflicts(journal, fleet):
    """Whether any model attempt may be live. The model has general sudo, so any live attempt blocks any repair,
    as any started repair blocks a claim (Journal.claim)."""
    return any(attempt_live(journal, fleet.run, job) for job in journal.running_jobs())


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
        """Settle a finished attempt with scan, the pass after it, or None if the fleet could not be re-scanned."""
        if active_attempt(self.fleet.run, job.id):
            return  # Do not release a live or unconfirmed attempt, even if its launcher call failed.
        settlement = settlement_for(job, result, scan)
        verification = {"job": job.id, "sessionVerified": result.status is ModelStatus.VERIFIED,
                        "retryAfterSeconds": settlement.delay, "checks": scan.checks() if scan is not None else None}
        after = scan.after(job.target) if scan is not None else "not re-scanned"
        fault = Fault(job.target, settlement.observed, settlement.cause, Action.MODEL)
        # A fault's outcome is reported to the channel; a request's goes only to whoever asked.
        line = None if job.kind is JobKind.REQUEST else (
            lambda run: report(run, fault, settlement.outcome, after, scan, self.config.irc.channel))
        if self.journal.settle_job(job, settlement, verification, report_for=line):
            if scan is not None:
                retire(self.journal, scan)
            self.discard(job)

    def reconcile(self, job):
        """A running job found at start or left by a lost launcher call: wait while its attempt may be live, then
        settle what it published, or return it to the queue uncharged if it never started."""
        if attempt_live(self.journal, self.fleet.run, job):
            return
        result = recover_attempt(self.config.state_dir, job.id, run=self.fleet.run)
        if result is not None:
            self.complete(job, result, self.scan())
        else:
            self.journal.requeue_unstarted(job, PRELAUNCH_DELAY)

    def step(self):
        running = self.journal.running_jobs()
        job = running[0] if running else self.journal.due_job()
        if job is None or self.fleet.installer_lock() is not LockState.FREE or self.fleet.reapply_busy():
            return
        if running:
            self.reconcile(job)
            return
        if self.journal.repair_in_progress():
            return  # A claim would lose to it; wait without re-scanning the fleet.
        scan = self.scan()
        if scan is None:
            self.journal.defer_after_scan_failure(job, scan_retry_after(job))
            return
        retire(self.journal, scan)
        if job.kind is JobKind.FAULT and job.target not in scan.faults:
            if not retirement(job, scan):  # Still open: the fault may come back.
                self.journal.defer_job(job, PRELAUNCH_DELAY)
            return
        # The model reaches its provider only through the proxy: never spend an attempt while it is down or unknown.
        if scan.endpoints.get(PROXY_CHECK) is not True or PROXY in scan.faults or not self.discard(job):
            self.journal.defer_job(job, PRELAUNCH_DELAY)
            return
        if (claimed := self.journal.claim(job)) is not None:
            context = self.context(claimed, scan)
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
