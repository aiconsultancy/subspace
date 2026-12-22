"""Fleet-local proof that a done deploy still holds (SUB-DOC-10 revision 6 §1 and §3–§5): one check-now result,
compared with the deploy's own write scope, shows that this fleet runs the plan's pins again, for example before a
recovery or canary resumes after drift. prove is pure. settle_and_prove settles a check,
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

It proves (Proof) only when all of these hold, else it names the first failure as a Reason, failing closed:
- UNREADABLE: the reader refused the whole read (an unavailable journal, or contention).
- RECEIPT: the deploy row was read, is DONE in the fleet scope, of held's plan, its target with held's digest, and
  its phase has a valid done time.
- PLAN: the plan row was read, is held's plan by its own id, is PlanState.READY, and its selection has held's digest.
- UNCOVERED: the target selects settings or lacks the extra sample needed for a deployment target.
- SCOPE: the admission rules give the deploy a write set under config (an unclassified component gives none), and
  the one frozen in its phase_inputs, with its entry, is exactly that. Shared classification is the admission's own
  (engineer_deploys.settings, write_set): a shared component is never in the fleet scope, even on the fleet that
  hosts it, so it needs no pin here. The pins are the target's commits of the write set's components.
- REQUEST: the check row was read (none: REQUEST) and its id, run and requested time are exactly request.
- REUSED: requested is not strictly after the deploy's done time and after drift: a check asked before the deploy
  completed, or before the drift, cannot answer it, settled or still pending (check_now coalesces onto a pending
  check). This is a re-proof after done only; the deploy's own verification is neither used nor changed.
- PENDING: it has no result yet.
- INVALID or STALE: the check row was malformed (the reader's MALFORMED), the result fails
  engineer_deploy_check.checked's exact rules for this request, or its at is not the row's.
- UNKNOWN: it is not complete (cut down, or a check unknown); UNHEALTHY: a check failed.
- PIN_MISSING or PIN_MISMATCH: a pinned component's observed commit is absent or differs.
- EVIDENCE_MISSING or EVIDENCE_STALE: gathered is not for this request, an expected check or pin has no gather
  time, or one is not strictly after requested (so after done and drift too), at or before the at of the check entry
  that used it (the revisions check for a pin), and within max_age of now. A time equal to the request cannot show
  the evidence was gathered after it, so it is stale.

Build the named tuples with keywords (Request(check=…, run=…, requested=…)): their fields are all integers, so a
positional mix-up would still type-check.

Its meaning and identity checks are the canonical ones, reused rather than restated: engineer_plans.digest for the
target and selection (an encoding failure is RECEIPT or PLAN), engineer_deploy_executor.write_set and frozen for the
scope, and engineer_deploy_check.checked for the result.

A Proof holds only at now, the moment it was evaluated; nothing here keeps or renews it. A Reason only says the
deploy is not proved now. It is no evidence of a fault and no authority for a recovery, restore or retry.

Not delivered here, for wiring, each needing an agreed source before this can be used live:
- a trusted producer of gather times. engineer_verify.verify stamps every check with the time it ran, so today a gather
  time exists only for samples collected first and handed to it; honest per-probe completion stamps would be a
  producer change;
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
from engineer_deploy_check import Outcome, _settle_collected, checked, require_expected, stamp
from engineer_deploy_executor import DIGEST, frozen, plain, write_set
from engineer_deploy_model import DeployState
from engineer_deploy_proof_reader import Check, Deploy, PlanRow, Refusal, Snapshot, read
import engineer_deploys as deploys
import engineer_installed_pins as installed
from engineer_plan_model import PlanState
from engineer_plans import digest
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
    pins: tuple  # ((component, commit), ...), sorted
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


def prove(*, snapshot, held, config, request, expected, gathered, drift, max_age, now):
    """Proof, or the Reason it fails (the module docstring). Only the caller's own inputs raise, ValueError."""
    if stamp(max_age) is None or stamp(now) is None or drift is not None and stamp(drift) is None:
        raise ValueError("max_age, now and drift are times in epoch seconds")
    require_expected(expected)
    if type(held) is not Held or stamp(held.plan) is None or not plain(held.digest, DIGEST):
        raise ValueError("held must be a Held plan id and full target digest")
    check_inventory(config)  # Invalid, a ValueError: the same checks the executor's settings pass.
    deploys.settings(config)  # DeployRefused, a ValueError: no fleet name or a malformed shared map.
    if not identity(request):
        raise ValueError("request must be a Request of the check, its run and its requested time")
    if type(snapshot) is not Snapshot and type(snapshot) is not Refusal:
        raise ValueError("snapshot must be engineer_deploy_proof_reader.read's Snapshot or Refusal")
    if gathered is not None and type(gathered) is not Gathered:
        raise ValueError("gathered must be a Gathered or None")
    if type(snapshot) is Refusal:
        return Reason.UNREADABLE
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
    sample = None
    if "deployment" in deploy.target:
        if gathered is None or type(gathered.deployment) is not InstalledDeployment:
            return Reason.UNCOVERED
        sample = gathered.deployment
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
    if check.verification is None:
        return Reason.PENDING
    record = checked(check.verification, request.requested, now, expected)
    if isinstance(record, Outcome):
        return Reason.STALE if record is Outcome.STALE else Reason.INVALID
    if check.at != record["at"]:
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

    def fresh(value, limit):
        when = stamp(value)
        return when is not None and request.requested < when <= limit and now - when <= max_age

    if sample is not None:
        pin = deploy.target["deployment"]
        if not identity(sample.request) or sample.request != request:
            return Reason.EVIDENCE_MISSING
        if (type(sample.repository) is not str or type(sample.commit) is not str
                or remote_key(sample.repository) != remote_key(pin["repository"]) or sample.commit != pin["commit"]):
            return Reason.PIN_MISMATCH
        if not fresh(sample.at, used["revisions"]):
            return Reason.EVIDENCE_STALE
    evidence = [(gathered.checks, {name: used[name] for name in expected}),
                (gathered.pins, dict.fromkeys(pins, used["revisions"]))]
    for times, limits in evidence:
        if type(times) is not dict or any(name not in times for name in limits):
            return Reason.EVIDENCE_MISSING
        for name, limit in limits.items():
            if not fresh(times[name], limit):
                # After requested is after done and drift too: REUSED refused a request not after both.
                return Reason.EVIDENCE_STALE
    return Proof(deploy=deploy.id, key=deploy.key, plan=held.plan, digest=held.digest, check=request.check,
                 run=request.run, requested=request.requested, at=record["at"], pins=tuple(sorted(pins.items())),
                 deployment_commit=sample.commit if sample else None)


