"""Run and recover one isolated OpenCode attempt; queue policy belongs to the worker."""

from contextlib import suppress
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory
import time

from engineer_model import ENGINEER_USER, MODEL_AGENT, MODEL_STEPS, PROXY_KEY_ENV, ModelStatus
from engineer_systemd import ACTIVE_UNIT_STATES, STOPPED_UNIT_STATES, command, transient, unit_state
from fleet_validate import absolute, mapping, model_reference, require


INSTALL_ROOT = Path(__file__).resolve().parents[1]
OUTPUT_LIMIT = 512 * 1024
EXPORT_LIMIT = (MODEL_STEPS + 1) * OUTPUT_LIMIT  # Run stream plus the stored native steps and metadata.
RECEIPT_LIMIT = 4096
# Even printable quotes and backslashes can take two bytes each after JSON escaping.
ANSWER_BYTES = (RECEIPT_LIMIT - len(b'{"status":"verified","answer":""}')) // 2
RUNTIME_SECONDS = 300
ATTEMPT_STARTED = "started"
PROJECT_FILES = (".git", ".opencode", ".claude", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md")
MODEL_PART = re.compile(r"[^/\s#\x00-\x1f\x7f]+")


def check_model_settings(settings):
    """Validate the model worker's installed settings without retaining proxy credentials."""
    data = mapping(json.loads(settings.read_text()), "Engineer configuration")
    absolute(data.get("opencodeConfig"), "opencodeConfig")
    require(isinstance(data.get("proxyKey"), str) and data["proxyKey"].strip(), "proxyKey must be set")
    require(data.get("proxyKeyEnv") == PROXY_KEY_ENV, "proxyKeyEnv must name the proxy key variable")
    session = mapping(data.get("sessionModel"), "sessionModel")
    parts = (session.get("providerID"), session.get("id"), session.get("variant", "default"))
    require(all(isinstance(value, str) and MODEL_PART.fullmatch(value) for value in parts),
            "sessionModel must identify a provider and model, with an optional variant")
    require(data.get("model") == model_reference(*parts[:2], session.get("variant")), "model must match sessionModel")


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
    text = re.sub(r'''(?i)\b((?:secret|token|password|credential|api.?key|authorization|private.?key|bearer)\b\s*[:=]\s*)'''
                  r'''(?:"[^"]*"|'[^']*'|[^\s,;]+)''', r"\1[redacted]", text)
    text = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    return text.encode()[:ANSWER_BYTES].decode("utf-8", errors="ignore") or None


def harness_env(home, profile):
    return {"HOME": str(home), "PATH": f"{INSTALL_ROOT}/bin:/usr/sbin:/usr/bin:/bin", "TMPDIR": str(home),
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
                and all(event["type"] in {"error", "step_start", "step_finish"} for event in events)):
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
    try:
        for parent in (home, *home.parents):
            for name in PROJECT_FILES:
                with suppress(FileNotFoundError):
                    (parent / name).lstat()
                    return True
        return any(Path("/etc/opencode").iterdir())
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        return True


def attempt(private, settings):
    """Read settings inside the transient service; the credential only enters the inference environment."""
    home = private / "home"
    if project_config_conflict(home):
        return ModelResult(ModelStatus.CONFLICT)
    try:
        config = json.loads(settings.read_text())
        model, expected, profile = config["model"], config["sessionModel"], Path(config["opencodeConfig"])
        key, key_env = config["proxyKey"], config["proxyKeyEnv"]
        if not key or key_env != PROXY_KEY_ENV or not profile.is_file():
            return ModelResult(ModelStatus.UNAVAILABLE)
    except (OSError, KeyError, TypeError, ValueError):
        return ModelResult(ModelStatus.UNAVAILABLE)
    env = harness_env(home, profile)
    cli = [str(INSTALL_ROOT / "bin/opencode"), "--standalone", "--log-level", "none"]
    code, output = bounded([*cli, "run", "--agent", MODEL_AGENT, "--model", model, "--format", "json",
                            "--file", str(private / "diagnostics.json"), "--", "Diagnose this Engineer job."],
                           home, {**env, key_env: key}, OUTPUT_LIMIT)
    result = classify(output, code)
    if isinstance(result, ModelStatus):
        return ModelResult(result)
    code, payload = bounded([*cli, "session", "export", result.session, "--sanitize"], home, env, EXPORT_LIMIT)
    if not code:
        info = json.loads(payload)["info"]
        if info["id"] == result.session and info["model"] == expected:
            return ModelResult(ModelStatus.VERIFIED, sanitise(result.text, key))
    return ModelResult(ModelStatus.UNVERIFIED)


def attempt_path(state_dir, job_id):
    if type(job_id) is not int or job_id <= 0:
        raise ValueError("Invalid model job identifier")
    return state_dir / "attempts" / str(job_id)


def unit_name(job_id):
    return f"subspace-fleet-engineer-attempt-{job_id}.service"


def active_attempt(run, job_id):
    return unit_state(unit_name(job_id), run) not in STOPPED_UNIT_STATES


def discard_attempt(state_dir, job_id):
    path = attempt_path(state_dir, job_id)
    if path.parent.is_symlink():
        return False
    shutil.rmtree(path, ignore_errors=True)
    return not os.path.lexists(path)


def wait_for_unit(unit, run, sleep):
    while (state := unit_state(unit, run)) in ACTIVE_UNIT_STATES:
        sleep(1)
    if state not in STOPPED_UNIT_STATES:
        raise OSError("Could not confirm model unit stopped")


def read_receipt(private) -> ModelResult | None:
    try:
        with (private / "result.json").open("rb") as receipt:
            data = receipt.read(RECEIPT_LIMIT + 1)
        if len(data) <= RECEIPT_LIMIT:
            result = json.loads(data)
            return ModelResult(ModelStatus(result["status"]), result["answer"])
    except FileNotFoundError:
        return None
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return ModelResult(ModelStatus.UNVERIFIED)


def write_receipt(private, result):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=private) as receipt:
        json.dump(asdict(result), receipt, ensure_ascii=False, separators=(",", ":"))
        receipt.flush()
        os.link(receipt.name, private / "result.json")


