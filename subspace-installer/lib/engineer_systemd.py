"""The Engineer's command execution and systemd boundary."""

from dataclasses import dataclass
import os
import selectors
import subprocess
import time
from typing import Callable, Literal, NamedTuple
from uuid import uuid4

from engineer_model import ENGINEER_PATH

SYSTEMCTL = "/usr/bin/systemctl"
ACTIVE_UNIT_STATES = {"active", "activating", "deactivating", "reloading", "refreshing", "maintenance"}
STOPPED_UNIT_STATES = {"inactive", "failed"}
BOUNDED_UNIT = ("KillMode=control-group", "TimeoutStopSec=5s", "MemorySwapMax=0", "TasksMax=256", "NoNewPrivileges=yes")
MANAGED_LIMITS = frozenset(prop.partition("=")[0] for prop in BOUNDED_UNIT) | {"RuntimeMaxSec"}


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


def show(unit, properties, run):
    return run(SYSTEMCTL, "show", "--property=" + properties, "--", unit, capture=True)


def unit_state(unit, run):
    shown = show(unit, "ActiveState,LoadState", run)
    fields = flags(shown.stdout) if shown.returncode == 0 else {}
    # --collect can remove a finished unit before a restarted worker queries it.
    return "inactive" if fields.get("LoadState") == "not-found" else fields.get("ActiveState")


def transient(root, unit, argv, *properties):
    stderr = () if any(prop.startswith("StandardError=") for prop in properties) else ("--property=StandardError=journal",)
    return root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
                "--property=LogNamespace=subspace-fleet", *stderr,
                *(f"--property={prop}" for prop in properties), *argv, timeout=None)


class Outcome(NamedTuple):
    status: Literal["launchFailed", "timedOut", "exited", "notRun"]
    exit_code: int | None
    duration: float


@dataclass(frozen=True)
class Receipt:
    name: str
    outcome: Outcome
    tail: str | None = None
    sha256: str | None = None
    reason: str | None = None

    def wire(self) -> dict:
        detail = {key: value for key, value in (("tail", self.tail), ("sha256", self.sha256), ("reason", self.reason))
                  if value is not None}
        return {"name": self.name, "outcome": self.outcome.status, "exitCode": self.outcome.exit_code,
                "durationSeconds": round(self.outcome.duration, 3), **detail}


def _read_output(child, argv, deadline, timeout, capture):
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                raise subprocess.TimeoutExpired(argv, timeout)
            chunk = os.read(child.stdout.fileno(), 8192)
            if not chunk:
                return
            capture(chunk)


def run_transient(prefix, properties, argv, timeout, *, spawn=subprocess.Popen, run=command,
                  capture: Callable[[bytes], None] | None = None) -> Outcome:
    """Run one bounded pipe-mode unit as a trusted supervisor. Deliver combined
    output as chunks to the caller, or discard it without opening a pipe.
    """
    properties = tuple(properties)
    if any(prop.partition("=")[0] in MANAGED_LIMITS for prop in properties):
        raise ValueError("The transient unit baseline limits cannot be overridden.")
    unit = f"{prefix}-{uuid4().hex}.service"
    settings = (*BOUNDED_UNIT, *properties, f"RuntimeMaxSec={timeout}s")
    # ExecStart's $$ escape keeps argv literal, including on Debian 12's systemd 252.
    literal_argv = tuple(str(arg).replace("$", "$$") for arg in argv)
    launch = ("/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect", f"--unit={unit}",
              *(f"--property={prop}" for prop in settings), "--", *literal_argv)
    # RuntimeMaxSec stops the unit; this separate deadline bounds its client.
    client_timeout = timeout + 15
    start = time.monotonic()
    deadline = start + client_timeout
    stdout, stderr = (subprocess.DEVNULL, subprocess.DEVNULL) if capture is None else (subprocess.PIPE, subprocess.STDOUT)
    try:
        child = spawn(launch, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                      env={"PATH": ENGINEER_PATH, "LANG": "C.UTF-8"})
    except OSError:
        return Outcome("launchFailed", None, time.monotonic() - start)

    try:
        with child:
            try:
                if capture is not None:
                    _read_output(child, launch, deadline, client_timeout, capture)
                code = child.wait(timeout=max(0, deadline - time.monotonic()))
            except BaseException:
                child.kill()
                raise
    except subprocess.TimeoutExpired:
        run(SYSTEMCTL, "stop", "--", unit, timeout=10)
        return Outcome("timedOut", None, time.monotonic() - start)
    return Outcome("exited", code, time.monotonic() - start)
