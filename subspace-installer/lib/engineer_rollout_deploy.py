"""Connect the rollout coordinator to the deployment journal and status readers.

Check requests have both a journal run id and a check id. The coordinator persists the run id.
Authorisation is checked inside the admission transaction. Refusals leave the target pending.

A fresh proof for a drifted canary's done deploy (SUB-DOC-10 §3, proof timing) reaches the rollout only through
accept_proof:

    record.accept_proof(db, result, ProofContext(rollout, rollout_key, receipt, key, attempt, drift, held, request))

Caller preconditions (agreed with stream A, not checked here): the lock-owning A supervisor calls settle_and_prove
itself and synchronously hands over only that call's own result, with the context it made the call for. Value types
and stored results are not provenance. The supervisor calls discard_proofs() when it loses that ownership; a proof
also ends with the process. Outcome.ALREADY or any other loss needs a fresh check, never a redeploy or a write.

B takes a Settled(Proof) naming exactly that context, requested after the drift and verified after the request, and
rechecks it on every use in one read of the main schema, never inside a transaction the caller has open: the done
fleet deploy row and its attempt, the READY plan, the committed healthy check showing the proof's pins, and this
fleet's own canary target in that exact rollout (id and key, plan and digest), with that key, attempt and drift,
failed or healed by a proof, and requested after the latest observation of other pins the target records. A proof
lives at most max_age from its request. get() shows its time and pins on the unchanged done receipt. While no proof
holds, a canary target that records a drift its receipt predates publishes no run: an old receipt never stands in
for a recheck; receipt_identity() still lets the member see a later drift. Nothing is written to A's rows and
nothing private is published.
"""

from enum import Enum
import json
import sqlite3
import time
from typing import NamedTuple

import engineer_deploy_status as status
import engineer_deploys
from engineer_deploy_model import DeployState
from engineer_deploy_proof_reader import MAX_ID, Check, Deploy, PlanRow, Refusal, read
from engineer_deploy_recheck import Settled
from engineer_deploy_scope_verify import Held, Proof, Request
from engineer_journal import contention
from engineer_plan_model import PlanState
from engineer_plans import digest
from engineer_rollout_coordinator import RUN_FIELDS, SubmitRefused
from engineer_rollout_model import FINAL, FINAL_ROLLOUT

FINAL_STATES = frozenset(state.value for state in FINAL)


class ProofContext(NamedTuple):
    """What one lock-held recheck was made for: the local rollout (id and key) whose canary target it answers, A's
    done deploy row with its key and attempt, the drift time it answers, the READY plan held and the check request."""
    rollout: int
    rollout_key: str
    receipt: int
    key: str
    attempt: int
    drift: int
    held: Held
    request: Request


class Handoff(Enum):
    """accept_proof's answer: only TAKEN is true. UNREADABLE (contention, or a transaction the caller has open) may
    be handed over again; REFUSED never holds."""
    TAKEN = "taken"
    REFUSED = "refused"
    UNREADABLE = "unreadable"

    def __bool__(self):
        return self is Handoff.TAKEN


class View(NamedTuple):
    """One coherent read of everything a proof rests on."""
    found: object  # engineer_deploy_proof_reader.Snapshot
    attempts: object
    rollout: tuple  # (key, plan, target_digest, state, waves, shared_at), or None
    target: tuple  # (state, deploy_key, verification), or None


ROLLOUT = ("SELECT r.key, r.plan, r.target_digest, r.state, r.waves, r.shared_at, t.state, t.deploy_key, "
           "t.verification, (SELECT attempts FROM main.deploys WHERE id = :deploy) FROM main.rollouts r "
           "LEFT JOIN main.rollout_targets t ON t.rollout = r.id AND t.target = :fleet WHERE r.id = :rollout")
DRIFTED = ("SELECT t.state, t.verification, r.waves FROM main.rollouts r JOIN main.rollout_targets t "
           "ON t.rollout = r.id WHERE t.target = ? AND t.deploy_key = ?")


def decoded(text):
    """A JSON column's value, or None when it is absent or not JSON."""
    try:
        return json.loads(text) if isinstance(text, str) else None
    except (ValueError, RecursionError):
        return None


def identifier(value):
    return type(value) is int and 1 <= value <= MAX_ID


