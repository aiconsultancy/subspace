"""Fleet-local proof that a done deploy still holds (SUB-DOC-10 revision 6 §1 and §3–§5): one check-now result,
compared with the deploy's own write scope, shows that this fleet runs the plan's pins again, for example before a
recovery or canary resumes after drift. It is pure and unwired: nothing calls it outside tests, it reads and writes no
journal, deploys nothing and defines no stored or exchanged format. It is not client compatibility after a shared
phase, and the display snapshot (§4) is never an input.

    prove(*, receipt, held, plan, config, request, found, expected, gathered, drift, max_age, now) -> Proof | Reason

The caller's own inputs, never read back from what the verifier reported; a malformed one is the caller's error and
raises ValueError. So is a wrapper of the wrong type for stored data (plan not a Plan or None, found not a Row or
None, gathered not a Gathered or None); the fields inside a wrapper of the right type are stored data, judged.
- held: Held(plan, digest), the plan id and full target digest the caller holds for this deploy, independently of
  any row it reads.
- config: the Engineer settings the deploy was admitted under (not the live ones), checked as the executor checks
  them (check_inventory, engineer_deploys.settings), for engineer_deploy_executor.write_set, the admission's rules.
- request: Request(check, run, requested), the re-proof's identity: the pair check_now gave and the caller's own
  record of its requested time, not a copy from the row.
- expected: the check names a complete result holds (engineer_deploy_check.expected_checks), each a valid check
  name.
- drift: when the drift this proof answers was seen, or None when there is none; max_age: the caller's own bound in
  seconds (there is no default); now: one clock reading.

Stored and gathered data, judged: anything malformed in it is a Reason, never an exception.
- plan: the plan row as read now (engineer_plans.Plan, from PlanStore.get(held.plan)), or None when there is none.
  Its own id, state and selection are judged, never copied from held.
- receipt: the deploy's done record (engineer_deploys.get), never changed. Its phase["done"] is when it completed,
  and its phase_inputs hold the write set the executor froze at admission (engineer_deploy_executor.frozen). That
  must equal write_set(receipt, config) exactly, so a narrower frozen set cannot drop a local pin; the pins are the
  target's commits of its components. A shared component is never in the fleet scope, even on the fleet that hosts
  it (it is verify-only there), so it needs no pin here.
- found: Row(request, at, verification), a private view of the one deploy_checks row as stored, its id, run and
  requested columns as a Request and verification decoded (null while pending), or None when there is no row. It is
  not check_result's public shape, which has no run.
- gathered: Gathered(request, checks, pins), or None: the Request a trusted collector gathered for, and
  {check name: time} and {component: time}, when it actually gathered the evidence behind each expected check and
  each pinned revision. Times gathered for another request are no evidence for this one. The verifier's own at, or
  any time it reports, never stands in for them. It is trusted as given: the collector, and that the verifier used
  the same samples, are the caller's to ensure; nothing here attests either.
- The result itself is judged by engineer_deploy_check.checked, the settlement's own validation.

It proves (Proof) only when all of these hold, else it names the first failure as a Reason, failing closed:
- RECEIPT: the receipt is a done fleet-scope deploy of held's plan, its target a JSON object exactly as the plan
  store holds one (engineer_plans.stored_digest, bounded before it serializes) with held's digest, with a valid
  phase["done"] time.
- PLAN: the row exists, is held's plan by its own id, its state is PlanState.READY itself, and its selection is such
  a stored JSON object with held's digest.
- UNCOVERED: the target selects the deployment repository or any settings, which a §3 result has no evidence for (a
  gap, not a pass). It is decided from the target's keys after the stored-object and digest checks above, and
  before the admission's classification (write_set) reads those values.
- SCOPE: the admission rules give the receipt a write set under config (an unclassified component gives none), the
  frozen one has its sizes (checked by length before it is decoded), and decoded with its entry it is exactly that.
  Shared classification is the admission's own (engineer_deploys.settings, write_set), inherited as is and not
  normalized again here.
- REQUEST: found is a row whose request is exactly this one.
- REUSED: requested is not strictly after the receipt's done time and after drift: a check asked before the deploy
  completed, or before the drift, cannot answer it, settled or still pending (check_now coalesces onto a pending
  check). This is a re-proof after done only; the deploy's own verification in the receipt is neither used nor
  changed.
- PENDING: it has no result yet.
- INVALID or STALE: the result's shape is past any stored result's (bounded(), by counts and raw lengths before
  anything is copied or encoded), it fails engineer_deploy_check.checked's exact rules for this request, or its at is
  not found's (an exact integer). A result over RESULT_LIMIT is INVALID; one the verifier cut down is UNKNOWN.
- UNKNOWN: it is not complete (cut down, or a check unknown); UNHEALTHY: a check failed.
- PIN_MISSING or PIN_MISMATCH: a pinned component's observed commit is absent or differs.
- EVIDENCE_MISSING or EVIDENCE_STALE: gathered is not for this request, an expected check or pin has no gather
  time, or one is not strictly after requested (so after done and drift too), at or before the at of the check entry
  that used it (the revisions check for a pin), and within max_age of now. A time equal to the request cannot show
  the evidence was gathered after it, so it is stale.

Build the named tuples with keywords (Request(check=…, run=…, requested=…)): their fields are all integers, so a
positional mix-up would still type-check.

A Proof holds only at now, the moment it was evaluated; nothing here keeps or renews it. A Reason only says the
deploy is not proved now. It is no evidence of a fault and no authority for a recovery, restore or retry.

Not delivered here, for wiring, each needing an agreed source before this can be used live:
- a trusted producer of gather times. engineer_verify.verify stamps every check with the time it ran, so today a gather
  time exists only for samples collected first and handed to it; honest per-probe completion stamps would be a
  producer change;
- an admission that supplies request independently (check_now's pair and its own record of the requested time), not
  a copy from the result row, and a coherent read of the receipt, its scope and that row;
- where the caller keeps the Engineer settings the deploy was admitted under (config), which nothing records today;
- the scope of the verifier's inputs to the deploy's own configuration;
- proof for the deployment repository and settings (UNCOVERED).
"""

