"""One isolated OpenCode attempt for the Chief Engineer. This module does not run a worker."""

from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from engineer_model import APP, ENGINEER_USER


CLI = APP / "bin/opencode"
KEY_ENV = "CLIPROXYAPI_API_KEY"
OUTPUT_LIMIT = 512 * 1024


@dataclass(frozen=True)
class ModelResult:
    message: str
    verified: bool = False
    retryable: bool = False
    answer: str | None = None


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
            expected = {"providerID": provider, "id": model_id, **({"variant": effort} if effort else {})}
            if not code and info["id"] == session and info["model"] == expected:
                answer = " ".join(event["part"]["text"] for event in events if event["type"] == "text")
                return ModelResult("model session verified", verified=True, answer=sanitise(answer, key))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return ModelResult("model result unverified")


def unit_name(job_id):
    return f"subspace-fleet-engineer-attempt-{job_id}.service"


def model_run(state_dir, template, credential, context, job_id, root):
    """Run one attempt. `root` runs systemd-run non-interactively; the unit itself runs as the Engineer."""
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    if not template or not template.is_file() or not credentials or not credential:
        return ModelResult("model unavailable", retryable=True)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", credential) or type(job_id) is not int or job_id <= 0:
        raise ValueError("Invalid model attempt identifier")
    source = Path(credentials) / credential
    if not source.is_file():
        return ModelResult("model unavailable", retryable=True)
    state = state_dir.resolve()
    if (any((parent / name).exists() for parent in (state, *state.parents)
            for name in (".git", ".opencode", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md"))
            or Path("/etc/opencode").is_dir() and any(Path("/etc/opencode").iterdir())):
        return ModelResult("model unavailable: conflicting harness configuration")
    with tempfile.TemporaryDirectory(prefix="model-", dir=state, ignore_cleanup_errors=True) as name:
        private = Path(name)
        (private / "diagnostics.json").write_text(json.dumps(context))
        result = root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit_name(job_id),
                      f"--property=User={ENGINEER_USER}", "--property=UMask=0077", "--property=RuntimeMaxSec=300",
                      "--property=TimeoutStopSec=5", "--property=KillMode=control-group",
                      "--property=StandardOutput=null", "--property=StandardError=null",
                      f"--property=LoadCredential={credential}:{source}", sys.executable, __file__, name,
                      str(template), credential, timeout=None)
        receipt_path = private / "result.json"
        if result.returncode or receipt_path.is_symlink() or not receipt_path.is_file():
            return ModelResult("model attempt stopped without a receipt")
        try:
            with receipt_path.open("rb") as receipt:
                response = ModelResult(**json.loads(receipt.read(4096)))
            if (isinstance(response.message, str) and type(response.verified) is bool and type(response.retryable) is bool
                    and (response.answer is None or response.verified and isinstance(response.answer, str))):
                return response
        except (OSError, TypeError, ValueError):
            pass
        return ModelResult("model result unverified")


if __name__ == "__main__":
    directory, template = map(Path, sys.argv[1:3])
    result = attempt(directory, template, sys.argv[3])
    with (directory / "result.json").open("x") as receipt:
        json.dump(asdict(result), receipt)
