"""The Engineer's command execution and systemd boundary."""

from enum import Enum
import os
import re
import selectors
import subprocess
import sys
import time
from typing import Callable, Literal, NamedTuple
from uuid import uuid4

from engineer_model import COMMAND_TIMEOUT, ENGINEER_PATH, UPDATE, UPDATE_SCRATCH
from systemd_show import absent, main_exit, queued_job, single_block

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
    "PrivateNetwork", "IPAddressDeny", "IPAddressAllow", "RequiresMountsFor", "PartOf", "BindPaths", "BindReadOnlyPaths", "SupplementaryGroups",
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


def show(unit, properties, run):
    return run(SYSTEMCTL, "show", "--property=" + properties, "--", unit, capture=True)


def shown_unit(unit, properties, run):
    """unit's properties, or None when the query failed or its reply is incomplete (no Job) or names another unit.
    An explicit not-found reply counts, though systemctl may exit 4 with it: only a complete block for a unit
    systemd has no record of (systemd_show.absent)."""
    shown = show(unit, properties, run)
    if shown.returncode not in {0, 4}:
        return None
    fields = single_block(shown.stdout or "", unit)
    if "Job" not in fields or (shown.returncode == 4 and not absent(fields)):
        return None
    return fields


def unit_activity(unit, run):
    """Redacted state for a trusted unit name: a queued job is live even when the unit is inactive."""
    return activity(unit_fields(unit, run))


def unit_fields(unit, run, extra=""):
    shown = show(unit, "Id,ActiveState,LoadState,Job" + extra, run)
    fields = single_block(shown.stdout or "", unit)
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


def systemd_run(unit, properties, argv, *options):
    """The one systemd-run command line both launchers use: a named unit, its properties, and argv kept literal."""
    return ("/usr/bin/systemd-run", "--quiet", *options, f"--unit={unit}",
            *(f"--property={prop}" for prop in properties), "--", *literal_argv(argv))


def transient(root, unit, argv, *properties, stderr, timeout=None, retain_result=False):
    # Integration repair attempts retain their journalled names. The dedicated slice lets ExecStopPost find them
    # without sweeping by stable name or stopping a different update invocation's repair.
    if os.environ.get("SUBSPACE_ENGINEER_UPDATE") == "1":
        properties = (*properties, f"Slice={writer_slice(os.environ.get('INVOCATION_ID'))}")
    flags = () if retain_result else ("--wait", "--collect")
    settings = ("LogNamespace=subspace-fleet", f"StandardError={stderr}", *properties)
    return root(*systemd_run(unit, settings, argv, *flags), timeout=timeout)


LaunchStatus = Literal["launchFailed", "timedOut", "exited", "failed"]
# How long a unit's client may outlive the unit's own RuntimeMaxSec: its start-up and the output still in the pipe.
CLIENT_GRACE = 15
# How long a stop or reset of one unit may take.
UNIT_CONTROL_TIMEOUT = 10


class Outcome(NamedTuple):
    """How a unit's run ended: exited with exit_code; failed, with no exit code of its own (a worker killed for
    memory, or a stop command that failed after the command exited 0: result says which); timedOut; or
    launchFailed, its command never known to have run."""
    status: LaunchStatus
    exit_code: int | None
    duration: float
    result: str | None = None  # the unit's own Result, when systemd still had it
    client: str | None = None  # for launchFailed only: what the launching client (sudo, systemd-run) said (_Client.text)


