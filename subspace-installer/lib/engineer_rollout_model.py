"""State vocabulary and additive journal schema for Engineer rollouts across fleets."""

from enum import Enum


class RolloutState(str, Enum):
    PLANNED = "planned"  # the plan is ready; nothing has been submitted
    CANARY = "canary"  # the canary fleet, waves[0], deploys
    CANARY_VERIFY = "canary-verify"  # the canary's run is checked against the gate
    SHARED = "shared"  # each shared component is deployed once
    COMPAT = "compat"  # fleets still on the previous version check the shared components
    ROLLING = "rolling"  # wave `wave` (1 or later) deploys
    DONE = "done"
    HALTED = "halted"  # stopped at halted_in until its failed target is healthy again
    DEFERRED = "deferred"  # held by a control until resumed to deferred_from
    SUPERSEDED = "superseded"  # a newer rollout of the scope replaced it
    ABANDONED = "abandoned"


class Role(str, Enum):
    COORDINATOR = "coordinator"
    MEMBER = "member"


class TargetState(str, Enum):
    PENDING = "pending"  # not submitted
    STARTED = "started"  # submitted; its deploy run has not passed the gate
    HEALTHY = "healthy"
    FAILED = "failed"
    HELD = "held"
    SKIPPED = "skipped"


class SharedKind(str, Enum):
    VM = "vm"  # a shared server one fleet's installer deploys
    PIPELINE = "pipeline"  # built and deployed by the organisation's own pipeline from the pins


# The normal order. HALTED and DEFERRED leave it and come back to the state they left.
PROGRESS = (RolloutState.PLANNED, RolloutState.CANARY, RolloutState.CANARY_VERIFY, RolloutState.SHARED,
            RolloutState.COMPAT, RolloutState.ROLLING, RolloutState.DONE)
FINAL = frozenset({RolloutState.DONE, RolloutState.SUPERSEDED, RolloutState.ABANDONED})
# Why a fleet's submit was refused, as its status publishes it (SUB-DOC-11 §2), never stream A's own text, and the
# next step a report of it names.
REFUSALS = {
    "waiting": "wait for the active deploy",
    "busy": "wait for the active deploy",
    "active-held": "release the hold on the active deploy",
    "release-held": "release the hold; the submit is retried",
    "plan-mismatch": "a new rollout or operator action",
    "refused": "read the refusal in that fleet's Engineer journal",
}
TARGET_FINAL = frozenset({TargetState.HEALTHY, TargetState.SKIPPED})
FINAL_ROLLOUT = ", ".join(f"'{state.value}'" for state in RolloutState if state in FINAL)

ROLLOUT_SCHEMA = ("""CREATE TABLE IF NOT EXISTS rollouts (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, plan INTEGER NOT NULL REFERENCES update_plans(id),
    scope TEXT NOT NULL, target_digest TEXT NOT NULL, shared TEXT NOT NULL, waves TEXT NOT NULL, role TEXT NOT NULL,
    state TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 0, halted_in TEXT, deferred_from TEXT, shared_at INTEGER,
    lease TEXT, remote_commit TEXT, report_run INTEGER,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0
)""", f"""CREATE UNIQUE INDEX IF NOT EXISTS active_rollout ON rollouts(scope) WHERE state NOT IN ({FINAL_ROLLOUT})""",
    """CREATE TABLE IF NOT EXISTS rollout_targets (
    rollout INTEGER NOT NULL REFERENCES rollouts(id), target TEXT NOT NULL, state TEXT NOT NULL,
    deploy_key TEXT, verification TEXT, report_run INTEGER, updated INTEGER NOT NULL,
    PRIMARY KEY (rollout, target)
)""", """CREATE TABLE IF NOT EXISTS rollout_intents (
    key TEXT PRIMARY KEY, plan INTEGER NOT NULL REFERENCES update_plans(id)
)""")

EXPECTED_OBJECTS = (("table", "rollouts"), ("index", "active_rollout"), ("table", "rollout_targets"),
                    ("table", "rollout_intents"))
