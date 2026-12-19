"""Pure policy for model jobs: how an attempt settles and when an open fault job is retired. No I/O."""

from engineer_model import JobKind, JobState, ModelStatus, Outcome, Settlement


BACKOFF = (300, 900, 3600)


def scan_retry_after(job):
    """How long a job waits after a fleet scan failed before it could be claimed."""
    return BACKOFF[min(job.scan_failures, len(BACKOFF) - 1)]


def settle(job, result, scan):
    """The job's transition. A restored fault, or an answered request, is DONE; only a claimed, retryable model
    failure uses the provider backoff; otherwise a request FAILS (as does a verified one with no answer) and a
    fault is HELD for inspection."""
    cause = "model " + result.status.value.replace("_", " ")
    verified = result.status is ModelStatus.VERIFIED
    retry = result.status.retryable and 0 < job.attempts <= len(BACKOFF)
    if job.kind is JobKind.REQUEST:
        observed = "operator request"
        if verified and result.answer is not None:
            return Settlement(JobState.DONE, 0, Outcome.ANSWERED, observed, cause, result.answer)
        if retry:
            return Settlement(JobState.QUEUED, BACKOFF[job.attempts - 1], Outcome.BACKOFF, observed, cause)
        return Settlement(JobState.FAILED, 0, Outcome.UNRESOLVED, observed, cause)
    observed = "model repair"
    if scan is None:
        cause += "; fleet re-scan failed"
    if scan is not None and scan.restored(job.target):
        return Settlement(JobState.DONE, 0, Outcome.RESTORED if verified else Outcome.CLEARED, observed, cause)
    if retry:
        return Settlement(JobState.QUEUED, BACKOFF[job.attempts - 1], Outcome.BACKOFF, observed, cause)
    return Settlement(JobState.HELD, 0, Outcome.UNRESOLVED, observed, cause)


def retirement(job, scan):
    """Why an open (queued or held) fault job should close without an attempt, or None. Requests and running
    attempts are never retired."""
    if job.kind is not JobKind.FAULT or job.state not in (JobState.QUEUED, JobState.HELD):
        return None
    if scan.config_ok is True and not scan.covers(job.target):
        return "target no longer watched"
    return "cleared before launch" if scan.restored(job.target) else None
