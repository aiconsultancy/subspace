"""Pure policy for settling an admitted model job; independent of the launcher and journal."""

from engineer_model import JobState, ModelStatus, Outcome, Settlement


BACKOFF = (300, 900, 3600)


def settle(job, result, scan):
    """The job transitions, with no I/O. Only a claimed, retryable model failure uses the provider backoff."""
    healthy = job.request is None and scan is not None and scan.restored(job.target)
    verified = result.status is ModelStatus.VERIFIED
    message = "model " + result.status.value.replace("_", " ")
    if scan is None:
        message += "; fleet re-scan failed"
    if job.request is not None and verified:
        return Settlement(JobState.DONE, 0, Outcome.ANSWERED, message, answer=result.answer, verified=verified)
    if healthy:
        return Settlement(JobState.HELD, 0, Outcome.RESTORED if verified else Outcome.CLEARED, message, verified=verified)
    if result.status.retryable and 0 < job.attempts <= len(BACKOFF):
        return Settlement(JobState.QUEUED, BACKOFF[job.attempts - 1], Outcome.BACKOFF, message)
    return Settlement(JobState.HELD, 0, Outcome.UNRESOLVED, message, verified=verified)
