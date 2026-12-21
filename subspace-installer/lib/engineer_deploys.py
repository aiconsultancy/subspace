"""The Chief Engineer's deploy record on this VM (SUB-DOC-10 rev 3 §2 and §5): one row per deploy, its steps, and the
releases that keep failing. The journal prepares engineer_deploy_model.DEPLOY_SCHEMA; this module holds every query
on it. It records; the deploy executor (a later change) decides what to record. No executor, unit or socket here.

    submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False)
                                    -> (id, key, reused): the deploy of a ready plan's target, created once
    get(db, key=None, id=None) / runs_for_rollout(db, rollout)
    transition(db, id, state, **fields)      a checked change of state (ALLOWED), with its report
    hold(db, key=None, until=None, reason="") / release(db, key=None)
    release_failure(db, target_digest, deploy=None, reason="")  back off a broken release, or hold it
    step(db, deploy, name) / mark_step(db, deploy, name, state, evidence=None, receipt=None)

Every function takes the journal's connection; submit, hold and release also take config (the Engineer settings,
read with engineer_config.read_inventory_config from CONFIG_PATH when absent) or clock, by keyword. Each write is one
IMMEDIATE transaction in journal.transaction(), so concurrent callers on other connections are serialised, and each
change of state writes a runs row (target "deploy <scope>", Action.OBSERVE, which never blocks repairs or model jobs)
and its queued report with it, and points deploys.run at that run.

Choices the contract leaves open:
- Key: engineer_plans.digest({"fleet", "scope", "target"}) of the configured fleet name, the derived scope and the
  target digest, never the rollout. Scope: "fleet", or "shared:" and the sorted component names, each one a shared
  component (the settings' shared map) this fleet owns and the plan selects.
- Supersede or refuse: a new target supersedes the active deploy while it has not started applying (BEFORE_APPLY);
  once it has, the new target is refused (DeployRefused) and its caller submits again when that run ends. Only one
  deploy is ever active on the VM (the active_deploy index).
- A first submit counts attempt 1. retry reopens a restored or failed row, the same row, one attempt more: queued,
  or deferred until next_allowed while its release backs off. A held release (HOLD_AFTER failures) is refused until
  release. Without retry, an existing row is returned unchanged; a rollout key is recorded once, never replaced.
- now (skip the maintenance window, never a back-off or hold) is kept in the phase JSON, as phase["now"].
- hold with a key holds that deploy if it has not started applying; without one, it holds the active deploy and
  records the fleet hold (status deployHold), so later submits start held until release(). release with a key
  releases that deploy and its held release; without one, the fleet hold, the held deploy and every held release.
"""

from contextlib import contextmanager
import json
import sqlite3
import time

from engineer_config import CONFIG_PATH, read_inventory_config
from engineer_deploy_model import (ALLOWED, BEFORE_APPLY, ENDING_SQL, PAUSABLE, REOPENABLE, DeployState, Failure,
                                   StepState, Trigger)
from engineer_journal import Journal
from engineer_model import Action, Fault, observed_settlement
from engineer_plan_model import PlanState
from engineer_plans import checked_name, digest, encoded, loaded

S = DeployState
BACKOFF = (3600, 6 * 3600, 24 * 3600)  # after the first, second and third failure of a release
HOLD_AFTER = 3
FLEET_HOLD = "deployHold"
EVIDENCE_LIMIT = 4096  # bytes of a step's evidence JSON
REPORT_LIMIT = 400  # bytes of a report line
JSON_COLUMNS = ("target", "previous", "observed", "phase", "recovery", "verification", "decision")
FIELDS = frozenset({"previous", "observed", "recovery", "verification", "decision", "failure", "phase_inputs", "due"})


class DeployRefused(ValueError):
    """The request breaks a rule of the deploy record; nothing was written."""


