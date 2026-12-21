"""The Chief Engineer's deploy record on this VM (SUB-DOC-10 rev 3 §2 and §5): one row per deploy, its steps, and the
releases that keep failing. The journal prepares engineer_deploy_model.DEPLOY_SCHEMA; this module holds every query
on it. It records; the deploy executor (a later change) decides what to record. No executor, unit or socket here.

    submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False)
                                    -> (id, key, reused): the deploy of a ready plan's target, created once
    get(db, key=None, id=None) / runs_for_rollout(db, rollout)
    transition(db, id, state, expected=None, **fields)   the executor's checked change of state (EDGES)
    hold(db, key=None, until=None, reason="") / release(db, key=None)
    release_failure(db, target_digest, deploy=None, reason="")  back off a broken release, or hold it
    step(db, deploy, name) / mark_step(db, deploy, name, state, evidence=None, receipt=None)

Every function takes the journal's connection, and clock by keyword; submit also takes config (the Engineer
settings, read with engineer_config.read_inventory_config from CONFIG_PATH when absent). Each call is one
IMMEDIATE transaction in journal.transaction(), so concurrent callers on other connections are serialised, and each
change of state writes a runs row (target "deploy <scope>", Action.OBSERVE, which never blocks repairs or model jobs)
and its queued report with it, and points deploys.run at that run.

Choices the contract leaves open:
- Key: engineer_plans.digest({"fleet", "scope", "target"}) of the configured fleet name, the derived scope and the
  target digest, never the rollout. Scope: "fleet", or "shared:" and the sorted component names, each one a shared
  component (the settings' shared map) this fleet owns and the plan selects.
- Supersede or refuse (rev 4): a submit supersedes the active deploy only if it has the same scope and another
  target digest, is not a retry, and the active deploy is queued, deferred or held. While it is quiescing or
  capturing, the supersede is recorded as a request for the executor and the submit refused; in any other case the
  submit is refused (DeployRefused, naming the active deploy) and its caller submits again later. Only one deploy is
  ever active on the VM (the active_deploy index).
- A first submit counts attempt 1. A submit of a superseded key (which never changed the VM), or retry of a restored
  or failed one, reopens the same row, one attempt more, with its phase times, verification, failure and decision
  cleared. Without retry, any other existing row is returned unchanged; a rollout key is recorded once.
- Start state (start_state), the one policy for a new, reopened or released deploy: a held release (HOLD_AFTER
  failures) is refused; a backing-off release starts deferred until next_allowed, never sooner; under the fleet hold
  it starts held, keeping that due.
- phase holds the time each state was entered, and "control": now (skip the maintenance window, never a back-off or
  hold), a hold's until and reason (apart from the back-off's due), and a request recorded for the executor.
- hold with a key holds that deploy while it is queued or deferred, or records the request while it is quiescing or
  capturing; without a key it also records the fleet hold (status deployHold), so later submits start held. A hold
  with until expires then, on the next store call. release with a key releases that deploy, its request and its held
  release; without one, the fleet hold, the active deploy and every held release. A released deploy starts again by
  start_state, so a back-off is kept.
"""

from contextlib import contextmanager
import json
import sqlite3
import time

from engineer_config import CONFIG_PATH, read_inventory_config
from engineer_config import COMPONENT_NAME
from engineer_deploy_model import (EDGES, ENDING, ENDING_SQL, HOLD, RELEASE, REOPEN, REQUESTABLE, STEP, STEP_EDGES,
                                   SUPERSEDE, DeployState, Failure, StepState, Trigger)
from engineer_journal import Journal
from engineer_model import Action, Fault, clip, observed_settlement, printable
from engineer_plan_model import PlanState
from engineer_plans import checked_name, digest, encoded, loaded

S = DeployState
BACKOFF = (3600, 6 * 3600, 24 * 3600)  # after the first, second and third failure of a release
HOLD_AFTER = 3
FLEET_HOLD = "deployHold"
EVIDENCE_LIMIT = 4096  # bytes of a step's evidence JSON
REPORT_LIMIT = 400  # bytes of a report line
REASON_LIMIT, RECEIPT_LIMIT = 200, 1024  # bytes of a hold's or failure's reason, and of a step's receipt path
JSON_COLUMNS = ("target", "previous", "observed", "phase", "recovery", "verification", "decision")
FIELDS = frozenset({"previous", "observed", "recovery", "verification", "decision", "failure", "phase_inputs", "due"})
REOPENING = frozenset({S.RESTORED, S.FAILED})  # reopened by retry; superseded by any submit