from dataclasses import dataclass
from enum import Enum
from typing import NamedTuple

from engineer_config import check_inventory
from engineer_deploy_check import BASELINE, CHECKS, RESULT_KEYS, Outcome, checked, require_expected, stamp
from engineer_deploy_executor import DIGEST, WriteSet, frozen, plain, write_set
from engineer_deploy_model import DeployState
import engineer_deploys as deploys
from engineer_plan_model import PlanState
from engineer_plans import Plan, stored_digest
from engineer_verify import OBSERVED, RESULT_LIMIT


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


class Held(NamedTuple):
    plan: int  # the plan id the caller holds for this deploy
    digest: str  # its full target digest


class Request(NamedTuple):
    check: int
    run: int
    requested: int


class Row(NamedTuple):
    """A private view of one stored deploy_checks row (not check_result's shape)."""
    request: Request  # its id, run and requested columns
    at: "int | None"
    verification: "dict | None"


class Gathered(NamedTuple):
    request: Request  # the request the collector gathered for
    checks: dict  # {check name: when its evidence was gathered}
    pins: dict  # {component: when its running revision was gathered}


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


# Shape bounds of a stored §3 result, checked by counts and raw lengths before checked() copies or encodes it. A
# revision takes at least '"a":"<40 hex>",' of RESULT_LIMIT; checked() keeps at most CHECKS site checks besides the
# baseline and one "site:*"; names and commits are at most 64 characters (COMPONENT_NAME, COMMIT), a check name 69
# ("site:" and 64, CHECK_NAME), and observed text OBSERVED bytes, so as many characters.
REVISIONS = RESULT_LIMIT // len('"a":"' + "0" * 40 + '",')
ENTRIES = CHECKS + len(BASELINE) + 1
NAME, CHECK = 64, len("site:") + 64


def bounded(result):
    """Whether result is within the shape any stored result has, by counts and raw lengths only (no copy, no
    encoding); checked() still judges its exact bytes and meaning."""
    if type(result) is not dict or len(result) > len(RESULT_KEYS) + 1:
        return False
    revisions, checks = result.get("revisions"), result.get("checks")
    if (type(revisions) is not dict or len(revisions) > REVISIONS or type(checks) is not list
            or len(checks) > ENTRIES):
        return False
    if not all(type(name) is str and len(name) <= NAME and type(commit) is str and len(commit) <= NAME
               for name, commit in revisions.items()):
        return False
    return all(type(entry) is dict and len(entry) <= 4 and type(entry.get("name")) is str
               and len(entry["name"]) <= CHECK and type(entry.get("observed")) is str
               and len(entry["observed"]) <= OBSERVED for entry in checks)