def settings(config):
    """(fleet name, {shared component: owner fleet}) from the Engineer settings."""
    fleet, shared = config.get("fleet"), config.get("shared") or {}
    if not isinstance(fleet, str) or not fleet:
        raise DeployRefused("The Engineer settings name no fleet")
    if not isinstance(shared, dict) or not all(isinstance(owner, str) for owner in shared.values()):
        raise DeployRefused("The Engineer settings' shared map is not {component: fleet}")
    return checked_name(fleet), shared


def derive_scope(components, fleet, shared, selected):
    """"fleet" with no components, else "shared:" and the sorted names of shared components this fleet owns."""
    if not components:
        return "fleet"
    if isinstance(components, (str, bytes, dict)):
        raise DeployRefused("components is a list of component names")
    names = sorted({checked_name(name) for name in components})
    for name in names:
        if name not in shared:
            raise DeployRefused(f"{name} is not a shared component")
        if shared[name] != fleet:
            raise DeployRefused(f"{name} is deployed by its owner fleet, not this one")
        if name not in selected.get("components", {}):
            raise DeployRefused(f"The plan selects no {name}")
    return "shared:" + ",".join(names)


def deploy_key(fleet, scope, target_digest):
    return digest({"fleet": fleet, "scope": scope, "target": target_digest})


@contextmanager
def writing(db, clock):
    """One IMMEDIATE transaction: every read and write in it happens under SQLite's writer lock."""
    journal = Journal(db, clock)
    with journal.transaction():
        db.execute("BEGIN IMMEDIATE")
        yield journal


def rows(db, clause, *args):
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    found = []
    for row in cursor.execute("SELECT * FROM deploys WHERE " + clause + " ORDER BY id", args):
        record = dict(row)
        record.update({column: loaded(record[column]) for column in JSON_COLUMNS})
        found.append(record)
    return found


def one(db, clause, *args):
    return next(iter(rows(db, clause, *args)), None)


def active(db):
    return one(db, f"state NOT IN ({ENDING_SQL})")


def get(db, key=None, id=None):
    """The deploy with key or id, as a dict with its JSON columns decoded, or None."""
    Journal(db)
    if key is None and id is None:
        raise ValueError("Name a deploy by key or id")
    return one(db, "key=?", key) if key is not None else one(db, "id=?", id)


def runs_for_rollout(db, rollout):
    """Every deploy recorded for that rollout key, oldest first."""
    Journal(db)
    return rows(db, "rollout=?", rollout)


def report(journal, deploy, old, new, cause=""):
    """In the caller's transaction: a runs row and a queued report for deploy's change from old (None: created)."""
    before = old.value if old else "submitted"
    fault = Fault(f"deploy {deploy['scope']}", new.value, f"{deploy['key'][:12]} {before} to {new.value}{cause}",
                  Action.OBSERVE)
    run = journal.insert_run(fault, [])
    line = f"Engineer #{run.id}: deploy {deploy['scope']} {before} to {new.value}{cause}"
    line = line.encode()[:REPORT_LIMIT].decode(errors="ignore")
    journal.write_settlement(run.id, observed_settlement(run, new.value, {}, line))
    return run.id


def move(journal, deploy, state, cause="", **columns):
    """In the caller's transaction: deploy's new state, its phase time, columns and report."""
    now = journal.now()
    phase = {**deploy["phase"], state.value: now}
    run = report(journal, deploy, S(deploy["state"]), state, cause)
    values = {**columns, "state": state.value, "phase": encoded(phase), "run": run, "updated": now}
    journal.db.execute(f"UPDATE deploys SET {', '.join(f'{name}=?' for name in values)}, version=version+1 "
                       "WHERE id=?", (*values.values(), deploy["id"]))
    return run


