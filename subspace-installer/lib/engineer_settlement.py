"""Model settlement and retirement. Retirement leaves the retry row: another escalation waits for expiry on a healthy pass."""

from dataclasses import dataclass
from engineer_model import PROXY, PROXY_CHECK, RETIRABLE, JobKind, JobState, ModelStatus, Outcome, ModelSettlement


PRELAUNCH_DELAY = 60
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


@dataclass(frozen=True)
class Launch:
    """Claim the job and start an attempt."""


@dataclass(frozen=True)
class Defer:
    """Try again after delay seconds; reason is shown in status, and scan_failed counts toward the scan limit."""
    delay: int
    reason: str
    scan_failed: bool = False


@dataclass(frozen=True)
class Retired:
    """Close the job without an attempt, for reason (retirement)."""
    reason: str


def admission(job, scan, stale_attempt=False):
    """Whether a queued job may start an attempt now, from scan, the pass just made (None if it failed), and whether
    an earlier attempt's state could not be cleared away. No I/O."""
    if scan is None:
        return Defer(scan_retry_after(job), "fleet scan failed", scan_failed=True)
    if reason := retirement(job, scan):
        return Retired(reason)
    if job.kind is JobKind.FAULT and job.target not in scan.faults:
        return Defer(PRELAUNCH_DELAY, "target clear; waiting for it to stay so")
    # The model reaches its provider only through the proxy: never spend an attempt while it is down or unknown.
    if scan.endpoints.get(PROXY_CHECK) is not True or PROXY in scan.faults:
        return Defer(PRELAUNCH_DELAY, "model proxy down or unknown")
    if stale_attempt:
        return Defer(PRELAUNCH_DELAY, "an earlier attempt's state could not be removed")
    return Launch()
