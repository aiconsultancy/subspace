"""The Chief Engineer's deploy status on this VM (SUB-DOC-10 §3–§5): the snapshot SUB-DOC-10 §4 describes, and
check-now requests. snapshot reads only, through engineer_deploys' read path, and works on a connection opened
mode=ro; check_now writes one IMMEDIATE transaction.

    snapshot(db, config=None) -> dict     the §4 object: at most SNAPSHOT_LIMIT bytes of JSON, with no secrets, URLs or
                                          hostnames (only names, commits, states, digests and times)
    check_now(db) -> (run_id, check_id)   a check request, verified later by the verify change
    check_result(db, check_id)            {id, requested, at, verification}: verification is null while pending

An observed failure is false even on a deferred pass. A deferred pass cannot assert success.
Each source the snapshot reads may be missing (no Engineer settings, survey, health pass, plan or deploy tables yet):
its fields then take their unknown form (null, {} or []), never an error. window is {"open": true, "next": null}
until maintenance windows exist (a later change): a deploy may start whenever it is due. paused is {"by": "control",
"until"} while the fleet hold is set ("window" comes with maintenance windows), else null.

check_now coalesces: while a check is pending (no verification yet), another request returns that check and its run,
so repeated requests queue one check and one report. That reuse writes nothing: the pending check is found in the
transaction before any housekeeping, so a hold already past its until is recorded only by a new request (or another
write), never by a reuse.
"""

from contextlib import closing
import json
from pathlib import Path
import re
import time

from engineer_config import CONFIG_PATH, read_inventory_config
from engineer_deploy_model import ENDING
import engineer_deploys as deploys
from engineer_journal import LAST_PASS, Journal
from engineer_model import CompletedPass, read_pass
from engineer_plan_model import PlanState
from engineer_plans import UNFINISHED_PLANS, PlanStore, loaded
import engineer_survey as survey

SNAPSHOT_LIMIT = 16 * 1024  # bytes of the snapshot's JSON (engineer_plans.VALUE_LIMIT)
RECENT, HOLDS, DECISIONS, NAMES = 5, 10, 20, 64  # entries shown, and bytes of a name
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
DRIFT = {"match": "none", "drift": "drift"}  # the inventory's status; anything else is unknown


