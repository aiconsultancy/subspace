"""The Chief Engineer's deploy record on this VM (SUB-DOC-10 revision 4 §2 and §5): one row per deploy, its steps,
its controls, and the releases that keep failing. The journal prepares engineer_deploy_model.DEPLOY_SCHEMA; this
module holds every query on it. It records; the deploy executor (a later change) decides what to record.

    submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False)
                                    -> (id, key, reused): the deploy of a ready plan's target, created once
    get(db, key=None, id=None) / runs_for_rollout(db, rollout)   read only: a connection opened mode=ro will do
    transition(db, id, state, expected=None, **fields)   the executor's checked change of state (EDGES)
    hold(db, key=None, until=None, reason="") / release(db, key=None)
    release_failure(db, target_digest, deploy=None, reason="")  back off a broken release, or hold it
    step(db, deploy, name) / mark_step(db, deploy, name, state, evidence=None, receipt=None)

Every function takes the journal's connection, and clock by keyword; submit also takes config (the Engineer
settings, read with engineer_config.read_inventory_config from CONFIG_PATH when absent). Each write is one IMMEDIATE
transaction in journal.transaction(), so concurrent callers on other connections are serialised, and each change of
state writes a runs row (target "deploy <scope>", Action.OBSERVE, which never blocks repairs or model jobs) and its
queued report with it, and points deploys.run at that run. Each call reads the clock once. A refusal
(DeployRefused) writes nothing, not even the expiry of holds already past their until (the next accepted write records
it), except DeployWaiting, which says the supersede it recorded as a request was committed. Two refusals of a submit
have their own type, so a caller can tell them apart without reading the status: ReleaseHeld for a release held after
repeated failures, and DeployActive, with the active deploy's state, for another deploy that is active.

Choices the contract leaves open:
- Key: engineer_plans.digest({"fleet", "scope", "target"}) of the configured fleet name, the derived scope and the
  target digest, never the rollout. Scope: "fleet", or "shared:" and the sorted component names, each one a shared
  component (the settings' shared map) this fleet owns and the plan selects.
- Supersede (revision 4): a submit supersedes the active deploy only if it has the same scope and another target, is
  not a retry, and the active deploy is queued, deferred or held. While it is quiescing or capturing, the supersede is
  recorded as a request (DeployWaiting) unless a hold is requested; otherwise the submit is refused (DeployActive),
  naming the active deploy, and its caller submits again later, or, while it is held, once an operator releases it.
  Only one deploy is ever active on the VM (the active_deploy index).
- A first submit counts attempt 1. A submit of a superseded key, or retry of a restored or failed one, reopens the
  same row, one attempt more: phase times, previous, observed, recovery, phase_inputs, verification, failure and
  decision are cleared, and every step but a migration (migrate:*) is pending again, so the new attempt captures and
  applies afresh while an applied migration is never run again. Any other existing row is returned unchanged. A
  rollout key is recorded once, and only by an accepted submit.
- Start state (start_state), the one policy for a new, reopened, released or expired deploy: a held release
  (HOLD_AFTER failures) is refused (ReleaseHeld); a backing-off release starts deferred until next_allowed, never
  sooner; under the fleet hold it starts held, keeping that due.
- Controls live in deploy_controls, apart from phase's {state: time}: now (skip the maintenance window, never a
  back-off or hold), the holds ({"fleet"|"key": {until?, reason?}}, apart from the back-off's due) and a request for
  the executor ("held" or "superseded"). A row the revision 3 store held has no controls: it is held by the fleet if
  the fleet hold is set, else by its key, until its due (holding), so it releases like any other.
- hold with a key holds that deploy while it is queued or deferred, or records the request while it is quiescing or
  capturing (a hold request replaces a supersede request, which comes back if the hold request is withdrawn or
  expires); without a key it also records the fleet hold (status
  deployHold), so later submits start held. The fleet's and the key's holds are separate, each with its own until:
  the deploy stays held until every one has expired or been released. A holder holding again keeps the longer until,
  and no until (indefinite) beats any. Reads report expired holds as gone; the next write records it. A keyed hold
  of an ended deploy is refused (False). release with a key ends the key's hold or hold request and its held release;
  without one, the fleet's and every held release (whose failure count restarts while its next_allowed is kept). A
  deploy held by no one starts again by start_state, keeping a back-off, the fleet hold and a due of its own still to
  come. The first write after the upgrade records a revision 3 hold's owner, before the call changes the fleet hold.
- submit's authorised hook (revision 6), a callable with no arguments: when given, it is called exactly once, inside
  the write transaction, after the plan, digest and scope checks and before any write (expiry included). False:
  submit returns None and writes nothing; an exception rolls the transaction back and propagates.
- Requests are honoured by the executor through transition, as HONOUR edges, in the same transaction as the check:
  while one is pending, the only steps are to the requested state, to deferred (which becomes the requested state:
  held, or superseded) and to failed (which clears it).
"""

