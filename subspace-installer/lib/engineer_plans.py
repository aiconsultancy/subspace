"""The Chief Engineer's update plans: one durable record per update it prepares, the steps that prepare it, and the
decisions it asks. The journal prepares engineer_plan_model.PLAN_SCHEMA; this module holds every query on it.
It records; the planner decides what to record.

    plans = PlanStore(db, clock)                  the journal's additive schema is prepared
    plans.create(scope, target, base)             the plan for target, created once: in flight, or queued by plan ID
    plans.get(plan_id) / plans.find(scope, target) / plans.active(scope)
    plans.transition(plan, state, selected=None, report=None)
                                                  a guarded change of state, reported with it; False if the plan
                                                  changed or may not move
    plans.promote(scope)                          the oldest queued plan starts once nothing is in flight
    plans.evaluate(plan_id, {step: input_digest}) record what each step reads; a changed digest resets that step and
                                                  every step of a later stage, and returns their names
    plans.recover_running(plan_id)               requeue interrupted work once after acquiring updates.lock
    plans.start_step(plan_id, step, input_digest) claim token for this attempt, or None
    plans.finish_step(plan_id, step, input_digest, state, result=None, external=None, due=0, *, claim)
                                                  settle a step only for the inputs its result came from
    plans.owns_step_claim(plan_id, step, input_digest, claim)  check before handing off effects
    plans.steps(plan_id) / plans.step(plan_id, name)
    plans.ask(plan_id, key, standing=False)       the plan's decision row for a question, created once
    plans.attach(plan_id, key, decision_id, identifier) / plans.answer(plan_id, key, answer) / plans.decision(...)
    plans.standing_answer(key)                    the latest standing answer to that question, from any plan

A step is named by its stage, optionally with a qualifier ("integrate:example-org/subspace"). Stages run in STAGES
order, so a step depends on every step of an earlier stage. Each write is one IMMEDIATE transaction, and a plan's
change of state is checked against the version it was read at, so a concurrent writer's change is never overwritten.
Standard library only.
"""

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import sqlite3
import time
import uuid

from engineer_journal import prepare
from engineer_plan_model import IN_FLIGHT, IN_FLIGHT_SQL, UNFINISHED_SQL, PlanState, StepState

STAGES = ("resolve", "compare", "effective", "integrate", "checks", "decide", "pr", "merged", "deploy-repo",
          "pair-test")
NAME_LIMIT = 200  # bytes: a scope, step name or decision key
VALUE_LIMIT = 16 * 1024  # bytes: one stored JSON value; larger artefacts live in files named by their digest


# A queued plan starts only through promote(), which checks that nothing else is in flight; a final plan never moves.
ALLOWED = {**{state: frozenset(PlanState) - {PlanState.QUEUED, state} for state in IN_FLIGHT},
           PlanState.QUEUED: frozenset({PlanState.SUPERSEDED, PlanState.ABANDONED})}


STARTABLE = (StepState.PENDING, StepState.WAITING, StepState.FAILED, StepState.BLOCKED)
RUNNING_CLAIM = ("plan=:plan AND step=:step AND input_digest=:digest AND state='running' AND EXISTS "
                 "(SELECT 1 FROM plan_step_claims WHERE plan=:plan AND step=:step AND token=:claim)")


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


@dataclass(frozen=True)
class Decision:
    plan: int
    key: str
    standing: bool
    decision_id: str | None
    identifier: str | None
    answer: str | None
    answered: int | None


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


def checked_name(value):
    if not isinstance(value, str) or not value or len(value.encode()) > NAME_LIMIT or not value.isprintable():
        raise ValueError("Invalid plan name")
    return value


def stage(step):
    """The index in STAGES of step's stage; ValueError for a step no stage names."""
    name = checked_name(step).partition(":")[0]
    if name not in STAGES:
        raise ValueError("A step must name a stage")
    return STAGES.index(name)


def in_clause(states):
    return f"({','.join('?' * len(states))})", tuple(state.value for state in states)


