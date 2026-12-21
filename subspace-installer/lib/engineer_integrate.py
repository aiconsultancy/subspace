"""Prepare, publish and follow one pinned fork integration; no live entry point.

The caller holds updates.lock and the fork's work-store lock. Checks run in
disposable sandbox projections. The trusted repair adapter exports a read-only
view to its own sandbox and returns a patch; it never exposes Git metadata or
allows the model to write to the supervisor's checkout.
"""

from dataclasses import dataclass, replace
from pathlib import Path
import re
import shutil
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Literal, Protocol

from engineer_checks import read_checks, run_check
from engineer_forge import ForgeError, Pull, branch_ref, commit_sha, merge_record
from engineer_git import git, run
from engineer_integration import IntegrationResult, IntegrationWorker
from engineer_model import ENGINEER_PATH
from engineer_pair import _bounded_scratch, _named, _run_group, default_checks
from engineer_plan_model import IN_FLIGHT, StepState
from engineer_plans import digest
from git_source import remote_key


MAX_REPAIRS = 2
MAX_PATCH = 256 * 1024
MAX_TAIL = 1024
MAX_PROMPT_PATHS = 64
RETRY_DELAYS = (3600, 21600)
COMPONENT = re.compile(r"[a-z][a-z0-9-]{0,31}")
OFFLINE_GIT = (("protocol.allow", "never"), ("commit.gpgSign", "false"), ("rerere.enabled", "false"),
               ("user.name", "Subspace Engineer"), ("user.email", "engineer@example.com"))


class IntegrationError(RuntimeError):
    """The supervisor cannot safely advance this integration."""


@dataclass(frozen=True)
class Fork:
    component: str
    repository: str
    branch: str
    head: str
    upstream_base: str
    upstream: str

    def __post_init__(self):
        if not COMPONENT.fullmatch(self.component):
            raise ValueError("Invalid integration component name")
        branch_ref(self.branch)
        for value in (self.head, self.upstream_base, self.upstream):
            commit_sha(value)
        if self.upstream == self.upstream_base:
            raise ValueError("Integration needs a new upstream commit")

    @property
    def integration_branch(self):
        return f"engineer/upstream-{self.component}-{self.upstream[:12]}"

    def plan(self, store, scope):
        """A different upstream commit creates a new plan, not a retarget."""
        target = {self.component: {"repo": self.repository, "commit": self.upstream}}
        base = {self.component: {"forkHead": self.head, "upstreamBase": self.upstream_base, "branch": self.branch}}
        return store.create(scope, target, base)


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


@dataclass(frozen=True)
class RepairResult:
    status: Literal["patch", "blocked", "failed"]
    patch: bytes = b""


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

    def __call__(self, plan, step, prompt):
        name = f"{step}:repair-{prompt.round}"
        key = digest([plan.target, plan.base, step, prompt.kind, prompt.round])
        plans = self.worker.plans

        def find():
            return next((row for row in plans.steps(plan.id) if row.name == name), None)

        attempt = find()
        if attempt is None:
            plans.evaluate(plan.id, {name: key})
        elif attempt.input_digest != key:
            raise IntegrationError("The recorded repair has different inputs")
        elif attempt.state in {StepState.FAILED, StepState.BLOCKED}:
            return RepairResult("failed")
        if attempt is None or attempt.state != StepState.DONE:
            self.worker.step(plan.id, name, lambda item: self.prepare(item, prompt),
                             lambda item: self.handoff(item, prompt))
            attempt = find()
        if attempt is None or attempt.state != StepState.DONE or not attempt.result:
            return RepairResult("failed" if attempt is not None and attempt.state == StepState.FAILED else "blocked")
        metadata = attempt.result.get("handoff")
        if attempt.result.get("status") != IntegrationResult.COMPLETED.value or not isinstance(metadata, dict):
            return RepairResult("blocked")
        return RepairResult("patch", self.read_patch(prompt, metadata))


class Publication(Protocol):
    def publish(self, worktree: Path, branch: str, commit: str, title: str, body: str) -> Pull: ...
    def status(self, number: int) -> Pull: ...
    def default_head(self) -> str: ...