from contextlib import contextmanager
import json
import re
import sqlite3
import time
from typing import NamedTuple

from engineer_config import COMPONENT_NAME, CONFIG_PATH, read_inventory_config
from engineer_deploy_model import (EDGES, ENDING, ENDING_SQL, HOLD, HONOUR, RELEASE, REOPEN, REQUESTABLE, RETRY, STEP,
                                   STEP_EDGES, SUPERSEDE, DeployState, Failure, StepState, Trigger)
from engineer_journal import Journal
from engineer_model import clip, printable
from engineer_plan_model import PlanState
from engineer_plans import checked_name, digest, encoded, loaded
from engineer_update_policy import GENERATED_ROOTS, REDACTED
from fleet_validate import COMMIT_SHA
from git_source import remote_key

SETTING = re.compile(r"[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,15}")
S = DeployState
BACKOFF = (3600, 6 * 3600, 24 * 3600)  # after the first, second and third failure of a release
HOLD_AFTER = 3
FLEET_HOLD = "deployHold"
EVIDENCE_LIMIT = 4096  # bytes of a step's evidence JSON
REPORT_LIMIT = 400  # bytes of a report line
REASON_CODE = re.compile(r"[a-z][a-z-]{1,31}")  # a transition's reason in its report: a fixed code, never free text
REASON_LIMIT, RECEIPT_LIMIT = 200, 1024  # bytes of a hold's or failure's reason, and of a step's receipt path
JSON_COLUMNS = ("target", "previous", "observed", "phase", "phase_inputs", "recovery", "verification", "decision")
FIELDS = frozenset({"previous", "observed", "recovery", "verification", "failure", "phase_inputs", "due"})
FRESH = dict.fromkeys(("previous", "observed", "recovery", "phase_inputs", "verification", "failure", "decision"))


class DeployRefused(ValueError):
    """The request breaks a rule of the deploy record; nothing was written."""


class PlanMismatch(DeployRefused):
    """A rollout's submit found this key's deploy, in any state, made for another plan (the key omits the plan): it
    is never claimed, reopened or reused for this plan. Nothing was written."""


class DeployWaiting(DeployRefused):
    """The submit waits for the active deploy, whose supersede was recorded as a request (and committed)."""


class ReleaseHeld(DeployRefused):
    """The release is held after repeated failures (HOLD_AFTER, start_state) until an operator releases it. Nothing
    was written."""


class DeployActive(DeployRefused):
    """Another deploy is active and the submit may not supersede it now: another scope, a hold requested, a state it
    cannot be superseded from, or a retry. state is that deploy's state (an S): held means an operator has to release
    it, any other that it is still running. Nothing was written."""

    def __init__(self, message, state):
        super().__init__(message)
        self.state = state


def settings(config):
    """(fleet name, {shared component: owner fleet}) from the Engineer settings."""
    fleet, shared = config.get("fleet"), config.get("shared") or {}
    if not isinstance(fleet, str) or not fleet:
        raise DeployRefused("The Engineer settings name no fleet")
    if not isinstance(shared, dict) or not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name)
                                               and isinstance(owner, str) for name, owner in shared.items()):
        raise DeployRefused("The Engineer settings' shared map is not {component: fleet}")
    return checked_name(fleet), shared


