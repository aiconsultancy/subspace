"""Prepare, publish and follow one pinned fork integration; no live entry point.

The caller holds the persistent repository lock and uses its bound Git runner. Checks run in
disposable sandbox projections. The trusted repair adapter exports a read-only
view to its own sandbox and returns a patch; it never exposes Git metadata or
allows the model to write to the supervisor's checkout.
"""

from contextlib import contextmanager
from dataclasses import asdict, dataclass, field, replace
from enum import Enum
from functools import cached_property, partial
import json
import os
from pathlib import Path
import re
import shutil
from tempfile import NamedTemporaryFile
from typing import Literal, NamedTuple

from engineer_checks import MANIFEST_BYTES, parse_checks, run_check
from engineer_repair_paths import make_invocation, protected_paths
from engineer_forge import (CREATE_POLLS, BaseBranchUnavailable, BranchMissing, BranchMoved, CreateLag, CreateRejected,
                            ForgeError, HeadNotVisible, MergeNotMirrored, PublicationPrerequisite, Pull, PushRejected,
                            PushUnavailable, ReconciliationUnavailable, VisibilityLag, branch_ref, commit_sha, merge_record)
from engineer_git import ORIGINAL_OBJECTS, GroupUncertain, Terminated, commit_file, git, run
from engineer_integration import IntegrationResult, IntegrationWorker
from engineer_model import ENGINEER_IDENTITY
from engineer_plan_model import PlanState, StepState
from engineer_plans import CreateReservation, digest, encoded
from engineer_scratch import bounded_scratch, installer_checks, named_checks, run_check_group
from engineer_repository_lease import RetryableStoreError, StoreNeedsReconciliation
from engineer_updates import (Outcome, StepContext, bound_reconciliation, deferred, error_text, expired, forge_outcome,
                              fork_inputs, reconciliation_left, recovery_due, start_reconciliation)
from git_source import remote_key


MAX_PATCH = 256 * 1024
MAX_TAIL = 1024
MAX_PROMPT_PATHS = 64
MAX_CHECKS = 96
COMPONENT = re.compile(r"[a-z][a-z0-9-]{0,31}")
OFFLINE_GIT = (("protocol.allow", "never"), ("commit.gpgSign", "false"), ("rerere.enabled", "false"),
               ("user.name", ENGINEER_IDENTITY[0]), ("user.email", ENGINEER_IDENTITY[1]))
OFFLINE_ENV = {"GIT_NO_LAZY_FETCH": "1", **ORIGINAL_OBJECTS}
CHECK_MANIFEST = ".subspace/engineer-checks.json"


class IntegrationError(RuntimeError):
    """The supervisor cannot safely advance this integration."""


class UnrecordedForkBranch(ValueError):
    """A changed fork has no configured base branch."""


@dataclass(frozen=True)
class Fork:
    component: str
    repository: str
    branch: str | None
    head: str
    upstream_base: str
    upstream: str

    def __post_init__(self):
        if not COMPONENT.fullmatch(self.component):
            raise ValueError("Invalid integration component name")
        for value in (self.head, self.upstream_base, self.upstream):
            commit_sha(value)
        if self.upstream != self.upstream_base:
            if self.branch is None:
                raise UnrecordedForkBranch()
            branch_ref(self.branch)

    @property
    def pins(self):
        return digest(asdict(self))

    @property
    def integration_branch(self):
        return f"engineer/upstream-{self.component}-{self.upstream[:12]}-{self.pins[:12]}"

    @classmethod
    def from_plan(cls, plan, component):
        spec = fork_inputs(plan.base)[component]
        current = plan.base["components"][component]
        return cls(component, spec.repository, spec.branch, current["commit"], current["incorporatedUpstream"],
                   plan.target[component]["commit"])

    @classmethod
    def preflight(cls, plan, component):
        """Resolve a changed fork, or settle an unchanged or incomplete declaration without any effects."""
        try:
            fork = cls.from_plan(plan, component)
        except UnrecordedForkBranch:
            return Outcome.blocked({"action": f"record the {component} fork base branch in forkBranches"}, operator=True)
        except (ForgeError, ValueError) as error:
            return failure(error)
        if fork.upstream == fork.upstream_base:
            return Outcome(StepState.DONE, {"unchanged": True}, selected=fork.selected(fork.head))
        return fork

    def selected(self, commit):
        return {"components": {self.component: {"repository": self.repository, "commit": commit}}}


MAX_PUSH_ATTEMPTS = 3  # One initial push and two ambiguous redeliveries; reads do not spend this budget.
MAX_REF_OBSERVATIONS = 5  # Only completed reads of a missing or wrong-SHA ref before PR creation count.


class Phase(str, Enum):
    PREPARE = "prepare"
    PUBLISH = "publish"
    FOLLOW = "follow"


