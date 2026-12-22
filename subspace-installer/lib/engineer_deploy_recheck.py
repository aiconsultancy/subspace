"""One scoped recheck under the supervisor's installation lock. No timer calls this directly."""

from typing import NamedTuple

from engineer_deploy_check import Outcome, checked, save
from engineer_deploy_proof_reader import Check, Deploy, Refusal, read
from engineer_deploy_scope_verify import Gathered, InstalledDeployment, Reason, prove, validate
import engineer_installed_pins as installed


class Collected(NamedTuple):
    verification: dict
    checks: dict  # sample times
    pins: dict  # running revision sample times


def settle_and_prove(db, *, deploy, held, config, request, expected, collect, observe, drift, max_age, clock):
    """Return a settlement failure, refusal reason or proof. Only this call's committed batch can prove.

    The caller holds the installation lock throughout. observe reads fresh installed origins and
    commits independently from the local deployment receipt. collect supplies running revisions and
    health probes from this attempt. Lost evidence, including a crash after save, needs a new request.
    """
    now = int(clock())
    validate(held=held, config=config, request=request, expected=expected, drift=drift, max_age=max_age, now=now)
    if db.in_transaction:
        return Outcome.BUSY

    def snapshot():
        return read(db, deploy=deploy, plan=held.plan, check=request.check)

    def judge(rows, samples):
        return prove(snapshot=rows, held=held, config=config, request=request, expected=expected,
                     gathered=samples, drift=drift, max_age=max_age, now=int(clock()))

    before = snapshot()
    if type(before) is Refusal:
        return Outcome.LOCKED if before is Refusal.LOCKED else Reason.UNREADABLE
    if type(before.check) is Check and before.check.verification is not None:
        return Outcome.ALREADY
    if now <= request.requested:
        return Reason.EVIDENCE_STALE
    sample = None
    if type(before.deploy) is Deploy and "deployment" in before.deploy.target:
        try:
            local = installed.capture()
            if local is None:
                return Reason.UNCOVERED
            observed = observe()
        except (OSError, ValueError):
            return Outcome.UNAVAILABLE
        if type(observed) is not dict:
            return Reason.EVIDENCE_MISSING
        components = {name: pair for name, pair in local.components.items() if observed.get(name) == pair}
        sample = InstalledDeployment(request, local.repository, local.commit, now, components)
    admission = judge(before, Gathered(request, {}, {}, sample))
    if admission is not Reason.PENDING:
        return admission
    try:
        batch = collect()
    except Exception:  # noqa: BLE001 - no result from the injected collector
        return Outcome.UNAVAILABLE
    if type(batch) is not Collected:
        return Outcome.UNAVAILABLE
    record = checked(batch.verification, request.requested, int(clock()), expected)
    if isinstance(record, Outcome):
        return record
    gathered = Gathered(request, batch.checks, batch.pins, sample)
    candidate = before._replace(check=Check(*request, record["at"], record))
    verdict = judge(candidate, gathered)
    if verdict in (Reason.EVIDENCE_STALE, Reason.EVIDENCE_MISSING):
        return verdict  # Retry incomplete evidence without spending the pending request.
    if db.in_transaction:
        return Outcome.BUSY
    outcome = save(db, *request, record)
    if outcome is not Outcome.SETTLED:
        return outcome
    after = snapshot()
    if type(after) is Refusal:
        return Reason.UNREADABLE
    if after.check != candidate.check:
        return Reason.INVALID
    return judge(after, gathered)