def pinned(value):
    return (isinstance(value, dict) and type(value.get("commit")) is str and COMMIT_SHA.fullmatch(value["commit"])
            and type(value.get("repository")) is str and remote_key(value["repository"]) is not None)


def redacted(value):
    if isinstance(value, dict):
        return any(redacted(child) for child in value.values())
    if isinstance(value, list):
        return any(redacted(child) for child in value)
    return value == REDACTED


def valid_target(target):
    """Use one selection policy before queue arbitration and again before local effects."""
    if not isinstance(target, dict) or set(target) - {"components", "deployment", "settings", "upgrade"}:
        return False
    # Production.effective marks a pair tested as an upgrade. Retain the marker in the
    # target digest. Older plans omitted the marker. Only literal true is valid when present.
    if "upgrade" in target and target["upgrade"] is not True:
        return False
    pins, settings = target.get("components"), target.get("settings", {})
    return (isinstance(pins, dict) and bool(pins) and isinstance(settings, dict)
            and all(COMPONENT_NAME.fullmatch(name) and pinned(pin) for name, pin in pins.items())
            and ("deployment" not in target or pinned(target["deployment"]))
            and all(SETTING.fullmatch(name) and name.split(".")[0] not in GENERATED_ROOTS and not redacted(value)
                    for name, value in settings.items()))


class WriteSet(NamedTuple):
    components: tuple  # sorted component names this deploy writes
    deployment: bool  # it writes the deployment repository
    settings: tuple  # sorted setting paths it applies


def fleet_writes(target, configured, shared):
    """The local writes for a validated target, or None without a complete inventory."""
    if not isinstance(configured, dict):
        return None
    local = target["components"].keys() - shared.keys()
    if not local.issubset(configured):
        return None
    writes = WriteSet(tuple(sorted(local)), "deployment" in target, tuple(sorted(target.get("settings", {}))))
    return writes if any(writes) else None


def derive_scope(components, fleet, shared, selected):
    """"fleet" with no components, else "shared:" and the sorted names of shared components this fleet owns."""
    if isinstance(components, (str, bytes, dict)):
        raise DeployRefused("components is a list of component names")
    names = sorted(set(components or ()))  # Read once: components may be any iterable.
    if not names:
        return "fleet"
    if not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name) for name in names):
        raise DeployRefused("A component name is not valid")
    for name in names:
        if name not in shared:
            raise DeployRefused(f"{name} is not a shared component")
        if shared[name] != fleet:
            raise DeployRefused(f"{name} is deployed by its owner fleet, not this one")
        if name not in selected.get("components", {}):
            raise DeployRefused(f"The plan selects no {name}")
    return "shared:" + ",".join(names)


def deploy_key(fleet, scope, target_digest, *, excluded=()):
    """Bind the effective fleet scope to the key. A change of shared ownership can
    change what this fleet installs even when the selected commits are identical."""
    if scope == "fleet" and excluded:
        scope = {"name": scope, "excluded": sorted(excluded)}
    return digest({"fleet": fleet, "scope": scope, "target": target_digest})


@contextmanager
def writing(db, clock, housekeeping=True):
    """One IMMEDIATE transaction: every read and write in it happens under SQLite's writer lock, at one moment (the
    clock is read once per call). It records expired holds first, unless the caller does (housekeeping=False)."""
    stamp = int(clock())
    journal = Journal(db, lambda: stamp)
    with journal.transaction():
        db.execute("BEGIN IMMEDIATE")
        if housekeeping:
            expire(journal)
        yield journal


class Revoked(Exception):
    """submit's authorised hook said no: the transaction rolls back."""


def rows(db, clause, *args, limit=-1):
    """The deploys matching clause; none in a journal without them, and no controls in one prepared before them."""
    present = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN "
                                            "('deploys', 'deploy_controls')")}
    if "deploys" not in present:
        return []
    controls = ("c.control FROM deploys d LEFT JOIN deploy_controls c ON c.deploy=d.id" if "deploy_controls" in present
                else "NULL AS control FROM deploys d")
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    found = []
    for row in cursor.execute(f"SELECT d.*, {controls} WHERE " + clause + " ORDER BY d.id LIMIT ?", (*args, limit)):
        record = dict(row)
        record.update({column: loaded(record[column]) for column in (*JSON_COLUMNS, "control")})
        record["control"] = record["control"] or {}
        found.append(record)
    return found