class ForgePublication:
    """Use the already authorised forge adapter; this adapter never approves or merges a PR."""

    def __init__(self, forge, mirror, fork, runner=run):
        if remote_key(fork.repository) != remote_key(f"https://github.com/{forge.repository}.git"):
            raise IntegrationError("The forge does not belong to the recorded fork repository")
        self.forge, self.mirror, self.runner = forge, mirror, runner
        self.pull = forge.publication(fork.integration_branch, fork.branch)

    def publish(self, worktree, branch, commit, title, body):
        self.forge.push(self.mirror.path, self.runner, branch, commit)
        return self.pull.find_or_create(commit, title, body)

    def status(self, number):
        return self.pull.status(number)

    def default_head(self):
        return self.forge.default_head()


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


def _check_batch(worktree, execute):
    """Check receipts are evidence, not instructions. Keep the durable result bounded."""
    rows = tuple(execute(worktree))
    if not rows or len(rows) > 96:
        raise IntegrationError("Expected a non-empty bounded check result")
    failed = [row for row in rows if row.status != "exited" or row.exit_code != 0]
    summary = {"run": len(rows), "failed": len(failed),
               "failures": [_safe_prompt_text(row.name, 64) for row in failed[:8]]}
    environment = any(row.status != "exited" or row.exit_code in {126, 127} for row in failed)
    tails = tuple(_safe_prompt_text((row.tail or "")[-MAX_TAIL:], MAX_TAIL) for row in failed[:4])
    return summary, environment, tails