@dataclass(frozen=True)
class Checkpoint:
    phase: Phase
    pins: str
    repository: str
    branch: str
    owner: str
    fork_head: str
    tested_head: str | None = None
    number: int | None = None
    checks_run: int = 0
    repair_paths: tuple[str, ...] = ()
    push_attempts: int = 0
    delivered: bool = False
    create_attempted: bool = False
    create_polls: int = 0
    ref_polls: int = 0
    number_polls: int = 0
    merge_polls: int = 0
    reconcile_started: int | None = None
    reconcile_passes: int = 0
    refused: str | None = None

    @classmethod
    def prepare(cls, plan_id, fork):
        branch = fork.integration_branch
        return cls(Phase.PREPARE, fork.pins, fork.repository, branch,
                   f"refs/engineer/preparation/{branch}/{plan_id}/{fork.pins}", fork.head)

    @classmethod
    def load(cls, external):
        row = (external or {}).get("integration")
        if row is None:
            return None
        fields = dict(row)
        attempts = fields.pop("push_failures", 0)
        for retired in ("create_recovered", "recovery_windows"):  # Recovery no longer needs either.
            fields.pop(retired, None)
        if row["phase"] == Phase.PUBLISH:
            fields.setdefault("create_attempted", True)
        saved = cls(**{"push_attempts": attempts, **fields, "phase": Phase(row["phase"]),
                       "repair_paths": tuple(row["repair_paths"])})
        branch_ref(saved.branch)
        commit_sha(saved.fork_head)
        if (not re.fullmatch(r"[0-9a-f]{64}", saved.pins)
                or not re.fullmatch(rf"refs/engineer/preparation/{re.escape(saved.branch)}/[1-9][0-9]*/{saved.pins}",
                                    saved.owner)):
            raise IntegrationError("The stored integration owner is invalid")
        if saved.phase is not Phase.PREPARE:
            commit_sha(saved.tested_head)
            if type(saved.checks_run) is not int or saved.checks_run < 1:
                raise IntegrationError("The stored integration has no checked candidate")
        if (saved.phase is Phase.FOLLOW or saved.number is not None) and (type(saved.number) is not int or saved.number < 1):
            raise IntegrationError("The stored integration has no pull request number")
        if any(type(polls) is not int or not 0 <= polls <= MAX_REF_OBSERVATIONS
               for polls in (saved.ref_polls, saved.number_polls, saved.merge_polls)):
            raise IntegrationError("The stored integration has an invalid ref observation count")
        return saved

    def external(self):
        return {"integration": {**asdict(self), "phase": self.phase.value}}

    def matches(self, fork):
        return (self.pins, self.repository, self.branch, self.fork_head) == (
            fork.pins, fork.repository, fork.integration_branch, fork.head)


@dataclass(frozen=True)
class RepairPrompt:
    kind: Literal["conflict", "check"]
    round: int
    worktree: Path
    paths: tuple[str, ...]
    diagnostics: tuple[str, ...]
    fork_commits: str
    upstream_commits: str
    changed_paths: str


class StepRepair:
    """Adapt the isolated worker without choosing a model, executable or transport.

    Trusted prepare/handoff callbacks operate on the worker's bounded workspace.
    Handoff stores bounded metadata for a sealed patch outside that workspace;
    read_patch checks and reads it after the worker has reclaimed its storage.
    The supervisor holds updates.lock and recovers worker receipts before
    requeuing bare running claims.
    """

    def __init__(self, worker: IntegrationWorker, *, prepare, handoff, read_patch):
        self.worker, self.prepare, self.handoff, self.read_patch = worker, prepare, handoff, read_patch

    @staticmethod
    def attempt_name(plans, plan, step, kind, round_):
        """The plan step of this repair's attempt, and its input digest."""
        name = f"{step}:repair-{round_}"
        key = digest([plan.target, plan.base, step, kind, round_])
        previous = plans.step(plan.id, name)
        return (f"{name}-{key}" if previous is not None and previous.input_digest != key else name), key

    def __call__(self, plan, step, prompt) -> bytes:
        plans = self.worker.plans
        name, key = self.attempt_name(plans, plan, step, prompt.kind, prompt.round)
        try:
            attempt = plans.ensure_step(plan.id, name, key)
        except ValueError:
            raise IntegrationError("The recorded repair has different inputs") from None
        if attempt.state in {StepState.PENDING, StepState.RUNNING, StepState.WAITING}:
            self.worker.step(plan.id, name, lambda item: self.prepare(item, prompt),
                             lambda item: self.handoff(item, prompt))
            attempt = plans.step(plan.id, name)
        result = (attempt.result or {}) if attempt and attempt.state == StepState.DONE else {}
        metadata = result.get("handoff")
        if result.get("status") == IntegrationResult.COMPLETED.value and isinstance(metadata, dict):
            return self.read_patch(prompt, metadata)
        if attempt and attempt.state == StepState.PENDING:
            # Requeued uncharged: not started (no time left, the model unreachable). A later run repairs it.
            raise RepairNotConfirmed(StepState.WAITING, f"{prompt.kind} repair waits for a later run")
        state = StepState.FAILED if attempt and attempt.state == StepState.FAILED else StepState.BLOCKED
        raise RepairNotConfirmed(state, f"{prompt.kind} repair not confirmed")


