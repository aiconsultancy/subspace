"""Unwired plan-step attempts in a separate, unprivileged transient service."""

from dataclasses import dataclass, field, replace
from enum import Enum
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import time

from durable_file import open_regular, sync_directory, write_durable
from engineer_model import COMMAND_TIMEOUT, ENGINEER_PATH
from engineer_plans import StepState, VALUE_LIMIT, checked_name, encoded
from engineer_systemd import (ATTEMPT_PREFIX, UnitWaitTimeout, command, release_unit, transient, unit_activity, unit_fields,
                              unit_result)
from engineer_workspace_guard import MOUNT_REFUSED

RUNTIME_SECONDS = 1200
JOB_TIMEOUT_SECONDS = 60
WAIT_SECONDS = RUNTIME_SECONDS + JOB_TIMEOUT_SECONDS + 15
MEMORY_MAX = "1G"
TASKS_MAX = 64
WORKSPACE_BYTES = 256 << 20
WORKSPACE_INODES = 32768
ATTEMPT_RECORD_LIMIT = 2 * VALUE_LIMIT
MOUNT_GUARD = Path(__file__).with_name("engineer_workspace_guard.py").resolve()
WORKSPACES = Path("/var/lib")
STORAGE = WORKSPACES / "private"
LANE = f"{ATTEMPT_PREFIX}-integration-"
# An attempt's command may write the boot ID here, beside its receipt in the state directory, before its work starts:
# found on this boot with the unit gone, the attempt is charged as stopped rather than requeued. The scratch it works
# in is no evidence, as the planner's scratch mount stops whenever the planner does.
STARTED = "started"
STARTED_ENV = "SUBSPACE_ATTEMPT_STARTED"
RECEIPT = "attempt.json"
HANDOFF = "handoff.json"  # A model repair's own sealed result, beside its receipt: {"claim", "patch" or "refused"}.
REFUSALS = {"empty", "oversized", "unreadable"}
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
RETRY_LATER = 75  # EX_TEMPFAIL: the command could not start its work (a busy installer, an unreachable provider).


class IntegrationResult(str, Enum):
    PREPARATION_FAILED = "preparation_failed"
    COMPLETED = "completed"  # Process exit only; a trusted importer still has to collect and test its changes.
    FAILED = "failed"
    WORKSPACE_REFUSED = "workspace_refused"
    STOPPED = "stopped"  # Explicit stop, or a completed result whose workspace was lost.


class Launch(Enum):
    STARTED = "started"
    DEFERRED = "deferred"  # Not started: too little time left for it in this run. Requeued, uncharged.
    REFUSED = "refused"
    UNCONFIRMED = "unconfirmed"
    RECOVERED = "recovered"


@dataclass(frozen=True)
class Attempt:
    plan: int
    step: str
    # A directory the caller owns for its workspaces, instead of DynamicUser's /var/lib/private tmpfs.
    area: Path | None = field(default=None, compare=False)

    def __post_init__(self):
        if type(self.plan) is not int or not 1 <= self.plan < 2**63:
            raise ValueError("Invalid integration plan identifier")
        if not re.fullmatch(r"(?:integrate|deploy-repo):.+", checked_name(self.step)):
            raise ValueError("An integration attempt needs an integrate:* or deploy-repo:* plan step")

    @property
    def name(self):
        tag = hashlib.sha256(self.step.encode()).hexdigest()[:24]
        return f"{LANE}{self.plan}-{tag}"

    @property
    def unit(self):
        return self.name + ".service"

    @property
    def workspace(self):
        return (self.area or WORKSPACES) / self.name

    @property
    def storage(self):
        return self.workspace if self.area else STORAGE / self.name

    def private(self, state_dir):
        return state_dir / "integration-attempts" / self.name

    def record_path(self, state_dir):
        return self.private(state_dir) / RECEIPT

    def started_path(self, state_dir):
        return self.private(state_dir) / STARTED