def settle_and_prove(db, *, deploy, held, config, request, expected, collect, drift, max_age, clock):
    """Under the installation lock, settle and re-read once. A loser or restart needs a new request.

    collect must gather fresh evidence for this request. The receipt is sampled before those probes,
    independently of the survey. Neither a matching stored result nor a remote head replaces this batch.
    """
    if not identity(request):
        raise ValueError("Invalid check request")
    receipt = None

    def batch():
        nonlocal receipt
        if config.get("deploymentRepositoryUrl"):
            at = int(clock())
            receipt = (at, installed.capture())
        return collect()

    outcome, won = _settle_collected(db, request.check, batch, expected=expected, clock=clock)
    if won is None:
        return outcome, None
    if Request(won.check, won.run, won.requested) != request:
        return outcome, Reason.REQUEST
    snapshot = read(db, deploy=deploy, plan=held.plan, check=request.check)
    if type(snapshot) is Refusal:
        return outcome, Reason.UNREADABLE
    row = snapshot.check
    if type(row) is not Check or row.verification != won.verification:
        return outcome, Reason.INVALID
    sample = None
    if receipt and receipt[1] and type(snapshot.deploy) is Deploy and "deployment" in snapshot.deploy.target:
        at, local = receipt
        sample = InstalledDeployment(request, local.repository, local.commit, at)
    gathered = Gathered(request, won.samples["checks"], won.samples["pins"], sample)
    result = prove(snapshot=snapshot, held=held, config=config, request=request, expected=expected,
                   gathered=gathered, drift=drift, max_age=max_age, now=int(clock()))
    if type(result) is Proof and sample is not None:
        for name, pin in snapshot.deploy.target.get("components", {}).items():
            if local.components.get(name) != (remote_key(pin["repository"]), pin["commit"]):
                return outcome, Reason.PIN_MISMATCH
    return outcome, result