def one(db, clause, *args):
    return next(iter(rows(db, clause, *args)), None)


def active(db):
    return one(db, f"state NOT IN ({ENDING_SQL})")


def reading(db, clock, clause, *args, limit=-1):
    """The deploys as they stand now, at one moment: an expired hold reads as released. It never writes or takes the
    writer lock; a journal this code has not prepared reads as having no deploys, or none of their controls."""
    stamp = int(clock())
    try:
        journal = Journal(db, lambda: stamp, create=False)
    except ValueError:  # A new database, which no writer has prepared yet.
        return []
    return [effective(journal, deploy) for deploy in rows(db, clause, *args, limit=limit)]


def get(db, key=None, id=None, *, clock=time.time):
    """The deploy with key or id, as a dict with its JSON columns and control decoded, or None."""
    if key is None and id is None:
        raise ValueError("Name a deploy by key or id")
    return next(iter(reading(db, clock, "key=?", key) if key is not None else reading(db, clock, "d.id=?", id)), None)


def runs_for_rollout(db, rollout, *, clock=time.time, after=0, limit=-1):
    """Every deploy recorded for that rollout key, oldest first."""
    return reading(db, clock, "rollout=? AND d.id>?", rollout, after, limit=limit)


def number(value, label):
    if value is not None and (type(value) is not int or value < 0):
        raise ValueError(f"{label} is a time in epoch seconds")
    return value


def with_control(control, **changes):
    """control with changes; None removes a key."""
    return {name: value for name, value in {**control, **changes}.items() if value is not None}


def joined(holds, who, until, reason):
    """holds with who's hold joined: a holder holding again keeps the longer until, and no until beats any."""
    old = holds.get(who)
    keep = None if old is not None and old.get("until") is None or until is None else max(until, (old or {}).get(
        "until") or 0)
    return {**holds, who: with_control({}, until=keep, reason=reason or (old or {}).get("reason"))}


def holding(journal, deploy):
    """deploy's holds, {"fleet"|"key": {until?, reason?}}. A row held by the revision 3 store has none recorded: it is
    held by the fleet if the fleet hold is set, else by its key, until its due (which that store set from until)."""
    control = deploy["control"]
    if deploy["state"] != S.HELD.value or "holds" in control:
        return control.get("holds", {})
    return {"key" if journal.status(FLEET_HOLD) is None else "fleet": with_control({}, until=deploy["due"] or None)}


def own_due(deploy):
    """The due a held deploy keeps when it starts again: its own, unless a revision 3 hold put its until there."""
    return deploy["due"] if "holds" in deploy["control"] or deploy["state"] != S.HELD.value else 0


def live(holds, now):
    return {who: hold for who, hold in holds.items() if hold.get("until") is None or hold["until"] > now}


def save_control(journal, deploy, control):
    """In the caller's transaction: record deploy's controls, a change the executor compares by version."""
    if control:
        journal.db.execute("INSERT OR REPLACE INTO deploy_controls VALUES (?, ?)", (deploy["id"], encoded(control)))
    else:
        journal.db.execute("DELETE FROM deploy_controls WHERE deploy=?", (deploy["id"],))
    journal.db.execute("UPDATE deploys SET updated=?, version=version+1 WHERE id=?", (journal.now(), deploy["id"]))


def report(journal, deploy, old, new, cause=""):
    """In the caller's transaction: a runs row and a queued report for deploy's change from old (None: created)."""
    change = f"{old.value if old else 'submitted'} to {new.value}{cause}"
    return journal.write_observation(f"deploy {deploy['scope']}", new.value, f"{deploy['key'][:12]} {change}",
                                     lambda run: printable(f"Engineer #{run}: deploy {deploy['scope']} {change}",
                                                           REPORT_LIMIT))


