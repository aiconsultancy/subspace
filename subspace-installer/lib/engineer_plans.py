"""The Chief Engineer's update plans: one durable record per update it prepares, the steps that prepare it, and the
decisions it asks. The tables are the journal's (engineer_journal.PLAN_SCHEMA); this module holds every query on them.
It records; the planner decides what to record.

    plans = PlanStore(db, clock)                  the journal's schema, created or upgraded
    plans.create(scope, target, base)             the plan for target, created once: in flight, or queued behind the
                                                  scope's latest plan
    plans.get(plan_id) / plans.find(scope, target) / plans.active(scope)
    plans.transition(plan, state, selected=None)  a guarded change of state; False if the plan changed or may not move
    plans.promote(scope)                          the oldest queued plan starts once nothing is in flight
    plans.evaluate(plan_id, {step: digest})       record what each step reads; a changed input resets that step and
                                                  every step of a later stage, and returns their names
    plans.start_step(plan_id, step, digest)       a startable, due step becomes running if digest is still its input
    plans.finish_step(plan_id, step, digest, state, result=None, external=None, due=0)
                                                  settle a step only for the inputs its result came from
    plans.steps(plan_id)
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
from enum import Enum
import hashlib
import json
import sqlite3
import time

from engineer_journal import prepare

STAGES = ("resolve", "compare", "effective", "integrate", "checks", "decide", "pr", "merged", "deploy-repo",
          "pair-test")
NAME_LIMIT = 200  # bytes: a scope, step name or decision key
VALUE_LIMIT = 16 * 1024  # bytes: one stored JSON value; larger artefacts live in files named by their digest


class PlanState(str, Enum):
    QUEUED = "queued"  # waiting behind the scope's plan in flight
    PREPARING = "preparing"
    WAITING = "waiting"  # on a pull request, its checks or its merge
    DECIDING = "deciding"  # on an open decision
    BLOCKED = "blocked"  # on an outside action
    FAILED = "failed"  # diagnosed, backing off
    READY = "ready"  # tested, with exact build inputs
    SUPERSEDED = "superseded"
    ABANDONED = "abandoned"


FINAL = frozenset({PlanState.READY, PlanState.SUPERSEDED, PlanState.ABANDONED})
IN_FLIGHT = frozenset(PlanState) - FINAL - {PlanState.QUEUED}
# A queued plan starts only through promote(), which checks that nothing else is in flight; a final plan never moves.
ALLOWED = {**{state: frozenset(PlanState) - {PlanState.QUEUED, state} for state in IN_FLIGHT},
           PlanState.QUEUED: frozenset({PlanState.SUPERSEDED, PlanState.ABANDONED})}


class StepState(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    WAITING = "waiting"
    DONE = "done"
    FAILED = "failed"
    BLOCKED = "blocked"


STARTABLE = (StepState.PENDING, StepState.FAILED, StepState.BLOCKED)
SETTLED = frozenset(StepState) - {StepState.PENDING, StepState.RUNNING}


@dataclass(frozen=True)
class Plan:
    id: int
    scope: str
    target: dict
    base: dict
    state: PlanState
    selected: dict | None
    follows: int | None
    version: int


@dataclass(frozen=True)
class Step:
    name: str
    state: StepState
    inputs: str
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
    state: str
    answer: str | None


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
    def __init__(self, db, clock=time.time):
        self.db, self.clock = db, clock
        prepare(db)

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
                     PlanState(row["state"]), loaded(row["selected"]), row["follows"], row["version"])
                for row in cursor.execute("SELECT * FROM update_plans " + clause, args)]

    def get(self, plan_id):
        return next(iter(self.plans("WHERE id=?", plan_id)), None)

    def find(self, scope, target):
        return next(iter(self.plans("WHERE scope=? AND target=?", scope, encoded(target))), None)

    def active(self, scope):
        """The scope's plan in flight, if any."""
        states, values = in_clause(IN_FLIGHT)
        return next(iter(self.plans(f"WHERE scope=? AND state IN {states}", scope, *values)), None)

    def create(self, scope, target, base):
        """The plan for (scope, target), created once. A new plan is in flight unless an earlier plan of the scope is
        still unfinished, when it is queued behind the latest of them."""
        key = (checked_name(scope), encoded(target))
        with self.write() as db:
            if db.execute("SELECT 1 FROM update_plans WHERE scope=? AND target=?", key).fetchone() is None:
                states, values = in_clause(frozenset(PlanState) - FINAL)
                latest = db.execute(f"SELECT max(id) FROM update_plans WHERE scope=? AND state IN {states}",
                                    (scope, *values)).fetchone()[0]
                now = self.now()
                db.execute("INSERT INTO update_plans (scope, target, base, state, follows, created, updated) "
                           "VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (*key, encoded(base), (PlanState.PREPARING if latest is None else PlanState.QUEUED).value,
                            latest, now, now))
        return self.find(scope, target)

    def transition(self, plan, state, selected=None):
        """Move plan to state, recording its selected build inputs if given, unless ALLOWED refuses the move or the
        plan changed since it was read."""
        if state not in ALLOWED.get(plan.state, ()):
            return False
        with self.write() as db:
            return db.execute("UPDATE update_plans SET state=?, selected=coalesce(?, selected), updated=?, "
                              "version=version+1 WHERE id=? AND version=?",
                              (state.value, encoded(selected), self.now(), plan.id, plan.version)).rowcount > 0

    def promote(self, scope):
        """Start the scope's oldest queued plan if nothing is in flight: that plan, or None."""
        states, values = in_clause(IN_FLIGHT)
        with self.write() as db:
            if db.execute(f"SELECT 1 FROM update_plans WHERE scope=? AND state IN {states}", (scope, *values)).fetchone():
                return None
            row = db.execute("SELECT min(id) FROM update_plans WHERE scope=? AND state=?",
                             (scope, PlanState.QUEUED.value)).fetchone()
            if row[0] is None:
                return None
            db.execute("UPDATE update_plans SET state=?, updated=?, version=version+1 WHERE id=?",
                       (PlanState.PREPARING.value, self.now(), row[0]))
        return self.get(row[0])

    def evaluate(self, plan_id, inputs):
        """Record each step's input digest. A step whose digest is new or changed becomes pending, and so does every
        recorded step of a later stage. A reset drops the step's result and attempts but keeps its external
        reference, so a pull request or decision is found again, never made twice. The reset steps, in stage order."""
        for name, value in inputs.items():
            stage(name)
            if not isinstance(value, str) or len(value) != 64:
                raise ValueError("A step's input must be a SHA-256 digest")
        with self.write() as db:
            stored = dict(db.execute("SELECT step, inputs FROM plan_steps WHERE plan=?", (plan_id,)))
            moved = {name: value for name, value in inputs.items() if stored.get(name) != value}
            first = min(map(stage, moved), default=len(STAGES))
            later = [name for name in stored if stage(name) > first and name not in moved]
            db.executemany("INSERT INTO plan_steps (plan, step, state, inputs) VALUES (?, ?, 'pending', ?) "
                           "ON CONFLICT(plan, step) DO UPDATE SET inputs=excluded.inputs, state='pending', result=NULL, "
                           "attempts=0, due=0", [(plan_id, name, value) for name, value in moved.items()])
            db.executemany("UPDATE plan_steps SET state='pending', result=NULL, attempts=0, due=0 "
                           "WHERE plan=? AND step=?", [(plan_id, name) for name in later])
        return sorted((*moved, *later), key=lambda name: (stage(name), name))

    def start_step(self, plan_id, step, inputs):
        """Mark step running and count the attempt if it is startable, due and still reads inputs."""
        states, values = in_clause(STARTABLE)
        with self.write() as db:
            return db.execute(f"UPDATE plan_steps SET state='running', attempts=attempts+1 WHERE plan=? AND step=? "
                              f"AND inputs=? AND due<=? AND state IN {states}",
                              (plan_id, step, inputs, self.now(), *values)).rowcount > 0

    def finish_step(self, plan_id, step, inputs, state, result=None, external=None, due=0):
        """Settle a running step with what it found. If its inputs moved meanwhile, the result came from old inputs:
        nothing is written and the answer is False."""
        if state not in SETTLED:
            raise ValueError("A step settles as waiting, done, failed or blocked")
        with self.write() as db:
            return db.execute("UPDATE plan_steps SET state=?, result=?, external=coalesce(?, external), due=? "
                              "WHERE plan=? AND step=? AND inputs=? AND state='running'",
                              (state.value, encoded(result), encoded(external), due, plan_id, step,
                               inputs)).rowcount > 0

    def steps(self, plan_id):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        found = [Step(row["step"], StepState(row["state"]), row["inputs"], loaded(row["result"]),
                      loaded(row["external"]), row["attempts"], row["due"])
                 for row in cursor.execute("SELECT * FROM plan_steps WHERE plan=?", (plan_id,))]
        return sorted(found, key=lambda item: (stage(item.name), item.name))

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
            return db.execute("UPDATE plan_decisions SET state='answered', answer=?, answered=? "
                              "WHERE plan=? AND key=? AND state='open'", (answer, self.now(), plan_id, key)).rowcount > 0

    def decisions(self, clause, *args):
        return [Decision(row[0], row[1], bool(row[2]), *row[3:]) for row in self.db.execute(
            "SELECT plan, key, standing, decision_id, identifier, state, answer FROM plan_decisions " + clause, args)]

    def decision(self, plan_id, key):
        return next(iter(self.decisions("WHERE plan=? AND key=?", plan_id, key)), None)

    def standing_answer(self, key):
        """The latest standing answer to a question, from any plan: a new release alone never asks it again."""
        return next(iter(self.decisions("WHERE key=? AND standing=1 AND state='answered' ORDER BY answered DESC, plan DESC "
                                        "LIMIT 1", key)), None)
