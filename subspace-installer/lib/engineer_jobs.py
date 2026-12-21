"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
import fcntl
import sqlite3
import sys
import time

from engineer_journal import Journal
from engineer_launcher import RUNTIME_SECONDS, active_attempt, discard_attempt, integration_run, model_run, recover_attempt
from engineer_model import BAD_INPUT, Action, Fault, JobKind, LockState, ModelStatus
from engineer_report import report_line
from engineer_model import REPORT_NEXT_STEP
from engineer_settlement import PRELAUNCH_DELAY, Defer, Launch, Retired, admission, retirement, settlement_for
from fleet_validate import UNIT


POLL_INTERVAL = 3
# A claim is live, even before systemd knows its unit, for its RuntimeMaxSec plus two minutes to publish and start;
# past that only a running unit holds repairs back, so a dead worker's claim cannot block them for ever.
ATTEMPT_CEILING = RUNTIME_SECONDS + 120
# What one pass can meet and the next can recover from; anything else ends the worker for systemd to restart.
OPERATIONAL = (OSError, sqlite3.OperationalError)
STATUS = "modelWorker"  # The latest deferral reason of each open job, which status shows.


def summary_at(database):
    """Journal.summary_at with the deferral reasons of the jobs still open, from one snapshot."""
    if not database.exists():
        return Journal.summary_at(database)
    with Journal.read_only(database) as journal:
        journal.db.execute("BEGIN")
        if not journal.db.execute("SELECT 1 FROM sqlite_master WHERE name='model_jobs'").fetchone():
            return journal.summary()
        open_ids = {str(job.id) for job in journal.open_jobs()}
        notes = {key: note for key, note in (journal.status(STATUS) or {}).items() if key in open_ids}
        return {**journal.summary(), STATUS: notes}


def retire(journal, scan):
    """Close the open fault jobs scan shows need no attempt (engineer_settlement.retirement)."""
    for job in journal.open_jobs():
        if reason := retirement(job, scan):
            journal.retire_job(job, reason)


def attempt_live(journal, run, job):
    """Whether job's attempt may be running: within ATTEMPT_CEILING of its claim, or its unit not yet stopped."""
    return journal.now() < job.started + ATTEMPT_CEILING or active_attempt(run, job.id)


def conflicts(journal, fleet):
    """A live repair-lane attempt blocks repairs; isolated integration attempts do not use that lane or lock."""
    running = journal.running_jobs()
    if not running:
        return False
    # A worker may have stalled after claiming and before systemd saw its unit.
    # Only use the elapsed-time fallback after that worker has released its lock.
    with (fleet.config.state_dir / "model-launch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return any(attempt_live(journal, fleet.run, job) for job in running)


class ModelWorker:
    def __init__(self, journal, fleet, config, settings, invoke=model_run):
        self.journal, self.fleet, self.config, self.settings, self.invoke = journal, fleet, config, settings, invoke

    def scan(self):
        try:
            return self.fleet.scan()
        except BAD_INPUT:
            return None

    def fleet_free(self):
        return self.fleet.installer_lock() is LockState.FREE and not self.journal.repair_in_progress()

    def context(self, job, scan):
        fault, target = scan.faults.get(job.target), job.target
        return {"target": target, "operatorRequest": job.request, "fault": asdict(fault) if fault else None,
                "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == target},
                "recentRuns": self.journal.recent(target),
                "recentJournalMessageIds": self.fleet.recent_error_ids(target),
                "installedPins": self.config.pins}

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
        settlement = settlement_for(job, result, scan)
        verification = {"job": job.id, "sessionVerified": result.status is ModelStatus.VERIFIED,
                        "retryAfterSeconds": settlement.delay, "checks": scan.checks() if scan is not None else None}
        fault = Fault(job.target, settlement.observed, settlement.cause, Action.MODEL)
        line = None if job.kind is JobKind.REQUEST else (
            lambda run: report_line(run, fault, settlement.outcome,
                                    "not re-scanned" if scan is None else
                                    "responding" if scan.restored(fault.key) else "not verified",
                                    scan, self.config.irc.channel, REPORT_NEXT_STEP[settlement.outcome]))
        if self.journal.settle_job(job, settlement, verification, report_for=line):
            self.discard(job)

    def reconcile(self, job):
        """Once the running job's unit has stopped and the fleet is quiet, settle it from the attempt's durable
        receipt, or return it uncharged if the attempt never published."""
        if active_attempt(self.fleet.run, job.id) or not self.fleet_free():
            return
        with self.fleet.lease() as lease:
            if lease.lock is not LockState.FREE or self.journal.repair_in_progress():
                return
            if (result := recover_attempt(self.config.state_dir, job.id, run=self.fleet.run)) is None:
                self.journal.requeue_unstarted(job, PRELAUNCH_DELAY)
            else:
                self.complete(job, result, self.scan())

    def step(self):
        with (self.config.state_dir / "model-launch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.process_one()

    def process_one(self):
        if running := self.journal.running_jobs():
            self.reconcile(running[0])
            return
        job = self.journal.due_job()
        if job is None:
            return
        if not self.fleet_free():
            self.note(job, "installer or repair in progress")
            return
        scan = self.scan()
        match admission(job, scan, stale_attempt=scan is not None and not self.discard(job)):
            case Retired(reason=reason):
                self.journal.retire_job(job, reason)  # Its note goes with the next write (note).
            case Defer(delay=delay, reason=reason, scan_failed=scan_failed):
                (self.journal.defer_after_scan_failure if scan_failed else self.journal.defer_job)(job, delay)
                self.note(job, reason)
            case Launch():
                context = self.context(job, scan)  # Before the claim: a claim is live from that moment.
                if (claimed := self.journal.claim(job)) is not None:
                    self.note(job, None)
                    if not self.fleet_free():
                        self.journal.requeue_unstarted(claimed, PRELAUNCH_DELAY)
                        return
                    # The next pass settles it from its receipt, once the fleet is quiet (reconcile).
                    self.invoke(self.settings, self.config.state_dir, context, claimed.id, self.fleet.root)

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


class IntegrationWorker:
    """Unwired update lane: a planner provides the trusted launch recipe for a staged checkout."""

    def __init__(self, journal, state_dir, root, argv_for, *, run, invoke=integration_run):
        self.journal, self.state_dir, self.root, self.argv_for = journal, state_dir, root, argv_for
        self.run, self.invoke = run, invoke

    def step(self):
        with (self.state_dir / "integration-launch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if running := self.journal.running_jobs(integration=True):
                job = running[0]
                if active_attempt(self.run, job.id, integration=True):
                    return
                result = recover_attempt(self.state_dir, job.id, integration=True, run=self.run)
                if result is None:
                    self.journal.requeue_unstarted(job, PRELAUNCH_DELAY)
                elif self.journal.settle_integration(job, result.status):
                    discard_attempt(self.state_dir, job.id)
                return
            if (job := self.journal.due_job(integration=True)) is None:
                return
            # Finish private staging before taking a durable claim. A stale receipt must not be replayed as a new run.
            if active_attempt(self.run, job.id, integration=True) or not discard_attempt(self.state_dir, job.id):
                return
            argv = self.argv_for(job)
            if self.journal.claim(job) is not None:
                self.invoke(self.state_dir, job.id, argv, self.root, run=self.run)
