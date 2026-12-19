"""Run and recover one isolated OpenCode attempt; queue policy belongs to the worker."""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
from selectors import DefaultSelector, EVENT_READ
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile
import time

from engineer_model import ENGINEER_USER, MODEL_STEPS, ModelStatus


CLI = Path(__file__).resolve().parents[1] / "bin/opencode"
OUTPUT_LIMIT = 512 * 1024
EXPORT_LIMIT = (MODEL_STEPS + 1) * OUTPUT_LIMIT  # Run stream plus the stored native steps and metadata.
RECEIPT_LIMIT = 4096
ANSWER_BYTES = (RECEIPT_LIMIT - len(b'{"status":"verified","answer":""}')) // 2
RUNTIME_SECONDS = 300
PROJECT_FILES = (".git", ".opencode", ".claude", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md")
ACTIVE = {"active", "activating", "deactivating", "reloading"}


@dataclass(frozen=True)
class ModelResult:
    status: ModelStatus
    answer: str | None = None


def bounded(argv, directory, env, limit, timeout=RUNTIME_SECONDS):
    """Drain at most limit + 1 bytes without blocking past the process deadline."""
    deadline = time.monotonic() + timeout
    with subprocess.Popen(argv, cwd=directory, env=env, stdin=subprocess.DEVNULL, bufsize=0,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child, DefaultSelector() as selector:
        selector.register(child.stdout, EVENT_READ)
        data = bytearray()
        try:
            while len(data) <= limit:
                left = deadline - time.monotonic()
                if left <= 0 or not selector.select(left):
                    raise subprocess.TimeoutExpired(argv, timeout)
                chunk = child.stdout.read(min(65536, limit + 1 - len(data)))
                if not chunk:
                    return child.wait(timeout=max(0, deadline - time.monotonic())), bytes(data)
                data.extend(chunk)
            raise ValueError("Oversized OpenCode output")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def sanitise(text, key):
    text = re.sub(r"(https?://)[^\s/@]+@", r"\1", text.replace(key, "[redacted]"))
    text = re.sub(r"(?i)\b(?:Bearer|Basic)\s+\S+", "[redacted]", text)
    text = re.sub(r'''(?i)\b(?:secret|token|password|credential|api.?key|authorization|private.?key|bearer)\b'''
                  r'''(?:\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+))?''', "[redacted]", text)
    text = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    return text.encode()[:ANSWER_BYTES].decode("utf-8", errors="ignore") or None


def harness_env(private, profile):
    env = {"HOME": str(private), "PATH": "/opt/subspace-fleet/bin:/usr/sbin:/usr/bin:/bin",
           "OPENCODE_CONFIG": str(profile), "OPENCODE_DB": str(private / "session.sqlite"),
           "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_MODELS_FETCH": "true", "TMPDIR": str(private)}
    return {**env, **{f"XDG_{kind}_HOME": str(private / kind.lower()) for kind in ("CONFIG", "DATA", "STATE", "CACHE")}}


def classify(events, code):
    """Only a provider error before any model output or tools is safe to retry."""
    try:
        errors = [event for event in events if event["type"] == "error"]
        if (errors and all(event["error"]["type"].startswith("provider.") for event in errors)
                and all(event["type"] in {"error", "step_start", "step_finish"} for event in events)):
            return ModelStatus.PROVIDER_UNAVAILABLE, None, ""
        steps = [event["part"]["reason"] for event in events if event["type"] == "step_finish"]
        session, = {event["sessionID"] for event in events}
        if not code and not errors and steps and steps[-1] == "stop" and re.fullmatch(r"ses_[a-zA-Z0-9]+", session):
            return ModelStatus.VERIFIED, session, " ".join(event["part"]["text"] for event in events if event["type"] == "text")
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return ModelStatus.UNVERIFIED, None, ""


def verify_export(payload, session, expected):
    try:
        info = json.loads(payload)["info"]
        return info["id"] == session and info["model"] == expected
    except (KeyError, TypeError, ValueError):
        return False


def attempt(private, settings):
    """Read settings inside the transient service; the credential only enters the inference environment."""
    if (any(os.path.lexists(parent / name) for parent in (private, *private.parents) for name in PROJECT_FILES)
            or Path("/etc/opencode").is_dir() and any(Path("/etc/opencode").iterdir())):
        return ModelResult(ModelStatus.CONFLICT)
    try:
        config = json.loads(settings.read_text())
        model, expected, profile = config["model"], config["sessionModel"], Path(config["opencodeConfig"])
        key, key_env = config["proxyKey"], config["proxyKeyEnv"]
        if not key or not profile.is_file():
            return ModelResult(ModelStatus.UNAVAILABLE)
    except (OSError, KeyError, TypeError, ValueError):
        return ModelResult(ModelStatus.UNAVAILABLE)
    env = harness_env(private, profile)
    cli = [str(CLI), "--standalone", "--log-level", "none"]
    deadline = time.monotonic() + RUNTIME_SECONDS
    try:
        code, output = bounded([*cli, "run", "--agent", "engineer", "--model", model, "--format", "json",
                                "--file", str(private / "diagnostics.json"), "--", "Diagnose this Engineer job."],
                               private, {**env, key_env: key}, OUTPUT_LIMIT)
        status, session, answer = classify([json.loads(line) for line in output.splitlines()], code)
        if not session:
            return ModelResult(status)
        code, payload = bounded([*cli, "session", "export", session, "--sanitize"], private, env, EXPORT_LIMIT,
                                timeout=deadline - time.monotonic())
        if code == 0 and verify_export(payload, session, expected):
            return ModelResult(ModelStatus.VERIFIED, sanitise(answer, key))
    except subprocess.TimeoutExpired:
        return ModelResult(ModelStatus.STOPPED)
    except (OSError, TypeError, ValueError):
        pass
    return ModelResult(ModelStatus.UNVERIFIED)


def unit_name(job_id):
    return f"subspace-fleet-engineer-attempt-{job_id}.service"


def attempt_path(state_dir, job_id):
    if type(job_id) is not int or job_id <= 0:
        raise ValueError("Invalid model job identifier")
    return state_dir / "attempts" / str(job_id)


def active_attempt(run, job_id):
    shown = run("/usr/bin/systemctl", "show", "--property=ActiveState", "--value", unit_name(job_id), capture=True)
    return shown.returncode != 0 or (shown.stdout or "").strip() not in {"inactive", "failed"}


def discard_attempt(state_dir, job_id):
    path = attempt_path(state_dir, job_id)
    if not path.parent.is_symlink() and not path.is_symlink():
        shutil.rmtree(path, ignore_errors=True)
    return not os.path.lexists(path)


def wait_for_unit(root, unit, sleep):
    deadline = time.monotonic() + RUNTIME_SECONDS + 10
    while True:
        shown = root("/usr/bin/systemctl", "show", "--property=ActiveState", "--value", unit, capture=True)
        if shown.returncode or time.monotonic() >= deadline:
            raise OSError("Could not confirm model unit stopped")
        state = (shown.stdout or "").strip()
        if state in {"inactive", "failed"}:
            return
        if state not in ACTIVE:
            raise OSError("Unknown model unit state")
        sleep(1)


def read_receipt(private):
    path = private / "result.json"
    if path.is_symlink() or not path.is_file():
        return ModelResult(ModelStatus.STOPPED)
    try:
        with path.open("rb") as receipt:
            data = receipt.read(RECEIPT_LIMIT + 1)
        if len(data) <= RECEIPT_LIMIT:
            result = json.loads(data)
            return ModelResult(ModelStatus(result["status"]), result["answer"])
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return ModelResult(ModelStatus.UNVERIFIED)


def model_run(settings, state_dir, context, job_id, root, *, sleep=time.sleep):
    """Launch once; on a repeat call wait for the existing unit and recover its receipt. The worker retires the directory."""
    private = attempt_path(state_dir.resolve(), job_id)
    private.parent.mkdir(mode=0o700, exist_ok=True)
    if private.parent.is_symlink() or private.is_symlink():
        raise OSError("Unexpected model attempt directory")
    unit = unit_name(job_id)
    try:
        private.mkdir(mode=0o700)
    except FileExistsError:
        wait_for_unit(root, unit, sleep)
        return read_receipt(private)
    (private / "diagnostics.json").write_text(json.dumps(context))
    root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
         f"--property=User={ENGINEER_USER}", "--property=UMask=0077", f"--property=RuntimeMaxSec={RUNTIME_SECONDS}",
         "--property=TimeoutStopSec=5", "--property=StandardOutput=null", "--property=StandardError=null",
         sys.executable, __file__, str(private), str(settings), timeout=None)
    return read_receipt(private)


if __name__ == "__main__":
    directory, settings = map(Path, sys.argv[1:3])
    result = attempt(directory, settings)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory) as receipt:
        json.dump({"status": result.status.value, "answer": result.answer}, receipt, ensure_ascii=False,
                  separators=(",", ":"))
        receipt.flush()
        os.link(receipt.name, directory / "result.json")