def sealed_handoff(attempt, state_dir, claim):
    """The hand-off an area attempt's own command sealed for this claim before it exited, without the claim: a patch
    beside it, or a refusal. None if absent, partial, malformed or another claim's."""
    try:
        with open_regular(attempt.private(state_dir) / HANDOFF, "rb") as record:
            row = json.loads(record.read(1025))
        sealed = {key: value for key, value in row.items() if key != "claim"}
    except (OSError, ValueError, AttributeError):
        return None
    patch = sealed.get("patch")
    valid = sealed in ({"refused": refusal} for refusal in REFUSALS) or (
        list(sealed) == ["patch"] and isinstance(patch, str) and re.fullmatch(r"[0-9a-f]{64}\.patch", patch)
        and (attempt.private(state_dir) / patch).is_file())
    return sealed if valid and row.get("claim") == claim else None


def checked_root(root, message, *argv):
    if root(*map(str, argv)).returncode:
        raise OSError(message)  # Do not publish command output or workspace contents.


def mounted(attempt, root):
    if attempt.area:
        return attempt.workspace.is_dir()
    exists = root("/usr/bin/test", "-d", str(attempt.storage)).returncode
    if exists == 1:
        return False
    if exists:
        raise OSError("Could not check integration storage")
    status = root("/usr/bin/mountpoint", "-q", "--", str(attempt.storage)).returncode
    if status not in {0, 32}:  # util-linux: mount point, or definitely not a mount point.
        raise OSError("Could not check integration storage")
    return status == 0


def allocate(attempt, root):
    """Prepare bounded host-visible storage for staging and hand-off across the transient unit's exit."""
    if attempt.area:
        attempt.workspace.mkdir(mode=0o700)  # Already there: recover its previous attempt first.
        return
    failed = "Could not allocate integration storage"
    checked_root(root, failed, "/usr/bin/install", "-d", "-m", "0700", "--", attempt.storage)
    if mounted(attempt, root):
        raise OSError("Integration storage already mounted; recover its previous attempt first")
    options = f"size={WORKSPACE_BYTES},nr_inodes={WORKSPACE_INODES},mode=0700,nosuid,nodev,noexec"
    checked_root(root, failed, "/usr/bin/mount", "-t", "tmpfs", "-o", options, "tmpfs", attempt.storage)
    # This is the alias that DynamicUser's StateDirectory normally creates. Stage through it before the unit starts.
    checked_root(root, failed, "/usr/bin/ln", "-sT", "--", attempt.storage, attempt.workspace)


def checked_state_dir(path):
    state_dir = path.resolve()
    if not re.fullmatch(r"/[A-Za-z0-9._/-]+", str(state_dir)) or any(
            root.is_relative_to(state_dir) or (
                state_dir.is_relative_to(root) and state_dir.relative_to(root).parts[0].startswith(LANE))
            for root in (WORKSPACES.resolve(), STORAGE.resolve())):
        raise ValueError("Integration state must be separate from the disposable workspace")
    return state_dir


def preflight_argv(argv):
    if (not isinstance(argv, (list, tuple)) or not argv
            or any(not isinstance(arg, (str, Path)) or "\0" in str(arg) for arg in argv)
            or not Path(argv[0]).is_absolute()):
        raise ValueError("Integration needs a trusted argument vector with an absolute executable")


def run_attempt(attempt, state_dir, argv, root, *, run=command) -> Launch:
    """Execute a trusted recipe without repair credentials or host IPC; the caller confirms the stop."""
    workspace = attempt.workspace
    launched = transient(root, attempt.unit,
                         ("/usr/bin/env", "-i", f"HOME={workspace}", f"TMPDIR={workspace}", f"PATH={ENGINEER_PATH}",
                          "/usr/bin/python3", "-I", "-B", str(MOUNT_GUARD), str(workspace), str(WORKSPACE_BYTES),
                          str(WORKSPACE_INODES), *argv),
                         "DynamicUser=yes", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "UMask=0077",
                         "ProtectSystem=strict", "ProtectHome=yes", "PrivateDevices=yes",
                         "TemporaryFileSystem=/dev/shm:ro",
                         "PrivateNetwork=yes", "PrivateIPC=yes", "RestrictAddressFamilies=~AF_UNIX",
                         "ProtectProc=invisible", f"StateDirectory={attempt.name}", "StateDirectoryMode=0700",
                         f"WorkingDirectory={workspace}", f"ReadWritePaths={workspace}",
                         f"InaccessiblePaths=-/etc/subspace-fleet -/etc/opencode -/run /tmp /var/tmp {state_dir}",
                         f"MemoryMax={MEMORY_MAX}", "MemorySwapMax=0", f"TasksMax={TASKS_MAX}",
                         f"RuntimeMaxSec={RUNTIME_SECONDS}",
                         "Type=exec", "RemainAfterExit=yes", "TimeoutStopSec=5", "StandardOutput=null",
                         stderr="null", timeout=WAIT_SECONDS, retain_result=True)
    if launched.returncode == COMMAND_TIMEOUT:
        return Launch.UNCONFIRMED
    return Launch.REFUSED if launched.returncode else Launch.STARTED


