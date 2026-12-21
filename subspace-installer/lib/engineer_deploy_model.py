"""State vocabulary and additive journal schema for the Engineer's deploys on this VM (SUB-DOC-10 rev 3 §2)."""

from enum import Enum


class DeployState(str, Enum):
    QUEUED = "queued"
    QUIESCING = "quiescing"
    CAPTURING = "capturing"
    APPLYING = "applying"
    MIGRATING = "migrating"
    VERIFYING = "verifying"
    RESUMING = "resuming"
    DONE = "done"
    RECOVERING = "recovering"
    RESTORED = "restored"  # the previous version is healthy again
    FAILED = "failed"  # needs a decision or an outside action, named in failure and decision
    DEFERRED = "deferred"  # waits for the maintenance window or a back-off, and resumes by itself
    HELD = "held"  # an operator or rollout defer: resumes only on release
    SUPERSEDED = "superseded"


class Failure(str, Enum):
    CONFIG = "config"
    HEALTH = "health"
    MIGRATION = "migration"
    APPLY = "apply"
    OUTSIDE = "outside"


class Trigger(str, Enum):
    PLAN = "plan"
    OPERATOR = "operator"
    REPAIR = "repair"
    RESTORE = "restore"


class StepState(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"
    SKIPPED = "skipped"


S = DeployState
ENDING = frozenset({S.DONE, S.RESTORED, S.FAILED, S.SUPERSEDED})
REOPENABLE = frozenset({S.RESTORED, S.FAILED})  # only on retry
# Not yet applying: a new target supersedes a run in one of these, and a hold may pause it.
BEFORE_APPLY = frozenset({S.QUEUED, S.DEFERRED, S.HELD, S.QUIESCING, S.CAPTURING})
PAUSABLE = BEFORE_APPLY - {S.HELD}
# Every allowed change of state. Recovery starts only once something was applied; before that, a run that cannot
# continue fails with the reason. Restored and failed reopen only through retry (REOPENED), never a transition.
ALLOWED = {
    S.QUEUED: frozenset({S.QUIESCING, S.DEFERRED, S.HELD, S.SUPERSEDED, S.FAILED}),
    S.DEFERRED: frozenset({S.QUEUED, S.QUIESCING, S.HELD, S.SUPERSEDED, S.FAILED}),
    S.HELD: frozenset({S.QUEUED, S.SUPERSEDED}),
    S.QUIESCING: frozenset({S.CAPTURING, S.DEFERRED, S.HELD, S.SUPERSEDED, S.FAILED}),
    S.CAPTURING: frozenset({S.APPLYING, S.DEFERRED, S.HELD, S.SUPERSEDED, S.FAILED}),
    S.APPLYING: frozenset({S.MIGRATING, S.RECOVERING}),
    S.MIGRATING: frozenset({S.VERIFYING, S.RECOVERING}),
    S.VERIFYING: frozenset({S.RESUMING, S.RECOVERING}),
    S.RESUMING: frozenset({S.DONE, S.RECOVERING}),
    S.RECOVERING: frozenset({S.RESTORED, S.VERIFYING, S.FAILED}),
}
REOPENED = frozenset({S.QUEUED, S.DEFERRED})
ENDING_SQL = ", ".join(f"'{state.value}'" for state in DeployState if state in ENDING)

DEPLOY_SCHEMA = ("""CREATE TABLE IF NOT EXISTS deploys (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, plan INTEGER REFERENCES update_plans(id),
    trigger TEXT NOT NULL, scope TEXT NOT NULL, target TEXT NOT NULL, previous TEXT, observed TEXT,
    state TEXT NOT NULL, phase TEXT NOT NULL, phase_inputs TEXT, recovery TEXT, verification TEXT, failure TEXT,
    decision TEXT, run INTEGER, rollout TEXT, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0
)""", """CREATE INDEX IF NOT EXISTS deploys_rollout ON deploys(rollout)""",
    f"""CREATE UNIQUE INDEX IF NOT EXISTS active_deploy ON deploys((1)) WHERE state NOT IN ({ENDING_SQL})""",
    """CREATE TABLE IF NOT EXISTS deploy_steps (
    deploy INTEGER NOT NULL REFERENCES deploys(id), step TEXT NOT NULL, state TEXT NOT NULL, evidence TEXT,
    receipt TEXT, started INTEGER, finished INTEGER,
    PRIMARY KEY (deploy, step)
)""", """CREATE TABLE IF NOT EXISTS release_failures (
    target_digest TEXT PRIMARY KEY, failures INTEGER NOT NULL, last_deploy INTEGER, next_allowed INTEGER NOT NULL,
    reason TEXT
)""")
EXPECTED_OBJECTS = (("table", "deploys"), ("index", "deploys_rollout"), ("index", "active_deploy"),
                    ("table", "deploy_steps"), ("table", "release_failures"))
