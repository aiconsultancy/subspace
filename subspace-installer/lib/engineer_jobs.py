"""Durable, independently supervised model repairs for the Chief Engineer."""

from contextlib import contextmanager
import fcntl
import json
import re
import shutil
import sys
import time

from engineer_journal import report_line
from engineer_launcher import ModelResult, model_run, unit_name
from engineer_model import Action, Fault, LockState, Outcome, ScanResult
from engineer_probes import UNIT


BACKOFF = (300, 900, 3600)
NO_SCAN = ScanResult({}, {}, False, {})


def enqueue_fault(db, target):
    db.execute("INSERT OR IGNORE INTO model_jobs (identity, kind, target) VALUES (?, 'fault', ?)",
               ("fault:" + target, target))


def counts(db):
    if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='model_jobs'").fetchone():
        return {}
    return dict(db.execute("SELECT state, COUNT(*) FROM model_jobs GROUP BY state"))


def enqueue_request(db, request_id, text, target=None):
    """For authenticated ingress only; the caller owns the database transaction."""
    if not (0 < len(request_id) <= 128 and 0 < len(text.encode()) <= 2000):
        raise ValueError("Invalid Engineer request")
    identity = "request:" + request_id
    db.execute("INSERT OR IGNORE INTO model_jobs (identity, kind, target, request) VALUES (?, 'request', ?, ?)",
               (identity, target, text))
    id_, saved_target, saved_text = db.execute("SELECT id, target, request FROM model_jobs WHERE identity=?",
                                             (identity,)).fetchone()
    if (target, text) != (saved_target, saved_text):
        raise ValueError("Request ID was reused with different input")
    return id_


def request_result(db, job_id, identity_prefix):
    """The request state and sanitised result for a caller-scoped identity prefix, never its original text."""
    prefix = "request:" + identity_prefix
    row = db.execute("SELECT id, state, attempts, due, result FROM model_jobs WHERE id=? AND kind='request' "
                     "AND substr(identity, 1, length(?))=?", (job_id, prefix, prefix)).fetchone()
    if row is None:
        return None
    id_, state, attempts, due, result = row
    return {"id": id_, "state": state, "attempts": attempts, "due": due if state == "queued" and due else None,
            "result": result}


def conflicts(db, fault):
    return db.execute("SELECT 1 FROM model_jobs WHERE state='running' AND (target IS NULL OR target=? OR ? "
                      "OR (target NOT LIKE '%.service' AND target NOT LIKE '%.timer'))",
                      (fault.key, fault.action in {Action.REAPPLY, Action.RELOAD})).fetchone() is not None


def retire(db, scan):
    for id_, target in db.execute("SELECT id, target FROM model_jobs WHERE kind='fault' AND closed=0 "
                                   "AND state IN ('held','done')"):
        if scan.restored(target):
            db.execute("UPDATE model_jobs SET closed=1, state='done', result=coalesce(result,'cleared before launch') WHERE id=?",
                       (id_,))


@contextmanager
def pass_lock(lock, *, wait=False):
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        yield False
        return
    try:
        yield True
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)


def diagnostics(engineer, target, request, scan):
    fault = scan.faults.get(target)
    journal = []
    if target and UNIT.fullmatch(target):
        result = engineer.fleet.root("/usr/bin/journalctl", "--namespace=subspace-fleet", "-u", target,
                                     "-n", "8", "--since=-15min", "-p", "err", "--output=json",
                                     "--output-fields=MESSAGE_ID,PRIORITY", capture=True)
        if result.returncode == 0:
            for line in (result.stdout or "").splitlines()[-8:]:
                try:
                    row = json.loads(line)
                    if isinstance(row, dict) and re.fullmatch(r"[a-f0-9]{32}", str(row.get("MESSAGE_ID", ""))):
                        journal.append(row["MESSAGE_ID"])
                except ValueError:
                    pass
    revisions = {name: info["ref"] for name, info in engineer.config.components.items()
                 if name in {"subspace", "stargate", "irc"}}
    history = engineer.journal.recent(target)
    return {"target": target, "operatorRequest": request, "fault": vars(fault) if fault else None,
            "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == target},
            "recentRuns": history, "installedPins": revisions, "recentJournalMessageIds": journal}