class PlanStore:
    def __init__(self, db, clock=time.time, *, initialise=True):
        self.db, self.clock = db, clock
        if not initialise:
            return
        prepare(db)
        # One token per step, including on journals created before claims existed. Older repair workers
        # can still open this journal. Only the planner needs the extra table.
        db.execute("CREATE TABLE IF NOT EXISTS plan_step_claims ("
                   "plan INTEGER NOT NULL, step TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (plan, step), "
                   "FOREIGN KEY (plan, step) REFERENCES plan_steps(plan, step))")

    def now(self):
        return int(self.clock())

    @contextmanager
    def write(self):
        """One IMMEDIATE transaction, so each read and write in it happens under SQLite's writer lock."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            yield self.db

    def plans(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return [Plan(row["id"], row["scope"], json.loads(row["target"]), json.loads(row["base"]),
                     PlanState(row["state"]), loaded(row["selected"]), row["version"])
                for row in cursor.execute("SELECT * FROM update_plans " + clause, args)]

    def get(self, plan_id):
        return next(iter(self.plans("WHERE id=?", plan_id)), None)

    def find(self, scope, target):
        return next(iter(self.plans("WHERE scope=? AND target=?", scope, encoded(target))), None)

    def active(self, scope):
        """The scope's plan in flight, if any."""
        return next(iter(self.plans(f"WHERE scope=? AND {IN_FLIGHT_SQL}", scope)), None)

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
        plan changed since it was read. report(db), if given, writes the change's report in the same transaction, so
        the two commit together, once."""
        if state not in ALLOWED.get(plan.state, ()):
            return False
        with self.write() as db:
            moved = db.execute("UPDATE update_plans SET state=?, selected=coalesce(?, selected), updated=?, "
                               "version=version+1 WHERE id=? AND version=?",
                               (state.value, encoded(selected), self.now(), plan.id, plan.version)).rowcount > 0
            if moved and report is not None:
                report(db)
            return moved

    def promote(self, scope):
        """Start the scope's oldest queued plan if nothing is in flight: that plan, or None."""
        with self.write() as db:
            if self.active(scope) is not None:
                return None
            row = db.execute("SELECT min(id) FROM update_plans WHERE scope=? AND state=?",
                             (scope, PlanState.QUEUED.value)).fetchone()
            if row[0] is None:
                return None
            db.execute("UPDATE update_plans SET state=?, updated=?, version=version+1 WHERE id=?",
                       (PlanState.PREPARING.value, self.now(), row[0]))
        return self.get(row[0])

    def invalidate_ready(self, scope, base):
        """Retain history and selected receipts, but withdraw readiness after installation drift."""
        with self.write() as db:
            db.execute("UPDATE update_plans SET state=?, version=version+1, updated=? "
                       "WHERE scope=? AND state=? AND base<>?",
                       (PlanState.SUPERSEDED.value, self.now(), scope, PlanState.READY.value, encoded(base)))

    def queued(self, scope):
        return self.plans("WHERE scope=? AND state=? ORDER BY id", scope, PlanState.QUEUED.value)

    @classmethod
    def reader(cls, db):
        available = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='update_plans'").fetchone()
        return cls(db, initialise=False) if available else None

    def refresh_base(self, plan, base):
        """Under updates.lock, keep the target and external references. The compare digest invalidates later work."""
        with self.write() as db:
            if not db.execute("UPDATE update_plans SET base=?, version=version+1, updated=? "
                              "WHERE id=? AND version=?", (encoded(base), self.now(), plan.id, plan.version)).rowcount:
                raise RuntimeError("The plan changed during baseline refresh")

    def evaluate(self, plan_id, input_digests):
        """Record each step's input digest. A step whose digest is new or changed becomes pending, and so does every
        recorded step of a later stage. A reset drops the step's result and attempts but keeps its external
        reference, so a pull request or decision is found again, never made twice. The reset steps, in stage order."""
        for name, value in input_digests.items():
            stage(name)
            if not isinstance(value, str) or len(value) != 64:
                raise ValueError("A step's input must be a SHA-256 digest")
        with self.write() as db:
            stored = dict(db.execute("SELECT step, input_digest FROM plan_steps WHERE plan=?", (plan_id,)))
            moved = {name: value for name, value in input_digests.items() if stored.get(name) != value}
            first = min(map(stage, moved), default=len(STAGES))
            if moved:
                # A plan read before this reset can no longer be declared ready.
                if not db.execute("UPDATE update_plans SET version=version+1, updated=? WHERE id=?",
                                  (self.now(), plan_id)).rowcount:
                    raise ValueError("Unknown update plan")
            later = [name for name in stored if stage(name) > first and name not in moved]
            db.executemany("INSERT INTO plan_steps (plan, step, state, input_digest) VALUES (?, ?, 'pending', ?) "
                           "ON CONFLICT(plan, step) DO UPDATE SET input_digest=excluded.input_digest, "
                           "state='pending', result=NULL, "
                           "attempts=0, due=0", [(plan_id, name, value) for name, value in moved.items()])
            db.executemany("UPDATE plan_steps SET state='pending', result=NULL, attempts=0, due=0 "
                           "WHERE plan=? AND step=?", [(plan_id, name) for name in later])
        return sorted((*moved, *later), key=lambda name: (stage(name), name))

    def recover_running(self, plan_id):
        """Requeue interrupted work when resuming an active plan under the exclusive updates.lock.

        Call once after acquiring the lock, before starting any steps. Only the lock holder settles steps.
        Preserve attempts and external references so the next attempt can reconcile remote work first.
        """
        states, values = in_clause(IN_FLIGHT)
        with self.write() as db:
            count = db.execute("UPDATE plan_steps SET state='pending', due=0 WHERE plan=? AND state='running' "
                               f"AND plan IN (SELECT id FROM update_plans WHERE state IN {states})",
                               (plan_id, *values)).rowcount
            if count:
                db.execute("UPDATE update_plans SET version=version+1, updated=? WHERE id=?", (self.now(), plan_id))
            return count

    def start_step(self, plan_id, step, input_digest):
        """Claim a due step. A reset can reuse both the digest and attempt number, so neither identifies a run."""
        states, values = in_clause(STARTABLE)
        with self.write() as db:
            changed = db.execute(f"UPDATE plan_steps SET state='running', attempts=attempts+1 WHERE plan=? AND step=? "
                                 f"AND input_digest=? AND due<=? AND state IN {states}",
                                 (plan_id, step, input_digest, self.now(), *values))
            if not changed.rowcount:
                return None
            claim = uuid.uuid4().hex
            db.execute("INSERT INTO plan_step_claims (plan, step, token) VALUES (?, ?, ?) "
                       "ON CONFLICT(plan, step) DO UPDATE SET token=excluded.token", (plan_id, step, claim))
            return claim

    def finish_step(self, plan_id, step, input_digest, state, result=None, external=None, due=0, *, claim):
        """Settle only the running attempt that produced this result, under the same writer lock as start_step."""
        if state not in SETTLED:
            raise ValueError("A step settles as waiting, done, failed or blocked")
        with self.write() as db:
            return db.execute("UPDATE plan_steps SET state=:state, result=:result, "
                              "external=coalesce(:external, external), due=:due "
                              f"WHERE {RUNNING_CLAIM}",
                              {**claim_params(plan_id, step, input_digest, claim), "state": state.value,
                               "result": encoded(result), "external": encoded(external), "due": due}).rowcount > 0

    def owns_step_claim(self, plan_id, step, input_digest, claim):
        """Whether trusted hand-off may begin for this exact running step, under the planner lock."""
        return self.db.execute(f"SELECT 1 FROM plan_steps WHERE {RUNNING_CLAIM}",
                               claim_params(plan_id, step, input_digest, claim)).fetchone() is not None

    def step(self, plan_id, name):
        return next(self._steps("WHERE plan=? AND step=?", plan_id, name), None)

    def steps(self, plan_id):
        return sorted(self._steps("WHERE plan=?", plan_id), key=lambda item: (stage(item.name), item.name))

    def _steps(self, where, *args):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        for row in cursor.execute(f"SELECT * FROM plan_steps {where}", args):
            yield Step(row["step"], StepState(row["state"]), row["input_digest"], loaded(row["result"]),
                       loaded(row["external"]), row["attempts"], row["due"])

    def ask(self, plan_id, key, standing=False):
        """The plan's decision row for a question, created once: a plan never asks the same question twice. A
        standing answer applies beyond its plan (standing_answer)."""
        with self.write() as db:
            db.execute("INSERT OR IGNORE INTO plan_decisions (plan, key, standing) VALUES (?, ?, ?)",
                       (plan_id, checked_name(key), int(standing)))
        return self.decision(plan_id, key)

    def attach(self, plan_id, key, decision_id, identifier):
        """Record the tracker's decision for the question once; an attached decision is never replaced."""
        with self.write() as db:
            return db.execute("UPDATE plan_decisions SET decision_id=?, identifier=? "
                              "WHERE plan=? AND key=? AND decision_id IS NULL",
                              (decision_id, identifier, plan_id, key)).rowcount > 0

    def answer(self, plan_id, key, answer):
        """Record the answer to an open decision; an answered decision keeps its first answer."""
        with self.write() as db:
            return db.execute("UPDATE plan_decisions SET answer=?, answered=? WHERE plan=? AND key=? AND answered IS NULL",
                              (answer, self.now(), plan_id, key)).rowcount > 0

    def decisions(self, clause, *args):
        return [Decision(row[0], row[1], bool(row[2]), *row[3:]) for row in self.db.execute(
            "SELECT plan, key, standing, decision_id, identifier, answer, answered FROM plan_decisions " + clause, args)]

    def decision(self, plan_id, key):
        return next(iter(self.decisions("WHERE plan=? AND key=?", plan_id, key)), None)

    def standing_answer(self, key):
        """The latest standing answer to a question, from any plan: a new release alone never asks it again."""
        return next(iter(self.decisions("WHERE key=? AND standing=1 AND answered IS NOT NULL ORDER BY answered DESC, plan DESC "
                                        "LIMIT 1", key)), None)
