"""Model settlement and retirement. Retirement leaves the retry row: another escalation waits for expiry on a healthy pass."""

from engineer_model import RETIRABLE, JobKind, JobState, ModelStatus, Outcome, ModelSettlement


BACKOFF = (300, 900, 3600)


def scan_retry_after(job):
    """How long a job waits after a fleet scan failed before it could be claimed."""
    return BACKOFF[min(job.scan_failures, len(BACKOFF) - 1)]


def settlement_for(job, result, scan):
    assert job.attempts > 0, "an attempt must be claimed before settlement"
    cause = "model " + result.status.value.replace("_", " ")
    verified = result.status is ModelStatus.VERIFIED
    if job.kind is JobKind.REQUEST:
        observed, terminal = "operator request", Outcome.FAILED
        if verified:
            if result.answer is not None:
                return ModelSettlement(0, Outcome.ANSWERED, observed, cause, result.answer)
            cause += "; no answer"
    else:
        observed, terminal = "model repair", Outcome.HELD
        if scan is None:
            cause += "; fleet re-scan failed"
        elif scan.restored(job.target):
            return ModelSettlement(0, Outcome.RESTORED if verified else Outcome.CLEARED, observed, cause)
    if result.status.retryable and job.attempts <= len(BACKOFF):
        return ModelSettlement(BACKOFF[job.attempts - 1], Outcome.BACKOFF, observed, cause)
    return ModelSettlement(0, terminal, observed, cause)


def retirement(job, scan):
    """Why an open (queued or held) fault job should close without an attempt, or None. Requests and running
    attempts are never retired."""
    if job.kind is not JobKind.FAULT or job.state not in RETIRABLE:
        return None
    if scan.config_ok is True and scan.gone(job.target):
        return "target no longer watched"
    if scan.restored(job.target):
        return "cleared" if job.state is JobState.HELD else "cleared before launch"
    return None
