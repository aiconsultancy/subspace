"""Unwired plan-step attempts in a separate, unprivileged transient service."""

from dataclasses import dataclass, replace
from enum import Enum
import hashlib
import json
from pathlib import Path
import re
import shutil
import time

from durable_file import open_regular, sync_directory, write_durable
from engineer_model import COMMAND_TIMEOUT, ENGINEER_PATH
from engineer_plans import StepState, VALUE_LIMIT, checked_name, encoded
from engineer_systemd import ATTEMPT_PREFIX, UnitWaitTimeout, command, stop_unit, transient, wait_for_unit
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


class IntegrationResult(str, Enum):
    PREPARATION_FAILED = "preparation_failed"
    COMPLETED = "completed"  # Process exit only; a trusted importer still has to collect and test its changes.
    FAILED = "failed"
    WORKSPACE_REFUSED = "workspace_refused"
    STOPPED = "stopped"  # Explicit stop, or a completed result whose workspace was lost.


@dataclass(frozen=True)
class Attempt:
    plan: int
    step: str

    def __post_init__(self):
        if type(self.plan) is not int or not 1 <= self.plan < 2**63:
            raise ValueError("Invalid integration plan identifier")
        if not checked_name(self.step).startswith("integrate:") or not self.step.removeprefix("integrate:"):
            raise ValueError("An integration attempt needs an integrate:* plan step")

    @property
    def name(self):
        tag = hashlib.sha256(self.step.encode()).hexdigest()[:24]
        return f"{ATTEMPT_PREFIX}-integration-{self.plan}-{tag}"

    @property
    def unit(self):
        return self.name + ".service"

    @property
    def workspace(self):
        return Path("/var/lib") / self.name

    @property
    def storage(self):
        return Path("/var/lib/private") / self.name

    def private(self, state_dir):
        return state_dir / "integration-attempts" / self.name

    def record_path(self, state_dir):
        return self.private(state_dir) / "attempt.json"


def checked_root(root, message, *argv):
    if root(*map(str, argv)).returncode:
        raise OSError(message)  # Do not publish command output or workspace contents.


def mounted(attempt, root):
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
    failed = "Could not allocate integration storage"
    checked_root(root, failed, "/usr/bin/install", "-d", "-m", "0700", "--", attempt.storage)
    if mounted(attempt, root):
        raise OSError("Integration storage already mounted; recover its previous attempt first")
    options = f"size={WORKSPACE_BYTES},nr_inodes={WORKSPACE_INODES},mode=0700,nosuid,nodev,noexec"
    checked_root(root, failed, "/usr/bin/mount", "-t", "tmpfs", "-o", options, "tmpfs", attempt.storage)
    # This is the alias that DynamicUser's StateDirectory normally creates. Stage through it before the unit starts.
    checked_root(root, failed, "/usr/bin/ln", "-sT", "--", attempt.storage, attempt.workspace)


def stop_if_overdue(attempt, root, run, sleep):
    try:
        wait_for_unit(attempt.unit, run, sleep, timeout=WAIT_SECONDS)
    except UnitWaitTimeout:
        stop_unit(attempt.unit, root, run)
        return True
    return False


def preflight_state(attempt, state_dir):
    workspace = attempt.workspace
    if (not re.fullmatch(r"/[A-Za-z0-9._/-]+", str(state_dir))
            or workspace.is_relative_to(state_dir) or state_dir.is_relative_to(workspace)):
        raise ValueError("Integration state must be separate from the disposable workspace")


def preflight_argv(argv):
    if (not isinstance(argv, (list, tuple)) or not argv
            or any(not isinstance(arg, (str, Path)) or "\0" in str(arg) for arg in argv)
            or not Path(argv[0]).is_absolute()):
        raise ValueError("Integration needs a trusted argument vector with an absolute executable")


def run_attempt(attempt, state_dir, argv, root, *, run=command):
    """Execute a trusted recipe without repair credentials or host IPC; the caller confirms the stop."""
    preflight_state(attempt, state_dir)
    preflight_argv(argv)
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
                         "TimeoutStopSec=5", "StandardOutput=null", stderr="null", timeout=WAIT_SECONDS)
    # systemd 255 rejects JobTimeoutSec on transient services. Bound the caller instead.
    if launched.returncode == COMMAND_TIMEOUT:
        # The launch failed or timed out, so its outcome is lost. A timed-out launcher can leave a queued start:
        # cancel it now, as its whole window has passed, and confirm before anything reclaims storage.
        stop_unit(attempt.unit, root, run)
        return IntegrationResult.STOPPED
    if launched.returncode == MOUNT_REFUSED:
        return IntegrationResult.WORKSPACE_REFUSED
    return IntegrationResult.COMPLETED if launched.returncode == 0 else IntegrationResult.FAILED