def move(journal, deploy, state, via, cause="", control=None, phase=None, **columns):
    """In the caller's transaction: deploy's change to state, made by via, if EDGES allow it (else DeployRefused), with
    its phase time, controls, columns and report. An executor's step (STEP) honours a pending request (HONOUR edges,
    module docstring), and leaves deferred only once its due has passed."""
    current, now = S(deploy["state"]), journal.now()
    control = deploy["control"] if control is None else control
    requested = control.get("request")
    if via == STEP and requested:
        if state is S.DEFERRED:
            state = S(requested)
        if state is S.FAILED:
            control = with_control(control, request=None, replaced=None, holds=None)
        elif state.value != requested:
            raise DeployRefused(f"Deploy {deploy['id']} has a request to become {requested}")
        else:
            via, control = HONOUR, with_control(control, request=None, replaced=None)
    if via == STEP and current is S.DEFERRED and state is not S.FAILED and deploy["due"] > now:
        raise DeployRefused(f"Deploy {deploy['id']} backs off until {deploy['due']}")
    if EDGES.get(current, {}).get(state) != via:
        raise DeployRefused(f"Deploy {deploy['id']} cannot move from {current.value} to {state.value} by {via}")
    run = report(journal, deploy, current, state, cause)
    values = {**columns, "state": state.value, "phase": encoded({**(deploy["phase"] if phase is None else phase),
                                                                 state.value: now}), "run": run, "updated": now}
    journal.db.execute(f"UPDATE deploys SET {', '.join(f'{name}=?' for name in values)}, version=version+1 "
                       "WHERE id=?", (*values.values(), deploy["id"]))
    if control != deploy["control"]:
        save_control(journal, deploy, control)
    return run


def transition(db, id, state, expected=None, *, clock=time.time, reason=None, **fields):
    """The executor's move of deploy id to state (a STEP or HONOUR edge), only from expected if given;
    DeployRefused otherwise. fields (FIELDS) are written with it, and reason, a short fixed code (REASON_CODE, never
    a setting, URL, port output or exception text), is given in its report."""
    with writing(db, clock) as journal:
        return transition_locked(journal, id, state, expected, reason=reason, **fields)


def transition_locked(journal, id, state, expected, *, reason=None, **fields):
    db = journal.db
    state = S(state)
    if set(fields) - FIELDS:
        raise ValueError(f"Unknown deploy fields: {sorted(set(fields) - FIELDS)}")
    columns = {name: encoded(value) for name, value in fields.items()}
    if "due" in fields:
        columns["due"] = number(fields["due"], "due") or 0
    if "failure" in fields:
        columns["failure"] = fields["failure"] and Failure(fields["failure"]).value
    deploy = one(db, "d.id=?", id)
    if deploy is None:
        raise LookupError(f"No deploy {id}")
    if expected is not None and S(expected).value != deploy["state"]:
        raise DeployRefused(f"Deploy {id} is {deploy['state']}, not {S(expected).value}")
    if reason is not None and not (type(reason) is str and REASON_CODE.fullmatch(reason)):
        raise ValueError("A transition's reason is a short fixed code")
    return move(journal, deploy, state, STEP, f" ({reason})" if reason else "", **columns)


def decision_pointer(journal, deploy_id, value):
    # Choice activity must not change the reported deployment completion time.
    journal.db.execute("UPDATE deploys SET decision=?, version=version+1 WHERE id=?", (encoded(value), deploy_id))


def fleet_hold(journal):
    """The fleet hold, unless it has expired, or None."""
    hold = journal.status(FLEET_HOLD)
    return hold if hold is not None and (hold.get("until") is None or hold["until"] > journal.now()) else None


def start_state(journal, target_digest, hold, due=0):
    """(state, due) a deploy of target_digest starts in (the module docstring), given the fleet hold read once (hold)
    and any due of its own still to come, which is kept; it writes nothing."""
    row = journal.db.execute("SELECT failures, next_allowed FROM release_failures WHERE target_digest=?",
                             (target_digest,)).fetchone()
    if row and row[0] >= HOLD_AFTER:
        raise ReleaseHeld("This release is held after repeated failures; release it first")
    due = max(due, row[1] if row else 0)
    due = due if due > journal.now() else 0
    if hold is not None:
        return S.HELD, due
    return (S.DEFERRED if due else S.QUEUED), due


