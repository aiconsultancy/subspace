"""Run and recover one isolated OpenCode attempt; queue policy belongs to the worker."""

from dataclasses import dataclass
import errno
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory
import time

from engineer_model import APP, ENGINEER_USER, MODEL_STEPS, ModelStatus
from engineer_probes import ACTIVE_UNIT_STATES, unit_state


CLI = Path(__file__).resolve().parents[1] / "bin/opencode"
OUTPUT_LIMIT = 512 * 1024
EXPORT_LIMIT = (MODEL_STEPS + 1) * OUTPUT_LIMIT  # Run stream plus the stored native steps and metadata.
RECEIPT_LIMIT = 4096
ANSWER_BYTES = (RECEIPT_LIMIT - len(b'{"status":"verified","answer":""}')) // 2
RUNTIME_SECONDS = 300
ATTEMPT_STARTED = "started"
PROJECT_FILES = (".git", ".opencode", ".claude", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md")


@dataclass(frozen=True)
class ModelResult:
    status: ModelStatus
    answer: str | None = None


@dataclass(frozen=True)
class Completed:
    session: str
    text: str


def bounded(argv, directory, env, limit):
    """Limit output size; systemd's RuntimeMaxSec owns the attempt deadline."""
    with subprocess.Popen(argv, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        data = child.stdout.read(limit + 1)
        if len(data) > limit:
            child.kill()
            raise ValueError("Oversized OpenCode output")
        return child.wait(), data


def sanitise(text, key):
    text = re.sub(r"(https?://)[^\s/@]+@", r"\1", text.replace(key, "[redacted]"))
    text = re.sub(r"(?i)\b(?:Bearer|Basic)\s+\S+", "[redacted]", text)
    text = re.sub(r'''(?i)\b(?:secret|token|password|credential|api.?key|authorization|private.?key|bearer)\b'''
                  r'''(?:\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+))?''', "[redacted]", text)
    text = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    return text.encode()[:ANSWER_BYTES].decode("utf-8", errors="ignore") or None


def harness_env(home, profile):
    env = {"HOME": str(home), "PATH": f"{APP}/bin:/usr/sbin:/usr/bin:/bin",
           "OPENCODE_CONFIG": str(profile), "OPENCODE_DB": str(home / "session.sqlite"),
           "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_MODELS_FETCH": "true", "TMPDIR": str(home)}
    return {**env, **{f"XDG_{kind}_HOME": str(home / kind.lower()) for kind in ("CONFIG", "DATA", "STATE", "CACHE")}}


def classify(events, code) -> ModelStatus | Completed:
    """Only a provider error before any model output or tools is safe to retry."""
    try:
        errors = [event for event in events if event["type"] == "error"]
        if (errors and all(event["error"]["type"].startswith("provider.") for event in errors)
                and all(event["type"] in {"error", "step_start", "step_finish"} for event in events)):
            return ModelStatus.PROVIDER_UNAVAILABLE
        steps = [event["part"]["reason"] for event in events if event["type"] == "step_finish"]
        session, = {event["sessionID"] for event in events}
        if not code and not errors and steps and steps[-1] == "stop" and re.fullmatch(r"ses_[a-zA-Z0-9]+", session):
            return Completed(session, " ".join(event["part"]["text"] for event in events if event["type"] == "text"))
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return ModelStatus.UNVERIFIED


def verify_export(payload, session, expected):
    try:
        info = json.loads(payload)["info"]
        return info["id"] == session and info["model"] == expected
    except (KeyError, TypeError, ValueError):
        return False


def attempt(private, settings):
    """Read settings inside the transient service; the credential only enters the inference environment."""
    home = private / "home"
    if (any(os.path.lexists(parent / name) for parent in (home, *home.parents) for name in PROJECT_FILES)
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
    env = harness_env(home, profile)
    cli = [str(CLI), "--standalone", "--log-level", "none"]
    code, output = bounded([*cli, "run", "--model", model, "--format", "json",
                            "--file", str(private / "diagnostics.json"), "--", "Diagnose this Engineer job."],
                           home, {**env, key_env: key}, OUTPUT_LIMIT)
    result = classify([json.loads(line) for line in output.splitlines()], code)
    if isinstance(result, ModelStatus):
        return ModelResult(result)
    code, payload = bounded([*cli, "session", "export", result.session, "--sanitize"], home, env, EXPORT_LIMIT)
    if code == 0 and verify_export(payload, result.session, expected):
        return ModelResult(ModelStatus.VERIFIED, sanitise(result.text, key))
    return ModelResult(ModelStatus.UNVERIFIED)


def unit_name(job_id):
    return f"subspace-fleet-engineer-attempt-{job_id}.service"


def attempt_path(state_dir, job_id):
    if type(job_id) is not int or job_id <= 0:
        raise ValueError("Invalid model job identifier")
    return state_dir / "attempts" / str(job_id)


def active_attempt(run, job_id):
    return unit_state(unit_name(job_id), run) not in {"inactive", "failed"}


def discard_attempt(state_dir, job_id):
    path = attempt_path(state_dir, job_id)
    if path.parent.is_symlink():
        return False
    entries = [path, *path.parent.glob(f".{path.name}-????????")]
    for entry in entries:
        if not entry.is_symlink():
            shutil.rmtree(entry, ignore_errors=True)
    return not any(os.path.lexists(entry) for entry in entries)


def wait_for_unit(unit, sleep):
    while True:
        state = unit_state(unit)
        if state in {"inactive", "failed"}:
            return
        if state not in ACTIVE_UNIT_STATES:
            raise OSError("Could not confirm model unit stopped")
        sleep(1)


def read_receipt(private):
    path = private / "result.json"
    try:
        with path.open("rb") as receipt:
            data = receipt.read(RECEIPT_LIMIT + 1)
        if len(data) <= RECEIPT_LIMIT:
            result = json.loads(data)
            return ModelResult(ModelStatus(result["status"]), result["answer"])
    except FileNotFoundError:
        return ModelResult(ModelStatus.STOPPED)
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return ModelResult(ModelStatus.UNVERIFIED)


def write_receipt(private, result):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=private) as receipt:
        json.dump({"status": result.status.value, "answer": result.answer}, receipt, ensure_ascii=False,
                  separators=(",", ":"))
        receipt.flush()
        os.link(receipt.name, private / "result.json")


def publish_attempt(private, context):
    """Publish the complete attempt inputs together, or leave an existing attempt alone."""
    if private.exists():
        return False
    with TemporaryDirectory(prefix=f".{private.name}-", dir=private.parent) as stage:
        draft = Path(stage)
        (draft / "home").mkdir(mode=0o700)
        (draft / "diagnostics.json").write_text(json.dumps(context))
        try:
            draft.rename(private)
        except OSError as error:
            if error.errno in {errno.EEXIST, errno.ENOTEMPTY}:
                return False
            raise
    return True


def model_run(settings, state_dir, context, job_id, root, *, sleep=time.sleep):
    """Launch once; on a repeat call wait for the existing unit and recover its receipt. The worker retires the directory."""
    private = attempt_path(state_dir.resolve(), job_id)
    private.parent.mkdir(mode=0o700, exist_ok=True)
    unit = unit_name(job_id)
    if not publish_attempt(private, context):
        wait_for_unit(unit, sleep)
        return read_receipt(private)
    launched = root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
                    f"--property=User={ENGINEER_USER}", "--property=UMask=0077", f"--property=RuntimeMaxSec={RUNTIME_SECONDS}",
                    "--property=TimeoutStopSec=5", "--property=StandardOutput=null", "--property=StandardError=journal",
                    "--property=LogNamespace=subspace-fleet", sys.executable, __file__, str(private), str(settings), timeout=None)
    result = read_receipt(private)
    # systemd-run can also fail because the launched unit stopped (for example at RuntimeMaxSec).
    # Do not retry if the child got far enough to start inference, even without a receipt.
    if launched.returncode and result.status is ModelStatus.STOPPED and not (private / ATTEMPT_STARTED).exists():
        result = ModelResult(ModelStatus.SYSTEMD_FAILED)
        try:
            write_receipt(private, result)
        except FileExistsError:
            return read_receipt(private)
    return result


def main(directory, settings):
    try:
        (directory / ATTEMPT_STARTED).touch(exist_ok=False)
        result = attempt(directory, settings)
    except Exception as error:
        # Exception messages may contain model output or credentials; only log the type.
        print(f"Engineer model attempt could not be verified ({type(error).__name__}).", file=sys.stderr)
        result = ModelResult(ModelStatus.UNVERIFIED)
    write_receipt(directory, result)


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:3]))