class Integrator:
    def __init__(self, store, mirror, scratch, *, state_dir, repair, check_workspace=None, checks=None, runner=run,
                 verify_scratch=_bounded_scratch, stat=Path.stat):
        if checks is None and check_workspace is None:
            raise ValueError("An integration needs a trusted check workspace provider")
        self.store, self.mirror = store, mirror
        self.scratch, self.device = verify_scratch(scratch, state_dir)
        self.stat = stat
        self.checks, self.repair, self.runner = checks, repair, runner
        self.check_workspace = check_workspace

    def _checks(self, fork, checkout):
        if self.checks is not None:
            return self.checks(checkout)
        defaults = (default_checks(shellcheck=shutil.which("shellcheck", path=ENGINEER_PATH) is not None)
                    if fork.component == "subspace" else ())
        checks = (*_named("installer", defaults), *_named("fork", read_checks(checkout)))
        return _run_group(checks, checkout, self.scratch, self.device, self.stat, self.check_workspace, run_check)

    def _same_device(self, path):
        if self.stat(path).st_dev != self.device:
            raise IntegrationError("The integration workspace moved off its verified scratch filesystem")

    def _git(self, worktree, *args, binary=False):
        # Commands such as git apply resolve paths from the process directory,
        # even when Git is given an explicit work tree.
        def in_worktree(argv, *args, **kwargs):
            return self.runner([argv[0], "-C", str(worktree), *argv[1:]], *args, **kwargs)

        return git(in_worktree, worktree / ".git", *args, work_tree=worktree, config=OFFLINE_GIT,
                   env={"GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1"}, grouped=True, binary=binary)

    def _worktree(self, plan, fork, *, create=False):
        self._same_device(self.scratch)
        path = self.scratch / f"plan-{plan.id}-{fork.component}"
        if create:
            if path.exists() or path.is_symlink():
                raise IntegrationError("An interrupted integration checkout needs reconciliation")
            objects = self.mirror.objects
            if not _ancestor(objects, fork.upstream_base, fork.head) or not _ancestor(objects, fork.upstream_base, fork.upstream):
                raise IntegrationError("The upstream base must be an ancestor of both integration inputs")
            if _ancestor(objects, fork.upstream, fork.head):
                raise IntegrationError("The fork already contains the selected upstream commit")
            _checked(objects("worktree", "add", "--no-track", "-b", fork.integration_branch, str(path), fork.head),
                     "creation of the integration checkout")
        if not path.is_dir() or path.resolve(strict=True) != path:
            raise IntegrationError("The private integration checkout is unavailable")
        self._same_device(path)
        return path

    def _prompt(self, fork, worktree, kind, round_number, paths=(), diagnostics=()):
        objects = self.mirror.objects
        fork_range, upstream_range = (f"{fork.upstream_base}..{end}" for end in (fork.head, fork.upstream))
        return RepairPrompt(kind, round_number, worktree, tuple(paths[:MAX_PROMPT_PATHS]), diagnostics,
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", fork_range), "fork history"), 2048),
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", upstream_range), "upstream history"), 2048),
                            _safe_prompt_text(_checked(objects("diff", "--stat", fork.upstream_base, fork.head), "fork diff"), 4096))

    def _apply(self, plan, step, prompt, key, claim):
        self._same_device(self.scratch)
        with TemporaryDirectory(prefix="engineer-repair-", dir=self.scratch) as temporary:
            scope = Path(temporary)
            self._same_device(scope)
            projection = scope / "source"
            shutil.copytree(prompt.worktree, projection, symlinks=True, ignore=shutil.ignore_patterns(".git"))
            self._same_device(projection)
            result = self.repair(plan, step, replace(prompt, worktree=projection))
            if not self.store.owns_step_claim(plan.id, step, key, claim):
                raise IntegrationError("The repair's parent claim was retired before patch import")
            if not isinstance(result, RepairResult) or result.status not in {"patch", "blocked", "failed"}:
                raise IntegrationError("The repair adapter returned an invalid result")
            if result.status != "patch":
                return StepState.BLOCKED if result.status == "blocked" else StepState.FAILED
            if not isinstance(result.patch, bytes) or not 1 <= len(result.patch) <= MAX_PATCH:
                raise IntegrationError("The repair patch is empty or exceeds its bound")
            with NamedTemporaryFile(dir=scope) as patch:
                patch.write(result.patch)
                patch.flush()
                _checked(self._git(prompt.worktree, "apply", "--", patch.name), "application of the repair patch")
        _checked(self._git(prompt.worktree, "add", "--all", "--", "."), "staging the repair")
        _checked(self._git(prompt.worktree, "diff", "--cached", "--check"), "checking the repaired stage")
        return None

    def _prepare(self, plan, fork, step, key, claim):
        # A recovered in-progress checkout is not silently reset or sent to the model again.
        worktree = self._worktree(plan, fork, create=True)
        message = (f"Integrate upstream {fork.component}\n\nUpstream-Base: {fork.upstream_base}\n"
                   f"Upstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}")
        merge = self._git(worktree, "merge", "--no-ff", "--no-commit", fork.upstream)
        rounds, checks = 0, []
        if not merge.ok:
            merge_head = self._git(worktree, "rev-parse", "--verify", "MERGE_HEAD")
            conflicts = self._git(worktree, "diff", "--name-only", "--diff-filter=U", "-z")
            if not merge_head.ok or merge_head.stdout.strip() != fork.upstream or not conflicts.ok or not conflicts.stdout:
                raise IntegrationError("Git could not start the pinned merge")
            paths = tuple(path for path in conflicts.stdout.split("\0") if path)
            rounds += 1
            status = self._apply(plan, step, self._prompt(fork, worktree, "conflict", rounds, paths), key, claim)
            if status is not None:
                return status, {"reason": "conflict repair not confirmed", "repairs": rounds, "checks": checks}

        _checked(self._git(worktree, "commit", "-m", message), "the two-parent merge commit")
        parents = _checked(self._git(worktree, "show", "-s", "--format=%P", "HEAD"), "merge parents").split()
        if parents != [fork.head, fork.upstream]:
            raise IntegrationError("The integration commit does not have the two pinned parents")

        repaired_check = False
        while True:
            summary, environment, tails = _check_batch(worktree, lambda checkout: self._checks(fork, checkout))
            checks.append(summary)
            if not summary["failed"]:
                head = _checked(self._git(worktree, "rev-parse", "HEAD"), "the tested head")
                if _checked(self._git(worktree, "status", "--porcelain"), "the tested checkout"):
                    raise IntegrationError("Checks left an uncommitted change in the integration checkout")
                return StepState.DONE, {"testedHead": commit_sha(head), "repairs": rounds, "checks": checks}
            if environment:
                return StepState.BLOCKED, {"reason": "check environment", "repairs": rounds, "checks": checks}
            if rounds >= MAX_REPAIRS or repaired_check:
                return StepState.FAILED, {"reason": "repair budget exhausted", "repairs": rounds, "checks": checks}
            rounds += 1
            repaired_check = True
            status = self._apply(plan, step, self._prompt(fork, worktree, "check", rounds, diagnostics=tails), key, claim)
            if status is not None:
                return status, {"reason": "check repair not confirmed", "repairs": rounds, "checks": checks}
            _checked(self._git(worktree, "commit", "-m", "fix: preserve fork behaviour after integrating upstream"),
                     "the check repair commit")

    def _step(self, plan, fork, stage, fn):
        target = {"repo": fork.repository, "commit": fork.upstream}
        base = {"forkHead": fork.head, "upstreamBase": fork.upstream_base, "branch": fork.branch}
        if plan.target.get(fork.component) != target or plan.base.get(fork.component) != base:
            raise IntegrationError("Integration inputs do not match the recorded plan")
        name = f"{stage}:{fork.component}"
        key = digest([target, base])
        step = next((row for row in self.store.steps(plan.id) if row.name == name), None)
        if step is None:
            self.store.evaluate(plan.id, {name: key})
        elif step.input_digest != key:
            raise IntegrationError("The recorded integration step has different inputs")
        elif step.state == StepState.DONE:
            return step.result
        elif step.state in {StepState.FAILED, StepState.BLOCKED} and step.attempts > len(RETRY_DELAYS):
            return step.result  # Hold after both retry windows until an input changes.
        current = self.store.get(plan.id)
        if current is None or current.state not in IN_FLIGHT:
            return None
        claim = self.store.start_step(plan.id, name, key)
        if claim is None:
            return None
        try:
            state, result = fn(name, key, claim)
        except (IntegrationError, ForgeError, OSError, ValueError) as error:
            state = StepState.BLOCKED
            # Only supervisor-authored error messages may enter the durable plan.
            result = {"reason": str(error) if isinstance(error, IntegrationError) else type(error).__name__}
        attempts = next(row.attempts for row in self.store.steps(plan.id) if row.name == name)
        delay = (RETRY_DELAYS[min(attempts - 1, len(RETRY_DELAYS) - 1)] if state in {StepState.FAILED, StepState.BLOCKED}
                 else 60 if state == StepState.WAITING else 0)
        due = self.store.now() + delay if delay else 0
        selected = result.get("selected") if state == StepState.DONE else None
        if not self.store.finish_step(plan.id, name, key, state, result=result, due=due, claim=claim, selected=selected):
            raise IntegrationError("The integration step claim was retired")
        return result

    def prepare(self, plan, fork):
        return self._step(plan, fork, "integrate", lambda step, key, claim: self._prepare(plan, fork, step, key, claim))

    def _done(self, plan, stage, fork):
        for step in self.store.steps(plan.id):
            if step.name == f"{stage}:{fork.component}" and step.state == StepState.DONE:
                return step.result
        raise IntegrationError(f"The {stage} step has not completed")

    def publish(self, plan, fork, publication: Publication):
        prepared = self._done(plan, "integrate", fork)

        def publish(_step, _key, _claim):
            commit = prepared["testedHead"]
            worktree = self._worktree(plan, fork)
            title = f"Integrate upstream {fork.component}"
            count = prepared["checks"][-1]["run"]
            body = (f"Integrate upstream `{fork.upstream}` from `{fork.upstream_base}`.\n\n"
                    f"Preserve fork behaviour; all {count} local checks passed on `{commit}`.\n\n"
                    f"Upstream-Base: {fork.upstream_base}\nUpstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}\n")
            pull = publication.publish(worktree, fork.integration_branch, commit, title, body)
            if pull.commit != commit:
                raise IntegrationError("The pull request does not name the tested head")
            return StepState.DONE, {"number": pull.number, "testedHead": commit}

        return self._step(plan, fork, "pr", publish)

    def follow(self, plan, fork, publication: Publication, *, retest):
        """Record the reviewed merge; retest a changed tree in an isolated checkout of that exact commit."""
        published = self._done(plan, "pr", fork)

        def follow(_step, _key, _claim):
            pull = publication.status(published["number"])
            if pull.commit != published["testedHead"]:
                raise IntegrationError("The pull request head changed after testing")
            if pull.state != "merged":
                state = StepState.WAITING if pull.state == "open" else StepState.BLOCKED
                return state, {"pullRequest": pull.number, "state": pull.state}
            evidence = merge_record(pull, self.mirror.objects, default_head=publication.default_head(),
                                    tested_head=published["testedHead"], plan_upstream=fork.upstream)
            if not evidence["testedTreeMatches"]:
                checks, environment, _ = _check_batch(evidence["mergedCommit"], retest)
                evidence["retest"] = checks
                if checks["failed"]:
                    return (StepState.BLOCKED if environment else StepState.FAILED), evidence
                evidence.update(incorporatedUpstream=fork.upstream, upstreamEvidence="retested plan")
            return StepState.DONE, {**evidence, "repository": fork.repository, "upstreamBase": fork.upstream_base,
                                    "selected": {fork.component: {"repo": fork.repository,
                                                                  "commit": evidence["mergedCommit"]}}}

        return self._step(plan, fork, "merged", follow)