def starting(journal, control, target_digest, due=0):
    """(state, due, control) of a deploy starting by start_state: under the fleet hold, held by the fleet. The fleet
    hold is read once, so an expiry cannot fall between the decision and the holds it records."""
    hold = fleet_hold(journal)
    state, due = start_state(journal, target_digest, hold, due)
    control = with_control(control, holds={"fleet": hold} if state is S.HELD else None, request=None, replaced=None)
    return state, due, control


def effective(journal, deploy):
    """deploy as it stands now: holds past their until dropped, and released once none is left (writes nothing)."""
    holds = holding(journal, deploy)
    kept = live(holds, journal.now())
    if kept == holds:
        return deploy
    control = with_control(deploy["control"], holds=kept or None)
    if kept:
        return {**deploy, "control": control}
    if deploy["state"] != S.HELD.value:
        # A hold request, expired: the supersede it replaced is back.
        return {**deploy, "control": with_control(control, request=control.get("replaced"), replaced=None)}
    try:
        state, due, control = starting(journal, control, digest(deploy["target"]), own_due(deploy))
    except DeployRefused:
        return deploy
    return {**deploy, "state": state.value, "due": due, "control": control}


def expire(journal):
    """In the caller's transaction: release the holds and hold requests whose until has passed."""
    hold = journal.status(FLEET_HOLD)
    if hold is not None and fleet_hold(journal) is None:
        journal.put_status(FLEET_HOLD, None)
    deploy = active(journal.db)  # Only the active deploy holds or requests anything.
    if deploy is not None and deploy["state"] == S.HELD.value and "holds" not in deploy["control"]:
        # A revision 3 hold: record whose it is now, before the call changes the fleet hold it is classified by.
        save_control(journal, deploy, with_control(deploy["control"], holds=holding(journal, deploy)))
        journal.db.execute("UPDATE deploys SET due=0 WHERE id=?", (deploy["id"],))  # It was the hold's until.
        deploy = active(journal.db)
    after = deploy and effective(journal, deploy)
    if deploy is not None and after["state"] != deploy["state"]:
        move(journal, deploy, S(after["state"]), RELEASE, " (hold expired)", after["control"], due=after["due"])
    elif deploy is not None and after["control"] != deploy["control"]:
        save_control(journal, deploy, after["control"])


def make_room(journal, scope):
    """In the caller's transaction: supersede the active deploy for a new target of scope, or record that request;
    the refusal to raise once the transaction is committed, or None (the module docstring)."""
    current = active(journal.db)
    if current is None:
        return None
    state, control = S(current["state"]), current["control"]
    wait = f"Deploy {current['id']} ({current['scope']}) is {state.value}; submit again when it ends"
    if current["scope"] != scope or state in REQUESTABLE and control.get("request") == S.HELD.value:
        return DeployActive(wait, state)
    if state in REQUESTABLE:
        save_control(journal, current, with_control(control, request=S.SUPERSEDED.value))
        return DeployWaiting(wait + "; its supersede is requested")
    if EDGES[state].get(S.SUPERSEDED) != SUPERSEDE:
        return DeployActive(wait, state)
    move(journal, current, S.SUPERSEDED, SUPERSEDE, " (a new target)",
         with_control(control, request=None, replaced=None, holds=None))
    return None


def submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *, authorised=None,
           config=None, clock=time.time):
    """(id, key, reused) for the deploy of ready plan's target_digest on this fleet (the module docstring); raises
    DeployWaiting once a supersede request is committed; None if authorised() said no, having written nothing."""
    config = read_inventory_config(CONFIG_PATH) if config is None else config
    fleet, shared = settings(config)
    if rollout is not None:
        checked_name(rollout)
    try:
        return admitted(db, plan, target_digest, components, rollout, retry, now, authorised, fleet, shared, clock, config.get("components"))
    except Revoked:
        return None


def admitted(db, plan, target_digest, components, rollout, retry, now, authorised, fleet, shared, clock, configured):
    with writing(db, clock, housekeeping=False) as journal:
        result = admit_locked(journal, plan, target_digest, components, rollout, retry, now, authorised,
                              fleet, shared, configured)
    if isinstance(result, DeployWaiting):
        raise result
    return result


