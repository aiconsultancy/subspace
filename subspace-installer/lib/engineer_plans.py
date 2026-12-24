"""The Chief Engineer's update plans: one durable record per update it prepares, the steps that prepare it, and the
decisions it asks. The journal prepares engineer_plan_model.PLAN_SCHEMA; this module holds every query on it.
It records; the planner decides what to record.

    plans = PlanStore(db, clock)                  the journal's additive schema is prepared (create=False: read only)
    PlanStore.reader(db)                          a store that only reads, or None until every plan table exists
    plans.create(scope, target, base)             the plan for target, created once: in flight, or queued by plan ID
    plans.get(plan_id) / plans.find(scope, target) / plans.active(scope) / plans.queued(scope)
    plans.unfinished() / plans.latest_ready()
    plans.transition(plan, state, selected=None, report=None)
                                                  a guarded change of state, reported with it; False if the plan
                                                  changed or may not move
    plans.promote(scope, report=None)             the oldest queued plan starts once nothing is in flight
    plans.evaluate(plan_id, {step: input_digest}) record what each step reads; a changed digest resets that step and
                                                  every step of a later stage, and returns their names
    plans.ensure_step(plan_id, step, input_digest)
                                                  the step, recorded for that digest if new; ValueError if it reads
                                                  another
    plans.recover_running(plan_id)               requeue interrupted work once after acquiring updates.lock
    plans.start_step(plan_id, step, input_digest) a Claim (token, attempt, failures) for this attempt, or None
    plans.finish_step(plan_id, step, input_digest, state, result=None, external=None, due=0, *, claim: str,
                      selected=None, charged: bool)
                                                  settle a step only for the attempt (claim's token) and inputs its
                                                  result came from
    plans.requeue_step(plan_id, step, input_digest, claim: str)
                                                  an interrupted attempt is pending again, with no failure
    plans.step(plan_id, step) / plans.steps(plan_id) / plans.selection(plan_id)
    plans.ask(plan_id, key, standing=False)       the plan's decision row for a question, created once
    plans.attach(plan_id, key, decision_id, identifier) / plans.answer(plan_id, key, answer, by=channel, wake=step)
    plans.decision(...)                           with answered_by: who gave the answer that stands
    plans.plan_decisions(plan_id) / plans.standing_answer(key)

A step's attempts count every start; failures count failed attempts and budgeted blocks. Polling a waiting step,
recovering an interrupted one, or checking an operator-controlled prerequisite does not spend the retry budget.
A done step may select build inputs
(finish_step(selected=)); selection() merges those of the plan's done steps in stage order (components key by key,
any other section replaced), and a reset step's selection goes with its result. A report, given as
report(run_id) -> line, is written with the change it reports (Journal.write_observation).

A step is named by its stage, optionally with a qualifier ("integrate:example-org/subspace"). Stages run in STAGES
order, so a step depends on every step of an earlier stage. Each write is one IMMEDIATE transaction, and a plan's
change of state is checked against the version it was read at, so a concurrent writer's change is never overwritten.
Standard library only.
"""

from collections.abc import Callable
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
import hashlib
import json
import sqlite3
import time
import uuid

from typing import NamedTuple

from engineer_journal import Journal, prepare
from engineer_plan_model import EXPECTED_OBJECTS as PLAN_OBJECTS
from engineer_plan_model import IN_FLIGHT, IN_FLIGHT_SQL, UNFINISHED_SQL, PlanState, StepState
from fleet_validate import COMMIT_SHA

# Stage order, including the read-only legacy checks stage at its historical position.
# PlanStore owns this order: invalidation must follow the same ordering on every open of the journal.
STAGES = ("resolve", "compare", "integrate", "effective", "checks", "decide", "pr", "merged", "deploy-repo", "pair-test")
RETIRED_STAGES = frozenset({"checks"})
# A selection's sections a later step adds to, key by key; a later step replaces any other section whole.
MERGED_SECTIONS = frozenset({"components"})
class Attempt(NamedTuple):
    id: str
    sent: int
    state: str


REASK_AFTER = 3600  # seconds before an empty lookup can offer an explicit retry
NAME_LIMIT = 200  # bytes: a scope, step name or decision key
VALUE_LIMIT = 16 * 1024  # bytes: one stored JSON value; larger artefacts live in files named by their digest


# A queued plan starts only through promote(), which checks that nothing else is in flight; a final plan never moves.
ALLOWED = {**{state: frozenset(PlanState) - {PlanState.QUEUED, state} for state in IN_FLIGHT},
           PlanState.QUEUED: frozenset({PlanState.SUPERSEDED, PlanState.ABANDONED})}


STARTABLE = (StepState.PENDING, StepState.WAITING, StepState.FAILED, StepState.BLOCKED)
ANSWER_ORDER = ("table", "plan_answer_order")
ANSWERERS = ("table", "plan_decision_answerers")
READ_OBJECTS = tuple(item for item in PLAN_OBJECTS if item not in (ANSWER_ORDER, ANSWERERS,
                                                                          ("table", "decision_proposals"), ("table", "decision_attempts"),
                                                                          ("table", "rollout_discoveries"), ("table", "publication_creates")))