# Every unit's main process is a shell that runs the command, never exec'd, and exits with its status: a command killed
# by a signal exits 128 + the signal, and the traps end the shell itself the same way. systemd records a main process
# killed by SIGTERM, SIGINT, SIGHUP or SIGPIPE as Result=success, and a successful unit is collected as soon as its
# client lets go, so such a death could read as exit 0; as a failed unit (Result=exit-code) it is kept until its
# verdict is read. Handled, not ignored, the signals reach the command as usual. (systemd starts a service with
# SIGPIPE ignored, so that trap is moot there: nothing can kill the shell with it.)
GUARDED = 'trap "exit 129" HUP; trap "exit 130" INT; trap "exit 141" PIPE; trap "exit 143" TERM; '
# The unit's stderr joins its stdout first (exec 2>&1): with --pipe a unit inherits its client's own stderr, where sudo
# and systemd-run write their diagnostics, so after this only they can write there (client_text), and the command's
# stderr stays in its output, in order.
# Every unit's first output line, written once the traps are in place and before its command starts ($0): without
# it, the command never ran under the guard, whatever the exit status (systemd's own setup failures exit 200-243,
# which a command may also exit with), and a signal before the traps cannot pass as a clean exit. A run whose output
# the caller does not want still writes it, and the rest is read and dropped.
REACHED = GUARDED + 'exec 2>&1 && printf "%s\\n" "$0" && "$@"; exit $?'
# The unit's Results that mean its command ran to an end of its own: anything else, it never properly ran.
ENDED = {"success", "exit-code", "signal", "core-dump", "oom-kill"}
# How the main process ended (ExecMainCode, the kernel's CLD_* numbers): 1 exited; 2 killed or 3 dumped by a signal
# (BY_SIGNAL). Anything else, 0 included, means no main process was reaped: a start cancelled or failed before it ran.
REAPED = {"1", "2", "3"}
BY_SIGNAL = {"2", "3"}
VERDICT = "Id,LoadState,ActiveState,Job,Result,ExecMainCode,ExecMainStatus"


class Verdict(NamedTuple):
    """A unit's own account of its run (unit_verdict). gone: systemd confirms it no longer has the unit, which, with
    no --collect, only a successful one is: the other fields are then empty."""
    active: str  # ActiveState: the other fields are final only once it is inactive or failed with no job
    job: str  # Job: a start still queued leaves a never-run unit inactive, with the default Result=success
    result: str  # Result
    code: str  # ExecMainCode (REAPED, BY_SIGNAL)
    status: int | None  # ExecMainStatus: the exit status, or the signal for BY_SIGNAL
    gone: bool = False

    @property
    def ended(self):
        return self.gone or (self.active in STOPPED_UNIT_STATES and self.job in {"", "0"})


def needs_stop(verdict):
    """Whether a unit with this verdict (None: not known) must be stopped before its run can be judged."""
    return verdict is None or not verdict.ended


class _Reached:
    """Passes output on to capture (None: drops it) once the unit's first line has proved its command started
    (REACHED). seen is None until that is known, then whether it did; finish() settles it when the output ends."""

    def __init__(self, marker, capture):
        self.line, self.capture, self.head, self.seen = f"{marker}\n".encode(), capture, b"", None

    def __call__(self, chunk):
        if self.seen is None:
            self.head += chunk
            if len(self.head) < len(self.line) and self.line.startswith(self.head):
                return
            self.seen = self.head.startswith(self.line)
            chunk = self.head[len(self.line):] if self.seen else self.head
            self.head = b""
        if chunk and self.capture is not None:
            self.capture(chunk)

    def finish(self):
        """Pass on what came before the stream ended too short to hold the line: unit output without a start line."""
        if self.seen is None:
            self.seen = False
            if self.head and self.capture is not None:
                self.capture(self.head)


def unit_verdict(unit, run):
    """The unit's Verdict, gone when systemd confirms it no longer has the unit, or None when that is not known (the
    query failed or its reply was incomplete)."""
    fields = shown_unit(unit, VERDICT, run)
    if fields is None:
        return None
    if absent(fields):
        return Verdict("inactive", "", "", "", None, gone=True)
    if fields.get("LoadState") != "loaded" or not all(fields.get(name) for name in ("ActiveState", "Result")):
        return None
    try:
        status = int(fields.get("ExecMainStatus", ""))
    except ValueError:
        status = None
    return Verdict(fields["ActiveState"], fields["Job"], fields["Result"], fields.get("ExecMainCode", ""), status)


