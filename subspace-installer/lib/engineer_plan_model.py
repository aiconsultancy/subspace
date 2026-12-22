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


PLAN_FINAL = frozenset({PlanState.READY, PlanState.SUPERSEDED, PlanState.ABANDONED})
UNFINISHED = frozenset(PlanState) - PLAN_FINAL
IN_FLIGHT = UNFINISHED - {PlanState.QUEUED}


def _plan_state_sql(states):
    # Only fixed schema enum values enter this predicate, never caller input.
    values = ", ".join(f"'{state.value}'" for state in PlanState if state in states)
    return f"state IN ({values})"


IN_FLIGHT_SQL = _plan_state_sql(IN_FLIGHT)
UNFINISHED_SQL = _plan_state_sql(UNFINISHED)

PLAN_SCHEMA = ("""CREATE TABLE IF NOT EXISTS update_plans (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, base TEXT NOT NULL, state TEXT NOT NULL,
    selected TEXT,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX IF NOT EXISTS plan_target ON update_plans(scope, target)""",
    f"""CREATE UNIQUE INDEX IF NOT EXISTS active_plan ON update_plans(scope) WHERE {IN_FLIGHT_SQL}""",
    """CREATE TABLE IF NOT EXISTS plan_steps (
    plan INTEGER NOT NULL REFERENCES update_plans(id), step TEXT NOT NULL, state TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    result TEXT, external TEXT, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (plan, step)
)""", """CREATE TABLE IF NOT EXISTS plan_decisions (
    plan INTEGER NOT NULL REFERENCES update_plans(id), key TEXT NOT NULL, standing INTEGER NOT NULL DEFAULT 0,
    decision_id TEXT, identifier TEXT, answer TEXT, answered INTEGER,
    PRIMARY KEY (plan, key)
)""", """CREATE TABLE IF NOT EXISTS plan_answer_order (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, plan INTEGER NOT NULL, key TEXT NOT NULL, UNIQUE (plan, key),
    FOREIGN KEY (plan, key) REFERENCES plan_decisions(plan, key)
)""", """CREATE TABLE IF NOT EXISTS plan_step_claims (
    plan INTEGER NOT NULL, step TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (plan, step),
    FOREIGN KEY (plan, step) REFERENCES plan_steps(plan, step)
)""", """CREATE TABLE IF NOT EXISTS plan_step_outcomes (
    plan INTEGER NOT NULL, step TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, selected TEXT,
    PRIMARY KEY (plan, step), FOREIGN KEY (plan, step) REFERENCES plan_steps(plan, step)
)""", """CREATE TABLE IF NOT EXISTS plan_decision_answerers (
    plan INTEGER NOT NULL, key TEXT NOT NULL, answered_by TEXT NOT NULL,
    PRIMARY KEY (plan, key), FOREIGN KEY (plan, key) REFERENCES plan_decisions(plan, key)
)""", """CREATE TABLE IF NOT EXISTS decision_proposals (
    scope TEXT NOT NULL, question TEXT NOT NULL, decision TEXT NOT NULL,
    version INTEGER NOT NULL, verified INTEGER NOT NULL,
    PRIMARY KEY (scope, question, decision)
)""", """CREATE TABLE IF NOT EXISTS decision_attempts (
    attempt TEXT PRIMARY KEY NOT NULL, plan INTEGER NOT NULL REFERENCES update_plans(id),
    question TEXT NOT NULL, scope TEXT NOT NULL, sent INTEGER NOT NULL, offered INTEGER,
    requested INTEGER, actor TEXT, consumed INTEGER, refusal_status INTEGER,
    state TEXT NOT NULL CHECK(state IN ('sent','offered','requested','consumed','refused','observed'))
)""", """CREATE TABLE IF NOT EXISTS publication_creates (
    repository_id INTEGER NOT NULL, branch TEXT NOT NULL, PRIMARY KEY (repository_id, branch)
)""", """CREATE TABLE IF NOT EXISTS rollout_discoveries (
    id INTEGER PRIMARY KEY, plan INTEGER NOT NULL REFERENCES update_plans(id), target TEXT NOT NULL,
    UNIQUE (plan, target)
)""")
EXPECTED_OBJECTS = (("table", "update_plans"), ("index", "plan_target"), ("index", "active_plan"),
                    ("table", "plan_steps"), ("table", "plan_decisions"), ("table", "plan_step_claims"),
                    ("table", "plan_step_outcomes"), ("table", "plan_answer_order"), ("table", "publication_creates"),
                    ("table", "plan_decision_answerers"), ("table", "decision_proposals"),
                    ("table", "decision_attempts"), ("table", "rollout_discoveries"))
