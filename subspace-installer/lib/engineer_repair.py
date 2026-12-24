"""Model repairs for the update steps (SUB-174 item 90, SUB-DOC-18), run by the installed Chief Engineer.

A RepairRunner names the command that repairs a staged checkout. ModelRepair runs it as an integration attempt: the
attempt's bounded workspace holds checkout/, a copy of the read-only projection, and home/, the session's own, so a
fork's .git or AGENTS.md never sits above the session. The model edits the checkout only; the hand-off seals its
diff outside the workspace, and the supervisor's guards (engineer_integrate) and DeploymentStore.add_fix decide what
is committed, rechecked and published.

Each attempt fits the planner run that started it: the update unit's stop tears down its writer slice, repair
attempts included, so an attempt that outlived its planner would be lost. RESERVE leaves the time to stop the unit
and seal the hand-off; the checks and publication need not fit, because a sealed patch is reused by the next run.
"""

from dataclasses import dataclass
import errno
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Callable, Protocol

if __name__ == "__main__":
    # Python's isolated mode (-I, as InstalledRunner starts it) deliberately omits the trusted script directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from durable_file import sync_directory
from engineer_git import GIT_TIMEOUT
from engineer_integrate import MAX_PATCH, MAX_TAIL, IntegrationError, RepairNotConfirmed, RepairPrompt, StepRepair
from engineer_integration import (BOOT_ID, HANDOFF, JOB_TIMEOUT_SECONDS, RECEIPT, RETRY_LATER, STARTED_ENV, Attempt,
                                  AttemptRecord, Launch, sealed_handoff)
from engineer_launcher import RUNTIME_SECONDS, run_job, when_idle
from engineer_model import COMMAND_TIMEOUT, ENGINEER_USER, ModelStatus
from engineer_plan_model import StepState
from engineer_updates import TOO_LATE, RepairDeferred
from engineer_systemd import transient

# The seal's one Git pass, then stopping the unit and reading its result (the worker's job wait). The unit's
# RuntimeMaxSec is the attempt's seconds plus GIT_TIMEOUT, which its model run and its seal share: a run and seal
# that do not fit are a timeout, charged as any other. The planner waits seconds + RESERVE, and its hand-off is a
# file copy.
RESERVE = JOB_TIMEOUT_SECONDS + GIT_TIMEOUT + 15
MINIMUM = 300  # The launcher's limit before #693: less is not a repair attempt.
CONTEXT = "repair.json"
# The task, in the message itself: the policy treats attachments as evidence, never instructions. The attached job is
# data only (job_context).
MESSAGE = ("Repair the update checkout named in the attached job: resolve its listed conflicts, or fix the failed "
           "checks its diagnostics show, keeping both the upstream behaviour and this installation's local changes. "
           "Edit files in that checkout only, and do not change tests to make them pass. Do not commit, push or open "
           "pull requests: the supervisor commits your changes, reruns every check and publishes the result.")
GIT_ENV = {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
           "PATH": "/usr/bin:/bin"}


class RepairRunner(Protocol):
    def command(self, prompt: RepairPrompt, workspace: Path) -> tuple[str, ...]:
        """The trusted argv that repairs workspace/checkout as prompt asks."""


@dataclass(frozen=True)
class InstalledRunner:
    """The installed Chief Engineer's own model, with its settings (engineer.json's sessionModel, opencodeConfig and
    proxyKey), through engineer_launcher.run_job."""
    settings: Path

    def command(self, prompt, workspace):
        return ("/usr/bin/python3", "-I", "-B", str(Path(__file__).resolve()), str(workspace), str(self.settings))