def finish(engineer, job, response, scan):
    id_, kind, target, _, _, attempts, started = job
    ok = kind == "fault" and scan.restored(target)
    delay = BACKOFF[attempts - 1] if response.retryable and 0 < attempts <= len(BACKOFF) and not ok else 0
    answered = kind == "request" and response.verified
    state = "queued" if delay else "done" if ok or answered else "held"
    outcome = (Outcome.ANSWERED if answered else Outcome.RESTORED if ok and response.verified else Outcome.CLEARED if ok
               else Outcome.DEFERRED if delay else Outcome.UNRESOLVED)
    journal = engineer.journal
    with journal.db:
        journal.db.execute("UPDATE model_jobs SET state=?, due=?, result=?, closed=? WHERE id=?",
                           (state, journal.now() + delay, response.answer if answered and response.answer
                            else response.message, int(ok and kind == "fault"), id_))
        fault = Fault(target or "operator request", "model repair", response.message, Action.MODEL)
        run = journal.start(fault, started if started is not None else journal.now())
        journal.finish(run, outcome, {"job": id_, "healthy": ok, "sessionVerified": response.verified,
                                      "retryAfterSeconds": delay, "checks": scan.checks()})
        if kind == "fault":
            next_check = f"retry in {delay}s" if delay else "held for inspection" if state == "held" else "monitor"
            journal.queue_report(run, report_line(run, fault, outcome, "responding" if ok else "not verified healthy",
                                                  scan, engineer.config.irc["channel"], next_check))


def worker_scan(engineer):
    try:
        return engineer.fleet.scan()
    except Exception:
        return NO_SCAN


def work_step(engineer, lock, invoke=model_run):
    db = engineer.journal.db
    with pass_lock(lock) as acquired:
        if not acquired:
            return
        now = int(engineer.clock())
        job = db.execute("SELECT id, kind, target, request, state, attempts, started FROM model_jobs "
                                  "WHERE state='running' OR (state='queued' AND due<=?) "
                                  "ORDER BY state!='running', due, id LIMIT 1", (now,)).fetchone()
        if job is None or engineer.fleet.installer_lock() is not LockState.FREE or engineer.fleet.reapply_busy():
            return
        id_, kind, target, request, state, attempts, _ = job
        if state == "running":
            observed = engineer.fleet.run("/usr/bin/systemctl", "show", "--property=ActiveState", "--value",
                                          unit_name(id_), capture=True)
            if observed.returncode or observed.stdout.strip() not in {"inactive", "failed"}:
                return  # The worker may have died while its separate attempt unit was still active.
        scan = worker_scan(engineer)
        if scan is NO_SCAN:
            finish(engineer, job, ModelResult("model job held: could not check fleet health"), scan)
            return
        if state == "running" or kind == "fault" and target not in scan.faults:
            result = "model attempt interrupted; not replayed" if state == "running" else "fault absent on re-scan"
            finish(engineer, job, ModelResult(result), scan)
            return
        with db:
            db.execute("UPDATE model_jobs SET state='running', attempts=?, started=? WHERE id=?",
                                (attempts + 1, now, id_))
    try:
        cfg = engineer.config
        response = invoke(cfg.state_dir, cfg.opencode_config, cfg.proxy_key_credential,
                          diagnostics(engineer, target, request, scan), id_, engineer.fleet.root)
    except Exception:
        response = ModelResult("model attempt could not be verified")
    with pass_lock(lock, wait=True):
        scan = worker_scan(engineer)
        if scan is NO_SCAN and response.verified:
            response = ModelResult("model session verified; fleet re-scan failed", verified=True, answer=response.answer)
        finish(engineer, (id_, kind, target, request, "running", attempts + 1, now), response, scan)


def work_forever(engineer, lock, directory, *, sleep=time.sleep):
    with (directory / "model.lock").open("a") as worker, pass_lock(worker) as acquired:
        if not acquired:
            return
        cleanup_due = True
        while True:
            try:
                if cleanup_due and not engineer.journal.db.execute("SELECT 1 FROM model_jobs WHERE state='running'").fetchone():
                    cleanup_due = False
                    for stale in directory.glob("model-????????"):
                        if stale.is_dir() and not stale.is_symlink():
                            shutil.rmtree(stale, ignore_errors=True)
                            if stale.exists():
                                print("Engineer could not remove private model state", file=sys.stderr, flush=True)
                work_step(engineer, lock)
            except Exception:
                print("Engineer model worker could not complete its pass", file=sys.stderr, flush=True)
            sleep(3)