def local_control(db, request_id, operation, **args):
    """Persist each socket mutation and its response together, including supersession requests."""
    intent = digest([operation, args])
    with writing(db, time.time, housekeeping=False) as journal:
        saved = db.execute("SELECT intent, receipt FROM deploy_submissions WHERE request_id=?", (request_id,)).fetchone()
        if saved:
            if saved[0] != intent:
                raise DeployRefused("Request ID reused for different inputs")
            receipt = loaded(saved[1])
        else:
            if operation == "deploy":
                config = read_inventory_config(CONFIG_PATH)
                fleet, shared = settings(config)
                result = admit_locked(journal, authorised=None, fleet=fleet, shared=shared,
                                      configured=config.get("components"), **args)
                receipt = {"waiting": active(db)["id"]} if isinstance(result, DeployWaiting) else {
                    "id": result[0], "key": result[1], "reused": result[2]}
            else:
                expire(journal)
                action = {"defer": hold_locked, "resume": release_locked}[operation]
                receipt = {"ok": action(journal, **args)}
            db.execute("INSERT INTO deploy_submissions VALUES (?,?,?)", (request_id, intent, encoded(receipt)))
    return receipt


def admit_locked(journal, plan, target_digest, components, rollout, retry, now, authorised, fleet, shared, configured):
    db = journal.db
    found = db.execute("SELECT state, selected FROM update_plans WHERE id=?", (plan,)).fetchone()
    if found is None or found[0] != PlanState.READY.value:
        raise DeployRefused("A deploy takes a ready plan")
    selected = loaded(found[1])
    if digest(selected) != target_digest:
        raise DeployRefused("The target digest does not match the plan's selected inputs")
    if not valid_target(selected):
        raise DeployRefused("A deploy requires valid pinned components and settings")
    pins = selected["components"]
    scope = derive_scope(components, fleet, shared, selected)
    excluded = shared.keys() & pins.keys()
    key = deploy_key(fleet, scope, target_digest, excluded=excluded)
    if rollout is not None:
        bound = db.execute("SELECT plan, state FROM deploys WHERE key=?", (key,)).fetchone()
        if bound is not None and bound[0] != plan:
            raise PlanMismatch(f"Deploy {key[:12]} is {bound[1]} for plan {bound[0]}, not plan {plan}: it is never "
                               "claimed, reopened or reused for another plan; this rollout needs a new target or "
                               "operator action")
    if authorised is not None and not authorised():  # Once, before any write; an exception rolls back too.
        raise Revoked
    expire(journal)
    deploy = one(db, "key=?", key)
    kind = deploy and EDGES.get(S(deploy["state"]), {}).get(S.QUEUED)
    claim = "UPDATE deploys SET rollout=?, version=version+1 WHERE id=? AND rollout IS NULL AND ? IS NOT NULL"
    if deploy is not None and not (kind == REOPEN or kind == RETRY and retry):
        db.execute(claim, (rollout, deploy["id"], rollout))
        return deploy["id"], key, True
    if scope == "fleet" and fleet_writes(selected, configured, shared) is None:
        raise DeployRefused("The fleet cannot apply this selection")
    state, due, control = starting(journal, {"now": bool(now)}, target_digest)
    current = active(db) if retry else None
    refused = DeployActive(f"Deploy {current['id']} is active; a retry never supersedes it", S(current["state"])) if (
        current) else make_room(journal, scope)
    if refused is not None and not isinstance(refused, DeployWaiting):
        raise refused  # Rolled back: a refused submit writes nothing, not even expiry (the next write records it).
    if refused is None and deploy is not None:
        db.execute("UPDATE deploy_decisions SET disposition='stale' WHERE deploy=? AND disposition<>'stale'",
                   (deploy["id"],))
        db.execute("UPDATE deploy_steps SET state=?, evidence=NULL, receipt=NULL, started=NULL, finished=NULL "
                   "WHERE deploy=? AND step NOT LIKE 'migrate:%'", (StepState.PENDING.value, deploy["id"]))
        move(journal, deploy, state, kind, " (retry)" if retry else " (submitted again)", control, {},
             attempts=deploy["attempts"] + 1, due=due, **FRESH)
        db.execute(claim, (rollout, deploy["id"], rollout))  # Only once accepted: a refusal never claims it.
        return deploy["id"], key, True
    if refused is None:
        stamp = journal.now()
        deploy_id = db.execute(
            "INSERT INTO deploys (key, plan, trigger, scope, target, state, phase, rollout, attempts, due, "
            "created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
            (key, plan, Trigger.PLAN.value, scope, encoded(selected), state.value,
             encoded({state.value: stamp}), rollout, due, stamp, stamp)).lastrowid
        created = {"id": deploy_id, "key": key, "scope": scope, "control": {}}
        save_control(journal, created, control)
        db.execute("UPDATE deploys SET run=?, version=0 WHERE id=?",
                   (report(journal, created, None, state), deploy_id))
        return deploy_id, key, False
    return refused


