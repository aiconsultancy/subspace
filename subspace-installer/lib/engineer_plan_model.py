"""State vocabulary and additive journal schema for Engineer plans."""

from enum import Enum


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


class StepState(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    WAITING = "waiting"
    DONE = "done"
    FAILED = "failed"
    BLOCKED = "blocked"


FINAL = frozenset({PlanState.READY, PlanState.SUPERSEDED, PlanState.ABANDONED})
IN_FLIGHT = frozenset(PlanState) - FINAL - {PlanState.QUEUED}
ACTIVE_PLAN = ", ".join(f"'{state.value}'" for state in PlanState if state in IN_FLIGHT)
PLAN_MARKER = ("table", "plan_decisions")  # The last object in this additive group.

PLAN_SCHEMA = ("""CREATE TABLE IF NOT EXISTS update_plans (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, base TEXT NOT NULL, state TEXT NOT NULL,
    selected TEXT,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX IF NOT EXISTS plan_target ON update_plans(scope, target)""",
    f"""CREATE UNIQUE INDEX IF NOT EXISTS active_plan ON update_plans(scope) WHERE state IN ({ACTIVE_PLAN})""",
    """CREATE TABLE IF NOT EXISTS plan_steps (
    plan INTEGER NOT NULL REFERENCES update_plans(id), step TEXT NOT NULL, state TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    result TEXT, external TEXT, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (plan, step)
)""", f"""CREATE TABLE IF NOT EXISTS {PLAN_MARKER[1]} (
    plan INTEGER NOT NULL REFERENCES update_plans(id), key TEXT NOT NULL, standing INTEGER NOT NULL DEFAULT 0,
    decision_id TEXT, identifier TEXT, answer TEXT, answered INTEGER,
    PRIMARY KEY (plan, key)
)""")
