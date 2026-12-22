"""One scoped recheck under the supervisor's installation lock. No timer calls this directly."""

from dataclasses import dataclass
from typing import Callable, Iterable, NamedTuple

from engineer_checks import CheckReceipt
from engineer_inventory import Host
from engineer_model import ScanResult

from engineer_deploy_check import Outcome, Settlement, checked, transact
from engineer_deploy_proof_reader import Refusal, read
from engineer_deploy_scope_verify import Gathered, InstalledDeployment, Proof, Reason, admission, evaluate, validate
import engineer_installed_pins as installed
from engineer_survey import collect_snapshot
from engineer_verify import run_probe, verify
from engineer_repository_lease import StoreBusy
from engineer_source_cache import CacheBusy
from git_source import remote_key


class Settled(NamedTuple):
    verdict: Proof | Reason


class Unsettled(NamedTuple):
    outcome: Outcome | Reason


class Collected(NamedTuple):
    verification: dict
    checks: dict[str, int]  # sample times
    pins: dict[str, int]  # running revision sample times


@dataclass(frozen=True, kw_only=True)
class FreshChecks:
    """Probe on demand under the installation lock. Never read the periodic report."""

    host: Host
    scan: Callable[[], ScanResult | None]
    migrations: Callable[[], tuple[bool | None, str]]
    sites: Callable[[], Iterable[CheckReceipt]]
    signin: Callable[[], bool | None]
    round_trip: Callable[[], bool | None]

    def __call__(self, config, pins, clock):
        # Conservatively age the entire batch from before the first read, even on a slow fetch.
        started = int(clock())
        snapshot, failure = collect_snapshot(config, self.host)
        if failure is not None:
            raise OSError("deployment repository unavailable")
        # A different fleet may own the shared service. Only judge this admitted write set.
        scoped = snapshot.restricted(pins)
        result = verify(pins, inventory=scoped, scan=run_probe(self.scan), migrations=self.migrations,
                        sites=self.sites, signin=self.signin, round_trip=self.round_trip, clock=clock)
        # A sampled component with an unknown revision is still evidence, even if the result was clipped.
        return Collected(result, {entry["name"]: started for entry in result["checks"]},
                         dict.fromkeys(scoped.report["components"], started))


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
    initial = admission(before, held=held, config=config, request=request, drift=drift)
    if isinstance(initial, Reason):
        return Unsettled(initial)
    if before.check.verification is not None:
        return Unsettled(Outcome.ALREADY)
    if now <= request.requested:
        return Unsettled(Reason.EVIDENCE_STALE)
    sample = None
    if initial.deployment:
        # The receipt and either installed pin may be the oldest observation in this batch.
        sampled_at = int(clock())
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
        # A deployment-only local write still has a non-empty, independently verified installed pair.
        pins = dict(initial.pins)
        if not pins and sample is not None:
            pins = {name: commit for name, (_, commit) in sample.components.items()}
        batch = collect(config, pins, clock)
    except (CacheBusy, StoreBusy):
        return Unsettled(Outcome.BUSY)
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
        verdict = evaluate(deploy=current.deploy, held=held, scope=scope, request=request, record=record,
                           gathered=gathered, max_age=max_age, now=at)
        if isinstance(verdict, Reason) and verdict not in (Reason.UNHEALTHY, Reason.UNKNOWN):
            return verdict
        return Settlement(record, Settled(verdict))

    result = transact(db, request.check, request.run, request.requested, decide)
    return result if type(result) is Settled else Unsettled(result)