class ForgePublication:
    """Use the already authorised forge adapter; this adapter never approves or merges a PR."""

    def __init__(self, forge, mirror, fork, runner=run, *, plans):
        self.plans = plans
        if remote_key(fork.repository) != remote_key(f"https://github.com/{forge.repository}.git"):
            raise IntegrationError("The forge does not belong to the recorded fork repository")
        self.forge, self.mirror, self.runner = forge, mirror, runner
        self.pull = forge.publication(fork.integration_branch, fork.branch, new_policy=self.require_new_base, plans=plans)

    @staticmethod
    def require_new_base(publication, default):
        if publication.base != default:
            raise BaseBranchUnavailable("Record the current default branch in forkBranches")
        publication.base_head()

    def numbered(self, commit, checkpoint, record):
        number = checkpoint.number
        try:
            pull = self.pull.pending_status(number)
            return self.pull.confirm_delivery(pull, commit)
        except PushRejected as error:
            record(refused=error_text(error))
            raise
        except VisibilityLag:
            polls = checkpoint.number_polls + 1
            if polls < MAX_REF_OBSERVATIONS:
                record(number_polls=polls)
                raise
            action = f"Verify pull request #{number} and its tested head; GitHub did not confirm publication"
            record(number_polls=polls, refused=action)
            raise PushRejected(action) from None

    def publish(self, commit, title, body, checkpoint, record, guard):
        def remember(number):
            record(number=number)

        def reserve(**fields):
            guard()
            record(**fields)

        if checkpoint.number is not None:
            return self.numbered(commit, checkpoint, record)
        delivered = checkpoint.delivered
        if not delivered and checkpoint.push_attempts:
            delivered = self.forge.remote_head(checkpoint.branch) == commit
            if not delivered:
                # The last reply could have been lost. Reconcile both the ref and PR before refusing.
                existing = self.pull.find(commit, remember=remember)
                if existing is not None:
                    return existing
                if checkpoint.push_attempts >= MAX_PUSH_ATTEMPTS:
                    action = "Verify the Engineer branch: Git did not confirm delivery after guarded retries"
                    record(refused=action)
                    raise PushRejected(action)
        if not delivered:
            try:
                existing = self.pull.push(self.mirror.path, self.runner, commit, remember=remember,
                                          before_write=lambda: reserve(push_attempts=checkpoint.push_attempts + 1))
                if existing is not None:
                    return existing
            except PushUnavailable:
                record(push_attempts=checkpoint.push_attempts)
                raise
            except PushRejected as error:
                record(refused=error_text(error))
                raise
        if not checkpoint.delivered:
            record(delivered=True)
        try:
            def record_create(attempted):
                if attempted:
                    guard()
                record(create_attempted=attempted)

            creation = CreateReservation(self.plans, checkpoint.create_attempted, record_create, guard)
            return self.pull.bind(commit, lambda: (title, body), delivered=True, remember=remember, creation=creation)
        except (BranchMissing, BranchMoved, HeadNotVisible):
            # A create GitHub refused because it cannot yet see the pushed head is another completed lagging read.
            polls = checkpoint.ref_polls + 1
            if polls < MAX_REF_OBSERVATIONS:
                record(ref_polls=polls)
                raise
            action = "Restore the tested Engineer branch before resetting the plan; its ref did not report the tested commit"
            record(ref_polls=polls, refused=action)
            raise PushRejected(action) from None
        except CreateLag:
            polls = checkpoint.create_polls + 1
            if polls < CREATE_POLLS:
                record(create_polls=polls)
                raise
            action = "Verify or restore the pull request before resetting the plan; if absent, open it at the tested head for adoption"
            record(create_polls=polls, refused=action)
            raise CreateRejected(action) from None
        except CreateRejected as error:
            record(refused=error_text(error))
            raise

    def status(self, number):
        return self.pull.status(number)

    def advance(self, published: Pull, commit: str) -> Pull:
        """Advance the same open PR from its recorded tip to a separately checked commit.

        This only changes the forge ref. A future caller must obtain fresh checks and review for the
        new head and record its own plan evidence; prepare, publish and follow never call this method.
        """
        previous, commit = commit_sha(published.commit), commit_sha(commit)
        current = self.pull.status(published.number)
        if published.state != "open" or current.state != "open" or current.commit not in {previous, commit}:
            raise IntegrationError("The open pull request no longer names the recorded publication")
        self.pull.push(self.mirror.path, self.runner, commit, previous=previous)
        updated = self.pull.status(published.number)
        if updated.state != "open" or updated.commit != commit:
            raise IntegrationError("The pull request did not confirm the advanced head")
        return updated

def _checked(result, action):
    if not result.ok:
        raise IntegrationError(f"Git did not confirm {action} (exit {result.returncode})")
    return result.stdout.strip()


def _ancestor(objects, first, second):
    result = objects("merge-base", "--is-ancestor", first, second)
    if result.returncode not in (0, 1):
        raise IntegrationError("Git could not establish ancestry for the integration")
    return result.ok


def _safe_prompt_text(value, limit):
    return "".join(c if c.isprintable() or c in "\n\t" else " " for c in value)[:limit]


class CheckBatch(NamedTuple):
    summary: dict
    environment: bool
    tails: tuple[str, ...]
    reason: str | None


@dataclass
class Preparation:
    engine: object
    plan: object
    fork: Fork
    context: StepContext
    required: tuple
    worktree: Path
    rounds: int = 0
    checks: list = field(default_factory=list)
    repaired: set = field(default_factory=set)

    @cached_property
    def guard(self):
        return self.engine._repair_guard(self.fork, self.required)

    def repair(self, kind, paths=(), diagnostics=()):
        self.rounds += 1
        prompt = self.engine._prompt(self.fork, self.worktree, kind, self.rounds, paths, diagnostics)
        self.repaired.update(self.engine._apply(self, prompt))

    def result(self, state, **values):
        build = partial(Outcome.blocked, operator=False) if state is StepState.BLOCKED else partial(Outcome, state)
        return build({"repairs": self.rounds, "checks": self.checks, "repairPaths": sorted(self.repaired),
                               **values})


def _check_batch(receipts) -> CheckBatch:
    """Check receipts are evidence, not instructions. Keep the durable result bounded."""
    rows = tuple(receipts)
    failed = [row for row in rows if row.outcome != "exited" or row.exit_code != 0]
    summary = {"run": len(rows), "failed": len(failed), "failures": [_safe_prompt_text(row.name, 64) for row in failed[:8]]}
    reason = ("Required network checks cannot be run during offline integration"
              if any(row.outcome == "notRun" for row in rows) else None)
    environment = any(row.outcome != "exited" or row.exit_code in {126, 127} for row in failed)
    tails = tuple(_safe_prompt_text((row.tail or "")[-MAX_TAIL:], MAX_TAIL) for row in failed[:4])
    return CheckBatch(summary, environment, tails, reason)


