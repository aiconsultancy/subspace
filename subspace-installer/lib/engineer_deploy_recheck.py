"""One scoped recheck under the supervisor's installation lock. No timer calls this directly."""

from typing import NamedTuple

from engineer_deploy_check import Outcome, checked, save
from engineer_deploy_proof_reader import Check, Refusal, read
from engineer_deploy_scope_verify import Gathered, InstalledDeployment, Reason, admission, prove, validate
import engineer_installed_pins as installed


class Unsettled(NamedTuple):
    outcome: Outcome


class Collected(NamedTuple):
    verification: dict
    checks: dict  # sample times
    pins: dict  # running revision sample times


def settle_and_prove(db, *, deploy, held, config, request, expected, collect, observe, drift, max_age, clock,
                     capture=installed.capture):
    """Return a settlement failure, refusal reason or proof. Only this call's committed batch can prove.

    The caller holds the installation lock throughout. observe reads fresh installed origins and
    commits independently from the local deployment receipt. collect supplies running revisions and
    health probes from this attempt. Lost evidence, including a crash after save, needs a new request.
    """
    now = int(clock())
    validate(held=held, config=config, request=request, expected=expected, drift=drift, max_age=max_age, now=now)
    if db.in_transaction:
        return Unsettled(Outcome.BUSY)

    def snapshot():
        return read(db, deploy=deploy, plan=held.plan, check=request.check)

    def judge(rows, samples):
        return prove(snapshot=rows, held=held, config=config, request=request, expected=expected,
                     gathered=samples, drift=drift, max_age=max_age, now=int(clock()))

    before = snapshot()
    if type(before) is Refusal:
        return Unsettled(Outcome.LOCKED) if before is Refusal.LOCKED else Reason.UNREADABLE
    pins = admission(before, held=held, config=config, request=request, drift=drift, deployment=True)
    if isinstance(pins, Reason):
        return pins
    if before.check.verification is not None:
        return Unsettled(Outcome.ALREADY)
    if now <= request.requested:
        return Reason.EVIDENCE_STALE
    sample = None
    if "deployment" in before.deploy.target:
        try:
            local = capture()
            if local is None:
                return Reason.UNCOVERED
            observed = observe()
        except Exception:  # noqa: BLE001 - unavailable observation
            return Unsettled(Outcome.UNAVAILABLE)
        if type(observed) is not dict:
            return Reason.EVIDENCE_MISSING
        try:
            installed.verify_components(local, observed)
        except ValueError:
            return Reason.PIN_MISMATCH
        if not pins.keys() <= set(installed.COMPONENTS):
            return Reason.UNCOVERED
        sample = InstalledDeployment(request=request, repository=local.repository, commit=local.commit,
                                     at=now, components=dict(local.components))
    try:
        batch = collect()
    except Exception:  # noqa: BLE001 - no result from the injected collector
        return Unsettled(Outcome.UNAVAILABLE)
    if type(batch) is not Collected:
        return Unsettled(Outcome.UNAVAILABLE)
    record = checked(batch.verification, request.requested, int(clock()), expected)
    if isinstance(record, Outcome):
        return Unsettled(record)
    gathered = Gathered(request, batch.checks, batch.pins, sample)
    candidate = before._replace(check=Check(id=request.check, run=request.run, requested=request.requested,
                                             at=record["at"], verification=record))
    verdict = judge(candidate, gathered)
    if verdict in (Reason.EVIDENCE_STALE, Reason.EVIDENCE_MISSING):
        return verdict  # Retry incomplete evidence without spending the pending request.
    if db.in_transaction:
        return Unsettled(Outcome.BUSY)

    def confirm():
        current = snapshot()
        return current == candidate and judge(current, gathered) == verdict

    outcome = save(db, request.check, request.run, request.requested, record, confirm=confirm)
    return verdict if outcome is Outcome.SETTLED else Unsettled(outcome)
