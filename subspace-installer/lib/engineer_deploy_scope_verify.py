"""Fleet-local proof that a done deploy still holds (SUB-DOC-10 revision 6 §1 and §3–§5): one check-now result,
compared with the deploy's own write scope, shows that this fleet runs the plan's pins again, for example before a
recovery or canary resumes after drift. This verifier is pure. It writes no journal,
deploys nothing and defines no stored or exchanged format. It is not client compatibility after a shared phase, and
the display snapshot (§4) is never an input.

    prove(*, snapshot, held, config, request, expected, gathered, drift, max_age, now) -> Proof | Reason

The stored rows come from engineer_deploy_proof_reader.read: its Snapshot (or its own Refusal) is the shape
boundary. The reader has already bounded each field by its store's limit and decoded it to its type (JSON objects,
DeployState, PlanState, a digest key, non-negative integers), so nothing here walks or sizes them again; what is
judged here is what they mean.

The caller's own inputs, never read back from the journal or the verifier; a malformed one is the caller's error and
raises ValueError (so is a snapshot that is neither a Snapshot nor a reader Refusal, or gathered neither a Gathered
nor None):
- held: Held(plan, digest), the plan id and full target digest the caller holds for this deploy, independently of
  any row it reads.
- config: the Engineer settings the deploy was admitted under (not the live ones), checked as the executor checks
  them (check_inventory, engineer_deploys.settings), for engineer_deploy_executor.write_set, the admission's rules.
- request: Request(check, run, requested), the re-proof's identity: the pair check_now gave and the caller's own
  record of its requested time, not a copy from the row.
- expected: the check names a complete result holds (engineer_deploy_check.expected_checks), each a valid check name.
- drift: when the drift this proof answers was seen, or None when there is none; max_age: the caller's own bound in
  seconds (there is no default); now: one clock reading.
- gathered: Gathered(request, checks, pins, deployment), or None: the Request a trusted collector gathered for, and
  {check name: time} and {component: time}, when it actually gathered the evidence behind each expected check and
  each pinned revision. Times gathered for another request are no evidence for this one. The verifier's own at, or
  any time it reports, never stands in for them. It is trusted as given: the collector, and that the verifier used
  the same samples, are the caller's to ensure. For a deployment target the collector also samples the
  installed materialisation (never the remote or survey mirror) for this same request. Its repository and
  commit must match the admitted selection, and its timestamp follows the same rules as component pins.
  components must be the independently observed installed pair, compared with the receipt by the collector.
  Missing evidence gives EVIDENCE_MISSING and a conflicting local origin or commit gives PIN_MISMATCH.

It proves (Proof) only when all of these hold, else it names the first failure as a Reason, failing closed:
- UNREADABLE: the reader refused the whole read (an unavailable journal, or contention).
- RECEIPT: the deploy row was read, is DONE in the fleet scope, of held's plan, its target with held's digest, and
  its phase has a valid done time.
- PLAN: the plan row was read, is held's plan by its own id, is PlanState.READY, and its selection has held's digest.
- UNCOVERED: the target selects settings or lacks the extra sample needed for a deployment target.
- SCOPE: the admission rules give the deploy a write set under config (an unclassified component gives none), and
  the one frozen in its phase_inputs, with its entry, is exactly that. Shared classification is the admission's own
  (engineer_deploys.settings, write_set): a shared component is never in the fleet scope, even on the fleet that
  hosts it. A deployment write additionally requires both local revisions from its materialised receipt.
- REQUEST: the check row was read (none: REQUEST) and its id, run and requested time are exactly request.
- REUSED: requested is not strictly after the deploy's done time and after drift: a check asked before the deploy
  completed, or before the drift, cannot answer it, settled or still pending (check_now coalesces onto a pending
  check). This is a re-proof after done only; the deploy's own verification is neither used nor changed.
- PENDING: it has no result yet.
- INVALID or STALE: the check row was malformed (the reader's MALFORMED), the result fails
  engineer_deploy_check.checked's exact rules for this request, or its at is not the row's.
- EVIDENCE_MISSING or EVIDENCE_STALE: gathered is not for this request, a reported check or pin has no gather
  time, or one is not strictly after requested (so after done and drift too), at or before the at of the check entry
  that used it (the revisions check for a pin), and within max_age of now. A time equal to the request cannot show
  the evidence was gathered after it, so it is stale.
- PIN_MISMATCH: the installed deployment or its materialised local pins differ from the target.
- UNKNOWN: it is not complete (cut down, or a check unknown); UNHEALTHY: a check failed.
- PIN_MISSING or PIN_MISMATCH: a pinned component's observed commit is absent or differs.

Build the named tuples with keywords (Request(check=…, run=…, requested=…)): their fields are all integers, so a
positional mix-up would still type-check.

Its meaning and identity checks are the canonical ones, reused rather than restated: engineer_plans.digest for the
target and selection (an encoding failure is RECEIPT or PLAN), engineer_deploy_executor.write_set and frozen for the
scope, and engineer_deploy_check.checked for the result.

A Proof holds only at now, the moment it was evaluated; nothing here keeps or renews it. A Reason only says the
deploy is not proved now. It is no evidence of a fault and no authority for a recovery, restore or retry.

For a deployment write, gathered.pins and Proof.pins cover the entire installed pair, even
when only one or neither component is in the local write set. Both revisions are installed
locally. Checking them does not grant authority to update a shared service. Component-only
checks use the local write set. The collector ages all samples from the start of the batch.
The result is stamped after collection. A clock reversal can invalidate a batch.

Still needed for live operation:
- an admission that supplies request and held independently (check_now's pair and its own record of the requested
  time, and the plan it deployed), not copies from the rows read;
- where the caller keeps the Engineer settings the deploy was admitted under (config), which nothing records today;
- the scope of the verifier's inputs to the deploy's own configuration;
- a trusted collector of running revisions and proof for settings (UNCOVERED).
"""