class ModelRepair:
    """The repair seam (plan, step, prompt) -> patch bytes: a StepRepair over an integration worker whose workspaces
    are in area (the planner's own scratch: Engineer-owned, executable, sized for a checkout, and emptied whenever
    the planner stops, as its mount stops when no longer needed: only the receipt and STARTED survive a run).
    worker(launch, wait, area) builds that worker; each attempt's runtime is decided at launch, after staging."""

    def __init__(self, worker: Callable, runner: RepairRunner, sealed: Path, area: Path, *, deadline=None,
                 clock=time.monotonic, objects=None):
        self.worker, self.runner, self.sealed, self.area = worker, runner, sealed, area
        self.objects = objects  # A store holding the checkout's objects (the fork's mirror): only changes are written.
        self.deadline, self.clock = deadline, clock
        self.bound, self.late = None, False  # The last launch's (seconds, wait); whether it was deferred for time.

    def seconds(self):
        """The attempt's runtime left in this planner run: at most RUNTIME_SECONDS, leaving RESERVE; None below
        MINIMUM."""
        seconds = RUNTIME_SECONDS if self.deadline is None else min(RUNTIME_SECONDS,
                                                                    int(self.deadline - self.clock()) - RESERVE)
        return seconds if seconds >= MINIMUM else None

    def too_late(self, plan, step, kind, round_, worker=None):
        """Whether this repair would have to stage and launch the model with too little time left (MINIMUM is a
        launch's): an attempt already settled (a patch replayed, or a refusal) or a receipt to recover launches
        nothing, so it never waits for a model's time."""
        if self.seconds() is not None:
            return False
        worker = worker or self.worker(self.launch, self.wait, self.area)
        name, _ = StepRepair.attempt_name(worker.plans, plan, step, kind, round_)
        attempt = worker.plans.step(plan.id, name)
        if attempt is not None and attempt.state not in {StepState.PENDING, StepState.RUNNING, StepState.WAITING}:
            return False
        return not Attempt(plan.id, name, self.area).record_path(worker.state_dir).is_file()

    def __call__(self, plan, step, prompt):
        worker = self.worker(self.launch, self.wait, self.area)
        if self.too_late(plan, step, prompt.kind, prompt.round, worker):
            # Spends no attempt and no round: the next planner run starts its repair with time to finish it.
            raise RepairNotConfirmed(StepState.WAITING, TOO_LATE)
        self.state_dir = worker.state_dir
        repair = StepRepair(worker, prepare=self.prepare, handoff=self.handoff, read_patch=self.read_patch)
        self.bound, self.late = None, False  # This attempt's, never an earlier repair's in the same run.
        try:
            return repair(plan, step, prompt)
        except RepairNotConfirmed as error:
            if error.state is StepState.WAITING and self.late:
                raise RepairNotConfirmed(StepState.WAITING, TOO_LATE) from None  # Staged, then deferred at launch.
            raise

    def wait(self):
        """The worker's bound on waiting for the unit: its launch's, or for one recovered from an earlier run, what
        this planner run can spare less the time to stop the unit and record its outcome (systemd itself ends the
        unit at its RuntimeMaxSec, and the wait with it)."""
        if self.bound:
            return self.bound[1]
        return None if self.deadline is None else max(1, int(self.deadline - self.clock()) - JOB_TIMEOUT_SECONDS - 15)

    def launch(self, attempt, state_dir, argv, root, *, run):
        """IntegrationWorker's launch, as the Engineer (ENGINEER_USER) rather than its network-less DynamicUser
        unit, for the time this planner run has left once the attempt is staged."""
        seconds = self.seconds()
        if seconds is None:
            self.bound, self.late = None, True
            return Launch.DEFERRED
        self.bound = seconds, seconds + RESERVE
        launched = transient(root, attempt.unit, argv, f"User={ENGINEER_USER}", "UMask=0077",
                             f"Environment={STARTED_ENV}={attempt.started_path(state_dir)}",
                             f"WorkingDirectory={attempt.workspace / 'home'}", f"RuntimeMaxSec={seconds + GIT_TIMEOUT}",
                             "Type=exec", "RemainAfterExit=yes", "TimeoutStopSec=5", "StandardOutput=null",
                             stderr="journal", timeout=self.bound[1], retain_result=True)
        if launched.returncode == COMMAND_TIMEOUT:
            return Launch.UNCONFIRMED
        return Launch.REFUSED if launched.returncode else Launch.STARTED

    def prepare(self, attempt, prompt):
        """Stage the one tree the model edits, the caller's disposable projection moved here, and record it first:
        the hand-off diffs against that record, so no other copy of the checkout is made."""
        workspace = attempt.workspace
        if attempt.area is None or Path(attempt.area).resolve().is_relative_to(Path("/var/lib/private")):
            # DynamicUser's private storage is root's alone (0700): the Engineer could not stage or run there.
            raise ValueError("An Engineer repair workspace must be the planner's scratch, not DynamicUser's private storage")
        move(prompt.worktree, workspace / "checkout")
        record_tree(workspace / "checkout", workspace / "before.git", self.objects)
        (workspace / "home").mkdir(mode=0o700)
        (workspace / CONTEXT).write_text(json.dumps(job_context(prompt, workspace / "checkout")))
        return self.runner.command(prompt, workspace)

    def handoff(self, attempt, prompt):
        """The hand-off its command sealed (seal_handoff), which the worker checked was this claim's: its patch kept
        with the plan's sealed patches, as the receipt that held it goes."""
        state_dir = self.state_dir
        sealed = sealed_handoff(attempt, state_dir, AttemptRecord.load(attempt.record_path(state_dir)).claim)
        if sealed is None or "patch" not in sealed:
            return sealed or {"refused": "unreadable"}
        self.sealed.mkdir(mode=0o700, parents=True, exist_ok=True)
        seal(self.sealed / sealed["patch"], (attempt.private(state_dir) / sealed["patch"]).read_bytes())
        return sealed

    def read_patch(self, prompt, metadata):
        name = metadata.get("patch")
        if metadata.get("refused") == "unreadable":
            raise RepairNotConfirmed(StepState.FAILED, f"{prompt.kind} repair failed: its checkout could not be read")
        if not isinstance(name, str):
            raise RepairNotConfirmed(StepState.BLOCKED, f"{prompt.kind} repair not confirmed: no usable patch "
                                                        f"({metadata.get('refused', 'none')})")
        patch = (self.sealed / name).read_bytes()
        if len(patch) > MAX_PATCH or f"{hashlib.sha256(patch).hexdigest()}.patch" != name:
            raise IntegrationError("The sealed repair patch changed after its hand-off")
        return patch


