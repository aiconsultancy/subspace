"""Connect the rollout coordinator to the deployment journal and status readers.

Check requests have both a journal run id and a check id. The coordinator persists the run id.
Authorisation is checked inside the admission transaction. Refusals leave the target pending.

A fresh proof for a done deploy (SUB-DOC-10 §3, proof timing) reaches the rollout only through accept_proof, which
stream A calls in process, inside the same invocation that holds the installation lock and called
engineer_deploy_recheck.settle_and_prove, with that call's result and what the call was made for:

    record.accept_proof(db, result, ProofContext(receipt, key, attempt, drift, Held(plan, digest), Request(...)))

Only a result that is Settled with a Proof is taken, and only when it names exactly that context, was requested after
the drift it answers, verified strictly after it was requested, and every source still agrees: the done fleet deploy
row (its id, key, scope, attempt, plan and target digest), the READY plan with that digest, the committed check row
(a healthy object showing the proof's pins; it corroborates the proof and is never its source), and this fleet's own
target in the one active rollout of that plan and digest, recorded with that key and exactly that attempt and failed
with exactly that drift. Once taken, a later read also holds while that target is healed by this proof (healthy at
the proof's time, with no drift); a fresh proof is never taken for a healed target. A proof lives at most max_age
from its request (the request time alone is never evidence; it only bounds a proof already checked), never from the
future. A proof is kept in memory only: after a restart, a later drift on the same key and attempt, expiry, or any
other change of those sources, it is gone and a new check is needed. get() then shows that proof's time and
revisions on the unchanged done receipt for its key and attempt, rechecking every source on each read; nothing is
written to A's rows and no request, sample or lock detail is published. A status, report, check result, verifier time
or periodic snapshot never stands in for it.
"""

import json
import time
from typing import NamedTuple

import engineer_deploy_status as status
import engineer_deploys
from engineer_deploy_recheck import Settled
from engineer_deploy_scope_verify import Held, Proof, Request
from engineer_plan_model import PlanState
from engineer_plans import PlanStore, digest
from engineer_rollout_coordinator import RUN_FIELDS
from engineer_rollout_model import FINAL_ROLLOUT


class ProofContext(NamedTuple):
    """What one lock-held recheck was made for: A's done deploy row and its key and attempt, the drift time it
    answers, the READY plan held and the exact check request."""
    receipt: int
    key: str
    attempt: int
    drift: int
    held: Held
    request: Request


def decoded(text):
    """A JSON column's value, or None when it is absent or not JSON."""
    try:
        return json.loads(text) if isinstance(text, str) else None
    except (ValueError, RecursionError):
        return None


def count(value, least=0):
    return type(value) is int and value >= least


def well_formed(context):
    return (type(context) is ProofContext and count(context.receipt, 1) and isinstance(context.key, str)
            and bool(context.key) and count(context.attempt, 1) and count(context.drift)
            and type(context.held) is Held and count(context.held.plan, 1) and isinstance(context.held.digest, str)
            and type(context.request) is Request and all(count(part) for part in context.request))


