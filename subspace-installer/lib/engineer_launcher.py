"""Run and recover one isolated OpenCode attempt; queue policy belongs to the worker."""

from contextlib import suppress
from dataclasses import asdict, dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory
import time

from engineer_model import (ANSWER_BYTES, ATTEMPT_RECEIPT_BYTES, ENGINEER_PATH, ENGINEER_USER, MODEL_STEPS, ModelStatus,
                            clip)
from durable_file import open_regular, sync_directory
from engineer_systemd import ATTEMPT_PREFIX, STOPPED_UNIT_STATES, command, transient, unit_activity, wait_for_unit
from engineer_model import LockState
from engineer_reapplier import Lease
from fleet_proxy import PROXY_KEY_ENV
from fleet_validate import absolute, mapping, require

INSTALL_ROOT = Path(__file__).resolve().parents[1]
OUTPUT_LIMIT, RECEIPT_LIMIT = MODEL_STEPS * 128 * 1024, ATTEMPT_RECEIPT_BYTES
EXPORT_LIMIT = (MODEL_STEPS + 1) * 512 * 1024  # Run stream plus the stored native steps and metadata.
RUNTIME_SECONDS = 1200
ATTEMPT_STARTED = "started"
PROJECT_FILES = (".git", ".opencode", ".claude", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md")
MANAGED_CONFIG = Path("/etc/opencode")


MODEL_PART = re.compile(r"[^/\s#\x00-\x1f\x7f]+")


def check_model_settings(settings):
    """Validate the model worker's installed settings without retaining proxy credentials."""
    data = mapping(json.loads(settings.read_text()), "Engineer configuration")
    absolute(data.get("opencodeConfig"), "opencodeConfig")
    require(isinstance(data.get("proxyKey"), str) and data["proxyKey"].strip(), "proxyKey must be set")
    session = mapping(data.get("sessionModel"), "sessionModel")
    parts = (session.get("providerID"), session.get("id"), *((session["variant"],) if "variant" in session else ()))
    require(all(isinstance(value, str) and MODEL_PART.fullmatch(value) for value in parts),
            "sessionModel must identify a provider and model, with an optional variant")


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
            # Drain without interrupting an active repair. Keep only the bounded prefix.
            while child.stdout.read(65536):
                pass
            raise ValueError("Oversized OpenCode output")
        return child.wait(), data


def sanitise(text, key):
    text = re.sub(r"(https?://)[^\s/@]+@", r"\1", text.replace(key, "[redacted]"))
    text = re.sub(r"(?i)\b(?:Bearer|Basic)\s+\S+", "[redacted]", text)
    text = re.sub(r'''(?i)\b((?:secret|token|password|credential|api.?key|authorization|private.?key|bearer)\b["']?\s*[:=]\s*)'''
                  r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)''', r"\1[redacted]", text)
    text = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    return clip(text, ANSWER_BYTES) or None


def harness_env(home, profile):
    return {"HOME": str(home), "PATH": f"{INSTALL_ROOT}/bin:{ENGINEER_PATH}", "TMPDIR": str(home),
            "OPENCODE_CONFIG": str(profile), "OPENCODE_DB": str(home / "session.sqlite"),
            "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_MODELS_FETCH": "true",
            **{f"XDG_{kind}_HOME": str(home / kind.lower()) for kind in ("CONFIG", "DATA", "STATE", "CACHE")}}


def classify(output, code) -> ModelStatus | Completed:
    """Only a provider error before any model output or tools is safe to retry."""
    try:
        lines = output.splitlines()
        # Ignore plain diagnostics, but reject malformed objects: they could be incomplete tool events.
        events = [json.loads(line) for line in lines if line.lstrip().startswith(b"{")]
        errors = [event for event in events if event["type"] == "error"]
        if (errors and all(event["error"]["type"].startswith("provider.") for event in errors)
                and all(event["type"] in {"error", "retry", "step_start", "step_finish"} for event in events)):
            return ModelStatus.PROVIDER_UNAVAILABLE
        steps = [event["part"]["reason"] for event in events if event["type"] == "step_finish"]
        session, = {event["sessionID"] for event in events}
        if (not code and not errors and len(events) == len(lines) and steps and steps[-1] == "stop"
                and re.fullmatch(r"ses_[a-zA-Z0-9]+", session)):
            return Completed(session, " ".join(event["part"]["text"] for event in events if event["type"] == "text"))
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return ModelStatus.UNVERIFIED


def project_config_conflict(home):
    """Refuse project or managed config, including paths the child cannot inspect."""
    home = home.resolve()
    for path in (parent / name for parent in (home, *home.parents) for name in PROJECT_FILES):
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            pass
        return True
    try:
        return any(MANAGED_CONFIG.iterdir())
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        return True


def attempt(private, settings):
    """Read settings inside the transient service; the credential only enters the inference environment."""
    return run_job(private / "home", settings, private / "diagnostics.json",
                   "Complete this Chief Engineer job and verify the result.")


def run_job(home, settings, context, message):
    """One verified run of the installed Engineer's model, from home, with the context file attached."""
    if project_config_conflict(home):
        return ModelResult(ModelStatus.CONFLICT)
    try:
        config = json.loads(settings.read_text())
        expected, profile, key = config["sessionModel"], Path(config["opencodeConfig"]), config["proxyKey"]
        if not key or not profile.is_file():
            return ModelResult(ModelStatus.UNAVAILABLE)
    except (OSError, KeyError, TypeError, ValueError):
        return ModelResult(ModelStatus.UNAVAILABLE)
    try:
        env = harness_env(home, profile)
        cli = [str(INSTALL_ROOT / "bin/opencode"), "--standalone", "--log-level", "none"]
        code, output = bounded([*cli, "run", "--format", "json", "--file", str(context), "--", message], home,
                               {**env, PROXY_KEY_ENV: key}, OUTPUT_LIMIT)
        result = classify(output, code)
        if isinstance(result, ModelStatus):
            return ModelResult(result)
        code, payload = bounded([*cli, "session", "export", result.session, "--sanitize"], home, env, EXPORT_LIMIT)
        if not code:
            export = json.loads(payload)
            info = export["info"]
            # Standalone exports put the model on each generation, older versions on the session.
            models = [row["model"] for row in export.get("messages", []) if "model" in row]
            if "model" in info:
                models.append(info["model"])
            if info["id"] == result.session and models and all(model == expected for model in models):
                return ModelResult(ModelStatus.VERIFIED, sanitise(result.text, key))
    except Exception as error:
        # Exception messages may contain model output or credentials; only log the type.
        print(f"Engineer model attempt could not be verified ({type(error).__name__}).", file=sys.stderr)
    return ModelResult(ModelStatus.UNVERIFIED)


def checked_job_id(job_id):
    if type(job_id) is not int or job_id <= 0:
        raise ValueError("Invalid model job identifier")
    return job_id


def attempt_path(state_dir, job_id):
    return state_dir / "attempts" / str(checked_job_id(job_id))


def unit_name(job_id):
    return f"{ATTEMPT_PREFIX}-attempt-{checked_job_id(job_id)}.service"


def active_attempt(run, job_id):
    return unit_activity(unit_name(job_id), run) not in STOPPED_UNIT_STATES


def discard_attempt(state_dir, job_id):
    path = attempt_path(state_dir, job_id)
    if path.parent.is_symlink():
        return False
    shutil.rmtree(path, ignore_errors=True)
    return not os.path.lexists(path)


def read_receipt(private) -> ModelResult | None:
    try:
        with open_regular(private / "result.json", "rb") as receipt:
            data = receipt.read(RECEIPT_LIMIT + 1)
        # Only accept a published result whose writer also completed the claim.
        # Both processes are trusted as the same administrator. This detects stray
        # files and incomplete writes, not deliberate tampering by that administrator.
        with open_regular(private / ATTEMPT_STARTED, "rb") as marker:
            complete = marker.read(33) == hashlib.sha256(data).digest()
        if complete and len(data) <= RECEIPT_LIMIT:
            result = json.loads(data)
            status, answer = ModelStatus(result["status"]), result["answer"]
            if answer is None or (status is ModelStatus.VERIFIED and isinstance(answer, str)):
                return ModelResult(status, answer)
    except FileNotFoundError:
        return ModelResult(ModelStatus.UNVERIFIED) if os.path.lexists(private / "result.json") else None
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return ModelResult(ModelStatus.UNVERIFIED)


def write_receipt(private, result):
    data = json.dumps(asdict(result), ensure_ascii=False, separators=(",", ":")).encode()
    with NamedTemporaryFile(dir=private) as receipt:
        receipt.write(data)
        receipt.flush()
        os.fsync(receipt.fileno())
        os.link(receipt.name, private / "result.json")
        sync_directory(private)
        with open_regular(private / ATTEMPT_STARTED, "wb") as marker:
            marker.write(hashlib.sha256(data).digest())
            marker.flush()
            os.fsync(marker.fileno())


def sweep_drafts(attempts):
    for stale in attempts.glob(".*-*"):
        with suppress(FileNotFoundError):
            if time.time() - stale.lstat().st_mtime > RUNTIME_SECONDS:
                shutil.rmtree(stale, ignore_errors=True)


def publish_attempt(private, context):
    if private.exists():
        return False
    with TemporaryDirectory(prefix=f".{private.name}-", dir=private.parent) as stage:
        draft = Path(stage)
        (draft / "home").mkdir(mode=0o700)
        (draft / "diagnostics.json").write_text(json.dumps(context))
        try:
            draft.rename(private)
        except OSError:
            if not private.is_dir():
                raise
            return False
    return True


def claim(private) -> bool:
    try:
        with (private / ATTEMPT_STARTED).open("xb") as marker:
            os.fsync(marker.fileno())
    except FileExistsError:
        return False
    # Persist both the claim and the published attempt before running any tools.
    for directory in (private, private.parent, private.parent.parent):
        sync_directory(directory)
    return True


def recover(private):
    if (result := read_receipt(private)) is not None:
        return result
    if not claim(private):
        return read_receipt(private) or ModelResult(ModelStatus.STOPPED)
    result = ModelResult(ModelStatus.SYSTEMD_FAILED)
    write_receipt(private, result)
    return result


def recover_attempt(state_dir, job_id, *, run=command, sleep=time.sleep):
    """Recover an existing attempt without launching inference; None means no directory was published."""
    private = attempt_path(state_dir.resolve(), job_id)
    if private.is_dir():
        wait_for_unit(unit_name(job_id), run, sleep)
        return recover(private)
    return None


def model_run(settings, state_dir, context, job_id, root, *, run=command, sleep=time.sleep):
    private = attempt_path(state_dir.resolve(), job_id)
    private.parent.mkdir(mode=0o700, exist_ok=True)
    sweep_drafts(private.parent)
    unit = unit_name(job_id)
    if publish_attempt(private, context):
        transient(root, unit, (sys.executable, str(Path(__file__).resolve()), str(private), str(settings.resolve())),
                  f"User={ENGINEER_USER}", "UMask=0077", f"RuntimeMaxSec={RUNTIME_SECONDS}",
                  "TimeoutStopSec=5", "StandardOutput=null", stderr="journal")
    wait_for_unit(unit, run, sleep)
    return recover(private)


def when_idle(job):
    """job() once no installer holds its locks, which are released before the Engineer runs: setup and upgrade
    acquire these same locks for their own writes."""
    with Lease(subprocess.Popen) as lease:
        idle = lease.lock is LockState.FREE
    return job() if idle else ModelResult(ModelStatus.UNAVAILABLE)


def main(directory, settings):
    if claim(directory):
        try:
            write_receipt(directory, when_idle(lambda: attempt(directory, settings)))
        except OSError as error:
            print(f"Engineer model receipt could not be written ({type(error).__name__}).", file=sys.stderr)


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:3]))