def reclaim(attempt, root):
    """After confirmed stop, remove both the public alias and DynamicUser's managed directory."""
    if attempt.area:
        # As root: a command with sudo may leave files the Engineer cannot remove.
        checked_root(root, "Could not remove the integration workspace", "/usr/bin/rm", "-rf", "--one-file-system", "--",
                     attempt.workspace)
        return
    if mounted(attempt, root):
        checked_root(root, "Could not unmount the integration workspace", "/usr/bin/umount", "--", attempt.storage)
    checked_root(root, "Could not remove the integration workspace", "/usr/bin/rm", "-rf", "--one-file-system", "--",
                 attempt.workspace, attempt.storage)


@dataclass(frozen=True)
class AttemptRecord:
    claim: str
    digest: str
    status: IntegrationResult | None = None
    handoff: dict | None = None

    def lost(self):
        """The record once its outcome cannot be confirmed: final with a hand-off, otherwise STOPPED."""
        return self if self.handoff is not None else replace(self, status=IntegrationResult.STOPPED)

    def with_handoff(self, patch):
        if not isinstance(patch, dict):
            raise ValueError("An integration handoff must return its metadata")
        return replace(self, handoff=patch)

    @classmethod
    def load(cls, path):
        with open_regular(path, "rb") as receipt:
            raw = receipt.read(ATTEMPT_RECORD_LIMIT + 1)
        if len(raw) > ATTEMPT_RECORD_LIMIT:
            raise ValueError("Oversized integration receipt")
        row = json.loads(raw)
        status = row.get("status")
        return cls(row["claim"], row["digest"], None if status in (None, "unrecorded") else IntegrationResult(status),
                   row.get("handoff"))

    def save(self, path):
        text = json.dumps({"claim": self.claim, "digest": self.digest,
                           "status": self.status.value if self.status is not None else None,
                           "handoff": self.handoff}, ensure_ascii=False, separators=(",", ":"))
        if len(text.encode()) > ATTEMPT_RECORD_LIMIT:
            raise ValueError("Oversized integration receipt")
        write_durable(path, text, 0o600)


class PreparationFailed(Exception):
    """A known pre-launch error with a bounded diagnostic and a cleanup scope."""

    def __init__(self, phase, cause, *, workspace):
        super().__init__("Integration preparation failed")
        self.diagnostic = {"phase": phase, "type": type(cause).__name__[:64]}
        self.workspace = workspace


def recipe_argv(prepare, attempt):
    try:
        argv = prepare(attempt)
        preflight_argv(argv)
        return argv
    except Exception as error:
        # Broken trusted recipes count too. This never wraps the systemd launch itself.
        raise PreparationFailed("recipe", error, workspace=True) from None