class WinningProofs:
    """The proofs accept_proof took, by deploy key. In memory only."""

    def __init__(self, fleet, clock=time.time, max_age=15 * 60):
        self.fleet, self.clock, self.max_age = fleet, clock, max_age
        self._proofs = {}

    def accept(self, db, result, context):
        """Whether result is the committing proof for context (the module docstring). A refusal changes nothing."""
        if not well_formed(context) or type(result) is not Settled or type(result.verdict) is not Proof:
            return False
        proof = result.verdict
        request = context.request
        if ((proof.deploy, proof.key, proof.plan, proof.digest) != (context.receipt, context.key, *context.held)
                or (proof.check, proof.run, proof.requested) != tuple(request)
                or not count(proof.at) or not context.drift < request.requested < proof.at
                or not proof.pins or not self.bound(db, context, proof, fresh=True)):
            return False
        self._proofs[context.key] = (context, proof)
        return True

    def bound(self, db, context, proof, fresh=False):
        """Whether the proof is current and the done fleet deploy row, the READY plan, the committed check and this
        fleet's rollout target for its key still say what it does. A fresh proof needs that target still failed."""
        now = int(self.clock())
        if (proof.at > now or now - context.request.requested > self.max_age
                or not self.answers(db, context, proof, fresh)):
            return False
        record = engineer_deploys.get(db, id=context.receipt, clock=self.clock)
        if (not isinstance(record, dict) or record.get("key") != context.key or record.get("scope") != "fleet"
                or record.get("state") != "done"
                or record.get("attempts") != context.attempt or record.get("plan") != context.held.plan
                or not isinstance(record.get("target"), dict) or digest(record["target"]) != context.held.digest):
            return False
        plans = PlanStore.reader(db, self.clock)
        plan = plans.get(context.held.plan) if plans else None
        if plan is None or plan.state is not PlanState.READY or digest(plan.selected) != context.held.digest:
            return False
        row = db.execute("SELECT run, requested, at, verification FROM deploy_checks WHERE id=?",
                         (context.request.check,)).fetchone()
        if row is None or (row[0], row[1], row[2]) != (context.request.run, context.request.requested, proof.at):
            return False
        check = decoded(row[3])
        if type(check) is not dict:
            return False
        revisions = check.get("revisions")
        return (check.get("healthy") is True and check.get("at") == proof.at and type(revisions) is dict
                and all(revisions.get(name) == commit for name, commit in proof.pins))

    def answers(self, db, context, proof, fresh):
        """Whether this fleet's own target in the one active rollout of the held plan and digest records the proof's
        key and exactly its attempt, and fails with exactly the drift the proof answers or, for a proof already taken
        in that failed context (not fresh), was healed by it. Without rollout tables there is no rollout to release."""
        tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"rollouts", "rollout_targets"} <= tables:
            return False
        rows = db.execute(f"SELECT t.state, t.verification FROM rollouts r JOIN rollout_targets t ON t.rollout = r.id "
                          f"WHERE r.plan=? AND r.target_digest=? AND r.state NOT IN ({FINAL_ROLLOUT}) "
                          f"AND t.target=? AND t.deploy_key=?",
                          (context.held.plan, context.held.digest, self.fleet, context.key)).fetchall()
        if len(rows) != 1:
            return False
        state, verification = rows[0][0], decoded(rows[0][1])
        if not isinstance(verification, dict) or type(verification.get("attempt")) is not int \
                or verification["attempt"] != context.attempt:
            return False
        if state == "failed":
            return type(verification.get("driftAt")) is int and verification["driftAt"] == context.drift
        return (not fresh and state == "healthy" and "driftAt" not in verification
                and verification.get("at") == proof.at)

    def project(self, db, run):
        """run with its proof's time and revisions, when a proof for its key and attempt still holds; else run."""
        held = self._proofs.get(run.get("key")) if isinstance(run, dict) else None
        if held is None:
            return run
        context, proof = held
        if run.get("attempts") != context.attempt or run.get("state") != "done" or not self.bound(db, context, proof):
            del self._proofs[context.key]
            return run
        verification = run.get("verification") if isinstance(run.get("verification"), dict) else {}
        return {**run, "verification": {**verification, "at": proof.at, "revisions": dict(proof.pins)}}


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
                 proof_max_age=15 * 60):
        self.config, self.clock = config, clock
        self._check_now = check_now or (lambda db: status.check_now(db, clock=clock))
        self._snapshot = snapshot or (lambda db: status.snapshot(db, config, clock=clock))
        self._check_result = check_result
        try:
            fleet = engineer_deploys.settings(config)[0]
        except engineer_deploys.DeployRefused:
            fleet = None  # no fleet: no proof is taken
        self.proofs = WinningProofs(fleet, clock, proof_max_age)

    def accept_proof(self, db, result, context):
        """Stream A's in-process handoff of one lock-held recheck (the module docstring)."""
        return self.proofs.accept(db, result, context)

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
        except engineer_deploys.DeployRefused:
            return None

    def get(self, db, key=None, id=None):
        if key is None:
            return None if id is None else self._check_result(db, id)
        record = engineer_deploys.get(db, key=key, clock=self.clock)
        return None if record is None else self.proofs.project(db, {field: record.get(field) for field in RUN_FIELDS})

    def check_now(self, db):
        return self._check_now(db)

    def snapshot(self, db):
        return self._snapshot(db)