def transition(db, id, state, *, clock=time.time, **fields):
    """Move deploy id to state if ALLOWED from its current state, writing fields (FIELDS) with it; DeployRefused
    otherwise. Restored and failed deploys reopen only through submit's retry."""
    state = S(state)
    if set(fields) - FIELDS:
        raise ValueError(f"Unknown deploy fields: {sorted(set(fields) - FIELDS)}")
    columns = {name: value if name in ("phase_inputs", "due") else encoded(value) for name, value in fields.items()}
    if fields.get("failure") is not None:
        columns["failure"] = Failure(fields["failure"]).value
    with writing(db, clock) as journal:
        deploy = one(db, "id=?", id)
        if deploy is None:
            raise LookupError(f"No deploy {id}")
        if state not in ALLOWED.get(S(deploy["state"]), ()):
            raise DeployRefused(f"Deploy {id} cannot move from {deploy['state']} to {state.value}")
        return move(journal, deploy, state, **columns)


def gate(journal, target_digest, keep=None):
    """(state, due) for a deploy of target_digest about to start, after its release's back-off and hold, making room:
    the active deploy, unless it is keep, is superseded before applying, else the start is refused."""
    row = journal.db.execute("SELECT failures, next_allowed FROM release_failures WHERE target_digest=?",
                             (target_digest,)).fetchone()
    if row and row[0] >= HOLD_AFTER:
        raise DeployRefused("This release is held after repeated failures; release it first")
    state, due = (S.DEFERRED, row[1]) if row and row[1] > journal.now() else (S.QUEUED, 0)
    current = active(journal.db)
    if current is not None and current["id"] != keep:
        if S(current["state"]) not in BEFORE_APPLY:
            raise DeployRefused(f"Deploy {current['id']} is {current['state']}; submit again when it ends")
        move(journal, current, S.SUPERSEDED, " (a new target)")
    hold = journal.status(FLEET_HOLD)
    return (S.HELD, hold.get("until") or 0) if hold else (state, due)


def submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *, config=None,
           clock=time.time):
    """(id, key, reused) for the deploy of ready plan's target_digest on this fleet (the module docstring)."""
    fleet, shared = settings(read_inventory_config(CONFIG_PATH) if config is None else config)
    with writing(db, clock) as journal:
        found = db.execute("SELECT state, selected FROM update_plans WHERE id=?", (plan,)).fetchone()
        if found is None or found[0] != PlanState.READY.value:
            raise DeployRefused("A deploy takes a ready plan")
        selected = loaded(found[1])
        if digest(selected) != target_digest:
            raise DeployRefused("The target digest does not match the plan's selected inputs")
        scope = derive_scope(components, fleet, shared, selected)
        key = deploy_key(fleet, scope, target_digest)
        deploy = one(db, "key=?", key)
        if deploy is not None:
            if rollout is not None and deploy["rollout"] is None:
                db.execute("UPDATE deploys SET rollout=? WHERE id=?", (rollout, deploy["id"]))
            if retry and S(deploy["state"]) in REOPENABLE:
                state, due = gate(journal, target_digest, deploy["id"])
                deploy["phase"]["now"] = bool(now)
                move(journal, deploy, state, " (retry)", attempts=deploy["attempts"] + 1, due=due, failure=None,
                     decision=None)
            return deploy["id"], key, True
        state, due = gate(journal, target_digest)
        stamp = journal.now()
        deploy_id = db.execute(
            "INSERT INTO deploys (key, plan, trigger, scope, target, state, phase, rollout, attempts, due, created, "
            "updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
            (key, plan, Trigger.PLAN.value, scope, encoded(selected), state.value,
             encoded({state.value: stamp, "now": bool(now)}), rollout, due, stamp, stamp)).lastrowid
        run = report(journal, {"key": key, "scope": scope}, None, state)
        db.execute("UPDATE deploys SET run=? WHERE id=?", (run, deploy_id))
        return deploy_id, key, False


