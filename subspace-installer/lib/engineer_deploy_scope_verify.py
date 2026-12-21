"""Fleet-local proof that a done deploy still holds (SUB-DOC-10 revision 6 §1 and §3–§5): one check-now result,
compared with the deploy's own write scope, shows that this fleet runs the plan's pins again, for example before a
recovery or canary resumes after drift. It is pure and unwired: nothing calls it outside tests, it reads and writes no
journal, deploys nothing and defines no stored or exchanged format. It is not client compatibility after a shared
phase, and the display snapshot (§4) is never an input.

    prove(*, receipt, plan, writes, request, found, expected, gathered, drift, max_age, now) -> Proof | Reason

Every input but found is the trusted caller's own, never read back from what the verifier reported:
- receipt: the deploy's done record (engineer_deploys.get), its identity only; it is never changed.
- plan: Plan(id, state, selected, digest), the local plan row as read now and the full target digest the caller holds.
- writes: the deploy's WriteSet (engineer_deploy_executor), the authoritative fleet-local write scope. The pins are
  the plan's selected commits of those components. A shared component is outside it, so a fleet that does not host
  it needs no pin for it.
- request: Request(check, run, requested), the admission: the pair check_now gave and the requested time recorded
  for it.
- found: Row(id, run, requested, at, verification), a private view of the one deploy_checks row as stored, read
  coherently by the caller, verification decoded (null while pending). It must be exactly the admitted check, run and
  requested time; a missing or other run is never proof. It is not check_result's public shape, which has no run.
- expected: the check names a complete result holds (engineer_deploy_check.expected_checks).
- gathered: Gathered(request, checks, pins): the Request a trusted collector gathered for, and {check name: time}
  and {component: time}, when it actually gathered the evidence behind each expected check and each pinned revision.
  Times gathered for another request (a different check, run or requested time) are no evidence for this one. The
  verifier's own at, or any time it reports, never stands in for them. It is trusted as given: the collector, and
  that the verifier used the same samples, are the caller's to ensure; nothing here attests either.
- drift: when the drift this proof answers was seen, or None when there is none; max_age: the caller's own bound in
  seconds (there is no default); now: one clock reading.

It proves (Proof) only when all of these hold, else it names the first failure as a Reason, failing closed:
- RECEIPT: the receipt is a done fleet-scope deploy of this plan and digest.
- PLAN: the plan is still READY, and its selection still has the digest.
- SCOPE: the write set is the exact type, sorted, non-empty, and within the selection's components.
- UNCOVERED: it writes the deployment repository or settings, which a §3 result has no evidence for (a gap, not a
  pass).
- REQUEST: found is this check, run and requested time; PENDING: it has no result yet.
- REUSED: requested is not strictly after drift: a check asked before the drift cannot answer it.
- INVALID or STALE: the result fails engineer_deploy_check's rules for this request, or its at is not found's.
- UNKNOWN: it is not complete (cut down, or a check unknown); UNHEALTHY: a check failed.
- PIN_MISSING or PIN_MISMATCH: a pinned component's observed commit is absent or differs.
- EVIDENCE_MISSING or EVIDENCE_STALE: gathered is not for this request, an expected check or pin has no gather
  time, or one is not strictly after
  requested (so after drift too), at or before the result's at, and within max_age of now. A time equal to the
  request cannot show the evidence was gathered after it, so it is stale.

Not delivered here, for wiring: a trusted collector that stamps gather times, the scope of the verifier's inputs to
the deploy's own configuration, and proof for the deployment repository and settings (UNCOVERED) — each needs an
agreed source before this can be used live.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
from typing import NamedTuple

from engineer_deploy_check import BASELINE, Outcome, checked, keys, stamp
from engineer_deploy_executor import DIGEST, WriteSet
from engineer_deploy_model import DeployState
from engineer_plan_model import PlanState
from engineer_plans import digest


class Reason(str, Enum):
    RECEIPT = "receipt"
    PLAN = "plan"
    SCOPE = "scope"
    UNCOVERED = "uncovered"
    REQUEST = "request"
    PENDING = "pending"
    REUSED = "reused"
    INVALID = "invalid"
    STALE = "stale"
    UNKNOWN = "unknown"
    UNHEALTHY = "unhealthy"
    PIN_MISSING = "pin-missing"
    PIN_MISMATCH = "pin-mismatch"
    EVIDENCE_MISSING = "evidence-missing"
    EVIDENCE_STALE = "evidence-stale"


class Plan(NamedTuple):
    id: int
    state: str
    selected: dict
    digest: str  # the full target digest the caller holds


class Request(NamedTuple):
    check: int
    run: int
    requested: int


class Row(NamedTuple):
    """A private view of one stored deploy_checks row (not check_result's shape)."""
    id: int
    run: int
    requested: int
    at: "int | None"
    verification: "dict | None"


class Gathered(NamedTuple):
    request: Request  # the request the collector gathered for
    checks: Mapping  # {check name: when its evidence was gathered}
    pins: Mapping  # {component: when its running revision was gathered}


@dataclass(frozen=True)
class Proof:
    deploy: int
    key: str
    plan: int
    digest: str
    check: int
    run: int
    requested: int
    at: int
    pins: tuple  # ((component, commit), ...), sorted


def prove(*, receipt, plan, writes, request, found, expected, gathered, drift, max_age, now):
    """Proof, or the Reason it fails (the module docstring). It never raises on what it is given, except a max_age or
    now that is not a time or an expected set without BASELINE, which are the caller's own errors."""
    if stamp(max_age) is None or stamp(now) is None or drift is not None and stamp(drift) is None:
        raise ValueError("max_age, now and drift are times in epoch seconds")
    if type(expected) is not frozenset or not BASELINE <= expected:
        raise ValueError("expected must be the trusted check names, BASELINE included (expected_checks)")
    try:
        return proved(receipt, plan, writes, request, found, expected, gathered, drift, max_age, now)
    except (TypeError, ValueError, KeyError, AttributeError, RecursionError):
        return Reason.INVALID


def proved(receipt, plan, writes, request, found, expected, gathered, drift, max_age, now):
    if (type(plan) is not Plan or type(plan.digest) is not str or not DIGEST.fullmatch(plan.digest)
            or not isinstance(receipt, Mapping) or receipt.get("state") != DeployState.DONE.value
            or receipt.get("scope") != "fleet" or type(plan.id) is not int or receipt.get("plan") != plan.id
            or type(receipt.get("id")) is not int or type(receipt.get("key")) is not str
            or digest(receipt.get("target")) != plan.digest):
        return Reason.RECEIPT
    if plan.state != PlanState.READY.value or digest(plan.selected) != plan.digest:
        return Reason.PLAN
    components = plan.selected.get("components") if isinstance(plan.selected, dict) else None
    if (type(writes) is not WriteSet or type(writes.components) is not tuple or not writes.components
            or list(writes.components) != sorted(set(writes.components)) or not isinstance(components, dict)
            or type(writes.deployment) is not bool or type(writes.settings) is not tuple
            or not all(type(name) is str and isinstance(components.get(name), dict) for name in writes.components)):
        return Reason.SCOPE
    pins = {name: components[name].get("commit") for name in writes.components}
    if not all(type(commit) is str for commit in pins.values()):
        return Reason.SCOPE
    if writes.deployment or writes.settings:
        return Reason.UNCOVERED
    if (type(request) is not Request or not all(stamp(value) is not None for value in request)
            or type(found) is not Row or not all(stamp(value) is not None for value in found[:3])
            or tuple(found[:3]) != tuple(request)):
        return Reason.REQUEST
    if found.verification is None:
        return Reason.PENDING
    if drift is not None and not request.requested > drift:
        return Reason.REUSED
    record = checked(found.verification, request.requested, now, expected)
    if isinstance(record, Outcome):
        return Reason.STALE if record is Outcome.STALE else Reason.INVALID
    if found.at != record["at"]:
        return Reason.STALE
    if record["healthy"] is False:
        return Reason.UNHEALTHY
    if record["healthy"] is not True:
        return Reason.UNKNOWN  # checked() derives true only from complete evidence, never from a cut-down result.
    for name, commit in pins.items():
        if name not in record["revisions"]:
            return Reason.PIN_MISSING
        if record["revisions"][name] != commit:
            return Reason.PIN_MISMATCH
    if type(gathered) is not Gathered or type(gathered.request) is not Request or gathered.request != request:
        return Reason.EVIDENCE_MISSING
    for times, needed in ((gathered.checks, expected), (gathered.pins, pins)):
        if not keys(times, tuple(times) if isinstance(times, dict) else ()) or not set(needed) <= set(times):
            return Reason.EVIDENCE_MISSING
        for name in needed:
            when = stamp(times[name])
            if when is None or when <= request.requested or when > record["at"] or now - when > max_age:
                # After requested is after drift too: REUSED refused a request not after it.
                return Reason.EVIDENCE_STALE
    return Proof(receipt["id"], receipt["key"], plan.id, plan.digest, request.check, request.run, request.requested,
                 record["at"], tuple(sorted(pins.items())))