def well_formed(context):
    return (type(context) is ProofContext and identifier(context.rollout) and type(context.rollout_key) is str
            and 0 < len(context.rollout_key) <= 256 and identifier(context.receipt) and type(context.key) is str
            and bool(context.key) and identifier(context.attempt) and type(context.drift) is int
            and 0 <= context.drift <= MAX_ID and type(context.held) is Held and identifier(context.held.plan)
            and type(context.held.digest) is str and type(context.request) is Request
            and all(type(part) is int and 0 <= part <= MAX_ID for part in context.request))


def canary(waves, fleet):
    """Whether fleet is in the first wave of a stored waves column."""
    waves = decoded(waves)
    return type(waves) is list and bool(waves) and type(waves[0]) is list and fleet in waves[0]


def view(db, context, fleet):
    """The View for context, or Handoff.UNREADABLE: never inside the caller's open transaction, which may yet roll
    back, and never across commits. It begins and rolls back its own read transaction only."""
    if db.in_transaction:
        return Handoff.UNREADABLE
    try:
        db.execute("BEGIN")
        try:
            found = read(db, deploy=context.receipt, plan=context.held.plan, check=context.request.check)
            if found is Refusal.LOCKED:
                return Handoff.UNREADABLE
            if type(found) is Refusal:
                return View(found, None, None, None)
            row = db.execute(ROLLOUT, {"deploy": context.receipt, "fleet": fleet,
                                       "rollout": context.rollout}).fetchone()
        finally:
            db.rollback()
    except sqlite3.OperationalError as error:
        if contention(error):
            return Handoff.UNREADABLE
        return View(Refusal.UNAVAILABLE, None, None, None)
    if row is None:
        return View(found, None, None, None)
    return View(found, row[9], row[:6], None if row[6] is None else row[6:9])


def holds(context, proof, fleet, seen, now, max_age):
    """Whether seen (a View) still says what proof does for context, now."""
    deploy, plan, check = (seen.found if not isinstance(seen.found, Refusal) else (None, None, None))
    if proof.at > now or now - context.request.requested > max_age or seen.rollout is None or seen.target is None:
        return False
    if (type(deploy) is not Deploy or (deploy.id, deploy.key, deploy.scope, deploy.state, deploy.plan)
            != (context.receipt, context.key, "fleet", DeployState.DONE, context.held.plan)
            or digest(deploy.target) != context.held.digest or seen.attempts != context.attempt):
        return False
    if (type(plan) is not PlanRow or plan.state is not PlanState.READY or plan.selected is None
            or digest(plan.selected) != context.held.digest):
        return False
    result = check.verification if type(check) is Check else None
    revisions = result.get("revisions") if type(result) is dict else None
    if (type(revisions) is not dict or (check.run, check.requested, check.at) != (*context.request[1:], proof.at)
            or result.get("healthy") is not True or result.get("at") != proof.at or result.get("truncated")
            or any(revisions.get(name) != commit for name, commit in proof.pins)):
        return False
    key, plan_id, target_digest, state, waves, shared_at = seen.rollout
    if ((key, plan_id, target_digest) != (context.rollout_key, *context.held) or state in FINAL_STATES
            or not canary(waves, fleet)):
        return False
    if shared_at is not None and not (type(shared_at) is int and context.request.requested > shared_at):
        return False  # Once the shared components are deployed, only a check requested since then proves anything.
    target, deploy_key, verification = seen.target
    verification = decoded(verification)
    if (deploy_key != context.key or type(verification) is not dict or verification.get("attempt") != context.attempt
            or type(verification.get("attempt")) is not int or verification.get("driftAt") != context.drift
            or type(verification.get("driftAt")) is not int):
        return False
    floor, cutoff = verification.get("at"), verification.get("unhealthyAt")
    if cutoff is not None and not (type(cutoff) is int and context.request.requested > cutoff):
        return False  # The fleet was seen off its pins after this check was requested.
    return target == "failed" or target == "healthy" and (type(floor) is not int or floor <= proof.at)