def _outcome(verdict, client_code, started, duration):
    """The Outcome from what systemd said of the unit once its client ended or passed its deadline (unit_verdict),
    with the client's exit status (None past its deadline) and whether the command started under the guard
    (REACHED). One decision, run_transient's only one."""
    if needs_stop(verdict):
        # Still running, its start still queued, or not known: run_transient stopped it. It has no Result yet.
        return Outcome("timedOut" if client_code is None else "launchFailed", None, duration)
    if verdict.gone:
        # Collected, which only a successful unit is (no --collect), and its client says so.
        if client_code == 0 and started:
            return Outcome("exited", 0, duration)
        return Outcome("launchFailed", None, duration)
    result = verdict.result
    if result == "timeout":
        return Outcome("timedOut", None, duration, result)
    if not started or result not in ENDED or verdict.code not in REAPED:
        # No main process ran to an end under the guard: a start cancelled or failed before it ran keeps the
        # default Result=success with ExecMainCode=0.
        return Outcome("launchFailed", None, duration, result)
    if verdict.code in BY_SIGNAL:
        # Only a signal GUARDED could not handle (SIGKILL, or a core dump) ends the shell itself.
        return Outcome("exited", None if verdict.status is None else 128 + verdict.status, duration, result)
    if result == "oom-kill":
        return Outcome("failed", None, duration, result)  # a worker was killed; the main process's status is not it
    if result == "success":
        if verdict.status != 0 or client_code not in (None, 0):
            return Outcome("launchFailed", None, duration, result)
        return Outcome("exited", 0, duration, result)
    # Any other Result failed the unit, whatever the main process's own status: a stop command (ExecStopPost=) that
    # failed after a command that exited 0 leaves ExecMainStatus=0. A failure is never exit 0.
    if verdict.status:
        return Outcome("exited", verdict.status, duration, result)
    return Outcome("failed", None, duration, result)