def publish_attempt(private, context):
    if private.exists():
        return False
    # Leave recent drafts alone in case another publisher is still writing one.
    for stale in private.parent.glob(f".{private.name}-*"):
        with suppress(FileNotFoundError):
            if time.time() - stale.lstat().st_mtime > RUNTIME_SECONDS:
                shutil.rmtree(stale, ignore_errors=True)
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


def recover(private):
    result = read_receipt(private)
    if result is not None:
        return result
    try:
        (private / ATTEMPT_STARTED).touch(exist_ok=False)
    except FileExistsError:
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
    """Launch once; on a repeat call wait for the existing unit and recover its receipt. The worker retires the directory."""
    private = attempt_path(state_dir.resolve(), job_id)
    private.parent.mkdir(mode=0o700, exist_ok=True)
    unit = unit_name(job_id)
    if publish_attempt(private, context):
        transient(root, unit, (sys.executable, __file__, str(private), str(settings)),
                  f"User={ENGINEER_USER}", "UMask=0077", f"RuntimeMaxSec={RUNTIME_SECONDS}",
                  "TimeoutStopSec=5", "StandardOutput=null")
    wait_for_unit(unit, run, sleep)
    return recover(private)


def main(directory, settings):
    try:
        try:
            (directory / ATTEMPT_STARTED).touch(exist_ok=False)
        except FileExistsError:
            return  # The parent recovered this attempt before launch; don't replace its receipt or run inference.
        result = attempt(directory, settings)
    except Exception as error:
        # Exception messages may contain model output or credentials; only log the type.
        print(f"Engineer model attempt could not be verified ({type(error).__name__}).", file=sys.stderr)
        result = ModelResult(ModelStatus.UNVERIFIED)
    write_receipt(directory, result)


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:3]))
