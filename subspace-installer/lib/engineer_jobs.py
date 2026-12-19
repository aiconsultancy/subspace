"""Durable, independently supervised model repairs for the Chief Engineer."""

from contextlib import contextmanager
from dataclasses import asdict, dataclass
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

from engineer_install import USER
from engineer_probes import APP, DEPENDENT_CHECKS, GATEWAY, GATEWAY_CHECK, UNIT, Action, Fault, LockState, ScanResult


CLI = APP / "bin/opencode"
KEY_ENV = "CLIPROXYAPI_API_KEY"
BACKOFF = (300, 900, 3600)
OUTPUT_LIMIT = 512 * 1024
NO_SCAN = ScanResult({}, {}, False, {})


@dataclass(frozen=True)
class ModelResult:
    message: str
    verified: bool = False
    retryable: bool = False
    answer: str | None = None


def prepare(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS model_jobs (
            id INTEGER PRIMARY KEY, identity TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, request TEXT,
            state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
            due INTEGER NOT NULL DEFAULT 0, started INTEGER, result TEXT, closed INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(identity) WHERE kind='request' OR closed=0;
    """)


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


def conflicts(db, fault):
    return db.execute("SELECT 1 FROM model_jobs WHERE state='running' AND (target IS NULL OR target=? OR ? "
                      "OR (target NOT LIKE '%.service' AND target NOT LIKE '%.timer'))",
                      (fault.key, fault.action in {Action.REAPPLY, Action.RELOAD})).fetchone() is not None


def healthy(target, scan):
    return (scan.covers(target) and target not in scan.faults and scan.checks()[target] is True
            and (target != GATEWAY or scan.endpoints.get(GATEWAY_CHECK) is True
                 and scan.endpoints.get(DEPENDENT_CHECKS[GATEWAY]) is not False))


def retire(db, scan):
    for id_, target in db.execute("SELECT id, target FROM model_jobs WHERE kind='fault' AND closed=0 "
                                   "AND state IN ('held','done')"):
        if healthy(target, scan):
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
    history = engineer.db.execute("SELECT started, action, outcome FROM runs WHERE target=? ORDER BY id DESC LIMIT 6",
                                  (target,)).fetchall()
    return {"target": target, "operatorRequest": request, "fault": vars(fault) if fault else None,
            "checks": {name: ok for name, ok in scan.checks().items() if not UNIT.fullmatch(name) or name == target},
            "recentRuns": history, "installedPins": revisions, "recentJournalMessageIds": journal}


def bounded(argv, directory, env):
    # Arguments are positional, never shell source. Stop reading even if the harness produces an oversized receipt.
    command = ["/bin/bash", "-o", "pipefail", "-c", '"$@" | /usr/bin/env -u CLIPROXYAPI_API_KEY /usr/bin/head -c "$0"',
               str(OUTPUT_LIMIT + 1), *argv]
    result = subprocess.run(command, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
    if len(result.stdout) > OUTPUT_LIMIT:
        raise ValueError("Oversized OpenCode receipt")
    return result.returncode, result.stdout


def sanitise(text, key):
    text = text.replace(key, "[redacted]")
    text = re.sub(r"(https?://)[^\s/@]+@", r"\1", text)
    safe = [line for line in text.splitlines() if not re.search(
        r"(?i)secret|token|password|credential|api.?key|authorization|private.?key|bearer", line)]
    return " ".join("".join(c for c in " ".join(safe) if c.isprintable()).split())[:1000] or None


def attempt(private, template, credential, cli=CLI):
    """Inside the transient service; never put the key into an argument, receipt or harness config."""
    try:
        model = json.loads(template.read_text())["model"]
        key = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / credential).read_text().removesuffix("\n")
        if not re.fullmatch(r"[!-~]+", key):
            raise ValueError("Invalid proxy credential")
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        return ModelResult("model unavailable", retryable=True)
    env = {"HOME": str(private), "PATH": "/opt/subspace-fleet/bin:/usr/sbin:/usr/bin:/bin",
           "OPENCODE_CONFIG": str(template), "OPENCODE_DB": str(private / "session.sqlite"),
           "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_MODELS_FETCH": "true", "TMPDIR": str(private)}
    env.update({f"XDG_{kind}_HOME": str(private / kind.lower()) for kind in ("CONFIG", "DATA", "STATE", "CACHE")})
    cli = [str(cli), "--standalone", "--log-level", "none"]
    try:
        code, output = bounded([*cli, "run", "--agent", "engineer", "--model", model, "--format", "json",
                                "--file", str(private / "diagnostics.json"), "--", "Diagnose this Engineer job."],
                               private, {**env, KEY_ENV: key})
        events = [json.loads(line) for line in output.splitlines()]
        errors = [event for event in events if event["type"] == "error"]
        if (errors and all(str(event.get("error", {}).get("type", "")).startswith("provider.") for event in errors)
                and all(event["type"] in {"error", "step_start", "step_finish"} for event in events)):
            return ModelResult("model provider unavailable", retryable=True)
        steps = [event["part"].get("reason") for event in events if event["type"] == "step_finish"]
        session, = {event["sessionID"] for event in events}
        if not code and not errors and steps and steps[-1] == "stop" and re.fullmatch(r"ses_[a-zA-Z0-9]+", session):
            code, payload = bounded([*cli, "session", "export", session, "--sanitize"], private, env)
            info = json.loads(payload)["info"]
            selection, _, effort = model.partition("#")
            provider, model_id = selection.split("/", 1)
            if not code and info["id"] == session and info["model"] == {"providerID": provider, "id": model_id, "variant": effort}:
                answer = " ".join(event["part"]["text"] for event in events if event["type"] == "text")
                return ModelResult("model session verified", verified=True, answer=sanitise(answer, key))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return ModelResult("model result unverified")


def unit_name(job_id):
    return f"subspace-fleet-engineer-attempt-{job_id}.service"


def model_run(config, context, job_id, root):
    template = config.opencode_config
    credential = config.proxy_key_credential
    source = Path(os.environ.get("CREDENTIALS_DIRECTORY", "/nonexistent")) / (credential or "proxy-key")
    if not template or not template.is_file() or not credential or not source.is_file():
        return ModelResult("model unavailable", retryable=True)
    state = config.state_dir.resolve()
    if (any((parent / name).exists() for parent in (state, *state.parents)
            for name in (".git", ".opencode", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md"))
            or Path("/etc/opencode").is_dir() and any(Path("/etc/opencode").iterdir())):
        return ModelResult("model unavailable: conflicting harness configuration")
    with tempfile.TemporaryDirectory(prefix="model-", dir=state, ignore_cleanup_errors=True) as name:
        private = Path(name)
        (private / "diagnostics.json").write_text(json.dumps(context))
        result = root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit_name(job_id),
                      f"--property=User={USER}", "--property=UMask=0077", "--property=RuntimeMaxSec=300",
                      "--property=TimeoutStopSec=5", "--property=KillMode=control-group",
                      "--property=StandardOutput=null", "--property=StandardError=null",
                      f"--property=LoadCredential={credential}:{source}", sys.executable, __file__, name,
                      str(template), credential, timeout=None)
        receipt_path = private / "result.json"
        if result.returncode or receipt_path.is_symlink() or not receipt_path.is_file():
            return ModelResult("model attempt stopped without a receipt")
        with receipt_path.open("rb") as receipt:
            return ModelResult(**json.loads(receipt.read(4096)))


def finish(engineer, job, response, scan, report_line):
    id_, kind, target, _, _, attempts, started = job
    ok = kind == "fault" and healthy(target, scan)
    delay = BACKOFF[attempts - 1] if response.retryable and 0 < attempts <= len(BACKOFF) and not ok else 0
    answered = kind == "request" and response.verified
    state = "queued" if delay else "done" if ok or answered else "held"
    outcome = ("answered" if answered else "restored" if ok and response.verified else "cleared" if ok
               else "deferred" if delay else "unresolved")
    with engineer.db:
        engineer.db.execute("UPDATE model_jobs SET state=?, due=?, result=?, closed=? WHERE id=?",
                            (state, int(engineer.clock()) + delay, response.answer if answered and response.answer
                             else response.message, int(ok and kind == "fault"), id_))
        fault = Fault(target or "operator request", "model repair", response.message, Action.MODEL)
        run = engineer.start(fault)
        engineer.db.execute("UPDATE runs SET started=?, outcome=?, verification=? WHERE id=?",
                            (started or int(engineer.clock()), outcome, json.dumps({"job": id_, "healthy": ok,
                               "sessionVerified": response.verified, "retryAfterSeconds": delay, "checks": scan.checks()}), run))
        if kind == "fault":
            channel = engineer.config.irc["channel"]
            next_check = f"retry in {delay}s" if delay else "held for inspection" if state == "held" else None
            message = report_line(run, fault, "retry scheduled" if delay else "held" if state == "held" else outcome,
                                  "responding" if ok else "not verified healthy", scan, channel, next_check)
            engineer.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))


def worker_scan(engineer):
    try:
        return engineer.fleet.scan()
    except Exception:
        return NO_SCAN


def work_step(engineer, lock, report_line, invoke=model_run):
    with pass_lock(lock) as acquired:
        if not acquired:
            return
        now = int(engineer.clock())
        job = engineer.db.execute("SELECT id, kind, target, request, state, attempts, started FROM model_jobs "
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
            finish(engineer, job, ModelResult("model job held: could not check fleet health"), scan, report_line)
            return
        if state == "running" or kind == "fault" and target not in scan.faults:
            result = "model attempt interrupted; not replayed" if state == "running" else "fault absent on re-scan"
            finish(engineer, job, ModelResult(result), scan, report_line)
            return
        with engineer.db:
            engineer.db.execute("UPDATE model_jobs SET state='running', attempts=?, started=? WHERE id=?",
                                (attempts + 1, now, id_))
    try:
        response = invoke(engineer.config, diagnostics(engineer, target, request, scan), id_, engineer.fleet.root)
    except Exception:
        response = ModelResult("model attempt could not be verified")
    with pass_lock(lock, wait=True):
        scan = worker_scan(engineer)
        if scan is NO_SCAN and response.verified:
            response = ModelResult("model session verified; fleet re-scan failed", verified=True, answer=response.answer)
        finish(engineer, (id_, kind, target, request, "running", attempts + 1, now), response, scan, report_line)


def work_forever(engineer, lock, directory, report_line, *, sleep=time.sleep):
    with (directory / "model.lock").open("a") as worker, pass_lock(worker) as acquired:
        if not acquired:
            return
        cleanup_due = True
        while True:
            try:
                if cleanup_due and not engineer.db.execute("SELECT 1 FROM model_jobs WHERE state='running'").fetchone():
                    cleanup_due = False
                    for stale in directory.glob("model-????????"):
                        if stale.is_dir() and not stale.is_symlink():
                            shutil.rmtree(stale, ignore_errors=True)
                            if stale.exists():
                                print("Engineer could not remove private model state", file=sys.stderr, flush=True)
                work_step(engineer, lock, report_line)
            except Exception:
                print("Engineer model worker could not complete its pass", file=sys.stderr, flush=True)
            sleep(3)


if __name__ == "__main__":
    directory, template = map(Path, sys.argv[1:3])
    result = attempt(directory, template, sys.argv[3])
    with (directory / "result.json").open("x") as receipt:
        json.dump(asdict(result), receipt)