def _read_output(child, deadline, capture, diagnostics=None):
    """Deliver child's output to capture until it ends (True) or the deadline passes (False), and what it writes to
    its own stderr meanwhile to diagnostics. The output's end alone ends the read: stderr is then drained of what is
    already there, never waited on, as something else may still hold it open."""
    stderr = getattr(child, "stderr", None)
    streams = [child.stdout, *([stderr] if diagnostics is not None and stderr is not None else [])]
    with selectors.DefaultSelector() as selector:
        for stream in streams:
            selector.register(stream, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            ready = selector.select(remaining) if remaining > 0 else []
            if not ready:
                return False
            for key, _ in ready:
                chunk = os.read(key.fileobj.fileno(), 8192)
                if key.fileobj is not child.stdout:
                    if chunk:
                        diagnostics(chunk)
                    else:
                        selector.unregister(key.fileobj)
                elif chunk:
                    capture(chunk)
                else:
                    if len(streams) > 1:
                        _drain(stderr, diagnostics)
                    return True


def _drain(stream, diagnostics, reads=64):
    """What stream already holds, without waiting for more: at most reads chunks."""
    with selectors.DefaultSelector() as selector:
        selector.register(stream, selectors.EVENT_READ)
        for _ in range(reads):
            if not selector.select(0):
                return
            chunk = os.read(stream.fileno(), 8192)
            if not chunk:
                return
            diagnostics(chunk)


# How much of the client's own diagnostics a launchFailed outcome keeps: their start, where sudo and systemd-run say why.
CLIENT_BYTES = 4096


class _Client:
    """The launching client's own stderr, its first CLIENT_BYTES kept and the rest read and dropped."""

    def __init__(self):
        self.data = b""

    def __call__(self, chunk):
        if len(self.data) < CLIENT_BYTES:
            self.data += chunk[:CLIENT_BYTES - len(self.data)]

    def text(self):
        """The kept bytes as text safe to print: invalid UTF-8 replaced, control characters but newlines spaced."""
        text = self.data.decode("utf-8", "replace")
        text = "".join(char if char == "\n" or char.isprintable() else " " for char in text).strip()
        return text or None


def _wait(child, deadline, capture, diagnostics=None):
    """The client's exit status once it ends, or None if the deadline passes first. The client keeps running, and
    keeps its hold on the unit, until the caller has read the unit's verdict."""
    if not _read_output(child, deadline, capture, diagnostics):
        return None
    try:
        return child.wait(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        return None


class AppArmorProfile(Enum):
    PAIR = "subspace-engineer-pair"


def run_transient(prefix, properties, argv, timeout, *, spawn=subprocess.Popen, run=command,
                  profile: AppArmorProfile | None = None,
                  capture: Callable[[bytes], None] | None = None) -> Outcome:
    """Run one bounded pipe-mode unit as a trusted supervisor. Deliver its output
    (stdout, with the unit's stderr joined to it) as chunks to capture, or read and
    drop it when capture is None: either way its first line proves the command
    started (REACHED). The client's own stderr (sudo's and systemd-run's
    diagnostics) is kept apart, bounded, and returned only with a launchFailed
    outcome, as its client text.

    The outcome is the unit's own verdict (unit_verdict), read before its client is let go (_outcome). A unit not
    known to have ended (still running, its start queued, or its verdict unreadable) when its client has ended or
    passed its deadline is stopped, its queued start replaced, and confirmed stopped (stop_unit): launchFailed or
    timedOut, with no Result, as it has none yet. A stop that cannot be confirmed raises OSError.
    """
    properties = tuple(properties)
    names = [prop.partition("=")[0] if "=" in prop else None for prop in properties]
    if any(name in MANAGED_LIMITS for name in names):
        raise ValueError("The transient unit property overrides the baseline limits.")
    if any(name not in UNIT_PROPERTIES for name in names):
        raise ValueError("The transient unit property is not allowlisted.")
    if profile is not None:
        if not isinstance(profile, AppArmorProfile):
            raise ValueError("Unknown transient unit profile.")
        properties += (f"AppArmorProfile={profile.value}",)
    if f"PartOf={UPDATE}" in properties and (invocation := os.environ.get("INVOCATION_ID")):
        prefix = writer_prefix(invocation)
        properties = (*properties, f"Slice={writer_slice(invocation)}")
    unit = f"{prefix}-{uuid4().hex}.service"
    settings = (*BOUNDED_UNIT, *properties, f"RuntimeMaxSec={timeout}s")
    marker = uuid4().hex
    argv, reached, client = ("/bin/sh", "-c", REACHED, marker, *argv), _Reached(marker, capture), _Client()
    # ExecStart's $$ escape keeps argv literal, including on Debian 12's systemd 252. No --collect: a failed unit
    # stays loaded until its verdict is read (unit_verdict), then reset; a successful one is collected as usual.
    launch = systemd_run(unit, settings, argv, "--pipe", "--wait")
    # RuntimeMaxSec stops the unit; this separate deadline bounds its client.
    start = time.monotonic()
    deadline = start + timeout + CLIENT_GRACE
    try:
        child = spawn(launch, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                      env={"PATH": ENGINEER_PATH, "LANG": "C.UTF-8"})
    except OSError:
        return Outcome("launchFailed", None, time.monotonic() - start)
    with child:
        try:
            code = _wait(child, deadline, reached, client)
            verdict = unit_verdict(unit, run)
            if code is None:
                # Quiesce the submitting client before replacing any late
                # start job. A first not-found reply is not a stop barrier.
                if child.poll() is None:
                    child.kill()
                    child.wait()
                if verdict is not None and verdict.gone:
                    run(SYSTEMCTL, "stop", "--job-mode=replace", "--", unit, timeout=UNIT_CONTROL_TIMEOUT)
                    stop_unit(unit, run, run)
                elif needs_stop(verdict):
                    stop_unit(unit, run, run)
            elif needs_stop(verdict):
                stop_unit(unit, run, run)
        except BaseException:
            if child.poll() is None:
                child.kill()
                child.wait()
            run(SYSTEMCTL, "stop", "--job-mode=replace", "--", unit, timeout=UNIT_CONTROL_TIMEOUT)
            raise
        finally:
            _collect(unit, run)
            reached.finish()
    outcome = _outcome(verdict, code, reached.seen, time.monotonic() - start)
    # Only a launchFailed run (one that never started, or whose verdict could not be confirmed) carries what its client
    # said; a run that started and ended is its unit's, whatever was warned.
    return outcome._replace(client=client.text()) if outcome.status == "launchFailed" else outcome


def _collect(unit, run):
    """Clear a failed unit's record once its verdict is read; a collected or successful one has none."""
    run(SYSTEMCTL, "reset-failed", "--", unit, timeout=UNIT_CONTROL_TIMEOUT)


if __name__ == "__main__":
    if sys.argv[1:] != ["verify-update-writers-stopped"]:
        sys.exit(2)
    try:
        if update_writers(os.environ.get("INVOCATION_ID")):
            raise OSError("Could not confirm all update writers stopped")
    except (OSError, ValueError) as error:
        sys.exit(str(error))
