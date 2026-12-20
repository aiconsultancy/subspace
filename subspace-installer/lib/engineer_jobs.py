"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
import sqlite3
import sys
import time

from engineer_launcher import RUNTIME_SECONDS, active_attempt, discard_attempt, model_run, recover_attempt
from engineer_model import BAD_INPUT, Action, Fault, JobKind, LockState, ModelStatus
from engineer_report import report
from engineer_settlement import PRELAUNCH_DELAY, Defer, Launch, Retired, admission, retirement, settlement_for
from fleet_validate import UNIT


POLL_INTERVAL = 3
# A claim is live, even before systemd knows its unit, for its RuntimeMaxSec plus two minutes to publish and start;
# past that only a running unit holds repairs back, so a dead worker's claim cannot block them for ever.
ATTEMPT_CEILING = RUNTIME_SECONDS + 120
# What one pass can meet and the next can recover from; anything else ends the worker for systemd to restart.
OPERATIONAL = (OSError, sqlite3.OperationalError, *BAD_INPUT)
STATUS = "modelWorker"  # The latest deferral reason of each open job, which status shows.


def retire(journal, scan, keep=None):
    """Close the open fault jobs scan shows need no attempt (engineer_settlement.retirement), except keep."""
    for job in journal.open_jobs():
        if job.id != keep and (reason := retirement(job, scan)):
            journal.retire_job(job, reason)


def attempt_live(journal, run, job):
    """Whether job's attempt may be running: within ATTEMPT_CEILING of its claim, or its unit not yet stopped."""
    return journal.now() < (job.started or 0) + ATTEMPT_CEILING or active_attempt(run, job.id)


def conflicts(journal, fleet):
    """Any live attempt blocks any repair, as the model has general sudo; Journal.claim does the converse."""
    return any(attempt_live(journal, fleet.run, job) for job in journal.running_jobs())


class ModelWorker:
    def __init__(self, journal, fleet, config, settings, invoke=model_run):
        self.journal, self.fleet, self.config, self.settings, self.invoke = journal, fleet, config, settings, invoke

    def scan(self):
        try:
            return self.fleet.scan()
        except BAD_INPUT:
            return None

    def fleet_free(self):
        return self.fleet.installer_lock() is LockState.FREE and not self.fleet.reapply_busy()

    def context(self, job, scan):
        fault, target = scan.faults.get(job.target), job.target
        return {"target": target, "operatorRequest": job.request, "fault": asdict(fault) if fault else None,
                "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == target},
                "recentRuns": self.journal.recent(target),
                "recentJournalMessageIds": self.fleet.recent_error_ids(target),
                "installedPins": dict(self.config.pins)}

    def discard(self, job):
        if active_attempt(self.fleet.run, job.id):
            return False
        if not discard_attempt(self.config.state_dir, job.id):
            print("Engineer could not remove private model state", file=sys.stderr, flush=True)
            return False
        return True

    def note(self, job, reason):
        """Keep job's latest deferral reason, or drop it with None, beside those of the other open jobs."""
        open_ids = {str(other.id) for other in self.journal.open_jobs()} - {str(job.id)}
        notes = {key: value for key, value in (self.journal.status(STATUS) or {}).items() if key in open_ids}
        self.journal.set_status(STATUS, {**notes, str(job.id): {"at": self.journal.now(), "deferred": reason}}
                                if reason else notes or None)

    def complete(self, job, result, scan):
        """Settle a finished attempt with scan, the pass after it, or None if the fleet could not be re-scanned."""
        if active_attempt(self.fleet.run, job.id):
            return  # Do not release a live or unconfirmed attempt, even if its launcher call failed.
        settlement = settlement_for(job, result, scan)
        verification = {"job": job.id, "sessionVerified": result.status is ModelStatus.VERIFIED,
                        "retryAfterSeconds": settlement.delay, "checks": scan.checks() if scan is not None else None}
        fault = Fault(job.target, settlement.observed, settlement.cause, Action.MODEL)
        # A fault's outcome is reported to the channel; a request's goes only to whoever asked.
        line = None if job.kind is JobKind.REQUEST else (
            lambda run: report(run, fault, settlement.outcome, scan, self.config.irc.channel))
        if self.journal.settle_job(job, settlement, verification, report_for=line):
            if scan is not None:
                retire(self.journal, scan)
            self.discard(job)

    def reconcile(self, job):
        """A running job a previous worker left: once its unit has stopped, settle what the attempt published, or
        return the job uncharged if it never started. Only settling re-scans, so only it waits for installers."""
        if active_attempt(self.fleet.run, job.id):
            return
        result = recover_attempt(self.config.state_dir, job.id, run=self.fleet.run)
        if result is None:
            self.journal.requeue_unstarted(job, PRELAUNCH_DELAY)
        elif self.fleet_free():
            self.complete(job, result, self.scan())

    def step(self):
        if running := self.journal.running_jobs():
            self.reconcile(running[0])
            return
        job = self.journal.due_job()
        if job is None or self.journal.repair_in_progress() or not self.fleet_free():
            return
        scan = self.scan()
        decision = admission(job, scan, stale_attempt=scan is not None and not self.discard(job))
        if scan is not None:
            retire(self.journal, scan, keep=job.id)
        match decision:
            case Retired(reason=reason):
                self.journal.retire_job(job, reason)
                self.note(job, None)
            case Defer(delay=delay, reason=reason, scan_failed=scan_failed):
                (self.journal.defer_after_scan_failure if scan_failed else self.journal.defer_job)(job, delay)
                self.note(job, reason)
            case Launch():
                context = self.context(job, scan)  # Before the claim: a claim is live from that moment.
                if (claimed := self.journal.claim(job)) is not None:
                    self.note(job, None)
                    result = self.invoke(self.settings, self.config.state_dir, context, claimed.id, self.fleet.root)
                    self.complete(claimed, result, self.scan())

    def loop(self, sleep=time.sleep):
        failures = 0
        while True:
            try:
                self.step()
                failures = 0
            except OPERATIONAL as error:
                failures += 1
                print(f"Engineer model worker pass failed: {type(error).__name__}", file=sys.stderr, flush=True)
            sleep(POLL_INTERVAL * 2 ** min(failures, 4))