class RepairNotConfirmed(IntegrationError):
    def __init__(self, state, reason):
        super().__init__(reason)
        self.state = state


def failure(error):
    if isinstance(error, ForgeError):
        return forge_outcome(error, "fork")
    if isinstance(error, RepairNotConfirmed):
        state = error.state
    else:
        state = StepState.BLOCKED if isinstance(error, IntegrationError) else StepState.FAILED
    result = {"reason": str(error) if isinstance(error, IntegrationError) else type(error).__name__}
    return Outcome.blocked(result, operator=False) if state is StepState.BLOCKED else Outcome(state, result)


INTEGRATION_FAILURES = (IntegrationError, ForgeError, OSError, ValueError)


def _patch_paths(raw):
    """Read Git's NUL-delimited patch listing, including both names of a rename."""
    fields = iter(raw.split(b"\0")[:-1])
    paths = set()
    try:
        for field in fields:
            _, _, path = field.split(b"\t", 2)
            paths.update(os.fsdecode(value) for value in ((path,) if path else (next(fields), next(fields))))
    except (ValueError, StopIteration):
        raise IntegrationError("Git returned an invalid repair path listing") from None
    if not paths or len(json.dumps(sorted(paths))) > 4096:
        raise IntegrationError("The repair path listing is empty or exceeds its bound")
    return paths


