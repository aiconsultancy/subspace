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
from systemd_show import absent, main_exit, queued_job, show_blocks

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
    "PrivateNetwork", "IPAddressDeny", "RequiresMountsFor", "PartOf", "BindPaths", "BindReadOnlyPaths", "SupplementaryGroups",
})
# The baseline every transient unit gets (BOUNDED_UNIT and its RuntimeMaxSec), which no caller may set.
MANAGED_LIMITS = frozenset(prop.partition("=")[0] for prop in BOUNDED_UNIT) | {"RuntimeMaxSec"}
if UNIT_PROPERTIES & MANAGED_LIMITS:
    raise RuntimeError("An allowlisted unit property would override the transient unit baseline.")
ATTEMPT_PREFIX = "subspace-fleet-engineer"
UPDATE_WRITER = "subspace-engineer-update-writer"
UPDATE_SLICE = "subspace_engineer_update_writers"
INVOCATION = re.compile(r"[0-9a-f]{32}")


def writer_prefix(invocation):
    if not INVOCATION.fullmatch(invocation or ""):
        raise ValueError("An update writer needs a valid systemd invocation ID")
    return f"{UPDATE_WRITER}-{invocation}"


def writer_slice(invocation):
    writer_prefix(invocation)  # Apply the same strict invocation identifier validation.
    return f"{UPDATE_SLICE}_{invocation}.slice"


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
    return activity(unit_fields(unit, run))


def unit_fields(unit, run, extra=""):
    shown = show(unit, "Id,ActiveState,LoadState,Job" + extra, run)
    output = (shown.stdout or "").strip()
    if "\n\n" in output:  # Never combine or silently replace records, even for the same unit.
        return {}
    names = [line.partition("=")[0] for line in output.splitlines()]
    if len(set(names)) != len(names):
        return {}
    fields = show_blocks(output).get(unit, {})
    if not fields.get("LoadState") or not fields.get("ActiveState") or "Job" not in fields:
        return {}
    if absent(fields) and shown.returncode in {0, 1, 4}:
        return fields
    requested = set(filter(None, extra.split(",")))
    return fields if shown.returncode == 0 and requested <= fields.keys() else {}


def activity(fields):
    if "Job" not in fields:
        return "unknown"
    if queued_job(fields) is not None:
        return "queued"
    if fields["LoadState"] == "not-found" and not absent(fields):
        return "unknown"
    state = fields["ActiveState"]
    return state if state in ACTIVE_UNIT_STATES | STOPPED_UNIT_STATES else "unknown"


class UnitWaitTimeout(OSError):
    """The unit did not stop within the supervisor's wait window."""


class UnitResult(NamedTuple):
    state: Literal["succeeded", "failed", "gone"]
    exit_code: int | None = None  # The manager's status, only for a normal process exit.


def unit_result(unit, run, sleep, *, timeout, clock=time.monotonic):
    """Read a retained unit's terminal result, polling while active or queued within the caller's bound."""
    deadline = clock() + timeout
    while True:
        fields = unit_fields(unit, run, ",SubState,Result,ExecMainCode,ExecMainStatus")
        state = activity(fields)
        if state == "inactive":
            return UnitResult("gone")
        if state == "failed":
            return UnitResult("failed", main_exit(fields))
        if state == "active" and fields.get("SubState") == "exited":
            if fields.get("Result") == "success" and main_exit(fields) == 0:
                return UnitResult("succeeded", 0)
            raise OSError("Could not confirm retained unit completion")
        if state not in ACTIVE_UNIT_STATES | {"queued"}:
            raise OSError("Could not confirm retained unit state")
        if clock() >= deadline:
            raise UnitWaitTimeout("Timed out waiting for retained unit completion")
        sleep(1)


def release_unit(unit, root, run):
    """Stop a queued or running unit and clear failures, including a failure caused by the stop."""
    if stop_unit(unit, root, run) == "failed":
        root(SYSTEMCTL, "reset-failed", "--", unit)
        if unit_activity(unit, run) != "inactive":
            raise OSError("Could not release the completed unit")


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
    state = unit_activity(unit, run)
    if state not in STOPPED_UNIT_STATES:
        root(SYSTEMCTL, "stop", "--job-mode=replace", "--", unit)
        state = unit_activity(unit, run)
        if state not in STOPPED_UNIT_STATES:
            raise OSError("Could not confirm unit stopped")
    return state


def literal_argv(argv):
    # systemd expands dollar variables even without a shell; double dollars to pass the arguments unchanged.
    return tuple(str(arg).replace("$", "$$") for arg in argv)


def transient(root, unit, argv, *properties, stderr, timeout=None, retain_result=False):
    # Integration repair attempts retain their journalled names. The dedicated slice lets ExecStopPost find them
    # without sweeping by stable name or stopping a different update invocation's repair.
    if os.environ.get("SUBSPACE_ENGINEER_UPDATE") == "1":
        properties = (*properties, f"Slice={writer_slice(os.environ.get('INVOCATION_ID'))}")
    flags = () if retain_result else ("--wait", "--collect")
    return root("/usr/bin/systemd-run", "--quiet", *flags, "--unit=" + unit,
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
    if sys.argv[1:] != ["verify-update-writers-stopped"]:
        sys.exit(2)
    try:
        if update_writers(os.environ.get("INVOCATION_ID")):
            raise OSError("Could not confirm all update writers stopped")
    except (OSError, ValueError) as error:
        sys.exit(str(error))
