"""Survey source revisions without holding the Chief Engineer's repair lock."""

from contextlib import closing, suppress
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from uuid import uuid4

from engineer_config import read_inventory_config
from engineer_git import run
import engineer_inventory as inventory
from engineer_journal import Journal
from engineer_model import printable
from engineer_repository_lease import FetchError, RepositoryNeedsRepair, StoreBusy, StoreNeedsReconciliation
from engineer_source_cache import CacheBusy, StoreUnavailable, credential_config
from fleet_validate import channel
from irc_client import LINE_LIMIT

STORE = "inventory.json"
SIGNATURE = "inventorySignature"
DEFERRALS = "deploymentSurveyDeferrals"


def store(directory, result):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile("w", dir=directory, prefix=".inventory.", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(result, stream, indent=1)
        temporary.replace(directory / STORE)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def latest(directory):
    """The latest stored summary, or None without a readable survey."""
    try:
        result = json.loads((directory / STORE).read_text())
        return {"at": result["at"], "surveyId": result.get("surveyId"), "startedAtNs": result.get("startedAtNs"),
                "deploymentRepository": result.get("deploymentRepositoryFetch"),
                "components": {name: report["status"] for name, report in result["components"].items()}}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def wait_for_survey(directory, *, previous_id, started_after_ns, timeout=120, read=latest,
                    clock=time.monotonic, sleep=time.sleep):
    """Wait for a distinct, completed survey that began at or after the caller's wall-clock fence."""
    deadline = clock() + timeout
    while True:
        result = read(directory) or {}
        started = result.get("startedAtNs")
        identity = result.get("surveyId")
        if (type(started) is int and started >= started_after_ns and isinstance(identity, str)
                and identity and identity != previous_id):
            return result
        remaining = deadline - clock()
        if remaining <= 0:
            return None
        sleep(min(1, remaining))


def findings(result):
    """{key: (target, observed, cause)}, one per component and kind of finding, so drift already reported never hides
    a new unknown (the inventory's status still puts drift first)."""
    found = {}
    if result.get("deploymentRepositoryFetch"):
        found["deployment repository"] = ("deployment repository", "not fetched", result["deploymentRepositoryFetch"])
    for name, report in result["components"].items():
        for kind in ("drift", "unknown"):
            if report["findings"][kind]:
                found[f"{name} source {kind}"] = (f"{name} source", kind, "; ".join(report["findings"][kind]))
    return found


def report_changes(journal, room, found, *, partial=False):
    """Commit each changed finding and its report together, without charging a repair attempt. A partial set (a
    failed survey's) adds to the findings already reported instead of replacing them, so the next complete survey
    does not announce them again."""
    with journal.transaction():
        write_changes(journal, room, found, partial=partial)


def write_changes(journal, room, found, *, partial, clear_deferral=False):
    """Record report changes inside the caller's transaction."""
    suffix = "; next: inspect the stored inventory."
    limit = LINE_LIMIT - len(f"PRIVMSG {room} :\r\n{suffix}".encode())
    previous = journal.status(SIGNATURE) or {}
    if clear_deferral:
        previous.pop(DEFERRALS, None)
    for key, (target, observed, cause) in found.items():
        if previous.get(key) == [observed, cause]:
            continue

        def report(run_id, target=target, observed=observed, cause=cause):
            return printable(f"Engineer #{run_id}: {target} {observed}; {cause}", limit) + suffix

        journal.write_observation(target, observed, cause, report)
    journal.put_status(SIGNATURE, {**(previous if partial else {}),
                                   **{key: [observed, cause] for key, (_, observed, cause) in found.items()}})


def defer_survey(journal, room):
    with journal.transaction():
        previous = journal.status(DEFERRALS)
        count = min((previous if type(previous) is int else 0) + 1, 2)
        if count == 2:
            write_changes(journal, room, {DEFERRALS: ("deployment repository", "survey deferred repeatedly",
                                                     "its Git store lock is held; the last inventory was kept")}, partial=True)
        journal.put_status(DEFERRALS, count)


def collect_snapshot(config, host, *, plans=None, sleep=time.sleep):
    failure = None
    if repo := config.get("deploymentRepositoryUrl"):
        config = {**config, "deploymentRepository": str(Path(config["stateDir"]) / "deployment.git")}
        try:
            if host.cache is None:
                raise FetchError("the deployment repository cache is unavailable")
            for attempt in range(3):
                try:
                    host.cache.refresh_deployment(repo)
                    break
                except CacheBusy:
                    if attempt == 2:
                        raise
                    sleep(1)
        except (CacheBusy, StoreBusy, StoreNeedsReconciliation):
            raise  # Route contention, quarantine and repair to separate survey outcomes.
        except (FetchError, StoreUnavailable) as error:
            failure = inventory.redact(str(error))
    return inventory.inventory_snapshot(config, host, deployment_failure=failure, plans=plans), failure


def collect(config, host, now):
    snapshot, failure = collect_snapshot(config, host)
    return {**snapshot.report, "at": now(), "deploymentRepositoryFetch": failure}


BUSY = "busy"  # Another survey or deployment-store writer holds a lock: defer this sample.


def survey(config_path, runner=run, credentials=None, clock=time.time, schemes=("https",), *, clock_ns=time.time_ns):
    """Refresh the inventory once, with its own lock and journal connection, which it creates if the first repair
    pass has not yet (Journal's idempotent initialiser). The result, BUSY, or None if it failed. Failures never stop
    repairs."""
    try:
        config = read_inventory_config(config_path)
        directory = Path(config["stateDir"])
        room = channel(config["irc"]["channel"], "engineer IRC channel")
        with (directory / "survey.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return BUSY
            started = clock_ns()
            with closing(sqlite3.connect(directory / "engineer.sqlite3")) as db:
                journal = Journal(db, clock)
                try:
                    host = inventory.host_for(config, runner, schemes=schemes,
                                              credentials=credential_config() if credentials is None else credentials)
                    result = {**collect(config, host, journal.now), "surveyId": uuid4().hex, "startedAtNs": started}
                    store(directory, result)
                    # Without the deployment pins, what was reported before stays reported, not announced again.
                    with journal.transaction():
                        journal.put_status(DEFERRALS, None)
                        write_changes(journal, room, findings(result), partial=bool(result["deploymentRepositoryFetch"]),
                                      clear_deferral=True)
                    return result
                except CacheBusy:
                    defer_survey(journal, room)
                    return BUSY  # Keep the last survey and its report signature unchanged.
                except (StoreBusy, StoreNeedsReconciliation) as error:
                    observed = "needs repair" if isinstance(error, RepositoryNeedsRepair) else "quarantined"
                    report_changes(journal, room, {"deployment repository": ("deployment repository", observed, str(error))},
                                   partial=True)
                    return None
                except Exception as error:
                    with suppress(Exception):
                        report_changes(journal, room, {"inventory": ("inventory", "failed", type(error).__name__)},
                                       partial=True)
                    raise
    except Exception as error:  # noqa: BLE001 - this is a best-effort survey, not a repair.
        print(f"Engineer survey failed: {type(error).__name__}", file=sys.stderr, flush=True)
        return None


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(1 if survey(Path(sys.argv[1])) is None else 0)
