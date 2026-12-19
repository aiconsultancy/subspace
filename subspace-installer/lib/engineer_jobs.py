"""Model worker policy; the Journal owns durable admission and the launcher owns attempts."""

from dataclasses import asdict
from enum import Enum
import json
import re
import sys
import time

from engineer_launcher import ModelResult, active_attempt, attempt_path, discard_attempt, model_run
from engineer_lock import pass_lock
from engineer_model import Action, JobState, LockState, ModelStatus, Outcome, Settlement
from engineer_probes import UNIT


BACKOFF = (300, 900, 3600)
POLL_INTERVAL = 3
LAUNCH_GRACE = 15  # Bridge the short interval between a durable claim and systemd admitting its unit.
BAD_INPUT = (KeyError, TypeError, ValueError)


class Skip(Enum):
    SCAN_FAILED = "pre-launch health scan failed"
    FAULT_ABSENT = "fault absent on re-scan"
    INTERRUPTED = "model attempt interrupted; not replayed"


def settle(job, result, scan):
    """The job transitions, with no I/O. Only a claimed, retryable model failure uses the provider backoff."""
    if result is Skip.SCAN_FAILED:
        return Settlement(JobState.QUEUED, 60, Outcome.BACKOFF, result.value)
    healthy = job.request is None and scan is not None and scan.restored(job.target)
    if isinstance(result, Skip):
        return Settlement(JobState.DONE if healthy else JobState.HELD, 0,
                          Outcome.CLEARED if healthy else Outcome.UNRESOLVED, result.value)
    verified = result.status is ModelStatus.VERIFIED
    message = "model " + result.status.value.replace("_", " ")
    if scan is None:
        message += "; fleet re-scan failed"
    if job.request is not None and verified:
        return Settlement(JobState.DONE, 0, Outcome.ANSWERED, result.answer or message)
    if healthy:
        return Settlement(JobState.DONE, 0, Outcome.RESTORED if verified else Outcome.CLEARED, message)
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
    def __init__(self, journal, fleet, config, lock, invoke=model_run):
        self.journal, self.fleet, self.config, self.lock, self.invoke = journal, fleet, config, lock, invoke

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
        if job.state is JobState.RUNNING and active_attempt(self.fleet.run, job.id):
            return  # Do not release a live or unconfirmed attempt, even if its launcher call failed.
        verified = isinstance(result, ModelResult) and result.status is ModelStatus.VERIFIED
        with pass_lock(self.lock, wait=True):
            saved = self.journal.settle_job(job, settle(job, result, scan), scan, verified, self.config.irc["channel"])
        if saved and job.state is JobState.RUNNING:
            self.discard(job)

    def run(self, job, context):
        if not self.config.model_settings:
            return ModelResult(ModelStatus.UNAVAILABLE)
        try:
            return self.invoke(self.config.model_settings, self.config.state_dir, context, job.id, self.fleet.root)
        except (OSError, KeyError, TypeError, ValueError):
            return ModelResult(ModelStatus.STOPPED)

    def reconcile(self, job):
        if job.started is not None and self.journal.now() - job.started < LAUNCH_GRACE:
            return
        if attempt_path(self.config.state_dir, job.id).is_dir():
            result = self.run(job, {})  # Existing directory: recover its receipt or wait, never launch again.
        else:
            result = Skip.INTERRUPTED
        self.complete(job, result, self.scan())

    def step(self):
        job = self.journal.due_job()
        if job is None or self.fleet.installer_lock() is not LockState.FREE or self.fleet.reapply_busy():
            return
        if job.state is JobState.RUNNING:
            self.reconcile(job)
            return
        scan = self.scan()
        if scan is None or job.request is None and job.target not in scan.faults:
            self.complete(job, Skip.SCAN_FAILED if scan is None else Skip.FAULT_ABSENT, scan)
            return
        context = self.context(job, scan)
        with pass_lock(self.lock) as acquired:
            claimed = self.journal.claim(job) if acquired else None
        if claimed:
            result = self.run(claimed, context) if self.discard(claimed) else Skip.INTERRUPTED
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