def seal(path, data):
    """Write data to path durably, as durable_file.write_durable does for text."""
    with tempfile.NamedTemporaryFile("wb", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
    sync_directory(path.parent)


def job_context(prompt, checkout):
    """The attached job, data only: the checkout by path, the kind of repair and what failed."""
    return {"checkout": str(checkout), "kind": prompt.kind, "round": prompt.round, "paths": list(prompt.paths),
            "diagnostics": list(prompt.diagnostics), "forkCommits": prompt.fork_commits,
            "upstreamCommits": prompt.upstream_commits, "changedPaths": prompt.changed_paths}


def move(source, target):
    """Move a disposable tree into place: a rename on the same filesystem, a copy only across filesystems."""
    try:
        os.rename(source, target)
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
        shutil.copytree(source, target, symlinks=True)


def _git(git_dir, *args, tree=None, deadline=None):
    env = {**GIT_ENV, "GIT_DIR": str(git_dir), "GIT_INDEX_FILE": str(git_dir / "index"),
           **({"GIT_WORK_TREE": str(tree)} if tree else {})}
    timeout = GIT_TIMEOUT if deadline is None else max(1, deadline - time.monotonic())
    return subprocess.run(("git", *args), env=env, capture_output=True, check=True, timeout=timeout).stdout


def record_tree(tree, git_dir, objects=None):
    """Record tree, as Git sees a plain tree, in a private repository beside it: the repair's starting point. With
    objects (an object directory holding most of tree), only the blobs it lacks are written."""
    _git(git_dir, "init", "--quiet", "--bare")
    if objects is not None:
        (git_dir / "objects/info/alternates").write_text(f"{Path(objects).resolve()}\n")
    _git(git_dir, "add", "--all", "--force", ".", tree=tree)
    (git_dir / "BEFORE").write_bytes(_git(git_dir, "write-tree", tree=tree).strip())


def tree_diff(git_dir, tree):
    """A binary-safe patch from the recorded tree to tree as it is now, with no renames, within one Git timeout.
    Without --force here: the recorded tracked files stay in the index, ignored or not, so their edits and deletions
    are in the patch, but new ignored output the model's tools leave (logs, builds) is not."""
    deadline = time.monotonic() + GIT_TIMEOUT
    _git(git_dir, "add", "--all", ".", tree=tree, deadline=deadline)
    after = _git(git_dir, "write-tree", tree=tree, deadline=deadline).decode().strip()
    return _git(git_dir, "diff-tree", "-p", "--binary", "--no-renames", "--full-index",
                (git_dir / "BEFORE").read_text(), after, deadline=deadline)


def apply_patch(tree, patch):
    """Apply a repair patch to a plain tree (a deployment fix), refusing one that does not apply exactly."""
    with tempfile.TemporaryDirectory(prefix="engineer-repair-apply-") as scratch:
        subprocess.run(("git", "apply", "--whitespace=nowarn", "-"), input=patch, cwd=tree, capture_output=True,
                       env={**GIT_ENV, "GIT_DIR": str(Path(scratch) / "none.git"), "GIT_WORK_TREE": str(tree)},
                       check=True, timeout=GIT_TIMEOUT)


def failure_diagnostics(failures):
    """The repair prompt's lines for failed checks: each one's name and output tail only, never other receipt fields
    such as the launcher client's own diagnostics, which can name the host."""
    return tuple(f"{failure.get('name')}: {str(failure.get('tail') or '')[-MAX_TAIL:]}"
                 if isinstance(failure, dict) else str(failure) for failure in failures)


class DeploymentRepair:
    """DeployRepoStep.repair for one plan: the failed head's checks, repaired once per head by the same runner; a
    restart that repairs that head again reuses the sealed patch instead of asking the model twice."""

    def __init__(self, repair: ModelRepair, plan, plans):
        self.repair, self.plan, self.plans = repair, plan, plans

    @staticmethod
    def step(prepared):
        return f"deploy-repo:{prepared.commit[:12]}"

    def __call__(self, prepared, failures):
        attempt = self.plans.step(self.plan.id, StepRepair.attempt_name(self.plans, self.plan, self.step(prepared),
                                                                         "check", 1)[0])
        settled = attempt is not None and (attempt.state is StepState.FAILED or attempt.state is StepState.DONE
                                           and not isinstance(((attempt.result or {}).get("handoff") or {}).get("patch"), str))
        if settled:
            # This head's repair already ended without a usable patch (failed, or refused: empty, oversized or
            # unreadable), once: decline before another round is counted for it.
            return None
        if self.repair.too_late(self.plan, self.step(prepared), "check", 1):
            raise RepairDeferred(TOO_LATE)  # Before the change stages anything, so the step refunds its round.
        diagnostics = failure_diagnostics(failures)

        def change(tree):
            with tempfile.TemporaryDirectory(dir=self.repair.area, prefix="deployment-repair-") as scratch:
                disposable = Path(scratch) / "tree"  # The repair moves it; tree stays add_fix's own.
                shutil.copytree(tree, disposable, symlinks=True)
                prompt = RepairPrompt("check", 1, disposable, (), diagnostics, "", "", "\n".join(prepared.changed))
                try:
                    # In the deploy-repo stage: a step recorded earlier would reset the running deploy step.
                    patch = self.repair(self.plan, self.step(prepared), prompt)
                except RepairNotConfirmed as error:
                    if error.state is StepState.WAITING:
                        raise RepairDeferred(str(error)) from None  # Refunded by the deploy step: no round spent.
                    raise
            apply_patch(tree, patch)

        return change, "fix(engineer): repair the failed deployment checks"


def seal_handoff(workspace, private, claim):
    """Seal a finished repair beside its receipt (private), outside the scratch that goes with the planner: the
    checkout's changes against its recorded tree as one bounded patch, then the claim's record of it, each written
    durably and atomically, so a partial record is never read. Before the record the attempt is unsealed (charged
    once if started); after it the worker completes it however its unit ends."""
    try:
        patch = tree_diff(workspace / "before.git", workspace / "checkout")
    except (OSError, subprocess.SubprocessError):
        # A file the Engineer cannot read (a command run under sudo may leave one): a charged failure.
        handoff = {"refused": "unreadable"}
    else:
        handoff = {"refused": "empty" if not patch else "oversized"} if not patch or len(patch) > MAX_PATCH else {
            "patch": f"{hashlib.sha256(patch).hexdigest()}.patch"}
    if "patch" in handoff:
        seal(private / handoff["patch"], patch)
    seal(private / HANDOFF, json.dumps({"claim": claim, **handoff}).encode())


def main(workspace, settings):
    """The attempt's command: one verified run of the Engineer's model, from the session's own home, sealed before
    it exits."""
    started = Path(os.environ[STARTED_ENV])

    def job():
        claim = AttemptRecord.load(started.parent / RECEIPT).claim  # The record is this claim's alone.
        # Marked as the model starts, once no installer holds its locks: stopped after this, the attempt is charged.
        started.write_text(BOOT_ID.read_text())
        result = run_job(workspace / "home", settings, workspace / CONTEXT, MESSAGE)
        if result.status is ModelStatus.VERIFIED:
            seal_handoff(workspace, started.parent, claim)
        return result

    result = when_idle(job)
    if result.status.retryable:
        return RETRY_LATER  # A busy installer or an unreachable provider: no work started, nothing is charged.
    return 0 if result.status is ModelStatus.VERIFIED else 1


if __name__ == "__main__":
    sys.exit(main(*map(Path, sys.argv[1:3])))
