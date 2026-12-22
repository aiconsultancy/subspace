"""State vocabulary and additive journal schema for the Engineer's deploys on this VM (SUB-DOC-10 revision 4 §2)."""

from enum import Enum


class Prior(Enum):
    ABSENT = "absent"  # Confirmed not installed. An unknown revision is not proof.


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
# How a change of state is made: STEP or HONOUR by the executor (transition), the others only by their own store
# function. HONOUR carries out the request recorded for that state (control["request"]), and only it.
STEP, HONOUR, RETRY, REOPEN, HOLD, RELEASE, SUPERSEDE = ("step", "honour", "retry", "reopen", "hold", "release",
                                                         "supersede")
# Every allowed change of state, and how it is made. Recovery starts only once something was applied; before that,
# a run that cannot continue fails with the reason. hold and a new target move a run only while it is queued or
# deferred: once it is quiescing or capturing they are recorded as requests, which the executor honours at a step
# boundary, after undoing its quiesce. A held run resumes only through release (or its hold's expiry). Restored and
# failed reopen only on retry; superseded, which the executor leaves before applying anything, on any submit.
EDGES = {
    S.QUEUED: {S.QUIESCING: STEP, S.DEFERRED: STEP, S.FAILED: STEP, S.HELD: HOLD, S.SUPERSEDED: SUPERSEDE},
    S.DEFERRED: {S.QUEUED: STEP, S.QUIESCING: STEP, S.FAILED: STEP, S.HELD: HOLD, S.SUPERSEDED: SUPERSEDE},
    S.HELD: {S.QUEUED: RELEASE, S.DEFERRED: RELEASE, S.SUPERSEDED: SUPERSEDE},
    S.QUIESCING: {S.CAPTURING: STEP, S.DEFERRED: STEP, S.FAILED: STEP, S.HELD: HONOUR, S.SUPERSEDED: HONOUR},
    S.CAPTURING: {S.APPLYING: STEP, S.DEFERRED: STEP, S.FAILED: STEP, S.HELD: HONOUR, S.SUPERSEDED: HONOUR},
    S.APPLYING: {S.MIGRATING: STEP, S.RECOVERING: STEP},
    S.MIGRATING: {S.VERIFYING: STEP, S.RECOVERING: STEP},
    S.VERIFYING: {S.RESUMING: STEP, S.RECOVERING: STEP},
    S.RESUMING: {S.DONE: STEP, S.RECOVERING: STEP},
    S.RECOVERING: {S.RESTORED: STEP, S.VERIFYING: STEP, S.FAILED: STEP},
    S.RESTORED: dict.fromkeys((S.QUEUED, S.DEFERRED, S.HELD), RETRY),
    S.FAILED: dict.fromkeys((S.QUEUED, S.DEFERRED, S.HELD), RETRY),
    S.SUPERSEDED: dict.fromkeys((S.QUEUED, S.DEFERRED, S.HELD), REOPEN),
}
REQUESTABLE = frozenset({S.QUIESCING, S.CAPTURING})  # hold and supersede are requests here
# A step's allowed changes: a done or skipped step never moves again.
STEP_EDGES = {StepState.PENDING: frozenset({StepState.RUNNING, StepState.DONE, StepState.FAILED, StepState.SKIPPED}),
              StepState.RUNNING: frozenset({StepState.DONE, StepState.FAILED}),
              StepState.FAILED: frozenset({StepState.RUNNING, StepState.SKIPPED})}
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
)""", """CREATE TABLE IF NOT EXISTS deploy_submissions (
    request_id TEXT PRIMARY KEY, intent TEXT NOT NULL, receipt TEXT NOT NULL
)""", """CREATE TABLE IF NOT EXISTS release_failures (
    target_digest TEXT PRIMARY KEY, failures INTEGER NOT NULL, last_deploy INTEGER, next_allowed INTEGER NOT NULL,
    reason TEXT
)""", """CREATE TABLE IF NOT EXISTS deploy_controls (
    deploy INTEGER PRIMARY KEY REFERENCES deploys(id), control TEXT NOT NULL
)""", """CREATE TABLE IF NOT EXISTS deploy_decisions (
    deploy INTEGER NOT NULL REFERENCES deploys(id), attempt INTEGER NOT NULL, target_digest TEXT NOT NULL,
    key TEXT NOT NULL, options TEXT NOT NULL, decision_id TEXT, identifier TEXT, legacy_pointer TEXT,
    disposition TEXT NOT NULL CHECK(disposition IN ('open','answered','stale')),
    answer TEXT, source TEXT, answerer TEXT, answered INTEGER,
    PRIMARY KEY (deploy, attempt, target_digest)
)""", """CREATE TABLE IF NOT EXISTS deploy_proposals (
    deploy INTEGER NOT NULL, attempt INTEGER NOT NULL, target_digest TEXT NOT NULL,
    nonce TEXT NOT NULL, scope TEXT, contract TEXT, candidate TEXT, reserved INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (deploy, attempt, target_digest),
    FOREIGN KEY (deploy, attempt, target_digest) REFERENCES deploy_decisions (deploy, attempt, target_digest)
)""", """CREATE TABLE IF NOT EXISTS deploy_candidates (
    deploy INTEGER NOT NULL, attempt INTEGER NOT NULL, target_digest TEXT NOT NULL,
    scope TEXT NOT NULL, candidate TEXT NOT NULL, version INTEGER NOT NULL,
    PRIMARY KEY (deploy, attempt, target_digest, scope, candidate),
    FOREIGN KEY (deploy, attempt, target_digest) REFERENCES deploy_decisions (deploy, attempt, target_digest)
)""", """CREATE TABLE IF NOT EXISTS deploy_answers (
    deploy INTEGER NOT NULL REFERENCES deploys(id), attempt INTEGER NOT NULL, target_digest TEXT NOT NULL,
    key TEXT NOT NULL, option TEXT NOT NULL, source TEXT NOT NULL, answerer TEXT NOT NULL,
    disposition TEXT NOT NULL, received INTEGER NOT NULL,
    PRIMARY KEY (deploy, attempt, target_digest, key, option, source, answerer, disposition)
)""", """CREATE TABLE IF NOT EXISTS deploy_checks (
    id INTEGER PRIMARY KEY, requested INTEGER NOT NULL, run INTEGER NOT NULL, at INTEGER, verification TEXT
)""")
EXPECTED_OBJECTS = (("table", "deploys"), ("index", "deploys_rollout"), ("index", "active_deploy"),
                    ("table", "deploy_submissions"), ("table", "deploy_steps"), ("table", "release_failures"), ("table", "deploy_controls"),
                    ("table", "deploy_checks"), ("table", "deploy_decisions"), ("table", "deploy_answers"),
                    ("table", "deploy_proposals"), ("table", "deploy_candidates"))