UNFINISHED_PLANS = f"SELECT id FROM update_plans WHERE {UNFINISHED_SQL}"
RUNNING_CLAIM = ("plan=:plan AND step=:step AND input_digest=:digest AND state='running' AND EXISTS "
                 "(SELECT 1 FROM plan_step_claims WHERE plan=:plan AND step=:step AND token=:claim) "
                 f"AND plan IN ({UNFINISHED_PLANS})")


def claim_params(plan_id, step, input_digest, claim):
    return {"plan": plan_id, "step": step, "digest": input_digest, "claim": claim}
SETTLED = frozenset(StepState) - {StepState.PENDING, StepState.RUNNING}


@dataclass(frozen=True)
class Plan:
    id: int
    scope: str
    target: dict
    base: dict
    state: PlanState
    selected: dict | None
    version: int


@dataclass(frozen=True)
class Step:
    name: str
    state: StepState
    input_digest: str
    result: dict | None
    external: dict | None
    attempts: int
    due: int
    failures: int = 0
    selected: dict | None = None


class Claim(NamedTuple):
    """A started attempt: its token settles it; failures count only outcomes that spend the retry budget."""
    token: str
    attempt: int
    failures: int


class Incorporation(NamedTuple):
    merged: str
    upstream: str

    def proven(self, objects, base, fork_head, upstream_head):
        """Evidence advances Git's base and belongs to both pinned histories."""
        return (self.upstream != base and
                all(objects("merge-base", "--is-ancestor", ancestor, tip).ok for ancestor, tip in (
                    (self.merged, fork_head), (base, self.upstream), (self.upstream, upstream_head))))


def normalised_selection(value):
    """Ignore malformed legacy contributions, without masking other sections or steps."""
    if not isinstance(value, dict):
        return {}
    return {key: part for key, part in value.items() if key not in MERGED_SECTIONS or isinstance(part, dict)}


def checked_selection(value):
    if value is not None and (not isinstance(value, dict) or len(normalised_selection(value)) != len(value)):
        raise ValueError("A plan selection and its mergeable sections must be objects")
    return value


def merged(selection, part):
    """selection with part's sections: a MERGED_SECTIONS section is merged key by key, any other replaced whole."""
    result = normalised_selection(selection)
    for key, value in normalised_selection(part).items():
        result[key] = {**result.get(key, {}), **value} if key in MERGED_SECTIONS else value
    return result


@dataclass(frozen=True)
class Decision:
    plan: int
    key: str
    standing: bool
    decision_id: str | None
    identifier: str | None
    answer: str | None
    answered: int | None
    answered_by: str | None  # None only for an answer recorded before answerers were


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def digest(value):
    """The SHA-256 of value's canonical JSON: a step stores the digest of what it read, never the inputs."""
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def encoded(value):
    """value as stored JSON, refused past VALUE_LIMIT; None stays NULL."""
    if value is None:
        return None
    text = canonical(value)
    if len(text.encode()) > VALUE_LIMIT:
        raise ValueError("Plan value exceeds its stored limit")
    return text


def loaded(text):
    return None if text is None else json.loads(text)


def checked_text(value, error):
    if not isinstance(value, str) or not value or not value.isprintable() or len(value.encode()) > NAME_LIMIT:
        raise ValueError(error)
    return value


def checked_name(value):
    return checked_text(value, "Invalid plan name")


def stage(step):
    """The position of step's stage, a legacy stored one included; ValueError for a step no stage names."""
    name = checked_name(step).partition(":")[0]
    if name not in STAGES:
        raise ValueError("A step must name a stage")
    return STAGES.index(name)


def recordable(step):
    """Legacy stages remain ordered for reads and resets but cannot take new inputs."""
    index = stage(step)
    if STAGES[index] in RETIRED_STAGES:
        raise ValueError("A step must name a stage that can record inputs")
    return index


def in_clause(states):
    return f"({','.join('?' * len(states))})", tuple(state.value for state in states)


@dataclass(frozen=True)
class CreateReservation:
    """One durable create per repository and branch, including across replacement plans."""
    store: "PlanStore"
    attempted: bool
    checkpoint: Callable[[bool], None]
    before_send: Callable[[], None] = lambda: None

    def reserve(self, repository_id, branch):
        return self.store.change_create(repository_id, branch, True, self.checkpoint)

    def refused(self, repository_id, branch):
        self.store.change_create(repository_id, branch, False, self.checkpoint)