from dataclasses import dataclass
from enum import Enum
from typing import NamedTuple

from engineer_config import check_inventory
from engineer_deploy_check import Outcome, checked, require_expected, stamp
from engineer_deploy_executor import DIGEST, frozen, plain, write_set
from engineer_deploy_model import DeployState
from engineer_deploy_proof_reader import Check, Deploy, PlanRow, Refusal, Snapshot
import engineer_deploys as deploys
from engineer_installed_pins import COMPONENTS
from engineer_plan_model import PlanState
from engineer_plans import digest
from fleet_validate import COMMIT_SHA
from git_source import remote_key


class Reason(str, Enum):
    UNREADABLE = "unreadable"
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


class InstalledDeployment(NamedTuple):
    request: Request
    repository: str
    commit: str
    at: int
    components: dict[str, tuple[str, str]]


class Gathered(NamedTuple):
    request: Request  # the request the collector gathered for
    checks: dict  # {check name: when its evidence was gathered}
    pins: dict  # {component: when its running revision was gathered}
    deployment: InstalledDeployment | None = None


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
    pins: tuple  # sorted (component, commit) pairs, both installed components for deployment writes
    deployment_commit: str | None = None


def canonical_digest(value):
    """digest(value), or None when value has no canonical encoding: a JSON value the reader decoded within its byte
    limit can still be one json.dumps refuses, such as nesting deeper than the encoder recurses."""
    try:
        return digest(value)
    except (ValueError, RecursionError):
        return None


def identity(value):
    """Whether value is a Request of exact non-negative integers."""
    return type(value) is Request and all(stamp(field) is not None for field in value)


def validate(*, held, config, request, expected, drift, max_age, now):
    if stamp(max_age) is None or stamp(now) is None or drift is not None and stamp(drift) is None:
        raise ValueError("max_age, now and drift are times in epoch seconds")
    require_expected(expected)
    if type(held) is not Held or stamp(held.plan) is None or not plain(held.digest, DIGEST):
        raise ValueError("held must be a Held plan id and full target digest")
    check_inventory(config)  # Invalid, a ValueError: the same checks the executor's settings pass.
    deploys.settings(config)  # DeployRefused, a ValueError: no fleet name or a malformed shared map.
    if not identity(request):
        raise ValueError("request must be a Request of the check, its run and its requested time")


def validate_target(snapshot, held):
    """Check receipt, ready plan and settings before considering any deployment evidence."""
    deploy, plan, check = snapshot
    if (type(deploy) is not Deploy or deploy.state is not DeployState.DONE or deploy.scope != "fleet"
            or deploy.plan != held.plan or stamp(deploy.phase.get("done")) is None):
        return Reason.RECEIPT
    target_digest = canonical_digest(deploy.target)
    if target_digest is None or target_digest != held.digest:
        return Reason.RECEIPT
    if (type(plan) is not PlanRow or plan.id != held.plan or plan.state is not PlanState.READY
            or plan.selected is None or canonical_digest(plan.selected) != held.digest):
        return Reason.PLAN
    if deploy.target.get("settings", {}) != {}:
        return Reason.UNCOVERED
    return target_digest


class Scope(NamedTuple):
    pins: dict[str, str]
    deployment: bool


def admission(snapshot, *, held, config, request, drift):
    """Return local pins or the refusal that prevents collecting a fresh batch."""
    deploy, _, check = snapshot
    target_digest = validate_target(snapshot, held)
    if isinstance(target_digest, Reason):
        return target_digest
    admitted = write_set(deploy._asdict(), config, target_digest)  # The same target, matched to held and the plan.
    entry, writes = frozen(deploy.phase_inputs)
    if admitted is None or entry is None or writes != admitted:
        return Reason.SCOPE  # A deployment or settings flag frozen for a component-only target included.
    pins = {name: deploy.target["components"][name]["commit"] for name in writes.components}
    if type(check) is not Check:
        return Reason.INVALID if check is Refusal.MALFORMED else Reason.REQUEST
    if Request(check=check.id, run=check.run, requested=check.requested) != request:
        return Reason.REQUEST
    if not request.requested > deploy.phase["done"] or drift is not None and not request.requested > drift:
        return Reason.REUSED  # Pending or not: a check coalesced onto an earlier request never answers this one.
    if writes.deployment and not pins.keys() <= set(COMPONENTS):
        return Reason.UNCOVERED
    return Scope(pins=pins, deployment=writes.deployment)