class DeployRefused(ValueError):
    """The request breaks a rule of the deploy record; nothing was written."""


def settings(config):
    """(fleet name, {shared component: owner fleet}) from the Engineer settings."""
    fleet, shared = config.get("fleet"), config.get("shared") or {}
    if not isinstance(fleet, str) or not fleet:
        raise DeployRefused("The Engineer settings name no fleet")
    if not isinstance(shared, dict) or not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name)
                                               and isinstance(owner, str) for name, owner in shared.items()):
        raise DeployRefused("The Engineer settings' shared map is not {component: fleet}")
    return checked_name(fleet), shared


def derive_scope(components, fleet, shared, selected):
    """"fleet" with no components, else "shared:" and the sorted names of shared components this fleet owns."""
    if not components:
        return "fleet"
    if isinstance(components, (str, bytes, dict)):
        raise DeployRefused("components is a list of component names")
    if not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name) for name in components):
        raise DeployRefused("A component name is not valid")
    names = sorted(set(components))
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
        expire(journal)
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


def get(db, key=None, id=None, *, clock=time.time):
    """The deploy with key or id, as a dict with its JSON columns decoded, or None. Expired holds are released."""
    if key is None and id is None:
        raise ValueError("Name a deploy by key or id")
    with writing(db, clock):
        return one(db, "key=?", key) if key is not None else one(db, "id=?", id)


def runs_for_rollout(db, rollout, *, clock=time.time):
    """Every deploy recorded for that rollout key, oldest first."""
    with writing(db, clock):
        return rows(db, "rollout=?", rollout)


def number(value, label):
    if value is not None and (type(value) is not int or value < 0):
        raise ValueError(f"{label} is a time in epoch seconds")
    return value


def control(deploy, **changes):
    """deploy's phase with its control entry changed: None removes a key."""
    entry = {name: value for name, value in {**deploy["phase"].get("control", {}), **changes}.items()
             if value is not None}
    return {**deploy["phase"], "control": entry}


def report(journal, deploy, old, new, cause=""):
    """In the caller's transaction: a runs row and a queued report for deploy's change from old (None: created)."""
    before = old.value if old else "submitted"
    fault = Fault(f"deploy {deploy['scope']}", new.value, f"{deploy['key'][:12]} {before} to {new.value}{cause}",
                  Action.OBSERVE)
    run = journal.insert_run(fault, [])
    line = printable(f"Engineer #{run.id}: deploy {deploy['scope']} {before} to {new.value}{cause}", REPORT_LIMIT)
    journal.write_settlement(run.id, observed_settlement(run, new.value, {}, line))
    return run.id


def move(journal, deploy, state, via, cause="", phase=None, **columns):
    """In the caller's transaction: deploy's change to state, made by via, if EDGES allow it (else DeployRefused),
    with its phase time, columns and report. Reaching a requested state settles the request."""
    current, now = S(deploy["state"]), journal.now()
    if EDGES.get(current, {}).get(state) != via:
        raise DeployRefused(f"Deploy {deploy['id']} cannot move from {current.value} to {state.value} by {via}")
    phase = control(deploy) if phase is None else phase
    if phase["control"].get("request") == state.value:
        phase = control({"phase": phase}, request=None)
    run = report(journal, deploy, current, state, cause)
    values = {**columns, "state": state.value, "phase": encoded({**phase, state.value: now}), "run": run,
              "updated": now}
    journal.db.execute(f"UPDATE deploys SET {', '.join(f'{name}=?' for name in values)}, version=version+1 "
                       "WHERE id=?", (*values.values(), deploy["id"]))
    return run


def request(journal, deploy, **changes):
    """In the caller's transaction: record control changes (a request for the executor) without a change of state."""
    journal.db.execute("UPDATE deploys SET phase=?, updated=?, version=version+1 WHERE id=?",
                       (encoded(control(deploy, **changes)), journal.now(), deploy["id"]))