class Integrator:
    def __init__(self, store, mirror, scratch, *, state_dir, forge, repair, check_workspace, check_runner=run_check,
                 runner=run, verify_scratch=bounded_scratch):
        self.store, self.mirror = store, mirror
        self.scratch = verify_scratch(scratch, state_dir)
        self.repair, self.runner = repair, runner
        self.check_workspace, self.check_runner = check_workspace, check_runner
        self.forge = forge

    def _required_checks(self, fork):
        defaults = installer_checks() if fork.component == "subspace" else ()
        found = {}
        for commit in (fork.head, fork.upstream):
            text, why = commit_file(self.mirror.objects, commit, CHECK_MANIFEST, MANIFEST_BYTES)
            if why is not None:
                raise IntegrationError("Could not read the pinned check declaration")
            try:
                declared = parse_checks(text) if text is not None else ()
            except ValueError:
                raise IntegrationError("Invalid pinned integration check declaration") from None
            for check in declared:
                if found.setdefault(check.name, check) != check:
                    raise IntegrationError("Pinned commits disagree on a required integration check")
        checks = (*named_checks("installer", defaults), *named_checks("fork", found.values()))
        if not checks:
            raise IntegrationError("No required integration checks are declared for this component")
        if len(checks) > MAX_CHECKS:
            raise IntegrationError("Too many required integration checks are declared for this component")
        return checks

    @contextmanager
    def _projection(self, commit):
        with self.scratch.tempdir("engineer-tracked-") as root:
            checkout = root / "source"
            checkout.mkdir()
            self.scratch.require(checkout)
            env = {**OFFLINE_ENV, "GIT_INDEX_FILE": str(root / "index")}
            for args in (("read-tree", commit), ("checkout-index", "--all", f"--prefix={checkout}/")):
                _checked(git(self.runner, self.mirror.path, *args, work_tree=checkout,
                             config=OFFLINE_GIT, env=env, grouped=True), "the tracked check projection")
            yield checkout

    def _check_commit(self, commit, required):
        with self._projection(commit) as checkout:
            return _check_batch(run_check_group(required, checkout, self.scratch, self.check_workspace, self.check_runner))

    def _git(self, worktree, *args, binary=False, config=(), stamp=None):
        # Commands such as git apply resolve paths from the process directory,
        # even when Git is given an explicit work tree.
        def in_worktree(argv, *args, **kwargs):
            return self.runner([argv[0], "-C", str(worktree), *argv[1:]], *args, **kwargs)

        return git(in_worktree, worktree / ".git", *args, work_tree=worktree, config=(*OFFLINE_GIT, *config),
                   env={**OFFLINE_ENV, "GIT_LITERAL_PATHSPECS": "1", **(stamp or {})},
                   grouped=True, binary=binary)

    def _checkout_path(self, component, checkpoint):
        # A successor may reclaim an earlier plan's preparation. A changed pin gets a separate
        # directory even before its new checkpoint is durable.
        owner_id = checkpoint.owner.rsplit("/", 2)[1]
        return self.scratch.path / f"plan-{owner_id}-{component}-{checkpoint.pins}"

    def _worktree(self, plan, fork, checkpoint):
        self.scratch.require(self.scratch.path)
        path = self._checkout_path(fork.component, checkpoint)
        objects = self.mirror.objects
        ref = f"refs/heads/{fork.integration_branch}"
        prefix = f"refs/engineer/preparation/{fork.integration_branch}/"
        owner = checkpoint.owner
        owners = _checked(objects("for-each-ref", "--format=%(refname)", prefix), "the preparation owner").splitlines()
        previous = objects("show-ref", "--verify", "--hash", ref)
        marker = objects("rev-parse", "--verify", owner)
        recorded = owners == [owner] and marker.ok and marker.stdout.strip() == fork.head
        if (previous.ok or owners) and not recorded:
            raise IntegrationError("The integration branch has no matching preparation owner")
        if path.exists() or path.is_symlink():
            if (not recorded or path.resolve(strict=True) != path
                    or _checked(self._git(path, "symbolic-ref", "HEAD"), "retry branch") != ref):
                raise IntegrationError("An interrupted integration checkout needs reconciliation")
            self.scratch.require(path)
            _checked(objects("worktree", "remove", "--force", "--", str(path)), "reclaiming a recorded failed checkout")
        elif recorded:
            # A reboot loses tmpfs but leaves Git's registration. Remove only this owner's missing path.
            objects("worktree", "remove", "--force", "--", str(path))
        if previous.ok:
            if not recorded:
                raise IntegrationError("An interrupted integration branch needs reconciliation")
            _checked(objects("update-ref", "-d", ref, commit_sha(previous.stdout.strip())), "resetting a recorded branch")
        if not recorded:
            _checked(objects("update-ref", owner, fork.head, ""), "recording the preparation owner")
        _checked(objects("worktree", "add", "--no-track", "-b", fork.integration_branch, str(path), fork.head),
                 "creation of the integration checkout")
        try:
            if not path.is_dir() or path.resolve(strict=True) != path:
                raise IntegrationError("The private integration checkout is unavailable")
            self.scratch.require(path)
            if _checked(self._git(path, "symbolic-ref", "HEAD"), "the checkout branch") != ref:
                raise IntegrationError("The integration checkout does not name its owned branch")
        except (IntegrationError, OSError, ValueError):
            # Do not let a cleanup cross a substituted symlink or an unverified filesystem.
            if path.is_dir() and path.resolve(strict=True) == path:
                self.scratch.require(path)
                _checked(objects("worktree", "remove", "--force", "--", str(path)), "reclaiming the invalid checkout")
            raise
        return path

    def _prompt(self, fork, worktree, kind, round_number, paths=(), diagnostics=()):
        objects = self.mirror.objects
        fork_range, upstream_range = (f"{fork.upstream_base}..{end}" for end in (fork.head, fork.upstream))
        return RepairPrompt(kind, round_number, worktree, tuple(paths[:MAX_PROMPT_PATHS]), diagnostics,
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", fork_range), "fork history"), 2048),
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", upstream_range), "upstream history"), 2048),
                            _safe_prompt_text(_checked(objects("diff", "--stat", fork.upstream_base, fork.head), "fork diff"), 4096))

    def _repair_guard(self, fork, required):
        objects = self.mirror.objects
        links = set()
        sources = []
        try:
            invocations = tuple(filter(None, (make_invocation(check) for _, check in required)))
        except ValueError as error:
            raise IntegrationError(str(error)) from None
        directories = {directory for directory, _ in invocations}
        for commit in (fork.head, fork.upstream):
            listed = objects("ls-tree", "-r", "-z", commit, binary=True)
            if not listed.ok:
                raise IntegrationError("Could not list pinned makefile definitions")
            entries = [item.split(b"\t", 1) for item in listed.stdout.split(b"\0") if item]
            for meta, raw_path in entries:
                if meta.startswith(b"120000 "):
                    link = os.fsdecode(raw_path)
                    links.add(link)
                    if any(link == directory or directory.startswith(link + "/") for directory in directories):
                        raise IntegrationError("A symbolic make directory needs independent repair review")
            paths = tuple(os.fsdecode(path) for _, path in entries)

            def read(path, commit=commit):
                text, why = commit_file(objects, commit, path, MANIFEST_BYTES)
                if why is not None or text is None:
                    raise IntegrationError("Could not safely read a pinned makefile definition")
                return text

            sources.append((paths, read))
        try:
            guard = protected_paths((check for _, check in required), sources=sources)
            if any(map(guard, links)):
                raise IntegrationError("A symbolic check path needs independent repair review")
            return guard
        except ValueError as error:
            raise IntegrationError(str(error)) from None

    def _apply(self, preparation, prompt):
        context = preparation.context
        guard = preparation.guard
        with self.scratch.tempdir("engineer-repair-") as scope:
            projection = scope / "source"
            shutil.copytree(prompt.worktree, projection, symlinks=True, ignore=shutil.ignore_patterns(".git"))
            self.scratch.require(projection)
            patch_bytes = self.repair(preparation.plan, context.name, replace(prompt, worktree=projection))
            if not self.store.owns_step_claim(preparation.plan.id, context.name, context.digest, context.token):
                raise IntegrationError("The repair's parent claim was retired before patch import")
            if not isinstance(patch_bytes, bytes) or not 1 <= len(patch_bytes) <= MAX_PATCH:
                raise IntegrationError("The repair patch is empty or exceeds its bound")
            if any(line.startswith((b"rename from ", b"rename to ", b"copy from ", b"copy to "))
                   for line in patch_bytes.splitlines()):
                raise RepairNotConfirmed(StepState.BLOCKED, "Express a repair rename as a deletion and addition")
            with NamedTemporaryFile(dir=scope) as patch:
                patch.write(patch_bytes)
                patch.flush()
                listing = self._git(prompt.worktree, "apply", "--numstat", "-z", "--", patch.name, binary=True)
                if not listing.ok:
                    raise IntegrationError("Git could not inspect the repair patch")
                touched = _patch_paths(listing.stdout)
                if any(map(guard, touched)):
                    raise RepairNotConfirmed(StepState.BLOCKED, "The repair would change required check definitions")
                if prompt.kind == "conflict" and not set(prompt.paths) <= touched:
                    raise RepairNotConfirmed(StepState.BLOCKED, "The repair did not explicitly resolve every conflict")
                _checked(self._git(prompt.worktree, "apply", "--whitespace=nowarn", "--", patch.name),
                         "application of the repair patch")
        _checked(self._git(prompt.worktree, "add", "--all", "--", *sorted(touched)), "staging the repair")
        if prompt.kind == "conflict":
            if _checked(self._git(prompt.worktree, "ls-files", "--unmerged"), "the repaired index"):
                raise RepairNotConfirmed(StepState.BLOCKED, "Unmerged index entries remain after the repair")
            whitespace = (("core.whitespace", "-blank-at-eol,-blank-at-eof,-space-before-tab"),)
            _checked(self._git(prompt.worktree, "diff", "--cached", "--check", "--", *prompt.paths, config=whitespace),
                     "checking the originally conflicted paths")
        return touched

    def _verify_base(self, fork):
        objects = self.mirror.objects
        if not _ancestor(objects, fork.upstream_base, fork.upstream):
            raise IntegrationError("The recorded upstream base is not on the candidate's history")
        if _ancestor(objects, fork.upstream, fork.head):
            raise IntegrationError("The fork already contains the selected upstream commit")
        base = _checked(objects("merge-base", "--all", fork.head, fork.upstream), "the pinned Git merge base")
        commit_sha(base)
        if base == fork.upstream_base:
            return
        for record in self.store.incorporation_records(fork.component, fork.repository):
            if record.upstream == fork.upstream_base and record.proven(objects, base, fork.head, fork.upstream):
                return
        raise IntegrationError("A non-ancestor upstream base needs a verified merge proof")

    def _merge_commit(self, worktree, fork, message, stamp):
        tree = _checked(self._git(worktree, "write-tree"), "the resolved merge tree")
        merged = _checked(self._git(worktree, "commit-tree", tree, "-p", fork.head, "-p", fork.upstream,
                                   "-m", message, stamp=stamp), "the explicit-base merge commit")
        _checked(self._git(worktree, "update-ref", f"refs/heads/{fork.integration_branch}",
                           commit_sha(merged), fork.head), "advancing the integration branch")

    def _prepare(self, plan, fork, context, checkpoint):
        required = self._required_checks(fork)
        self._verify_base(fork)
        worktree = self._worktree(plan, fork, checkpoint)
        preparation = Preparation(self, plan, fork, context, required, worktree)
        uncertain = False
        try:
            return self._prepare_checkout(preparation)
        except (GroupUncertain, RetryableStoreError, StoreNeedsReconciliation, Terminated):
            uncertain = True
            raise  # Recovery will reclaim the checkout; do not launch cleanup Git during a refusal or cancellation.
        finally:
            if not uncertain:
                _checked(self.mirror.objects("worktree", "remove", "--force", "--", str(worktree)),
                         "removal of the integration checkout")

    def _prepare_checkout(self, preparation) -> Outcome:
        fork, worktree = preparation.fork, preparation.worktree
        message = (f"Integrate upstream {fork.component}\n\nUpstream-Base: {fork.upstream_base}\n"
                   f"Upstream-Commit: {fork.upstream}\nEngineer-Pins: {fork.pins}")
        try:
            # The explicit-base plumbing leaves a repairable index on both older Git and current Git.
            merge = self._git(worktree, "merge-recursive", fork.upstream_base, "--", fork.head, fork.upstream)
            if not merge.ok:
                conflicts = self._git(worktree, "diff", "--name-only", "--diff-filter=U", "-z")
                if merge.returncode != 1 or not conflicts.ok or not conflicts.stdout:
                    raise IntegrationError("Git could not start the pinned merge")
                paths = tuple(path for path in conflicts.stdout.split("\0") if path)
                if len(paths) > MAX_PROMPT_PATHS:
                    raise IntegrationError("Too many unresolved paths for a single repair")
                preparation.repair("conflict", paths)
            # The branch is shared by pin digest. A local plan ID or wall clock would
            # give identical integrations different heads on two independent fleets.
            when = _checked(self._git(worktree, "log", "-1", "--format=%cI", fork.upstream), "upstream date")
            stamp = {"GIT_AUTHOR_DATE": when, "GIT_COMMITTER_DATE": when}
            self._merge_commit(worktree, fork, message, stamp)
            for remaining in (1, 0):
                head = commit_sha(_checked(self._git(worktree, "rev-parse", "HEAD"), "the candidate head"))
                batch = self._check_commit(head, preparation.required)
                preparation.checks.append(batch.summary)
                if not batch.summary["failed"]:
                    return preparation.result(StepState.DONE, testedHead=head)
                if batch.environment:
                    return preparation.result(StepState.BLOCKED, reason=batch.reason or "check environment")
                if not remaining:
                    return preparation.result(StepState.FAILED, reason="repair budget exhausted")
                preparation.repair("check", diagnostics=batch.tails)
                _checked(self._git(worktree, "commit", "-m", "fix: preserve fork behaviour after integrating upstream",
                                   stamp=stamp),
                         "the check repair commit")
        except INTEGRATION_FAILURES as error:
            outcome = failure(error)
            if isinstance(error, RepairNotConfirmed) and error.state is StepState.WAITING:
                outcome = deferred(outcome, preparation.context.previous.result)
            return replace(outcome, result=preparation.result(outcome.state, **(outcome.result or {})).result)

    def _checkpoint(self, plan, fork, context):
        saved = Checkpoint.load(context.previous.external)
        if saved and saved.matches(fork):
            return saved
        # A base refresh can revisit an earlier pin. Recover its tested head or PR, never republish a new head.
        history = (context.previous.external or {}).get("earlier", {})
        if fork.pins in history:
            earlier = Checkpoint.load({"integration": history[fork.pins]})
            if earlier and earlier.matches(fork):
                if saved:
                    self._retire_owner(saved, fork)
                return earlier
        predecessor = plan.target[fork.component].get("replacesPlan")
        previous = None
        if type(predecessor) is int and 0 < predecessor < plan.id:
            old = self.store.get(predecessor)
            if old and old.scope == plan.scope and old.state is PlanState.SUPERSEDED:
                step = self.store.step(old.id, context.name)
                if step:
                    previous = Checkpoint.load(step.external)
                if previous is None and fork.component in fork_inputs(old.base) and fork.component in old.target:
                    previous = Checkpoint.prepare(old.id, Fork.from_plan(old, fork.component))
        if saved:
            self._retire_owner(saved, fork)
        if previous and previous.matches(fork):
            return previous  # Reclaim the predecessor's checkpoint and owner; the lease still applies.
        if previous:
            self._retire_owner(previous, fork)
        return Checkpoint.prepare(plan.id, fork)

    def _retire_owner(self, saved, fork):
        if saved.repository != fork.repository:
            return  # This is not the other repository's work store.
        objects = self.mirror.objects
        marker = objects("rev-parse", "--verify", saved.owner)
        if not marker.ok or marker.stdout.strip() != saved.fork_head:
            return
        path = self._checkout_path(fork.component, saved)
        ref = f"refs/heads/{saved.branch}"
        if path.exists() or path.is_symlink():
            self.scratch.require(path)
            if path.resolve(strict=True) != path or _checked(self._git(path, "symbolic-ref", "HEAD"), "owner branch") != ref:
                raise IntegrationError("The retired integration checkout needs reconciliation")
            _checked(objects("worktree", "remove", "--force", "--", str(path)), "retiring the old checkout")
        if saved.phase is not Phase.PREPARE:
            _checked(objects("update-ref", "-d", saved.owner, saved.fork_head), "retiring the old preparation owner")

    def __call__(self, plan, fork, context) -> Outcome:
        """Advance one phase for a changed Fork from Fork.preflight; the planner settles its claim."""
        checkpoint = None
        previous = context.previous.result or {}
        prior = context.previous.external or {}

        def record(**fields):
            nonlocal checkpoint
            changed = replace(checkpoint, **fields)
            if context.save is not None and not context.save(self._external(changed, prior)):
                raise IntegrationError("The integration step no longer holds its publication claim")
            checkpoint = changed

        try:
            checkpoint = self._checkpoint(plan, fork, context)
            if checkpoint.phase is Phase.PREPARE:
                outcome = self._prepare(plan, fork, context, checkpoint)
                if outcome.state is StepState.DONE:
                    prepared = outcome.result
                    checkpoint = replace(checkpoint, phase=Phase.PUBLISH, tested_head=prepared["testedHead"],
                                         checks_run=prepared["checks"][-1]["run"],
                                         repair_paths=tuple(prepared["repairPaths"]))
                    outcome = replace(outcome, state=StepState.WAITING)
            else:
                publication = ForgePublication(self.forge, self.mirror, fork, runner=self.runner, plans=context.store)
                if checkpoint.phase is Phase.PUBLISH:
                    if checkpoint.refused is not None and context.previous.attempts == 0:
                        # Attempts can reset on unrelated inputs. An attempted POST is still reserved.
                        renewed_window = not (checkpoint.create_attempted or checkpoint.number)
                        record(refused=None, push_attempts=0, create_polls=0, ref_polls=0, number_polls=0,
                               **({"reconcile_started": None, "reconcile_passes": 0} if renewed_window else {}))
                    if checkpoint.refused is not None:
                        raise PushRejected(checkpoint.refused)

                    # Before the first write there is no delivery to reconcile.
                    if not (checkpoint.push_attempts or checkpoint.delivered or checkpoint.create_attempted
                            or checkpoint.number):
                        checkpoint = replace(checkpoint, reconcile_started=None, reconcile_passes=0)

                    def within_budget():
                        if reconciliation_left(checkpoint.reconcile_started, context.store.now()) <= 0:
                            raise ReconciliationUnavailable()

                    now = context.store.now()
                    reserved = checkpoint.create_attempted and checkpoint.number is None
                    if reserved and recovery_due(checkpoint.reconcile_started, now):
                        # A create may have been sent: only a read-only lookup may adopt it, never a second POST.
                        pull = publication.pull.recover(None, checkpoint.tested_head)
                    elif not reserved and expired(checkpoint.reconcile_started, now):
                        # Nothing was posted, or the PR's number is known: renew the window and run the in-window
                        # flow. Its counters bound every completed read that lags (ref, number and create polls, and
                        # the push allowance); a temporary read failure waits uncharged, as within the window.
                        record(reconcile_started=now, reconcile_passes=1)
                        pull = self._publish(plan, fork, publication, checkpoint, record, within_budget)
                    else:
                        record(**start_reconciliation(checkpoint.reconcile_started, checkpoint.reconcile_passes, now))
                        pull = self._publish(plan, fork, publication, checkpoint, record, within_budget)
                    checkpoint = replace(checkpoint, phase=Phase.FOLLOW, number=pull.number)
                    outcome = Outcome(StepState.WAITING)
                else:
                    outcome = self._follow(fork, publication, checkpoint, record)
        except INTEGRATION_FAILURES as error:
            outcome = failure(error)
            if checkpoint is not None and checkpoint.phase is Phase.PUBLISH and isinstance(error, PublicationPrerequisite):
                # Waiting on a confirmed operator prerequisite is not an unavailable read.
                # Leave the write reservations intact while suspending the I/O window.
                checkpoint = replace(checkpoint, reconcile_started=None, reconcile_passes=0)
        if checkpoint is not None and checkpoint.phase is Phase.PUBLISH:
            outcome = bound_reconciliation(outcome, checkpoint.reconcile_started, context.store.now())
        result = {key: previous[key] for key in ("repairs", "checks", "repairPaths", "firstFailure") if key in previous}
        if checkpoint and checkpoint.tested_head:
            result.update(testedHead=checkpoint.tested_head)
        if checkpoint and checkpoint.number:
            result.update(number=checkpoint.number)
        result.update(outcome.result or {})
        if outcome.state in {StepState.BLOCKED, StepState.FAILED} and "firstFailure" not in result:
            details = {key: result[key] for key in ("reason", "retest") if key in result}
            if checkpoint and not checkpoint.tested_head and "checks" in result:
                details["checks"] = result["checks"]
            if details:
                result["firstFailure"] = details
        external = prior
        if checkpoint:
            try:
                external = self._external(checkpoint, prior)
            except ValueError:
                return Outcome.blocked({"reason": "Fork checkpoint history needs reconciliation"},
                                       context.previous.external, operator=True)
        return replace(outcome, result=result, external=external or None)

    @staticmethod
    def _external(checkpoint, prior):
        earlier = dict(prior.get("earlier", {}))
        saved = prior.get("integration")
        if saved and saved["pins"] != checkpoint.pins:
            earlier[saved["pins"]] = saved
        earlier.pop(checkpoint.pins, None)
        external = checkpoint.external()
        if earlier:
            external["earlier"] = earlier
            encoded(external)
        return external

    def _publish(self, plan, fork, publication, prepared, record, guard):
        commit = prepared.tested_head
        ref = f"refs/heads/{prepared.branch}"
        if _checked(self.mirror.objects("rev-parse", "--verify", f"{ref}^{{commit}}"), "publication branch") != commit:
            raise IntegrationError("The integration branch no longer names the tested commit")
        title = f"Integrate upstream {fork.component}"
        count = prepared.checks_run
        listing = "".join(f"    {json.dumps(path)}\n" for path in prepared.repair_paths) or "None.\n"
        body = (f"Integrate upstream `{fork.upstream}` from `{fork.upstream_base}`.\n\n"
                f"Preserve fork behaviour; all {count} local checks passed on `{commit}`.\n\n"
                f"Files changed by repair:\n\n{listing}\n"
                f"Upstream-Base: {fork.upstream_base}\nUpstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}\n")
        pull = publication.publish(commit, title, body, prepared, record, guard)
        if pull.commit != commit:
            raise IntegrationError("The pull request does not name the tested head")
        return pull

    def _follow(self, fork, publication, checkpoint, record):
        pull = publication.status(checkpoint.number)
        tested = checkpoint.tested_head
        if pull.commit != tested:
            raise IntegrationError("The pull request head changed after testing")
        if pull.state != "merged":
            if pull.state == "open":
                return Outcome(StepState.WAITING, {"state": pull.state}, retry_after=60)
            return Outcome.blocked({"state": pull.state, "action": f"Reopen pull request #{pull.number} after review"},
                                   operator=True)
        objects = self.mirror.objects
        try:
            evidence = merge_record(pull, objects, base_head=publication.pull.base_head(),
                                    tested_head=tested, plan_upstream=fork.upstream)
        except MergeNotMirrored as error:
            # A squash, or a later base commit, can land between this run's mirror refresh and the forge reads. The
            # next run refreshes the mirror first; each read of a commit the mirror lacks counts, and the last one fails.
            polls = min(checkpoint.merge_polls + 1, MAX_REF_OBSERVATIONS)
            record(merge_polls=polls)
            if polls < MAX_REF_OBSERVATIONS:
                raise
            raise ForgeError(str(error)) from None
        merged = evidence["mergedCommit"]
        if not evidence["testedTreeMatches"]:
            batch = self._check_commit(merged, self._required_checks(fork))
            evidence["retest"] = batch.summary
            if batch.summary["failed"]:
                return Outcome.blocked(evidence, operator=False) if batch.environment else Outcome(StepState.FAILED, evidence)
            if not clean_landing(objects, tested, merged):
                return Outcome.blocked({**evidence, "incorporationVerified": False,
                                        "reason": "Merged tree differs from clean integration on its parent"}, operator=False)
            evidence.update(incorporatedUpstream=fork.upstream, upstreamEvidence="clean parent integration and retest")
        return Outcome(StepState.DONE, {**evidence, "repository": fork.repository, "upstreamBase": fork.upstream_base,
                                        "incorporationVerified": True}, selected=fork.selected(merged))


def clean_landing(objects, tested, merged):
    """A changed landing is reusable only if its tree equals a clean merge on its actual first parent."""
    parents = _checked(objects("show", "-s", "--format=%P", merged), "the landed commit's parents").split()
    if len(parents) != 1 and (len(parents) != 2 or parents[1] != tested):
        return False
    expected = objects("merge-tree", "--write-tree", "--no-messages", commit_sha(parents[0]), tested)
    actual = _checked(objects("rev-parse", "--verify", f"{merged}^{{tree}}"), "the landed tree")
    return expected.ok and expected.stdout.strip() == actual