def tables(db):
    return {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def name(value):
    """value if it is a short plain name (a check, component or decision identifier), else None."""
    return value if isinstance(value, str) and re.fullmatch(r"[\w.:@-]{1,%d}" % NAMES, value) else None


def commit(value):
    return value if isinstance(value, str) and COMMIT.fullmatch(value) else None


def components(config, proposed):
    """{name: {running, desired, proposed, drift}} from the latest stored survey and the newest ready plan."""
    try:
        reports = json.loads((Path(config["stateDir"]) / survey.STORE).read_text())["components"]
        reports = {key: value for key, value in reports.items() if name(key) and isinstance(value, dict)}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        reports = {}
    found = {}
    for key in sorted({*reports, *(name(key) for key in proposed if name(key))})[:NAMES]:
        report = reports.get(key, {})
        found[key] = {"running": commit((report.get("runningRevision") or {}).get("commit")),
                      "desired": commit((report.get("desiredPin") or {}).get("commit")),
                      "proposed": commit((proposed.get(key) or {}).get("commit")),
                      "drift": DRIFT.get(report.get("status"), "unknown")}
    return found


def health(journal):
    """{at, ok, failing} from the repair loop's last pass (engineer_model.read_pass), or its unknown form. ok is
    false for any check the pass saw fail, deferred or not, even when its time is missing or invalid (at is then
    null); true only for a completed pass with a valid time whose checks all passed and that recorded no fault; else
    null. A fault-only failure (every check passed, a fault recorded) is false; faults the decoder refuses make the
    pass malformed, so unknown."""
    read = read_pass(journal.status(LAST_PASS))
    if read.checks is None or read.at is None and not read.failed:
        return {"at": None, "ok": None, "failing": []}
    # The display filter excludes real probe names such as "Subspace API". Decide from the raw verdicts.
    failing = sorted(filter(None, (name(check) for check, ok in read.checks.items() if ok is False)))
    found = read.decoded
    if read.failed:
        ok = False  # Even a deferred pass, or one without a valid time, may have observed a failure.
    elif (isinstance(found, CompletedPass) and len(found.checks) > 0
          and all(value is True for value in found.checks.values())):
        ok = found.faults == ()  # check_state leaves True, None and False: a None is unknown, never healthy
    else:
        ok = None
    return {"at": read.at, "ok": ok, "failing": failing[:DECISIONS]}


def run(deploy, **fields):
    return {"id": deploy["id"], "key": deploy["key"], "state": deploy["state"], **fields}


def reported_time(row):
    """Older journals also touched updated when an operator answered a terminal choice."""
    if row["state"] in ("failed", "restored"):
        return row["phase"].get(row["state"], row["updated"])
    return row["updated"]


def page(db, **selector):
    """Read one bounded page of runs and their current choice keys in the same snapshot."""
    db.execute("SAVEPOINT deploy_status_page")
    try:
        if "rollout" in selector:
            rows = deploys.runs_for_rollout(db, **selector, limit=33)
        else:
            row = deploys.get(db, **selector)
            rows = [row] if row else []
        ids = [row["id"] for row in rows if row["state"] in ("failed", "restored")]
        pending = {}
        if ids and "deploy_decisions" in tables(db):
            slots = ",".join("?" for _ in ids)
            pending = {(deploy, attempt, target): key for deploy, attempt, target, key in db.execute(
                "SELECT deploy, attempt, target_digest, key FROM deploy_decisions WHERE disposition='open' "
                f"AND deploy IN ({slots})", ids)}
        return rows, pending
    finally:
        db.execute("RELEASE deploy_status_page")


def pending_decisions(db, plans, present):
    """§4 pendingDecisions: the identifiers of open choices on current deploy attempts and of open questions on
    unfinished plans (engineer_plans.UNFINISHED_PLANS, the plans PlanStore still lets answer), leaving out stale,
    answered, earlier-attempt and unbound (no identifier) rows. Names that cannot be shown and duplicates are dropped
    first; of more than DECISIONS, the deploy choices are kept, newest deploy first, then the newest plans'
    questions; the kept ones are sorted. A source whose tables are missing contributes nothing.

    Each source's rows are already distinct (grouped by identifier) and are read one at a time from a cursor that is
    closed once DECISIONS are kept or the rows run out, so no refused name can hide a valid one and nothing beyond
    the kept identifiers is held."""
    queries = []
    if {"deploy_decisions", "deploys"} <= present:
        queries.append("SELECT c.identifier FROM deploy_decisions c JOIN deploys d ON d.id=c.deploy "
                       "WHERE c.disposition='open' AND c.attempt=d.attempts AND c.identifier IS NOT NULL "
                       "AND d.state IN ('failed','restored') "
                       "GROUP BY c.identifier ORDER BY max(c.deploy) DESC, c.identifier")
    if plans:
        queries.append("SELECT identifier FROM plan_decisions WHERE answered IS NULL AND identifier IS NOT NULL "
                       f"AND plan IN ({UNFINISHED_PLANS}) GROUP BY identifier ORDER BY max(plan) DESC, identifier")
    kept = {}  # In priority order: deploy choices, then plans' questions.
    for query in queries:
        with closing(db.execute(query)) as rows:
            for identifier, in rows:
                if name(identifier):
                    kept.setdefault(identifier)
                    if len(kept) == DECISIONS:
                        return sorted(kept)
    return sorted(kept)


def snapshot(db, config=None, *, clock=time.time):
    """The §4 status object (the module docstring); it never writes."""
    if config is None:
        try:
            config = read_inventory_config(CONFIG_PATH)
        except (OSError, ValueError):
            config = {}
    journal, present = Journal(db, clock, create=False), tables(db)
    plans = PlanStore.reader(db, clock)
    ready = next(iter(plans._plans("WHERE state=? ORDER BY id DESC LIMIT 1", PlanState.READY.value)), None) if (
        plans) else None
    rows = deploys.reading(db, clock, "d.id > (SELECT max(id) - 50 FROM deploys)")[::-1] if (
        "deploy_controls" in present) else []  # The newest first.
    active = next((deploy for deploy in rows if deploy["state"] not in {state.value for state in ENDING}), None)
    ended = next((deploy for deploy in rows if deploy["state"] in {state.value for state in ENDING}), None)
    hold = deploys.fleet_hold(journal) if "status" in present else None
    result = {
        "fleet": name(config.get("fleet")),
        "components": components(config, ((ready.selected or {}).get("components") or {}) if ready else {}),
        "health": health(journal) if "status" in present else {"at": None, "ok": None, "failing": []},
        "activeRun": active and run(active, since=active["phase"].get(active["state"])),
        "lastRun": ended and run(ended, failure=ended["failure"], at=reported_time(ended)),
        "recent": [run(deploy, at=reported_time(deploy)) for deploy in rows[:RECENT]],
        "releaseHolds": [{"targetDigest": digest, "failures": failures, "nextAllowed": after}
                         for digest, failures, after in db.execute(
                             "SELECT target_digest, failures, next_allowed FROM release_failures "
                             "ORDER BY next_allowed DESC LIMIT ?", (HOLDS,))] if "release_failures" in present else [],
        "window": {"open": True, "next": None},
        "paused": None if hold is None else {"by": "control", "until": hold.get("until")},
        "pendingDecisions": pending_decisions(db, plans, present),
    }
    while len(json.dumps(result).encode()) > SNAPSHOT_LIMIT and result["components"]:
        result["components"].popitem()  # Only an inventory of very many components gets here.
    return result


def check_now(db, *, clock=time.time):
    """(run_id, check_id) of a check request: the pending one, or a new one with its runs row and queued report."""
    with deploys.writing(db, clock, housekeeping=False) as journal:
        pending = db.execute("SELECT run, id FROM deploy_checks WHERE verification IS NULL ORDER BY id").fetchone()
        if pending:
            return tuple(pending)  # Reused as it is: nothing written, not even the expiry of a hold already due.
        deploys.expire(journal)  # A new request records expired holds first, as every other write does.
        check_id = db.execute("INSERT INTO deploy_checks (requested, run) VALUES (?, 0)", (journal.now(),)).lastrowid
        run_id = journal.write_observation("deploy check", "requested", f"check {check_id} requested",
                                           lambda run: f"Engineer #{run}: deploy check {check_id} requested")
        db.execute("UPDATE deploy_checks SET run=? WHERE id=?", (run_id, check_id))
        return run_id, check_id


def check_result(db, check_id):
    """The check's {id, requested, at, verification}, verification null while pending; None if there is no such
    check. It never writes."""
    with closing(db.cursor()) as cursor:
        row = cursor.execute("SELECT id, requested, at, verification FROM deploy_checks WHERE id=?",
                             (check_id,)).fetchone()
    return None if row is None else {"id": row[0], "requested": row[1], "at": row[2], "verification": loaded(row[3])}