class WinningProofs:
    """The proofs accept_proof took, by consuming rollout (id, key) and deploy key. In memory only."""

    def __init__(self, fleet, clock=time.time, max_age=15 * 60):
        self.fleet, self.clock, self.max_age = fleet, clock, max_age
        self._proofs = {}

    def discard(self):
        self._proofs.clear()

    def requested(self, key, consumer, attempt):
        """When the check behind the proof held for key, consumer (its rollout id and key) and attempt was
        requested, or None. Local only, for the member's own drift cutoff."""
        if type(consumer) is not tuple or len(consumer) != 2:
            return None
        held = self._proofs.get((*consumer, key))
        return held[0].request.requested if held is not None and held[0].attempt == attempt else None

    def accept(self, db, result, context):
        """The Handoff for result as the committing proof for context (the module docstring)."""
        if (self.fleet is None or not well_formed(context) or type(result) is not Settled
                or type(result.verdict) is not Proof):
            return Handoff.REFUSED
        proof = result.verdict
        if ((proof.deploy, proof.key, proof.plan, proof.digest) != (context.receipt, context.key, *context.held)
                or (proof.check, proof.run, proof.requested) != tuple(context.request)
                or type(proof.at) is not int or not context.drift < context.request.requested < proof.at
                or not proof.pins):
            return Handoff.REFUSED
        seen = view(db, context, self.fleet)
        if seen is Handoff.UNREADABLE:
            return seen
        if not holds(context, proof, self.fleet, seen, int(self.clock()), self.max_age):
            return Handoff.REFUSED
        self._proofs[(context.rollout, context.rollout_key, context.key)] = (context, proof)
        return Handoff.TAKEN

    def project(self, db, run, consumer=None):
        """run with its held proof's time and pins while it holds, only for the rollout (id, key) the proof was taken
        for; else run, or None while that consumer's drift-marked canary target has a receipt predating its drift
        or its last proof. Without a consumer no proof is shown."""
        if not isinstance(run, dict):
            return run
        slot = (*consumer, run.get("key")) if type(consumer) is tuple and len(consumer) == 2 else None
        held = self._proofs.get(slot) if slot is not None else None
        if held is not None:
            context, proof = held
            seen = view(db, context, self.fleet) if run.get("attempts") == context.attempt else None
            if seen is Handoff.UNREADABLE:
                return None  # Retryable: keep the proof, show nothing this read.
            if seen is not None and run.get("state") == "done" and holds(
                    context, proof, self.fleet, seen, int(self.clock()), self.max_age):
                verification = run.get("verification") if isinstance(run.get("verification"), dict) else {}
                return {**run, "verification": {**verification, "at": proof.at, "revisions": dict(proof.pins)}}
            del self._proofs[slot]
        return None if self.needs_recheck(db, run, consumer) else run

    def needs_recheck(self, db, run, consumer=None):
        """Whether this fleet's canary target for run's key and attempt, in the consumer's active rollout (any, with
        no consumer), records a drift (or a proof time) that run's verification does not postdate. Unreadable reads
        as needing one."""
        if self.fleet is None or db.in_transaction:
            return self.fleet is not None
        try:
            if consumer is None:
                rows = db.execute(DRIFTED + f" AND r.state NOT IN ({FINAL_ROLLOUT})",
                                  (self.fleet, run.get("key"))).fetchall()
            else:
                rows = db.execute(DRIFTED + " AND r.id = ? AND r.key = ?", (self.fleet, run.get("key"), *consumer))
                rows = rows.fetchall()
        except sqlite3.OperationalError as error:
            return contention(error) or not str(error).startswith("no such table")
        verified = (run.get("verification") or {}).get("at") if isinstance(run.get("verification"), dict) else None
        for state, text, waves in rows:
            verification = decoded(text)
            if not canary(waves, self.fleet) or type(verification) is not dict:
                continue
            if verification.get("attempt") != run.get("attempts"):
                continue
            drift, floor = verification.get("driftAt"), verification.get("at")
            if type(drift) is int and not (type(verified) is int and verified > drift):
                return True
            if type(drift) is int and state == "healthy" and type(floor) is int and not (
                    type(verified) is int and verified >= floor):
                return True
        return False


def refusal_code(refusal):
    """The REFUSALS code for stream A's refusal, by its type alone."""
    if isinstance(refusal, engineer_deploys.DeployWaiting):
        return "waiting"
    if isinstance(refusal, engineer_deploys.PlanMismatch):
        return "plan-mismatch"
    if isinstance(refusal, engineer_deploys.ReleaseHeld):
        return "release-held"
    if isinstance(refusal, engineer_deploys.DeployActive):
        return "active-held" if refusal.state is DeployState.HELD else "busy"
    return "refused"