def reclaim(attempt, root):
    """After confirmed stop, remove both the public alias and DynamicUser's managed directory."""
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


class IntegrationWorker:
    """One plan step, under the caller's exclusive updates.lock, independent of the repair queue.

    Recover these receipts before requeuing bare running claims. `prepare(attempt)` stages a disposable checkout
    and returns a trusted argv; it reports known preparation errors with OSError or ValueError.
    `handoff(attempt)` imports its changes and returns bounded JSON metadata; it must be idempotent on this plan
    and step. Neither callback is supplied by repository content.
    """

    def __init__(self, plans, state_dir, root, *, run=command, sleep=time.sleep, launch=run_attempt):
        self.plans, self.state_dir, self.root = plans, state_dir.resolve(), root
        self.run, self.sleep, self.launch = run, sleep, launch

    def retire(self, plan_id, name):
        """Stop and reclaim an attempt without importing its tree, including after a worker restart."""
        attempt = Attempt(plan_id, name)
        stop_unit(attempt.unit, self.root, self.run)
        record_path = attempt.record_path(self.state_dir)
        if record_path.is_file():
            self.settle(attempt, AttemptRecord.load(record_path).lost())
        else:
            reclaim(attempt, self.root)

    def step(self, plan_id, name, prepare, handoff):
        attempt = Attempt(plan_id, name)
        record_path = attempt.record_path(self.state_dir)
        if record_path.is_file():
            record = AttemptRecord.load(record_path)
        else:
            step = self.plans.step(plan_id, name)
            if step is None:
                return None
            claim = self.plans.start_step(plan_id, name, step.input_digest)
            if claim is None:
                return None
            record = AttemptRecord(claim.token, step.input_digest)
            argv, failure = self._prepare(attempt, record, prepare)
            if argv is None:
                return failure
            status = self.launch(attempt, self.state_dir, argv, self.root, run=self.run)
            record = replace(record, status=status)
            record.save(record_path)
        overdue = stop_if_overdue(attempt, self.root, self.run, self.sleep)
        if overdue and record.handoff is None and record.status is IntegrationResult.COMPLETED:
            record = record.lost()
        if record.status is IntegrationResult.COMPLETED and record.handoff is None and self.owns(attempt, record):
            # A reboot loses tmpfs even though the receipt remains.
            record = record.with_handoff(handoff(attempt)) if mounted(attempt, self.root) else record.lost()
        return self.settle(attempt, record)

    def _prepare(self, attempt, record, prepare):
        private = attempt.private(self.state_dir)
        phase = "preflight"
        try:
            preflight_state(attempt, self.state_dir)
            phase = "receipt"
            private.mkdir(mode=0o700, parents=True, exist_ok=True)
            private.parent.chmod(0o700)
            sync_directory(self.state_dir)
            sync_directory(private.parent)
            record.save(attempt.record_path(self.state_dir))
            phase = "allocation"
            allocate(attempt, self.root)
            phase = "recipe"
            argv = prepare(attempt)
            preflight_argv(argv)
        except Exception as error:
            # A broken recipe is a failed attempt too. Never classify an uncertain launch as preparation.
            if phase != "recipe" and not isinstance(error, (OSError, ValueError)):
                raise
            status = IntegrationResult.PREPARATION_FAILED
            # The journal owns the result before fallible cleanup. Keep the null receipt until then, so a restart
            # retries the cleanup, not the failed launch. Its old claim can no longer requeue or settle a step.
            failure = self.finish(attempt, record, status, error={"phase": phase, "type": type(error).__name__[:64]})
            if phase in {"allocation", "recipe"}:
                stop_if_overdue(attempt, self.root, self.run, self.sleep)
                reclaim(attempt, self.root)
            if private.is_dir():
                self.discard_receipt(attempt)
            return None, failure
        return argv, None

    def requeue(self, attempt, record):
        """An attempt interrupted before its launch result was recorded: reclaim it and make its step pending again
        under the same claim and inputs, without a failure. Nothing is settled."""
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
                                          self.result(status, record.handoff, error), claim=record.claim)
        return status if accepted else None

    def discard_receipt(self, attempt):
        private = attempt.private(self.state_dir)
        shutil.rmtree(private)
        sync_directory(private.parent)
