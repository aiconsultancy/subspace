"""Pure policy for settling an admitted model job; independent of the launcher and journal."""

from engineer_model import JobKind, JobState, ModelStatus, Outcome, Settlement


BACKOFF = (300, 900, 3600)


def scan_retry_after(job):
    """How long a job waits after a fleet scan failed before it could be claimed."""
    return BACKOFF[min(job.scan_failures, len(BACKOFF) - 1)]


def settle(job, result, scan):
    """The job's transition, with no I/O. Only a claimed, retryable model failure uses the provider backoff; a
    request that cannot be answered fails, and a fault is held for inspection."""
    healthy = job.kind is JobKind.FAULT and scan is not None and scan.restored(job.target)
    verified = result.status is ModelStatus.VERIFIED
    message = "model " + result.status.value.replace("_", " ")
    if scan is None:
        message += "; fleet re-scan failed"
    if job.kind is JobKind.REQUEST and verified:
        return Settlement(JobState.DONE, 0, Outcome.ANSWERED, message, answer=result.answer, verified=verified)
    if healthy:
        outcome = Outcome.RESTORED if verified else Outcome.CLEARED
        return Settlement(JobState.HELD, 0, outcome, message, verified=verified)
    if result.status.retryable and 0 < job.attempts <= len(BACKOFF):
        return Settlement(JobState.QUEUED, BACKOFF[job.attempts - 1], Outcome.BACKOFF, message)
    final = JobState.FAILED if job.kind is JobKind.REQUEST else JobState.HELD
    return Settlement(final, 0, Outcome.UNRESOLVED, message, verified=verified)