def hold(db, key=None, until=None, reason="", *, clock=time.time):
    """Hold deploy key, or with no key the fleet (module docstring); False if that deploy can no longer be held."""
    with writing(db, clock) as journal:
        return hold_locked(journal, key, until, reason)


def hold_locked(journal, key=None, until=None, reason=""):
    db = journal.db
    if not isinstance(reason, str):
        raise ValueError("A hold's reason is text")
    until, reason, who = number(until, "until"), clip(reason, REASON_LIMIT) or None, "key" if key else "fleet"
    cause = printable(f" (held: {reason})" if reason else " (held)", REASON_LIMIT + 9)
    if key is None:
        current = fleet_hold(journal)
        journal.put_status(FLEET_HOLD, joined({} if current is None else {who: current}, who, until, reason)[who])
        deploy = active(db)
    elif (deploy := one(db, "key=?", key)) is None:
        raise LookupError("No deploy with that key")
    if deploy is None:
        return True
    state, control, holds = S(deploy["state"]), deploy["control"], holding(journal, deploy)
    if state is S.HELD or state in REQUESTABLE and control.get("request") == S.HELD.value:
        save_control(journal, deploy, with_control(control, holds=joined(holds, who, until, reason)))
    elif state in REQUESTABLE:
        save_control(journal, deploy, with_control(control, request=S.HELD.value, replaced=control.get("request"),
                                                   holds=joined({}, who, until, reason)))
    elif EDGES.get(state, {}).get(S.HELD) == HOLD:
        move(journal, deploy, S.HELD, HOLD, cause, with_control(control, holds=joined({}, who, until, reason)))
    else:
        return key is None
    return True


def release(db, key=None, *, clock=time.time):
    """End the key's hold of deploy key, or with no key the fleet's (module docstring). A deploy no longer held by
    anyone starts again by start_state."""
    with writing(db, clock) as journal:
        return release_locked(journal, key)


def release_locked(journal, key=None):
    db = journal.db
    who = "key" if key else "fleet"
    if key is None:
        journal.put_status(FLEET_HOLD, None)
        db.execute("UPDATE release_failures SET failures=0 WHERE failures>=?", (HOLD_AFTER,))  # next_allowed kept
        deploy = active(db)
    else:
        if (deploy := one(db, "key=?", key)) is None:
            raise LookupError("No deploy with that key")
        db.execute("UPDATE release_failures SET failures=0 WHERE target_digest=? AND failures>=?",
                   (digest(deploy["target"]), HOLD_AFTER))
    holds = holding(journal, deploy) if deploy else {}
    if who not in holds:
        return True
    rest = {holder: hold for holder, hold in holds.items() if holder != who}
    control = with_control(deploy["control"], holds=rest or None)
    if rest:  # Still held by the other, until its own until.
        save_control(journal, deploy, control)
    elif deploy["state"] != S.HELD.value:  # A hold request, withdrawn: the supersede it replaced is back.
        save_control(journal, deploy, with_control(control, request=control.get("replaced"), replaced=None))
    else:
        state, due, control = starting(journal, control, digest(deploy["target"]), own_due(deploy))
        if state is S.HELD:
            save_control(journal, deploy, control)
        else:
            move(journal, deploy, state, RELEASE, " (released)", control, due=due)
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