def by_run(db, run_id):
    """The check run's state, its verification once A has one, and requested: when A admitted the request, as A
    recorded it. requested is admission time, never when the verified inputs were collected; it is kept for local
    reading only and is not published."""
    row = db.execute("SELECT id FROM deploy_checks WHERE run=?", (run_id,)).fetchone()
    if not row:
        return None
    check = status.check_result(db, row[0])
    return {"state": "queued" if check["verification"] is None else "done", "verification": check["verification"],
            "requested": check["requested"]}


class DeployRecord:
    def __init__(self, config, *, check_now=None, check_result=by_run, snapshot=None, clock=time.time,
                 proof_max_age=15 * 60, last_check=None):
        self.config, self.clock = config, clock
        self._check_now = check_now or (lambda db: status.check_now(db, clock=clock))
        self._snapshot = snapshot or (lambda db: status.snapshot(db, config, clock=clock))
        self._check_result, self._last_check = check_result, last_check
        try:
            fleet = engineer_deploys.settings(config)[0]
        except engineer_deploys.DeployRefused:
            fleet = None  # no fleet: no proof is taken
        self.proofs = WinningProofs(fleet, clock, proof_max_age)

    def accept_proof(self, db, result, context):
        """Stream A's in-process handoff of one lock-held recheck (the module docstring): a Handoff."""
        return self.proofs.accept(db, result, context)

    def proof_request(self, db, key, consumer, attempt):
        """WinningProofs.requested: local to the member, never published."""
        return self.proofs.requested(key, consumer, attempt)

    def discard_proofs(self):
        """Forget every proof taken: the supervisor that handed them over no longer owns the installation."""
        self.proofs.discard()

    def matches_scope(self, fleet, selected, local, hosts):
        """The executor must exclude exactly the same selected components as the receipt."""
        try:
            configured, shared = engineer_deploys.settings(self.config)
        except engineer_deploys.DeployRefused:
            return False
        return (configured == fleet and selected.difference(shared) == local
                and all(shared.get(name) == owner for name, owner in hosts.items()))

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *,
               authorised=None):
        try:
            return engineer_deploys.submit(db, plan, target_digest, components, rollout, retry, now,
                                           config=self.config, clock=self.clock,
                                           authorised=authorised)
        except engineer_deploys.DeployRefused as refusal:  # Only its type leaves this fleet; its text stays local.
            raise SubmitRefused(refusal_code(refusal), str(refusal)) from refusal

    def get(self, db, key=None, id=None, consumer=None):
        """A check run by id, or the deploy for key as the rollout consumer (its local id and key) may see it."""
        if key is None:
            return None if id is None else self._check_result(db, id)
        record = engineer_deploys.get(db, key=key, clock=self.clock)
        return None if record is None else self.proofs.project(
            db, {field: record.get(field) for field in RUN_FIELDS}, consumer)

    def receipt_identity(self, db, key):
        """Only who the done receipt for key is (key, state, attempts, plan, scope and its verification time), for
        the member's own drift detector: never its health or revisions, never a run to publish or a proof."""
        record = engineer_deploys.get(db, key=key, clock=self.clock)
        if record is None:
            return None
        verification = record.get("verification")
        return {**{field: record.get(field) for field in ("key", "state", "attempts", "plan", "scope")},
                "at": verification.get("at") if isinstance(verification, dict) else None}

    def check_now(self, db):
        return self._check_now(db)

    def last_check(self, db):
        """The highest check run A has recorded, or 0 with no check or no check table yet. The compatibility step
        relies on this ordering: a check row is never deleted, and each new check's run is higher than every
        earlier check's (a check's runs row is a settled observation, never a withdrawn STARTED run)."""
        if self._last_check is not None:
            return self._last_check(db)
        try:
            row = db.execute("SELECT max(run) FROM main.deploy_checks").fetchone()
        except sqlite3.OperationalError as error:
            if str(error).startswith("no such table"):
                return 0
            raise
        return row[0] or 0

    def snapshot(self, db):
        return self._snapshot(db)