def transition(db, id, state, expected=None, *, clock=time.time, **fields):
    """The executor's move of deploy id to state (a STEP edge), only from expected if given; DeployRefused otherwise.
    fields (FIELDS) are written with it."""
    state = S(state)
    if set(fields) - FIELDS:
        raise ValueError(f"Unknown deploy fields: {sorted(set(fields) - FIELDS)}")
    columns = {name: encoded(value) for name, value in fields.items()}
    if "due" in fields:
        columns["due"] = number(fields["due"], "due") or 0
    if "failure" in fields:
        columns["failure"] = fields["failure"] and Failure(fields["failure"]).value
    with writing(db, clock) as journal:
        deploy = one(db, "id=?", id)
        if deploy is None:
            raise LookupError(f"No deploy {id}")
        if expected is not None and S(expected).value != deploy["state"]:
            raise DeployRefused(f"Deploy {id} is {deploy['state']}, not {S(expected).value}")
        return move(journal, deploy, state, STEP, **columns)


def start_state(journal, target_digest, fleet=True):
    """(state, due) a deploy of target_digest starts in (the module docstring); it writes nothing."""
    row = journal.db.execute("SELECT failures, next_allowed FROM release_failures WHERE target_digest=?",
                             (target_digest,)).fetchone()
    if row and row[0] >= HOLD_AFTER:
        raise DeployRefused("This release is held after repeated failures; release it first")
    due = row[1] if row and row[1] > journal.now() else 0
    if fleet and journal.status(FLEET_HOLD):
        return S.HELD, due
    return (S.DEFERRED if due else S.QUEUED), due


def make_room(journal, scope, target_digest, retry, keep=None):
    """In the caller's transaction: supersede the active deploy for a new target, or record that request; the reason
    the submit must wait, or None (the module docstring)."""
    current = active(journal.db)
    if current is None or current["id"] == keep:
        return None
    state = S(current["state"])
    wait = f"Deploy {current['id']} ({current['scope']}) is {state.value}; submit again when it ends"
    if retry or current["scope"] != scope or digest(current["target"]) == target_digest:
        return wait
    if state in REQUESTABLE:
        request(journal, current, request=S.SUPERSEDED.value)
        return wait.replace("; submit", "; its supersede is requested; submit")
    if EDGES[state].get(S.SUPERSEDED) != SUPERSEDE:
        return wait
    move(journal, current, S.SUPERSEDED, SUPERSEDE, " (a new target)")
    return None


def release_held(journal, deploy, cause, fleet=True):
    """In the caller's transaction: start a held deploy again by start_state, without its hold; unless the release
    is held, or (fleet) the fleet hold still applies."""
    try:
        state, due = start_state(journal, digest(deploy["target"]), fleet)
    except DeployRefused:
        return
    if state is not S.HELD:
        move(journal, deploy, state, RELEASE, cause, control(deploy, until=None, reason=None, request=None), due=due)


def expire(journal):
    """In the caller's transaction: release the holds whose until has passed."""
    hold, now = journal.status(FLEET_HOLD), journal.now()
    if hold and hold.get("until") is not None and hold["until"] <= now:
        journal.put_status(FLEET_HOLD, None)
    for deploy in rows(journal.db, "state=?", S.HELD.value):
        until = deploy["phase"].get("control", {}).get("until")
        if until is not None and until <= now:
            release_held(journal, deploy, " (hold expired)")


def submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *, config=None,
           clock=time.time):
    """(id, key, reused) for the deploy of ready plan's target_digest on this fleet (the module docstring)."""
    fleet, shared = settings(read_inventory_config(CONFIG_PATH) if config is None else config)
    if rollout is not None:
        checked_name(rollout)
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
        if deploy is not None and rollout is not None and deploy["rollout"] is None:
            db.execute("UPDATE deploys SET rollout=?, version=version+1 WHERE id=?", (rollout, deploy["id"]))
        reopen = deploy is not None and (deploy["state"] == S.SUPERSEDED.value
                                         or retry and S(deploy["state"]) in REOPENING)
        if deploy is not None and not reopen:
            return deploy["id"], key, True
        state, due = start_state(journal, target_digest)
        refused = make_room(journal, scope, target_digest, retry, deploy and deploy["id"])
        if refused is None:
            hold = journal.status(FLEET_HOLD) if state is S.HELD else {}
            phase = control({"phase": {}}, now=bool(now), until=hold.get("until"), reason=hold.get("reason"))
            if reopen:
                move(journal, deploy, state, REOPEN, " (retry)" if retry else " (submitted again)", phase,
                     attempts=deploy["attempts"] + 1, due=due, verification=None, failure=None, decision=None)
                return deploy["id"], key, True
            stamp = journal.now()
            deploy_id = db.execute(
                "INSERT INTO deploys (key, plan, trigger, scope, target, state, phase, rollout, attempts, due, "
                "created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
                (key, plan, Trigger.PLAN.value, scope, encoded(selected), state.value,
                 encoded({**phase, state.value: stamp}), rollout, due, stamp, stamp)).lastrowid
            run = report(journal, {"key": key, "scope": scope}, None, state)
            db.execute("UPDATE deploys SET run=? WHERE id=?", (run, deploy_id))
            return deploy_id, key, False
    raise DeployRefused(refused)  # After its request, if any, is committed.