class IntegrationWorker:
    """One plan step, under the caller's exclusive updates.lock, independent of the repair queue.

    Recover these receipts before requeuing bare running claims. `prepare(attempt)` stages a disposable checkout
    and returns a trusted argv; it reports known preparation errors with OSError or ValueError.
    `handoff(attempt)` imports its changes and returns bounded JSON metadata; it must be idempotent on this plan
    and step. Neither callback is supplied by repository content.
    """

    def __init__(self, plans, state_dir, root, *, run=command, sleep=time.sleep, launch=run_attempt, wait=None,
                 area=None, boot=lambda: BOOT_ID.read_text().strip()):
        self.plans, self.state_dir, self.root = plans, checked_state_dir(state_dir), root
        self.run, self.sleep, self.launch, self.wait, self.area, self.boot = run, sleep, launch, wait, area, boot

    def retire(self, plan_id, name):
        """Stop and reclaim an attempt without importing its tree, including after a worker restart."""
        attempt = Attempt(plan_id, name, self.area)
        release_unit(attempt.unit, self.root, self.run)
        record_path = attempt.record_path(self.state_dir)
        if record_path.is_file():
            self.settle(attempt, AttemptRecord.load(record_path).lost())
        else:
            reclaim(attempt, self.root)

    def step(self, plan_id, name, prepare, handoff):
        attempt = Attempt(plan_id, name, self.area)
        record_path = attempt.record_path(self.state_dir)
        launched = Launch.RECOVERED
        if record_path.is_file():
            record = AttemptRecord.load(record_path)
        else:
            step = self.plans.step(plan_id, name)
            if step is None:
                return None
            if step.state is StepState.RUNNING:  # Claimed, but killed before its receipt: it never launched.
                self.plans.requeue_unrecorded(plan_id, name)
            # With no owned receipt, nothing at this stable name may supply the next claim's outcome.
            activity = unit_activity(attempt.unit, self.run)
            if activity in {"unknown", "queued"}:
                raise OSError("Could not prove the integration unit is ready for a new attempt")
            if activity != "inactive":
                release_unit(attempt.unit, self.root, self.run)
            claim = self.plans.start_step(plan_id, name, step.input_digest)
            if claim is None:
                return None
            record = AttemptRecord(claim.token, step.input_digest)
            try:
                argv = self._prepare(attempt, record, prepare)
            except PreparationFailed as error:
                return self._preparation_failed(attempt, record, error)
            launched = self.launch(attempt, self.state_dir, argv, self.root, run=self.run)
        if record.status is None:
            record = replace(record, status=self.outcome(attempt, launched))
        if record.status is not None:
            try:
                record.save(record_path)
            except OSError:
                if record.status is IntegrationResult.STOPPED:
                    release_unit(attempt.unit, self.root, self.run)
                raise
            release_unit(attempt.unit, self.root, self.run)
        sealed = None
        if attempt.area and record.handoff is None:
            if record.status is None:
                release_unit(attempt.unit, self.root, self.run)  # Before a requeue discards anything.
            # Decided once its unit is stopped, when nothing can write any more: an area attempt's command sealed
            # its result for this claim, however its unit ended or what was provisionally saved, or it did not.
            sealed = sealed_handoff(attempt, self.state_dir, record.claim)
            if sealed is not None:
                record = replace(record, status=IntegrationResult.COMPLETED)
        if record.status is IntegrationResult.COMPLETED and record.handoff is None and self.owns(attempt, record):
            # The workspace's tmpfs is gone after a reboot, or a stopped planner's scratch, though the receipt remains.
            # An area attempt's sealed record is beside the receipt, which survives both.
            kept = sealed is not None if attempt.area else mounted(attempt, self.root)
            record = record.with_handoff(handoff(attempt)) if kept else record.lost()
        return self.settle(attempt, record)

    def wait_seconds(self):
        """The bound on waiting for a launched unit: the caller's (a callable, read at launch), or WAIT_SECONDS."""
        wait = self.wait() if callable(self.wait) else self.wait
        return wait or WAIT_SECONDS

    def outcome(self, attempt, launched):
        if launched is Launch.DEFERRED:
            return None
        if launched is Launch.REFUSED:
            return IntegrationResult.STOPPED
        timeout = 0 if launched is Launch.UNCONFIRMED else self.wait_seconds()
        if launched is Launch.RECOVERED and attempt.area:
            timeout = min(timeout, self.time_left(attempt))  # More than its own limit would not let it finish.
        try:
            result = unit_result(attempt.unit, self.run, self.sleep, timeout=timeout)
        except UnitWaitTimeout:
            if launched is Launch.RECOVERED and not self.started(attempt):
                return None  # Never known to start, or started before a reboot: requeue, uncharged.
            return IntegrationResult.STOPPED  # A timeout costs one attempt, recovered or not.
        except OSError:
            if launched is Launch.UNCONFIRMED:
                # With no usable result after a client timeout, journal STOPPED and cancel any queued start.
                return IntegrationResult.STOPPED
            raise
        if result.state == "succeeded":
            return IntegrationResult.COMPLETED
        if result.state == "failed" and result.exit_code == RETRY_LATER and attempt.area is not None:
            return None  # A model repair's command whose work never started: requeued, uncharged.
        if result.state == "failed":
            return IntegrationResult.WORKSPACE_REFUSED if result.exit_code == MOUNT_REFUSED else IntegrationResult.FAILED
        if launched is Launch.RECOVERED and not self.started(attempt):
            return None  # Never known to start, or started before a reboot: requeue, uncharged.
        return IntegrationResult.STOPPED  # Started on this boot, then stopped, as a killed planner's is: charged.

    def time_left(self, attempt):
        """How long a recovered unit can still run under its own RuntimeMaxSec, with the stop and result read after
        it; infinite when systemd does not say."""
        fields = unit_fields(attempt.unit, self.run, ",RuntimeMaxUSec,ActiveEnterTimestampMonotonic")
        try:
            limit, entered = int(fields["RuntimeMaxUSec"]) / 1e6, int(fields["ActiveEnterTimestampMonotonic"]) / 1e6
        except (KeyError, ValueError):  # Unknown, or "infinity".
            return float("inf")
        if not entered:
            return float("inf")  # Not yet active: its limit has not started.
        return max(0.0, limit - (time.monotonic() - entered)) + JOB_TIMEOUT_SECONDS + 15

    def started(self, attempt):
        """Whether the attempt's command marked itself started (STARTED) on this boot. A mark from another boot
        means the host restarted under it: requeued, like an attempt that never started."""
        try:
            return attempt.started_path(self.state_dir).read_text().strip() == self.boot()
        except FileNotFoundError:
            return False

    def _prepare(self, attempt, record, prepare):
        private = attempt.private(self.state_dir)
        try:
            private.mkdir(mode=0o700, parents=True, exist_ok=True)
            private.parent.chmod(0o700)
            sync_directory(self.state_dir)
            sync_directory(private.parent)
            record.save(attempt.record_path(self.state_dir))
        except (OSError, ValueError) as error:
            raise PreparationFailed("receipt", error, workspace=False) from None
        try:
            allocate(attempt, self.root)
        except (OSError, ValueError) as error:
            raise PreparationFailed("allocation", error, workspace=True) from None
        return recipe_argv(prepare, attempt)

    def _preparation_failed(self, attempt, record, error):
        # Charge before fallible cleanup. A retained null receipt then retries cleanup without settling again.
        failure = self.finish(attempt, record, IntegrationResult.PREPARATION_FAILED, error=error.diagnostic)
        if error.workspace:
            release_unit(attempt.unit, self.root, self.run)
            reclaim(attempt, self.root)
        if attempt.private(self.state_dir).is_dir():
            self.discard_receipt(attempt)
        return failure

    def requeue(self, attempt, record):
        """An attempt interrupted before its launch result was recorded: reclaim it and make its step pending again
        under the same claim and inputs, without a failure. Nothing is settled."""
        release_unit(attempt.unit, self.root, self.run)
        reclaim(attempt, self.root)
        self.plans.requeue_step(attempt.plan, attempt.step, record.digest, record.claim)
        self.discard_receipt(attempt)
        return None

    def owns(self, attempt, record):
        return self.plans.owns_step_claim(attempt.plan, attempt.step, record.digest, record.claim)

    def settle(self, attempt, record):
        if record.status is None:
            return self.requeue(attempt, record)
        encoded(self.result(record.status, record.handoff))  # Journal has a smaller limit than the receipt.
        record.save(attempt.record_path(self.state_dir))
        reclaim(attempt, self.root)
        status = self.finish(attempt, record, record.status)
        self.discard_receipt(attempt)
        return status

    @staticmethod
    def result(status, handoff, error=None):
        return {"status": status.value, "handoff": handoff, **({"error": error} if error else {})}

    def finish(self, attempt, record, status: IntegrationResult, *, error=None):
        state = StepState.DONE if status is IntegrationResult.COMPLETED else StepState.FAILED
        accepted = self.plans.finish_step(attempt.plan, attempt.step, record.digest, state,
                                          self.result(status, record.handoff, error), claim=record.claim,
                                          charged=state is StepState.FAILED)
        return status if accepted else None

    def discard_receipt(self, attempt):
        private = attempt.private(self.state_dir)
        shutil.rmtree(private)
        sync_directory(private.parent)
