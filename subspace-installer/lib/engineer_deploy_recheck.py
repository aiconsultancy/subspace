"""One scoped recheck under the supervisor's installation lock. No timer calls this directly."""

from typing import NamedTuple

from engineer_deploy_check import Outcome, Settlement, checked, transact
from engineer_deploy_proof_reader import Refusal, read
from engineer_deploy_scope_verify import Gathered, InstalledDeployment, Proof, Reason, admission, evaluate, validate
import engineer_installed_pins as installed
from git_source import remote_key


class Settled(NamedTuple):
    verdict: Proof | Reason


class Unsettled(NamedTuple):
    outcome: Outcome | Reason


class Collected(NamedTuple):
    verification: dict
    checks: dict[str, int]  # sample times
    pins: dict[str, int]  # running revision sample times


def settle_and_prove(db, *, deploy, held, config, request, expected, collect, observe, drift, max_age, clock,
                     capture=installed.capture):
    """Only Settled means this call committed. Unsettled(ALREADY) needs a new request.
    A pin mismatch requires intervention or a new rollout, never a blind retry.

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

    before = snapshot()
    if type(before) is Refusal:
        return Unsettled(Outcome.LOCKED if before is Refusal.LOCKED else Reason.UNREADABLE)
    pins = admission(before, held=held, config=config, request=request, drift=drift)
    if isinstance(pins, Reason):
        return Unsettled(pins)
    if before.check.verification is not None:
        return Unsettled(Outcome.ALREADY)
    if now <= request.requested:
        return Unsettled(Reason.EVIDENCE_STALE)
    sample = None
    if "deployment" in before.deploy.target:
        if not pins.keys() <= set(installed.COMPONENTS):
            return Unsettled(Reason.UNCOVERED)
        try:
            local = capture()
        except ValueError:
            return Unsettled(Reason.RECEIPT)
        except OSError:
            return Unsettled(Outcome.UNAVAILABLE)
        if local is None:
            return Unsettled(Reason.UNCOVERED)
        target = before.deploy.target["deployment"]
        if local.commit != target["commit"] or local.repository != remote_key(target["repository"]):
            return Unsettled(Reason.PIN_MISMATCH)
        try:
            observed = observe()
            sampled_at = int(clock())
        except Exception:  # noqa: BLE001 - unavailable observation
            return Unsettled(Outcome.UNAVAILABLE)
        if type(observed) is not dict or not set(installed.COMPONENTS) <= observed.keys():
            return Unsettled(Reason.EVIDENCE_MISSING)
        try:
            installed.verify_components(local, observed)
        except ValueError:
            return Unsettled(Reason.PIN_MISMATCH)
        sample = InstalledDeployment(request=request, repository=local.repository, commit=local.commit,
                                     at=sampled_at, components=dict(local.components))
    try:
        batch = collect()
    except Exception:  # noqa: BLE001 - no result from the injected collector
        return Unsettled(Outcome.UNAVAILABLE)
    if type(batch) is not Collected:
        return Unsettled(Outcome.UNAVAILABLE)
    if db.in_transaction:
        return Unsettled(Outcome.BUSY)
    gathered = Gathered(request=request, checks=batch.checks, pins=batch.pins, deployment=sample)

    def decide():
        current = snapshot()
        if type(current) is Refusal:
            return Outcome.LOCKED if current is Refusal.LOCKED else Outcome.UNAVAILABLE
        scope = admission(current, held=held, config=config, request=request, drift=drift)
        if isinstance(scope, Reason) or current.deploy != before.deploy or current.plan != before.plan:
            return Outcome.STALE
        if current.check.verification is not None:
            return Outcome.ALREADY
        at = int(clock())
        record = checked(batch.verification, request.requested, at, expected)
        if isinstance(record, Outcome):
            return record
        verdict = evaluate(deploy=current.deploy, held=held, pins=scope, request=request, record=record,
                           gathered=gathered, max_age=max_age, now=at)
        if isinstance(verdict, Reason) and verdict not in (Reason.UNHEALTHY, Reason.UNKNOWN):
            return verdict
        return Settlement(record, Settled(verdict))

    result = transact(db, request.check, request.run, request.requested, decide)
    return result if type(result) is Settled else Unsettled(result)