def hold(db, key=None, until=None, reason="", *, clock=time.time):
    """Hold deploy key, or with no key the fleet (module docstring). False if that deploy is past holding."""
    until, reason = number(until, "until"), clip(reason, REASON_LIMIT) or None
    cause = printable(f" (held: {reason})" if reason else " (held)", REASON_LIMIT + 9)
    with writing(db, clock) as journal:
        if key is None:
            journal.put_status(FLEET_HOLD, {"until": until, "reason": reason})
            deploy = active(db)
        elif (deploy := one(db, "key=?", key)) is None:
            raise LookupError("No deploy with that key")
        if deploy is None or deploy["state"] == S.HELD.value:
            return True
        state = S(deploy["state"])
        if state in REQUESTABLE:
            request(journal, deploy, request=S.HELD.value, until=until, reason=reason)
            return True
        if EDGES[state].get(S.HELD) != HOLD:
            return key is None
        move(journal, deploy, S.HELD, HOLD, cause, control(deploy, until=until, reason=reason))
        return True


def release(db, key=None, *, clock=time.time):
    """Release deploy key, its request and its held release, or with no key the fleet hold, the active deploy and
    every held release. A held deploy starts again by start_state."""
    with writing(db, clock) as journal:
        if key is None:
            journal.put_status(FLEET_HOLD, None)
            db.execute("DELETE FROM release_failures WHERE failures>=?", (HOLD_AFTER,))
            deploy = active(db)
        else:
            if (deploy := one(db, "key=?", key)) is None:
                raise LookupError("No deploy with that key")
            db.execute("DELETE FROM release_failures WHERE target_digest=? AND failures>=?",
                       (digest(deploy["target"]), HOLD_AFTER))
        if deploy is not None and deploy["phase"].get("control", {}).get("request") == S.HELD.value:
            request(journal, deploy, request=None, until=None, reason=None)
            deploy = one(db, "id=?", deploy["id"])
        if deploy is not None and deploy["state"] == S.HELD.value:
            release_held(journal, deploy, " (released)", fleet=False)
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
                   (target_digest, failures, deploy, next_allowed, clip(reason, REASON_LIMIT)))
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
    """Record a step's state (STEP_EDGES, while its deploy has not ended), with bounded evidence (EVIDENCE_LIMIT) and
    a receipt path (RECEIPT_LIMIT); False if no such step, DeployRefused for a move the table does not allow."""
    state = StepState(state)
    text = None if evidence is None else json.dumps(evidence, sort_keys=True, separators=(",", ":"))
    if text is not None and len(text.encode()) > EVIDENCE_LIMIT or len((receipt or "").encode()) > RECEIPT_LIMIT:
        raise ValueError("Step evidence or receipt exceeds its stored limit")
    with writing(db, clock) as journal:
        row = db.execute("SELECT s.state, d.state FROM deploy_steps s JOIN deploys d ON d.id=s.deploy "
                         "WHERE s.deploy=? AND s.step=?", (deploy, name)).fetchone()
        if row is None:
            return False
        if S(row[1]) in ENDING or state not in STEP_EDGES.get(StepState(row[0]), ()):
            raise DeployRefused(f"Step {name} cannot move from {row[0]} to {state.value}")
        now = journal.now()
        return db.execute(
            "UPDATE deploy_steps SET state=?, evidence=coalesce(?, evidence), receipt=coalesce(?, receipt), "
            "started=CASE WHEN ?='running' THEN coalesce(started, ?) ELSE started END, "
            "finished=CASE WHEN ? IN ('done', 'failed', 'skipped') THEN ? ELSE finished END WHERE deploy=? AND step=?",
            (state.value, text, receipt, state.value, now, state.value, now, deploy, name)).rowcount == 1