class PlanStore:
    def __init__(self, db, clock=time.time, *, create=True):
        self.db, self.clock, self.read_only = db, clock, not create
        if create:
            self.journal = Journal(db, clock)
        else:
            prepare(db, create=False)
        self.has_answerers = create or db.execute(
            "SELECT 1 FROM sqlite_master WHERE type=? AND name=?", ANSWERERS).fetchone() is not None
        self.has_answer_order = create or db.execute(
            "SELECT 1 FROM sqlite_master WHERE type=? AND name=?", ANSWER_ORDER).fetchone() is not None

    @classmethod
    def reader(cls, db, clock=time.time):
        """A store that only reads, or None until every plan table exists: reading changes no schema, and a reader's
        writes are refused."""
        found = db.execute(f"SELECT count(*) FROM sqlite_master WHERE (type, name) IN "
                           f"({','.join('(?, ?)' for _ in READ_OBJECTS)})",
                           [part for item in READ_OBJECTS for part in item]).fetchone()[0]
        return cls(db, clock, create=False) if found == len(READ_OBJECTS) else None

    def now(self):
        return int(self.clock())

    def _require_writer(self):
        if self.read_only:
            raise PermissionError("A plan reader cannot write")

    @contextmanager
    def write(self):
        """One IMMEDIATE transaction, so each read and write in it happens under SQLite's writer lock."""
        self._require_writer()
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            yield self.db

    def adopt_create(self, repository_id, branch):
        """Keep confirmed external evidence independently of the current attempt's claim."""
        with self.write() as db:
            db.execute("INSERT OR IGNORE INTO publication_creates VALUES (?, ?)", (repository_id, branch))

    def change_create(self, repository_id, branch, attempted, checkpoint):
        """Commit the reservation and claim-checked checkpoint together, before network I/O."""
        with self.write() as db:
            key = repository_id, branch
            if attempted:
                if db.execute("SELECT 1 FROM publication_creates WHERE repository_id=0 AND branch=?", (branch,)).fetchone():
                    return False
                if not db.execute("INSERT INTO publication_creates(repository_id, branch) VALUES (?, ?) "
                                  "ON CONFLICT DO NOTHING", key).rowcount:
                    return False
            else:
                db.execute("DELETE FROM publication_creates WHERE repository_id=? AND branch=?", key)
            checkpoint(attempted)  # A lost claim raises and rolls back both records.
            return True

    def _plans(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return [Plan(row["id"], row["scope"], json.loads(row["target"]), json.loads(row["base"]),
                     PlanState(row["state"]), loaded(row["selected"]), row["version"])
                for row in cursor.execute("SELECT * FROM update_plans " + clause, args)]

    def get(self, plan_id):
        return next(iter(self._plans("WHERE id=?", plan_id)), None)

    def find(self, scope, target):
        return next(iter(self._plans("WHERE scope=? AND target=?", scope, encoded(target))), None)

    def active(self, scope):
        """The scope's plan in flight, if any."""
        return next(iter(self._plans(f"WHERE scope=? AND {IN_FLIGHT_SQL}", scope)), None)

    def unfinished(self):
        """Every plan not yet final, oldest first."""
        return self._plans(f"WHERE {UNFINISHED_SQL} ORDER BY id")

    def queued(self, scope):
        """The scope's queued plans, oldest first."""
        return self._plans("WHERE scope=? AND state=? ORDER BY id", scope, PlanState.QUEUED.value)

    def ready_for_scope(self, scope):
        """Ready plans newest first, including earlier selections still rolling out."""
        return self._plans("WHERE scope=? AND state=? ORDER BY id DESC", scope, PlanState.READY.value)

    def latest_ready(self):
        """The newest ready plan of each scope."""
        return self._plans("WHERE id IN (SELECT max(id) FROM update_plans WHERE state=? GROUP BY scope) ORDER BY id",
                           PlanState.READY.value)

    def counts(self):
        # Decode every stored value so a newer or corrupt state cannot be mistaken for an empty plan queue.
        return {PlanState(state).value: count for state, count in
                self.db.execute("SELECT state, COUNT(*) FROM update_plans GROUP BY state")}

    def decision_counts(self):
        """Counts for unfinished plans only. Never fetch the question, answer or actor for status."""
        total, answered = self.db.execute(
            f"SELECT count(*), count(answered) FROM plan_decisions WHERE plan IN ({UNFINISHED_PLANS})"
        ).fetchone()
        return {"unanswered": total - answered, "answered": answered}

    def report(self, plan_id, scope, state, report):
        """In the caller's transaction: the observation of a plan's change of state, if report is given."""
        self._require_writer()
        if report is not None:
            self.journal.write_observation(f"update {scope}", state.value, f"plan {plan_id}", report)

    def remember_release(self, plan_id, target):
        """Discovery is evidence only. A later fresh check owns all plan identities and transitions."""
        with self.write() as db:
            db.execute("INSERT INTO rollout_discoveries(plan, target) VALUES (?, ?) ON CONFLICT DO NOTHING",
                       (plan_id, encoded(target)))

    def discoveries(self, scope):
        rows = self.db.execute("SELECT d.id, d.plan, d.target FROM rollout_discoveries d "
                               "JOIN update_plans p ON p.id=d.plan WHERE p.scope=? ORDER BY d.id", (scope,))
        return [(key, plan, loaded(target)) for key, plan, target in rows]

    def forget_release(self, key):
        with self.write() as db:
            db.execute("DELETE FROM rollout_discoveries WHERE id=?", (key,))

    def create(self, scope, target, base):
        """The plan for (scope, target), created once. Queue by plan ID if the scope has unfinished work."""
        key = (checked_name(scope), encoded(target))
        with self.write() as db:
            if db.execute("SELECT 1 FROM update_plans WHERE scope=? AND target=?", key).fetchone() is None:
                unfinished = db.execute(f"SELECT 1 FROM update_plans WHERE scope=? AND {UNFINISHED_SQL} LIMIT 1",
                                        (scope,)).fetchone()
                state = PlanState.PREPARING if unfinished is None else PlanState.QUEUED
                now = self.now()
                db.execute("INSERT INTO update_plans (scope, target, base, state, created, updated) "
                           "VALUES (?, ?, ?, ?, ?, ?)", (*key, encoded(base), state.value, now, now))
        return self.find(scope, target)

    def transition(self, plan, state, selected=None, report=None):
        """Move plan to state, recording its selected build inputs if given, unless ALLOWED refuses the move or the
        plan changed since it was read. report(run_id) -> line, if given, is written with the change."""
        if state not in ALLOWED.get(plan.state, ()):
            return False
        with self.write() as db:
            moved = db.execute("UPDATE update_plans SET state=?, selected=coalesce(?, selected), updated=?, "
                               "version=version+1 WHERE id=? AND version=?",
                               (state.value, encoded(checked_selection(selected)), self.now(), plan.id,
                                plan.version)).rowcount > 0
            if moved:
                self.report(plan.id, plan.scope, state, report)
            return moved

    def promote(self, scope, report=None):
        """Start the scope's oldest queued plan if nothing is in flight: that plan, or None. report(run_id) -> line,
        if given, is written with the change."""
        with self.write() as db:
            if self.active(scope) is not None:
                return None
            row = db.execute("SELECT min(id) FROM update_plans WHERE scope=? AND state=?",
                             (scope, PlanState.QUEUED.value)).fetchone()
            if row[0] is None:
                return None
            db.execute("UPDATE update_plans SET state=?, updated=?, version=version+1 WHERE id=?",
                       (PlanState.PREPARING.value, self.now(), row[0]))
            self.report(row[0], scope, PlanState.PREPARING, report)
        return self.get(row[0])

    def invalidate_ready(self, scope, base):
        """Retain history and selected receipts, but withdraw readiness after installation drift."""
        with self.write() as db:
            db.execute("UPDATE update_plans SET state=?, version=version+1, updated=? "
                       "WHERE scope=? AND state=? AND base<>?",
                       (PlanState.SUPERSEDED.value, self.now(), scope, PlanState.READY.value, encoded(base)))

    def withdraw_ready(self, plan, reason):
        """Retire the exact READY version whose deployment was proved withdrawn, preserving selection history."""
        if plan.state is not PlanState.READY or not reason:
            return False
        with self.write() as db:
            return self._withdraw_ready(db, plan, reason)

    def _withdraw_ready(self, db, plan, reason):
        changed = db.execute("UPDATE update_plans SET state=?, version=version+1, updated=? "
                             "WHERE id=? AND state=? AND version=?",
                             (PlanState.SUPERSEDED.value, self.now(), plan.id,
                              PlanState.READY.value, plan.version)).rowcount
        if changed:
            self.report(plan.id, plan.scope, PlanState.SUPERSEDED,
                        lambda run: f"Engineer #{run}: update plan {plan.id} was withdrawn: {reason}")
        return bool(changed)

    def refresh_base(self, plan, base):
        """Under updates.lock, keep the target and external references. The compare digest invalidates later work."""
        with self.write() as db:
            if not db.execute("UPDATE update_plans SET base=?, version=version+1, updated=? "
                              "WHERE id=? AND version=?", (encoded(base), self.now(), plan.id, plan.version)).rowcount:
                raise RuntimeError("The plan changed during baseline refresh")

    def evaluate(self, plan_id, input_digests):
        """Record each step's input digest. A step whose digest is new or changed becomes pending, and so does every
        recorded step of a later stage. A reset drops the result, attempts, failures and selection but keeps its external
        reference, so a pull request or decision is found again, never made twice. The reset steps, in stage order."""
        with self.write() as db:
            return self._evaluate(db, plan_id, input_digests)

    def _evaluate(self, db, plan_id, input_digests):
        """evaluate, in the caller's IMMEDIATE transaction."""
        self._require_unfinished(db, plan_id)
        for name, value in input_digests.items():
            recordable(name)
            if not isinstance(value, str) or len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
                raise ValueError("A step's input must be a SHA-256 digest")
        stored = dict(db.execute("SELECT step, input_digest FROM plan_steps WHERE plan=?", (plan_id,)))
        moved = {name: value for name, value in input_digests.items() if stored.get(name) != value}
        first = min(map(stage, moved), default=len(STAGES))
        if moved:
            # A plan read before this reset can no longer be declared ready.
            db.execute("UPDATE update_plans SET version=version+1, updated=? WHERE id=?", (self.now(), plan_id))
        later = [name for name in stored if stage(name) > first and name not in moved]
        db.executemany("INSERT INTO plan_steps (plan, step, state, input_digest) VALUES (?, ?, 'pending', ?) "
                       "ON CONFLICT(plan, step) DO UPDATE SET input_digest=excluded.input_digest, "
                       "state='pending', result=NULL, "
                       "attempts=0, due=0", [(plan_id, name, value) for name, value in moved.items()])
        db.executemany("UPDATE plan_steps SET state='pending', result=NULL, attempts=0, due=0 "
                       "WHERE plan=? AND step=?", [(plan_id, name) for name in later])
        # A reset step's failures and selection go with its result: a selection never outlives its proof.
        db.executemany("DELETE FROM plan_step_outcomes WHERE plan=? AND step=?",
                       [(plan_id, name) for name in (*moved, *later)])
        return sorted((*moved, *later), key=lambda name: (stage(name), name))

    def ensure_step(self, plan_id, step, input_digest):
        """The step, recorded for input_digest if the plan has no such step yet (as evaluate records it); ValueError
        if it is recorded for other inputs."""
        with self.write() as db:
            found = self.step(plan_id, step)
            if found is None:
                self._evaluate(db, plan_id, {step: input_digest})
                return self.step(plan_id, step)
            self._require_unfinished(db, plan_id)
            if found.input_digest != input_digest:
                raise ValueError("The step is recorded for other inputs")
            return found

    def recover_running(self, plan_id, *, confirmation=None):
        """Requeue interrupted work when resuming an active plan under the exclusive updates.lock.

        Call once after acquiring the lock, before starting any steps. Only the lock holder settles steps.
        Preserve attempts and external references so the next attempt can reconcile remote work first.
        """
        with self.write() as db:
            # A model repair's attempt steps (integrate:*:repair-*, deploy-repo:*:repair-*) are recovered from
            # their receipts by IntegrationWorker: requeued here, a finished attempt would be launched again.
            count = db.execute("UPDATE plan_steps SET state='pending', due=0 WHERE plan=? "
                               "AND (state='running' OR (step=? AND state='done')) AND step NOT LIKE '%:repair-%' "
                               f"AND plan IN (SELECT id FROM update_plans WHERE {IN_FLIGHT_SQL})",
                               (plan_id, confirmation)).rowcount
            if count:
                db.execute("UPDATE update_plans SET version=version+1, updated=? WHERE id=?", (self.now(), plan_id))
            return count

    def start_step(self, plan_id, step, input_digest):
        """Claim a due step: a Claim, or None. A reset can reuse both the digest and attempt number, so neither
        identifies a run; the claim's token does."""
        states, values = in_clause(STARTABLE)
        with self.write() as db:
            changed = db.execute(f"UPDATE plan_steps SET state='running', attempts=attempts+1 WHERE plan=? AND step=? "
                                 f"AND input_digest=? AND due<=? AND state IN {states} "
                                 f"AND plan IN ({UNFINISHED_PLANS})",
                                 (plan_id, step, input_digest, self.now(), *values))
            if not changed.rowcount:
                return None
            claim = uuid.uuid4().hex
            db.execute("INSERT INTO plan_step_claims (plan, step, token) VALUES (?, ?, ?) "
                       "ON CONFLICT(plan, step) DO UPDATE SET token=excluded.token", (plan_id, step, claim))
            started = self.step(plan_id, step)
            return Claim(claim, started.attempts, started.failures)

    def finish_step(self, plan_id, step, input_digest, state, result=None, external=None, due=0, *, claim: str,
                    selected=None, charged: bool, withdrawal=None):
        """Settle only the running attempt that produced this result, under the same writer lock as start_step. A
        caller explicitly supplies the retry-budget charge; the store records it without inferring it from state."""
        if charged != (state is StepState.FAILED or state is StepState.BLOCKED and charged):
            raise ValueError("Only a failure or a budgeted block may charge a retry")
        if state not in SETTLED or (selected is not None and state is not StepState.DONE):
            raise ValueError("A step settles as waiting, done, failed or blocked, and only a done step selects")
        selected = encoded(checked_selection(selected))
        with self.write() as db:
            if step.startswith("decide:") and not (result or {}).get("answer") and db.execute(
                    "SELECT 1 FROM plan_decisions WHERE plan=? AND key=? AND answered IS NOT NULL",
                    (plan_id, step.removeprefix("decide:"))).fetchone():
                # Root answered during the poll. Never charge the stale refusal or park this plan.
                state, charged, due = StepState.WAITING, False, 0
            changed = db.execute("UPDATE plan_steps SET state=:state, result=:result, "
                                 "external=coalesce(:external, external), due=:due "
                                 f"WHERE {RUNNING_CLAIM}",
                                 {**claim_params(plan_id, step, input_digest, claim), "state": state.value,
                                  "result": encoded(result), "external": encoded(external), "due": due}).rowcount > 0
            if changed:
                if withdrawal and not self._withdraw_ready(db, *withdrawal):
                    raise RuntimeError("The reviewed READY selection changed during withdrawal")
                db.execute("INSERT INTO plan_step_outcomes (plan, step, failures, selected) VALUES (?, ?, ?, ?) "
                           "ON CONFLICT(plan, step) DO UPDATE SET failures=failures+excluded.failures, "
                           "selected=excluded.selected", (plan_id, step, int(charged), selected))
            return changed

    def checkpoint_step(self, plan_id, step, input_digest, external, *, claim: str):
        """Record a running step's external reference before it acts outside, under its claim: a run that dies
        after acting is reconciled from it. False when the claim no longer owns the step (nothing is written)."""
        self._require_writer()
        # A single claim-checked UPDATE can join the reservation transaction.
        with (nullcontext(self.db) if self.db.in_transaction else self.write()) as db:
            return db.execute(f"UPDATE plan_steps SET external=:external WHERE {RUNNING_CLAIM}",
                              {**claim_params(plan_id, step, input_digest, claim),
                               "external": encoded(external)}).rowcount > 0

    def incorporation_records(self, component, repo):
        """Recent, completed merge proofs from this repository, newest plan first."""
        for result, in self.db.execute("SELECT result FROM plan_steps WHERE step=? AND state='done' "
                                       "AND json_extract(result, '$.repository')=? "
                                       "AND json_extract(result, '$.incorporationVerified')=1 ORDER BY plan DESC LIMIT 64",
                                       (f"integrate:{component}", repo)):
            record = loaded(result)
            values = record.get("mergedCommit"), record.get("incorporatedUpstream")
            if all(isinstance(value, str) and COMMIT_SHA.fullmatch(value) for value in values):
                yield Incorporation(*values)

    def owns_step_claim(self, plan_id, step, input_digest, claim: str):
        """Whether trusted hand-off may begin for this exact running step, under the planner lock."""
        return self.db.execute(f"SELECT 1 FROM plan_steps WHERE {RUNNING_CLAIM}",
                               claim_params(plan_id, step, input_digest, claim)).fetchone() is not None

    def requeue_unrecorded(self, plan_id, step):
        """A running step whose claim no receipt recorded (killed between its claim and its receipt): pending again,
        without a failure. Only for IntegrationWorker's attempt steps, under updates.lock."""
        with self.write() as db:
            return db.execute("UPDATE plan_steps SET state='pending', due=0 WHERE plan=? AND step=? AND state='running'",
                              (plan_id, step)).rowcount > 0

    def requeue_step(self, plan_id, step, input_digest, claim: str):
        """Make an interrupted attempt pending again, unsettled and without a failure, if claim still owns it for
        input_digest: an attempt that never got as far as a result is retried, not charged."""
        with self.write() as db:
            return db.execute(f"UPDATE plan_steps SET state='pending', due=0 WHERE {RUNNING_CLAIM}",
                              claim_params(plan_id, step, input_digest, claim)).rowcount > 0

    def _steps(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        outcomes = ("coalesce(o.failures, 0) AS failures, o.selected AS selected FROM plan_steps s "
                    "LEFT JOIN plan_step_outcomes o USING (plan, step)")
        found = [Step(row["step"], StepState(row["state"]), row["input_digest"], loaded(row["result"]),
                      loaded(row["external"]), row["attempts"], row["due"], row["failures"], loaded(row["selected"]))
                 for row in cursor.execute(f"SELECT s.*, {outcomes} {clause}", args)]
        return sorted(found, key=lambda item: (stage(item.name), item.name))

    def steps(self, plan_id):
        return self._steps("WHERE s.plan=?", plan_id)

    def step(self, plan_id, step):
        """The plan's step of that name, or None."""
        return next(iter(self._steps("WHERE s.plan=? AND s.step=?", plan_id, step)), None)

    def selection(self, plan_id):
        """The build inputs the plan's done steps select, merged in stage order."""
        selection = {}
        for step in self.steps(plan_id):
            if step.state is StepState.DONE and step.selected:
                selection = merged(selection, step.selected)
        return selection

    @staticmethod
    def _require_unfinished(db, plan_id):
        if db.execute(f"SELECT 1 WHERE ? IN ({UNFINISHED_PLANS})", (plan_id,)).fetchone() is None:
            raise ValueError("Unknown or final update plan")

    def ask(self, plan_id, key, standing=False):
        """The plan's decision row for a question, created once: a plan never asks the same question twice. A
        standing answer applies beyond its plan (standing_answer)."""
        with self.write() as db:
            self._require_unfinished(db, plan_id)
            db.execute("INSERT OR IGNORE INTO plan_decisions (plan, key, standing) VALUES (?, ?, ?)",
                       (plan_id, checked_name(key), int(standing)))
        return self.decision(plan_id, key)

    def offer(self, plan_id, context, record):
        with self.write() as db:
            return db.execute(f"UPDATE plan_steps SET result=:result WHERE {RUNNING_CLAIM}",
                              {**claim_params(plan_id, context.name, context.digest, context.token),
                               "result": encoded(record)}).rowcount > 0

    def legacy_proposals(self, step):
        return [row[0] for row in self.db.execute(
            "SELECT decision FROM decision_proposals WHERE scope='' AND question=? ORDER BY decision", (step,))]

    def proposal_history(self, step, scope):
        """One uncertain send per question and endpoint. Candidate versions survive reconfiguration."""
        rows = self.db.execute("SELECT decision, version, verified FROM decision_proposals "
                               "WHERE scope=? AND question=?", (scope, step))
        return [{"decision": identity, "version": version, "verified": verified}
                for identity, version, verified in rows]

    def _pending_attempt(self, plan_id, question, scope):
        """Sends are scoped to a question and endpoint. Only the sending plan can retry."""
        if self.proposal_history(question, scope):
            return None
        row = self.db.execute(
            "SELECT a.attempt, a.sent, a.state FROM decision_attempts a "
            "JOIN plan_decisions d ON d.plan=a.plan AND d.key=? "
            "WHERE a.plan=? AND a.question=? AND a.scope=? AND a.state IN ('sent','offered','requested') "
            "AND d.answer IS NULL",
            (question.removeprefix("decide:"), plan_id, question, scope)).fetchone()
        return Attempt(*row) if row else None

    def may_send_first(self, question, scope):
        return not self.proposal_history(question, scope) and not self.db.execute(
            "SELECT 1 FROM decision_attempts WHERE question=? AND scope=? AND state!='refused'",
            (question, scope)).fetchone()

    def offer_reask(self, plan_id, context, scope):
        """Only after a lookup returned empty, under the current planner claim."""
        with self.write() as db:
            row = self._pending_attempt(plan_id, context.name, scope)
            now = self.now()
            if not row or now < row.sent + REASK_AFTER or row.state == "requested":
                return None
            if not self.owns_step_claim(plan_id, context.name, context.digest, context.token):
                return None
            if row.state == "sent":
                db.execute("UPDATE decision_attempts SET state='offered', offered=? WHERE attempt=?", (now, row.id))
            return row.id

    def request_reask(self, plan_id, key, attempt, actor):
        """Record one operator decision. Replaying a request never refreshes its authority."""
        name = "decide:" + key
        with self.write() as db:
            plan, step = self.get(plan_id), self.step(plan_id, name)
            if not plan or plan.state is not PlanState.DECIDING or not step or step.state is not StepState.WAITING:
                return False
            found = db.execute("SELECT scope FROM decision_attempts WHERE attempt=?", (attempt,)).fetchone()
            row = self._pending_attempt(plan_id, name, found[0]) if found else None
            if not row or row.id != attempt or row.state == "sent" or self.now() < row.sent + REASK_AFTER:
                return False
            if row.state == "offered":
                db.execute("UPDATE decision_attempts SET state='requested', requested=?, actor=? WHERE attempt=?",
                           (self.now(), checked_name(actor), attempt))
                db.execute("UPDATE plan_steps SET due=0 WHERE plan=? AND step=?", (plan_id, name))
            return True

    def authorised_reask(self, plan_id, context, scope):
        row = self._pending_attempt(plan_id, context.name, scope)
        return row.id if row and row.state == "requested" else None

    def reserve_proposal(self, plan_id, context, scope, reask):
        """Consume permission and checkpoint one new intent before the HTTP request."""
        with self.write() as db:
            current = self.decision(plan_id, context.name.removeprefix("decide:"))
            if current is None or current.answer is not None:
                return False
            if reask is None:
                if not self.may_send_first(context.name, scope):
                    return False
            elif self.authorised_reask(plan_id, context, scope) != reask:
                return False
            now, attempt = self.now(), uuid.uuid4().hex
            intent = {"creating": now, "scope": scope, "attempt": attempt}
            if not self.checkpoint_step(plan_id, context.name, context.digest, intent, claim=context.token):
                return False
            if reask is not None:
                db.execute("UPDATE decision_attempts SET state='consumed', consumed=? WHERE attempt=?", (now, reask))
            db.execute("INSERT INTO decision_attempts (attempt, plan, question, scope, sent, state) VALUES (?, ?, ?, ?, ?, 'sent')",
                       (attempt, plan_id, context.name, scope, now))
            return True

    def refuse_proposal(self, plan_id, context, scope, status):
        """A refused retry cannot settle the earlier ambiguous send."""
        with self.write() as db:
            if not self.checkpoint_step(plan_id, context.name, context.digest, {}, claim=context.token):
                return
            db.execute("UPDATE decision_attempts SET state='refused', refusal_status=? "
                       "WHERE plan=? AND question=? AND scope=? AND state='sent'",
                       (status, plan_id, context.name, scope))

    def save_proposal(self, plan_id, context, scope, external, *, verified=None):
        """Settle an attempt together with its candidate. None records a malformed match, never a new send."""
        with self.write() as db:
            if not self.owns_step_claim(plan_id, context.name, context.digest, context.token):
                return False
            if external is not None:
                identity = external["decision"]
                if not identity or not self.checkpoint_step(plan_id, context.name, context.digest, external,
                                                            claim=context.token):
                    raise ValueError("Invalid proposal checkpoint")
            else:
                identity, external = "", {"version": 0}
            db.execute("UPDATE decision_attempts SET state='observed' WHERE question=? AND scope=? "
                       "AND state IN ('sent','offered','requested')", (context.name, scope))
            db.execute("INSERT INTO decision_proposals VALUES (?, ?, ?, ?, ?) "
                       "ON CONFLICT(scope, question, decision) DO UPDATE SET "
                       "version=max(version, excluded.version), verified=max(verified, excluded.verified)",
                       (scope, context.name, identity, external.get("version", 0), int(verified is not None)))
            if verified is not None:
                db.execute("UPDATE plan_decisions SET decision_id=?, identifier=? "
                           "WHERE plan=? AND key=? AND answered IS NULL",
                           (verified.id, verified.identifier, plan_id, context.name.removeprefix("decide:")))
        return True

    def attach(self, plan_id, key, decision_id, identifier):
        """Record the tracker's decision for the question once; an attached decision is never replaced."""
        # These are opaque identifiers. Refuse rather than truncate them into different identifiers.
        decision_id = checked_text(decision_id, "Invalid decision field")
        identifier = None if identifier is None else checked_text(identifier, "Invalid decision field")
        values = (decision_id, identifier, plan_id, checked_name(key))
        with self.write() as db:
            self._require_unfinished(db, plan_id)
            return db.execute("UPDATE plan_decisions SET decision_id=?, identifier=? "
                              "WHERE plan=? AND key=? AND decision_id IS NULL", values).rowcount > 0

    def answer(self, plan_id, key, answer, *, by, wake=None):
        """Record the answer to an open decision, and the channel that gave it (by: a local caller, the Decisions
        API's decision, or a standing answer's plan); an answered decision keeps its first answer and its answerer.
        wake names the step that waits for the answer: unless it is running, it becomes due now, in the same
        transaction, so a step waiting on a slow schedule takes the answer on the next run."""
        answer, key = checked_text(answer, "Invalid decision field"), checked_name(key)
        with self.write() as db:
            changed = db.execute("UPDATE plan_decisions SET answer=?, answered=? "
                                 "WHERE plan=? AND key=? AND answered IS NULL "
                                 f"AND plan IN ({UNFINISHED_PLANS})",
                                 (answer, self.now(), plan_id, key)
                                 ).rowcount > 0
            if changed:
                db.execute("INSERT INTO plan_answer_order (plan, key) VALUES (?, ?)", (plan_id, key))
            if not changed:
                return False
            db.execute("INSERT INTO plan_decision_answerers (plan, key, answered_by) VALUES (?, ?, ?)",
                       (plan_id, key, checked_name(by)))
            if wake is not None:
                db.execute("UPDATE plan_steps SET due=0 WHERE plan=? AND step=? AND state<>'running'",
                           (plan_id, checked_name(wake)))
            return True

    def _decisions(self, clause, *args):
        channel = ("a.answered_by FROM plan_decisions d LEFT JOIN plan_decision_answerers a "
                   "ON a.plan = d.plan AND a.key = d.key " if self.has_answerers else "NULL FROM plan_decisions d ")
        return [Decision(row[0], row[1], bool(row[2]), *row[3:]) for row in self.db.execute(
            "SELECT d.plan, d.key, d.standing, d.decision_id, d.identifier, d.answer, d.answered, "
            + channel + clause, args)]

    def decision(self, plan_id, key):
        return next(iter(self._decisions("WHERE d.plan=? AND d.key=?", plan_id, key)), None)

    def plan_decisions(self, plan_id):
        return self._decisions("WHERE d.plan=? ORDER BY d.key", plan_id)

    def standing_answer(self, key):
        """The latest standing answer to a question, from any plan: a new release alone never asks it again."""
        sequence = ("(SELECT sequence FROM plan_answer_order a WHERE a.plan=d.plan "
                    "AND a.key=d.key) DESC, " if self.has_answer_order else "")
        return next(iter(self._decisions("WHERE d.key=? AND d.standing=1 AND d.answered IS NOT NULL "
                                         f"ORDER BY {sequence}d.answered DESC, d.plan DESC LIMIT 1", key)), None)