def prove(*, snapshot, held, config, request, expected, gathered, drift, max_age, now):
    """Proof, or the Reason it fails (the module docstring). Only the caller's own inputs raise, ValueError."""
    validate(held=held, config=config, request=request, expected=expected, drift=drift, max_age=max_age, now=now)
    if type(snapshot) is not Snapshot and type(snapshot) is not Refusal:
        raise ValueError("snapshot must be engineer_deploy_proof_reader.read's Snapshot or Refusal")
    if gathered is not None and type(gathered) is not Gathered:
        raise ValueError("gathered must be a Gathered or None")
    if type(snapshot) is Refusal:
        return Reason.UNREADABLE
    deploy, _, check = snapshot
    sample = gathered.deployment if gathered is not None else None
    if type(deploy) is Deploy and "deployment" in deploy.target and type(sample) is not InstalledDeployment:
        refusal = validate_target(snapshot, held)
        return refusal if isinstance(refusal, Reason) else Reason.UNCOVERED
    scope = admission(snapshot, held=held, config=config, request=request, drift=drift)
    if isinstance(scope, Reason):
        return scope
    if check.verification is None:
        return Reason.PENDING
    record = checked(check.verification, request.requested, now, expected)
    if isinstance(record, Outcome):
        return Reason.STALE if record is Outcome.STALE else Reason.INVALID
    if check.at != record["at"]:
        return Reason.STALE
    return evaluate(deploy=deploy, held=held, scope=scope, request=request, record=record, gathered=gathered,
                    max_age=max_age, now=now)


def running_pins(scope, sample, target):
    """The same running set for collection and judgement. A deployment always installs the pair."""
    if not scope.deployment:
        return dict(scope.pins)
    if type(sample) is not InstalledDeployment:
        return Reason.UNCOVERED
    if type(sample.components) is not dict or set(sample.components) != set(COMPONENTS):
        return Reason.EVIDENCE_MISSING
    pins = {}
    for name, pair in sample.components.items():
        if (type(pair) is not tuple or len(pair) != 2 or type(pair[0]) is not str or not remote_key(pair[0])
                or type(pair[1]) is not str or not COMMIT_SHA.fullmatch(pair[1])):
            return Reason.EVIDENCE_MISSING
        pins[name] = pair[1]
    for name, commit in scope.pins.items():
        repo = target["components"][name]["repository"]
        if sample.components.get(name) != (remote_key(repo), commit):
            return Reason.PIN_MISMATCH
    return pins


def evaluate(*, deploy, held, scope, request, record, gathered, max_age, now):
    """Judge one checked record against its admitted local scope, including evidence behind negative results."""
    if gathered is None or not identity(gathered.request) or gathered.request != request:
        return Reason.EVIDENCE_MISSING
    used = {entry["name"]: entry["at"] for entry in record["checks"]}
    revision_at = used.get("revisions", record["at"])
    sample = gathered.deployment if scope.deployment else None
    pins = running_pins(scope, sample, deploy.target)
    if isinstance(pins, Reason):
        return pins

    def fresh(value, limit):
        return stamp(value) is not None and request.requested < value <= limit and 0 <= now - value <= max_age

    evidence = [(gathered.checks, used), (gathered.pins, dict.fromkeys(pins, revision_at))]
    for times, limits in evidence:
        if type(times) is not dict or any(name not in times for name in limits):
            return Reason.EVIDENCE_MISSING
        for name, limit in limits.items():
            if not fresh(times[name], limit):
                # After requested is after done and drift too: REUSED refused a request not after both.
                return Reason.EVIDENCE_STALE
    if sample is not None and not fresh(sample.at, revision_at):
        return Reason.EVIDENCE_STALE
    if sample is not None:
        pin = deploy.target["deployment"]
        if not identity(sample.request) or sample.request != request:
            return Reason.EVIDENCE_MISSING
        if (type(sample.repository) is not str or type(sample.commit) is not str
                or remote_key(sample.repository) != remote_key(pin["repository"]) or sample.commit != pin["commit"]):
            return Reason.PIN_MISMATCH
    if any(name in record["revisions"] and record["revisions"][name] != commit for name, commit in pins.items()):
        return Reason.PIN_MISMATCH
    if record["healthy"] is False:
        return Reason.UNHEALTHY
    if record["healthy"] is not True:
        return Reason.UNKNOWN  # checked() derives true only from complete evidence, never from a cut-down result.
    if not pins.keys() <= record["revisions"].keys():
        return Reason.PIN_MISSING
    return Proof(deploy=deploy.id, key=deploy.key, plan=held.plan, digest=held.digest, check=request.check,
                 run=request.run, requested=request.requested, at=record["at"], pins=tuple(sorted(pins.items())),
                 deployment_commit=sample.commit if sample else None)