def sized(inputs, admitted):
    """Whether phase_inputs holds a write set of the admitted one's size, by lengths only, before frozen() copies it."""
    raw = inputs.get("writes") if type(inputs) is dict else None
    return (type(raw) is dict and len(raw) == len(WriteSet._fields)
            and type(raw.get("components")) is list and len(raw["components"]) == len(admitted.components)
            and type(raw.get("settings")) is list and len(raw["settings"]) == len(admitted.settings))


def identity(value):
    """Whether value is a Request of exact non-negative integers."""
    return type(value) is Request and all(stamp(field) is not None for field in value)


def prove(*, receipt, held, plan, config, request, found, expected, gathered, drift, max_age, now):
    """Proof, or the Reason it fails (the module docstring). Only the caller's own inputs raise, ValueError."""
    if stamp(max_age) is None or stamp(now) is None or drift is not None and stamp(drift) is None:
        raise ValueError("max_age, now and drift are times in epoch seconds")
    require_expected(expected)
    if type(held) is not Held or stamp(held.plan) is None or not plain(held.digest, DIGEST):
        raise ValueError("held must be a Held plan id and full target digest")
    if plan is not None and type(plan) is not Plan:
        raise ValueError("plan must be the engineer_plans.Plan row as read, or None")
    check_inventory(config)  # Invalid, a ValueError: the same checks the executor's settings pass.
    deploys.settings(config)  # DeployRefused, a ValueError: no fleet name or a malformed shared map.
    if not identity(request):
        raise ValueError("request must be a Request of the check, its run and its requested time")
    if found is not None and type(found) is not Row or gathered is not None and type(gathered) is not Gathered:
        raise ValueError("found must be a Row or None, and gathered a Gathered or None")
    if (type(receipt) is not dict or receipt.get("state") != DeployState.DONE.value
            or receipt.get("scope") != "fleet" or stamp(receipt.get("id")) is None
            or not plain(receipt.get("key"), DIGEST) or stamp(receipt.get("plan")) != held.plan
            or stored_digest(receipt.get("target")) != held.digest or type(receipt.get("phase")) is not dict
            or stamp(receipt["phase"].get("done")) is None):
        return Reason.RECEIPT
    if (plan is None or stamp(plan.id) != held.plan or plan.state is not PlanState.READY
            or stored_digest(plan.selected) != held.digest):
        return Reason.PLAN
    if "deployment" in receipt["target"] or receipt["target"].get("settings", {}) != {}:
        return Reason.UNCOVERED  # Refused unread: write_set is never handed values this proof cannot cover.
    admitted = write_set(receipt, config)
    if admitted is None or not sized(receipt.get("phase_inputs"), admitted):
        return Reason.SCOPE
    entry, writes = frozen(receipt["phase_inputs"])
    if entry is None or writes != admitted:
        return Reason.SCOPE  # A deployment or settings flag frozen for a component-only target included.
    pins = {name: receipt["target"]["components"][name]["commit"] for name in writes.components}
    if found is None or not identity(found.request) or found.request != request:
        return Reason.REQUEST
    if not request.requested > receipt["phase"]["done"] or drift is not None and not request.requested > drift:
        return Reason.REUSED  # Pending or not: a check coalesced onto an earlier request never answers this one.
    if found.verification is None:
        return Reason.PENDING
    if not bounded(found.verification):
        return Reason.INVALID  # More than any stored result can hold: refused before checked() reads it.
    record = checked(found.verification, request.requested, now, expected)
    if isinstance(record, Outcome):
        return Reason.STALE if record is Outcome.STALE else Reason.INVALID
    if stamp(found.at) != record["at"]:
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
    if gathered is None or not identity(gathered.request) or gathered.request != request:
        return Reason.EVIDENCE_MISSING
    used = {entry["name"]: entry["at"] for entry in record["checks"]}  # Complete: every expected check is there.
    for times, limits in ((gathered.checks, {name: used[name] for name in expected}),
                          (gathered.pins, dict.fromkeys(pins, used["revisions"]))):
        if type(times) is not dict or any(name not in times for name in limits):
            return Reason.EVIDENCE_MISSING
        for name, limit in limits.items():
            when = stamp(times[name])
            if when is None or not request.requested < when <= limit or now - when > max_age:
                # After requested is after done and drift too: REUSED refused a request not after both.
                return Reason.EVIDENCE_STALE
    return Proof(deploy=receipt["id"], key=receipt["key"], plan=held.plan, digest=held.digest, check=request.check,
                 run=request.run, requested=request.requested, at=record["at"], pins=tuple(sorted(pins.items())))
