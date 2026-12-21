"""The Engineer's command execution and systemd boundary."""

import os
import re
import selectors
import subprocess
import time
from typing import Callable, Literal, NamedTuple
from uuid import uuid4

from engineer_model import ENGINEER_PATH

SYSTEMCTL = "/usr/bin/systemctl"
ACTIVE_UNIT_STATES = {"active", "activating", "deactivating", "reloading", "refreshing", "maintenance"}
STOPPED_UNIT_STATES = {"inactive", "failed"}
BOUNDED_UNIT = ("KillMode=control-group", "TimeoutStopSec=5s", "SendSIGKILL=yes", "MemorySwapMax=0",
                "TasksMax=256", "NoNewPrivileges=yes")
UNIT_PROPERTIES = frozenset({
    "User", "Group", "DynamicUser", "MemoryMax", "CapabilityBoundingSet", "ProtectSystem", "ProtectHome",
    "PrivateTmp", "PrivateDevices", "ProtectProc", "ProtectKernelTunables", "ProtectKernelModules",
    "ProtectControlGroups", "RestrictNamespaces", "RestrictSUIDSGID", "UMask", "ReadOnlyPaths",
    "TemporaryFileSystem", "RestrictAddressFamilies", "InaccessiblePaths", "ReadWritePaths", "WorkingDirectory",
    "PrivateNetwork", "IPAddressDeny",
})
# The baseline every transient unit gets (BOUNDED_UNIT and its RuntimeMaxSec), which no caller may set.
MANAGED_LIMITS = frozenset(prop.partition("=")[0] for prop in BOUNDED_UNIT) | {"RuntimeMaxSec"}
if UNIT_PROPERTIES & MANAGED_LIMITS:
    raise RuntimeError("An allowlisted unit property would override the transient unit baseline.")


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


ATTEMPT_UNIT = re.compile(r"(?:subspace-fleet-engineer-(?P<repair>attempt)-[1-9][0-9]{0,18}|"
                          r"subspace-engineer-(?P<integration>integration)-[1-9][0-9]{0,18}-[a-f0-9]{24})\.service")


def attempt_diagnostic(unit, run):
    """Report the lane and known unit state only; no command line, settings, journal or unit output."""
    if not (match := ATTEMPT_UNIT.fullmatch(unit)):
        raise ValueError("Invalid Engineer attempt unit")
    state = unit_state(unit, run)
    return {"lane": "repair" if match["repair"] else "integration",
            "state": state if state in ACTIVE_UNIT_STATES | STOPPED_UNIT_STATES else "unknown"}


def retire_attempt(unit, root, run):
    """Stop a known Engineer attempt from either lane and confirm it is stopped."""
    if attempt_diagnostic(unit, run)["state"] not in STOPPED_UNIT_STATES:
        root(SYSTEMCTL, "stop", "--", unit)
        if attempt_diagnostic(unit, run)["state"] not in STOPPED_UNIT_STATES:
            raise OSError("Could not confirm Engineer attempt retired")


def literal_argv(argv):
    # systemd expands dollar variables even without a shell; double dollars to pass the arguments unchanged.
    return tuple(str(arg).replace("$", "$$") for arg in argv)


def transient(root, unit, argv, *properties, stderr):
    return root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
                "--property=LogNamespace=subspace-fleet", f"--property=StandardError={stderr}",
                *(f"--property={prop}" for prop in properties), "--", *literal_argv(argv), timeout=None)


LaunchStatus = Literal["launchFailed", "timedOut", "exited"]


class Outcome(NamedTuple):
    status: LaunchStatus
    exit_code: int | None
    duration: float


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
    names = [prop.partition("=")[0] if "=" in prop else None for prop in properties]
    if any(name in MANAGED_LIMITS for name in names):
        raise ValueError("The transient unit property overrides the baseline limits.")
    if any(name not in UNIT_PROPERTIES for name in names):
        raise ValueError("The transient unit property is not allowlisted.")
    unit = f"{prefix}-{uuid4().hex}.service"
    settings = (*BOUNDED_UNIT, *properties, f"RuntimeMaxSec={timeout}s")
    # ExecStart's $$ escape keeps argv literal, including on Debian 12's systemd 252.
    launch = ("/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect", f"--unit={unit}",
              *(f"--property={prop}" for prop in settings), "--", *literal_argv(argv))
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
        code = _wait(child, launch, deadline, client_timeout, capture)
    except subprocess.TimeoutExpired:
        run(SYSTEMCTL, "stop", "--", unit, timeout=10)
        return Outcome("timedOut", None, time.monotonic() - start)
    return Outcome("exited", code, time.monotonic() - start)


def _wait(child, launch, deadline, timeout, capture):
    """The unit's exit status once its client ends, killing the client if the deadline passes first."""
    with child:
        try:
            if capture is not None:
                _read_output(child, launch, deadline, timeout, capture)
            return child.wait(timeout=max(0, deadline - time.monotonic()))
        except BaseException:
            child.kill()
            raise
