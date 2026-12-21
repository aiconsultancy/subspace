"""The Engineer's command execution and systemd boundary."""

import os
import re
import selectors
import subprocess
import sys
import time
from typing import Callable, Literal, NamedTuple
from uuid import uuid4

from engineer_model import COMMAND_TIMEOUT, ENGINEER_PATH, UPDATE, UPDATE_SCRATCH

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
    "PrivateNetwork", "IPAddressDeny", "RequiresMountsFor", "PartOf", "BindPaths", "SupplementaryGroups",
})
# The baseline every transient unit gets (BOUNDED_UNIT and its RuntimeMaxSec), which no caller may set.
MANAGED_LIMITS = frozenset(prop.partition("=")[0] for prop in BOUNDED_UNIT) | {"RuntimeMaxSec"}
if UNIT_PROPERTIES & MANAGED_LIMITS:
    raise RuntimeError("An allowlisted unit property would override the transient unit baseline.")
ATTEMPT_PREFIX = "subspace-fleet-engineer"
UPDATE_WRITER = "subspace-engineer-update-writer"
INVOCATION = re.compile(r"[0-9a-f]{32}")


def writer_prefix(invocation):
    if not INVOCATION.fullmatch(invocation or ""):
        raise ValueError("An update writer needs a valid systemd invocation ID")
    return f"{UPDATE_WRITER}-{invocation}"


def writer_slice(invocation):
    writer_prefix(invocation)  # Apply the same strict invocation identifier validation.
    return f"subspace_engineer_update_writers_{invocation}.slice"


def update_writers(invocation, run=None):
    """Names of active and queued transient writers belonging to an exact invocation."""
    run = run or command
    prefix = writer_prefix(invocation)
    pattern = f"{prefix}-*.service"
    slice_unit = writer_slice(invocation)
    exact = re.compile(re.escape(prefix) + r"-[0-9a-f]{32}\.service")

    units = set()
    for verb, column, options in (("list-units", 0, ("--state=active,activating,deactivating,reloading,refreshing,maintenance",)),
                                  ("list-jobs", 1, ())):
        result = run(SYSTEMCTL, verb, *options, "--no-legend", "--plain", "--no-pager", "--", pattern, slice_unit,
                     capture=True, timeout=3)
        if result.returncode:
            raise OSError("Could not list the update invocation's writers")
        for line in result.stdout.splitlines():
            fields = line.split()
            if len(fields) > column and (fields[column] == slice_unit or exact.fullmatch(fields[column])):
                units.add(fields[column])
    return sorted(units)


def stop_update_writers(invocation, run=None):
    """Stop active and queued writers of this invocation, including after the supervisor is killed."""
    run = run or command
    if units := update_writers(invocation, run):
        run(SYSTEMCTL, "stop", "--job-mode=replace", "--", *units, timeout=12)
        if units := update_writers(invocation, run):
            run(SYSTEMCTL, "kill", "--signal=SIGKILL", "--", *units, timeout=4)
            run(SYSTEMCTL, "stop", "--job-mode=replace", "--", *units, timeout=6)
            if update_writers(invocation, run):
                raise OSError("Could not confirm all update writers stopped")


def pair_lifetime(path):
    """Keep the registered scratch mount while its writer lives; stop writers with the supervisor."""
    if path.is_relative_to(UPDATE_SCRATCH):
        return (f"RequiresMountsFor={UPDATE_SCRATCH}", f"PartOf={UPDATE}")
    return ()


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, COMMAND_TIMEOUT, "")


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


def show(unit, properties, run):
    return run(SYSTEMCTL, "show", "--property=" + properties, "--", unit, capture=True)


def unit_activity(unit, run):
    """Redacted state for a trusted unit name: a queued job is live even when the unit is inactive."""
    shown = show(unit, "ActiveState,LoadState,Job", run)
    fields = flags(shown.stdout) if shown.returncode == 0 else {}
    job = fields.get("Job")
    if job is None:
        return "unknown"
    if job not in {"", "0"}:
        return "queued"
    state = "inactive" if fields.get("LoadState") == "not-found" else fields.get("ActiveState")
    return state if state in ACTIVE_UNIT_STATES | STOPPED_UNIT_STATES else "unknown"


class UnitWaitTimeout(OSError):
    """The unit did not stop within the supervisor's wait window."""


def wait_for_unit(unit, run, sleep, *, timeout=None, clock=time.monotonic):
    deadline = None if timeout is None else clock() + timeout
    while (state := unit_activity(unit, run)) in ACTIVE_UNIT_STATES | {"queued"}:
        if deadline is not None and clock() >= deadline:
            raise UnitWaitTimeout("Timed out waiting for unit to stop")
        sleep(1)
    if state not in STOPPED_UNIT_STATES:
        raise OSError("Could not confirm unit stopped")


def stop_unit(unit, root, run):
    """Replace queued starts with a stop, then confirm the unit has no job and is stopped."""
    if unit_activity(unit, run) not in STOPPED_UNIT_STATES:
        root(SYSTEMCTL, "stop", "--job-mode=replace", "--", unit)
        if unit_activity(unit, run) not in STOPPED_UNIT_STATES:
            raise OSError("Could not confirm unit stopped")


def literal_argv(argv):
    # systemd expands dollar variables even without a shell; double dollars to pass the arguments unchanged.
    return tuple(str(arg).replace("$", "$$") for arg in argv)


def transient(root, unit, argv, *properties, stderr, timeout=None):
    # Integration repair attempts retain their journalled names. The dedicated slice lets ExecStopPost find them
    # without sweeping by stable name or stopping a different update invocation's repair.
    if os.environ.get("SUBSPACE_ENGINEER_UPDATE") == "1":
        properties = (*properties, f"Slice={writer_slice(os.environ.get('INVOCATION_ID'))}")
    return root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
                "--property=LogNamespace=subspace-fleet", f"--property=StandardError={stderr}",
                *(f"--property={prop}" for prop in properties), "--", *literal_argv(argv), timeout=timeout)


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
    if f"PartOf={UPDATE}" in properties and (invocation := os.environ.get("INVOCATION_ID")):
        prefix = writer_prefix(invocation)
        properties = (*properties, f"Slice={writer_slice(invocation)}")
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
    except BaseException:
        run(SYSTEMCTL, "stop", "--", unit, timeout=10)
        raise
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


if __name__ == "__main__":
    if sys.argv[1:] != ["stop-update-writers"]:
        sys.exit(2)
    try:
        stop_update_writers(os.environ.get("INVOCATION_ID"))
    except (OSError, ValueError) as error:
        sys.exit(str(error))