def hold(db, key=None, until=None, reason="", *, clock=time.time):
    """Hold deploy key, or with no key the fleet (module docstring). False if that deploy is past holding."""
    cause = f" (held: {reason})" if reason else " (held)"
    with writing(db, clock) as journal:
        if key is None:
            journal.put_status(FLEET_HOLD, {"until": until, "reason": reason})
            deploy = active(db)
        elif (deploy := one(db, "key=?", key)) is None:
            raise LookupError("No deploy with that key")
        if deploy is None or S(deploy["state"]) is S.HELD:
            return True
        if S(deploy["state"]) not in PAUSABLE:
            return key is None
        move(journal, deploy, S.HELD, cause, due=until or 0)
        return True


def release(db, key=None, *, clock=time.time):
    """Release deploy key and its held release, or with no key the fleet hold, the held deploy and every held
    release. Its deploy goes back to queued."""
    with writing(db, clock) as journal:
        if key is None:
            journal.put_status(FLEET_HOLD, None)
            db.execute("DELETE FROM release_failures WHERE failures>=?", (HOLD_AFTER,))
            deploy = one(db, "state=?", S.HELD.value)
        else:
            if (deploy := one(db, "key=?", key)) is None:
                raise LookupError("No deploy with that key")
            db.execute("DELETE FROM release_failures WHERE target_digest=? AND failures>=?",
                       (digest(deploy["target"]), HOLD_AFTER))
        if deploy is not None and S(deploy["state"]) is S.HELD:
            move(journal, deploy, S.QUEUED, " (released)", due=0)
        return True


def release_failure(db, target_digest, deploy=None, reason="", *, clock=time.time):
    """Count one more failure of a release: (failures, next allowed), backing off BACKOFF, held from HOLD_AFTER."""
    with writing(db, clock) as journal:
        row = db.execute("SELECT failures FROM release_failures WHERE target_digest=?", (target_digest,)).fetchone()
        failures = (row[0] if row else 0) + 1
        next_allowed = journal.now() + BACKOFF[min(failures, len(BACKOFF)) - 1]
        db.execute("INSERT INTO release_failures (target_digest, failures, last_deploy, next_allowed, reason) "
                   "VALUES (?, ?, ?, ?, ?) ON CONFLICT(target_digest) DO UPDATE SET failures=excluded.failures, "
                   "last_deploy=excluded.last_deploy, next_allowed=excluded.next_allowed, reason=excluded.reason",
                   (target_digest, failures, deploy, next_allowed, reason[:200]))
        return failures, next_allowed


def step(db, deploy, name, *, clock=time.time):
    """The deploy's step row for name, created pending once, as a dict."""
    with writing(db, clock):
        db.execute("INSERT OR IGNORE INTO deploy_steps (deploy, step, state) VALUES (?, ?, ?)",
                   (deploy, checked_name(name), StepState.PENDING.value))
        cursor = db.cursor()
        cursor.row_factory = sqlite3.Row
        row = dict(cursor.execute("SELECT * FROM deploy_steps WHERE deploy=? AND step=?", (deploy, name)).fetchone())
    row["evidence"] = loaded(row["evidence"])
    return row


def mark_step(db, deploy, name, state, evidence=None, receipt=None, *, clock=time.time):
    """Record a step's state, with bounded evidence (EVIDENCE_LIMIT) and a receipt path; False if no such step."""
    state = StepState(state)
    text = None if evidence is None else json.dumps(evidence, sort_keys=True, separators=(",", ":"))
    if text is not None and len(text.encode()) > EVIDENCE_LIMIT:
        raise ValueError("Step evidence exceeds its stored limit")
    with writing(db, clock) as journal:
        now = journal.now()
        return db.execute(
            "UPDATE deploy_steps SET state=?, evidence=coalesce(?, evidence), receipt=coalesce(?, receipt), "
            "started=CASE WHEN ?='running' THEN coalesce(started, ?) ELSE started END, "
            "finished=CASE WHEN ? IN ('done', 'failed', 'skipped') THEN ? ELSE finished END WHERE deploy=? AND step=?",
            (state.value, text, receipt, state.value, now, state.value, now, deploy, name)).rowcount == 1
