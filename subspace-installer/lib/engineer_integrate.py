"""Prepare, publish and follow one pinned fork integration; no live entry point.

The caller holds updates.lock and the fork's work-store lock. Checks run in
disposable sandbox projections. The trusted repair adapter exports a read-only
view to its own sandbox and returns a patch; it never exposes Git metadata or
allows the model to write to the supervisor's checkout.
"""

from contextlib import contextmanager
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import shutil
from tempfile import NamedTemporaryFile
from typing import Literal, NamedTuple, Protocol

from engineer_checks import LIMIT, parse_checks, run_check
from engineer_forge import ForgeError, Pull, branch_ref, commit_sha, merge_record
from engineer_git import commit_file, git, run
from engineer_integration import IntegrationResult, IntegrationWorker
from engineer_plan_model import IN_FLIGHT, StepState
from engineer_plans import digest
from engineer_scratch import bounded_scratch, installer_checks, named_checks, run_check_group
from git_source import remote_key


MAX_PATCH = 256 * 1024
MAX_TAIL = 1024
MAX_PROMPT_PATHS = 64
MAX_CHECKS = 96
RETRY_DELAYS = (3600, 21600)
COMPONENT = re.compile(r"[a-z][a-z0-9-]{0,31}")
OFFLINE_GIT = (("protocol.allow", "never"), ("commit.gpgSign", "false"), ("rerere.enabled", "false"),
               ("user.name", "Subspace Engineer"), ("user.email", "engineer@example.com"))
CHECK_MANIFEST = ".subspace/engineer-checks.json"
CHECK_NAMES = frozenset({"GNUmakefile", "Makefile", "makefile", "Cargo.toml", "package.json", "pyproject.toml",
                         "pytest.ini", "tox.ini", "mise.toml"})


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

        try:
            attempt = plans.ensure_step(plan.id, name, key)
        except ValueError:
            raise IntegrationError("The recorded repair has different inputs") from None
        if attempt.state in {StepState.FAILED, StepState.BLOCKED}:
            return RepairResult("failed")
        if attempt.state != StepState.DONE:
            self.worker.step(plan.id, name, lambda item: self.prepare(item, prompt),
                             lambda item: self.handoff(item, prompt))
            attempt = plans.step(plan.id, name)
        if attempt is None or attempt.state != StepState.DONE or not attempt.result:
            return RepairResult("failed" if attempt is not None and attempt.state == StepState.FAILED else "blocked")
        metadata = attempt.result.get("handoff")
        if attempt.result.get("status") != IntegrationResult.COMPLETED.value or not isinstance(metadata, dict):
            return RepairResult("blocked")
        return RepairResult("patch", self.read_patch(prompt, metadata))


class IntegrationForge(Protocol):
    def publish(self, branch: str, commit: str, title: str, body: str) -> Pull: ...
    def status(self, number: int) -> Pull: ...
    def default_head(self) -> str: ...


class ForgePublication:
    """Use the already authorised forge adapter; this adapter never approves or merges a PR."""

    def __init__(self, forge, mirror, fork, runner=run):
        if remote_key(fork.repository) != remote_key(f"https://github.com/{forge.repository}.git"):
            raise IntegrationError("The forge does not belong to the recorded fork repository")
        self.forge, self.mirror, self.runner = forge, mirror, runner
        self.pull = forge.publication(fork.integration_branch, fork.branch)

    def publish(self, branch, commit, title, body):
        if branch != self.pull.branch:
            raise IntegrationError("The publication branch does not match the recorded integration")
        self.forge.push(self.mirror.path, self.runner, branch, commit, base=self.pull.base)
        return self.pull.find_or_create(commit, title, body)

    def advance(self, published: Pull, commit: str) -> Pull:
        """Advance the same open PR from its recorded tip to a separately checked commit.

        This only changes the forge ref. A future caller must obtain fresh checks and review for the
        new head and record its own plan evidence; prepare, publish and follow never call this method.
        """
        previous, commit = commit_sha(published.commit), commit_sha(commit)
        current = self.pull.status(published.number)
        if published.state != "open" or current.state != "open" or current.commit not in {previous, commit}:
            raise IntegrationError("The open pull request no longer names the recorded publication")
        self.forge.push(self.mirror.path, self.runner, self.pull.branch, commit, base=self.pull.base, previous=previous)
        updated = self.pull.status(published.number)
        if updated.state != "open" or updated.commit != commit:
            raise IntegrationError("The pull request did not confirm the advanced head")
        return updated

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


class CheckBatch(NamedTuple):
    summary: dict
    environment: bool
    tails: tuple[str, ...]


class Preparation(NamedTuple):
    state: StepState
    result: dict


def _check_batch(receipts) -> CheckBatch:
    """Check receipts are evidence, not instructions. Keep the durable result bounded."""
    rows = tuple(receipts)
    if not rows:
        raise IntegrationError("No required integration checks are declared for this component")
    if len(rows) > MAX_CHECKS:
        raise IntegrationError("Too many required integration check results")
    failed = [row for row in rows if row.outcome != "exited" or row.exit_code != 0]
    summary = {"run": len(rows), "failed": len(failed), "failures": [_safe_prompt_text(row.name, 64) for row in failed[:8]]}
    if any(row.outcome == "notRun" for row in rows):
        summary["reason"] = "Required network checks cannot be run during offline integration"
    environment = any(row.outcome != "exited" or row.exit_code in {126, 127} for row in failed)
    tails = tuple(_safe_prompt_text((row.tail or "")[-MAX_TAIL:], MAX_TAIL) for row in failed[:4])
    return CheckBatch(summary, environment, tails)


class RepairNotConfirmed(IntegrationError):
    def __init__(self, state, reason):
        super().__init__(reason)
        self.state = state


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


def _protected(path, check_paths):
    parts = Path(path).parts
    return (any(part in {".subspace", ".github", "tests", "test", "__tests__"} for part in parts)
            or Path(path).name in CHECK_NAMES or Path(path).stem.endswith(("_test", ".test", ".spec"))
            or any(path == name or path.startswith(name + "/") for name in check_paths))


class Integrator:
    def __init__(self, store, mirror, scratch, *, state_dir, repair, check_workspace, check_runner=run_check, runner=run,
                 verify_scratch=bounded_scratch):
        self.store, self.mirror = store, mirror
        self.scratch = verify_scratch(scratch, state_dir)
        self.repair, self.runner = repair, runner
        self.check_workspace, self.check_runner = check_workspace, check_runner

    def _required_checks(self, fork):
        defaults = installer_checks() if fork.component == "subspace" else ()
        found = {}
        for commit in (fork.head, fork.upstream):
            text, why = commit_file(self.mirror.objects, commit, CHECK_MANIFEST, LIMIT)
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
        if len(checks) > MAX_CHECKS:
            raise IntegrationError("Too many required integration checks are declared for this component")
        return checks

    @contextmanager
    def _projection(self, commit):
        with self.scratch.tempdir("engineer-tracked-") as root:
            checkout = root / "source"
            checkout.mkdir()
            self.scratch.require(checkout)
            env = {"GIT_INDEX_FILE": str(root / "index"), "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1"}
            for args in (("read-tree", commit), ("checkout-index", "--all", f"--prefix={checkout}/")):
                _checked(git(self.runner, self.mirror.path, *args, work_tree=checkout,
                             config=OFFLINE_GIT, env=env, grouped=True), "the tracked check projection")
            yield checkout

    def _check_commit(self, commit, required):
        with self._projection(commit) as checkout:
            return _check_batch(run_check_group(required, checkout, self.scratch, self.check_workspace, self.check_runner))

    def _git(self, worktree, *args, binary=False, config=()):
        # Commands such as git apply resolve paths from the process directory,
        # even when Git is given an explicit work tree.
        def in_worktree(argv, *args, **kwargs):
            return self.runner([argv[0], "-C", str(worktree), *argv[1:]], *args, **kwargs)

        return git(in_worktree, worktree / ".git", *args, work_tree=worktree, config=(*OFFLINE_GIT, *config),
                   env={"GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_LITERAL_PATHSPECS": "1"},
                   grouped=True, binary=binary)

    def _worktree(self, plan, fork, *, retry_ref=None):
        self.scratch.require(self.scratch.path)
        path = self.scratch.path / f"plan-{plan.id}-{fork.component}"
        objects = self.mirror.objects
        ref = f"refs/heads/{fork.integration_branch}"
        previous = objects("show-ref", "--verify", "--hash", ref)
        recorded = previous.ok and previous.stdout.strip() == retry_ref
        if path.exists() or path.is_symlink():
            if (not recorded or path.resolve(strict=True) != path
                    or _checked(self._git(path, "symbolic-ref", "HEAD"), "retry branch") != ref):
                raise IntegrationError("An interrupted integration checkout needs reconciliation")
            self.scratch.require(path)
            _checked(objects("worktree", "remove", "--force", "--", str(path)), "reclaiming a recorded failed checkout")
        if previous.ok:
            if not recorded:
                raise IntegrationError("An interrupted integration branch needs reconciliation")
            _checked(objects("update-ref", "-d", ref, commit_sha(retry_ref)), "resetting a recorded failed branch")
        _checked(objects("worktree", "add", "--no-track", "-b", fork.integration_branch, str(path), fork.head),
                 "creation of the integration checkout")
        if not path.is_dir() or path.resolve(strict=True) != path:
            raise IntegrationError("The private integration checkout is unavailable")
        self.scratch.require(path)
        return path

    def _prompt(self, fork, worktree, kind, round_number, paths=(), diagnostics=()):
        objects = self.mirror.objects
        fork_range, upstream_range = (f"{fork.upstream_base}..{end}" for end in (fork.head, fork.upstream))
        return RepairPrompt(kind, round_number, worktree, tuple(paths[:MAX_PROMPT_PATHS]), diagnostics,
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", fork_range), "fork history"), 2048),
                            _safe_prompt_text(_checked(objects("log", "-16", "--format=%s", upstream_range), "upstream history"), 2048),
                            _safe_prompt_text(_checked(objects("diff", "--stat", fork.upstream_base, fork.head), "fork diff"), 4096))

    def _apply(self, plan, step, prompt, key, claim, required):
        with self.scratch.tempdir("engineer-repair-") as scope:
            projection = scope / "source"
            shutil.copytree(prompt.worktree, projection, symlinks=True, ignore=shutil.ignore_patterns(".git"))
            self.scratch.require(projection)
            result = self.repair(plan, step, replace(prompt, worktree=projection))
            if not self.store.owns_step_claim(plan.id, step, key, claim):
                raise IntegrationError("The repair's parent claim was retired before patch import")
            if not isinstance(result, RepairResult) or result.status not in {"patch", "blocked", "failed"}:
                raise IntegrationError("The repair adapter returned an invalid result")
            if result.status != "patch":
                state = StepState.BLOCKED if result.status == "blocked" else StepState.FAILED
                raise RepairNotConfirmed(state, f"{prompt.kind} repair not confirmed")
            if not isinstance(result.patch, bytes) or not 1 <= len(result.patch) <= MAX_PATCH:
                raise IntegrationError("The repair patch is empty or exceeds its bound")
            with NamedTemporaryFile(dir=scope) as patch:
                patch.write(result.patch)
                patch.flush()
                listing = self._git(prompt.worktree, "apply", "--numstat", "-z", "--", patch.name, binary=True)
                if not listing.ok:
                    raise IntegrationError("Git could not inspect the repair patch")
                touched = _patch_paths(listing.stdout)
                check_paths = {Path(arg).as_posix() for _, check in required for arg in check.run
                               if arg and not arg.startswith(("-", "/"))}
                if any(_protected(path, check_paths) for path in touched):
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

    def _needs_explicit_base(self, fork):
        objects = self.mirror.objects
        if not _ancestor(objects, fork.upstream_base, fork.upstream):
            raise IntegrationError("The recorded upstream base is not on the candidate's history")
        if _ancestor(objects, fork.upstream, fork.head):
            raise IntegrationError("The fork already contains the selected upstream commit")
        if _ancestor(objects, fork.upstream_base, fork.head):
            bases = _checked(objects("merge-base", "--all", fork.head, fork.upstream), "the pinned Git merge base")
            if bases != fork.upstream_base:
                raise IntegrationError("The recorded upstream base does not match the pinned Git merge base")
            return False
        for record in self.store.incorporation_records(fork.component, fork.repository):
            merged = record.get("mergedCommit")
            if (record.get("incorporatedUpstream") == fork.upstream_base and isinstance(merged, str)
                    and _ancestor(objects, commit_sha(merged), fork.head)):
                return True
        raise IntegrationError("A non-ancestor upstream base needs a verified merge proof")

    def _merge_commit(self, worktree, fork, message, explicit):
        if explicit:
            tree = _checked(self._git(worktree, "write-tree"), "the resolved merge tree")
            merged = _checked(self._git(worktree, "commit-tree", tree, "-p", fork.head, "-p", fork.upstream,
                                       "-m", message), "the explicit-base merge commit")
            _checked(self._git(worktree, "update-ref", f"refs/heads/{fork.integration_branch}",
                               commit_sha(merged), fork.head), "advancing the integration branch")
        else:
            _checked(self._git(worktree, "commit", "-m", message), "the two-parent merge commit")
        parents = _checked(self._git(worktree, "show", "-s", "--format=%P", "HEAD"), "merge parents").split()
        if parents != [fork.head, fork.upstream]:
            raise IntegrationError("The integration commit does not have the two pinned parents")

    def _prepare(self, plan, fork, step, key, claim, previous):
        required = self._required_checks(fork)
        if not required:
            raise IntegrationError("No required integration checks are declared for this component")
        explicit = self._needs_explicit_base(fork)
        retry_ref = (previous.result.get("retryRef")
                     if previous is not None and previous.state in {StepState.FAILED, StepState.BLOCKED}
                     and previous.result else None)
        worktree = self._worktree(plan, fork, retry_ref=retry_ref)
        state, result = self._prepare_checkout(plan, fork, step, key, claim, required, explicit, worktree)
        if state != StepState.DONE:
            result["retryRef"] = commit_sha(_checked(self._git(worktree, "rev-parse", "HEAD"), "recorded retry head"))
        _checked(self.mirror.objects("worktree", "remove", "--force", "--", str(worktree)),
                 "removal of the integration checkout")
        return state, result

    def _prepare_checkout(self, plan, fork, step, key, claim, required, explicit, worktree) -> Preparation:
        message = (f"Integrate upstream {fork.component}\n\nUpstream-Base: {fork.upstream_base}\n"
                   f"Upstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}")
        rounds, checks, repaired = 0, [], set()

        def outcome(state, reason=None, **extra):
            return Preparation(state, {"repairs": rounds, "checks": checks, "repairPaths": sorted(repaired),
                                       **({"reason": reason} if reason else {}), **extra})

        def test_head():
            head = commit_sha(_checked(self._git(worktree, "rev-parse", "HEAD"), "the candidate head"))
            summary, environment, tails = self._check_commit(head, required)
            checks.append(summary)
            return head, summary, environment, tails

        try:
            merge = (self._git(worktree, "merge-recursive", fork.upstream_base, "--", fork.head, fork.upstream)
                     if explicit else self._git(worktree, "merge", "--no-ff", "--no-commit", fork.upstream))
            if not merge.ok:
                conflicts = self._git(worktree, "diff", "--name-only", "--diff-filter=U", "-z")
                merge_head = None if explicit else self._git(worktree, "rev-parse", "--verify", "MERGE_HEAD")
                if (not conflicts.ok or not conflicts.stdout or
                        (merge_head is not None and (not merge_head.ok or merge_head.stdout.strip() != fork.upstream))):
                    raise IntegrationError("Git could not start the pinned merge")
                paths = tuple(path for path in conflicts.stdout.split("\0") if path)
                if len(paths) > MAX_PROMPT_PATHS:
                    raise IntegrationError("Too many unresolved paths for a single repair")
                rounds += 1
                repaired.update(self._apply(plan, step, self._prompt(fork, worktree, "conflict", rounds, paths),
                                            key, claim, required))
            self._merge_commit(worktree, fork, message, explicit)
            head, summary, environment, tails = test_head()
            if not summary["failed"]:
                return outcome(StepState.DONE, testedHead=head)
            if environment:
                return outcome(StepState.BLOCKED, summary.get("reason", "check environment"))
            rounds += 1
            repaired.update(self._apply(plan, step, self._prompt(fork, worktree, "check", rounds, diagnostics=tails),
                                        key, claim, required))
            _checked(self._git(worktree, "commit", "-m", "fix: preserve fork behaviour after integrating upstream"),
                     "the check repair commit")
            head, summary, environment, _ = test_head()
            if environment:
                return outcome(StepState.BLOCKED, summary.get("reason", "check environment"))
            if summary["failed"]:
                return outcome(StepState.FAILED, "repair budget exhausted")
            return outcome(StepState.DONE, testedHead=head)
        except RepairNotConfirmed as error:
            return outcome(error.state, str(error))
        except (IntegrationError, OSError, ValueError) as error:
            return outcome(StepState.BLOCKED, str(error) if isinstance(error, IntegrationError) else type(error).__name__)

    def _step(self, plan, fork, stage, fn):
        target = {"repo": fork.repository, "commit": fork.upstream}
        base = {"forkHead": fork.head, "upstreamBase": fork.upstream_base, "branch": fork.branch}
        if plan.target.get(fork.component) != target or plan.base.get(fork.component) != base:
            raise IntegrationError("Integration inputs do not match the recorded plan")
        name = f"{stage}:{fork.component}"
        key = digest([target, base])
        current = self.store.get(plan.id)
        if current is not None and (current.target != plan.target or current.base != plan.base):
            raise IntegrationError("Integration inputs changed in the stored plan")
        if current is None or current.state not in IN_FLIGHT:
            completed = self.store.step(plan.id, name)
            return (completed.result if completed and completed.input_digest == key
                    and completed.state == StepState.DONE else None)
        try:
            step = self.store.ensure_step(plan.id, name, key)
        except ValueError:
            raise IntegrationError("The recorded integration step has different inputs") from None
        if step.state == StepState.DONE:
            return step.result
        if step.state in {StepState.FAILED, StepState.BLOCKED} and step.failures > len(RETRY_DELAYS):
            return step.result  # Hold after both retry windows until an input changes.
        claim = self.store.start_step(plan.id, name, key)
        if claim is None:
            return None
        try:
            state, result = fn(name, key, claim.token, step)
        except (IntegrationError, ForgeError, OSError, ValueError) as error:
            state = StepState.BLOCKED
            # Only supervisor-authored error messages may enter the durable plan.
            result = {"reason": str(error) if isinstance(error, IntegrationError) else type(error).__name__}
        if step.result:
            earlier = step.result.get("firstFailure")
            if earlier is None and step.state in {StepState.FAILED, StepState.BLOCKED}:
                earlier = step.result
            if earlier is not None:
                result["firstFailure"] = earlier
        delay = (RETRY_DELAYS[claim.failures] if state in {StepState.FAILED, StepState.BLOCKED}
                 and claim.failures < len(RETRY_DELAYS) else 60 if state == StepState.WAITING else 0)
        due = self.store.now() + delay if delay else 0
        selected = result.get("selected") if state == StepState.DONE else None
        if not self.store.finish_step(plan.id, name, key, state, result=result, due=due, claim=claim.token, selected=selected):
            raise IntegrationError("The integration step claim was retired")
        return result

    def prepare(self, plan, fork):
        return self._step(plan, fork, "integrate",
                          lambda step, key, claim, previous: self._prepare(plan, fork, step, key, claim, previous))

    def _done(self, plan, stage, fork):
        step = self.store.step(plan.id, f"{stage}:{fork.component}")
        if step and step.state == StepState.DONE:
            return step.result
        raise IntegrationError(f"The {stage} step has not completed")

    def publish(self, plan, fork, publication: IntegrationForge):
        prepared = self._done(plan, "integrate", fork)

        def publish(_step, _key, _claim, _previous):
            commit = prepared["testedHead"]
            ref = f"refs/heads/{fork.integration_branch}"
            if _checked(self.mirror.objects("rev-parse", "--verify", f"{ref}^{{commit}}"), "publication branch") != commit:
                raise IntegrationError("The integration branch no longer names the tested commit")
            title = f"Integrate upstream {fork.component}"
            count = prepared["checks"][-1]["run"]
            repair_listing = "".join(f"    {json.dumps(path)}\n" for path in prepared.get("repairPaths", ())) or "None.\n"
            body = (f"Integrate upstream `{fork.upstream}` from `{fork.upstream_base}`.\n\n"
                    f"Preserve fork behaviour; all {count} local checks passed on `{commit}`.\n\n"
                    f"Files changed by repair:\n\n{repair_listing}\n"
                    f"Upstream-Base: {fork.upstream_base}\nUpstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}\n")
            pull = publication.publish(fork.integration_branch, commit, title, body)
            if pull.commit != commit:
                raise IntegrationError("The pull request does not name the tested head")
            return StepState.DONE, {"number": pull.number, "testedHead": commit}

        return self._step(plan, fork, "pr", publish)

    def follow(self, plan, fork, publication: IntegrationForge):
        """Record the reviewed merge; retest a changed tree in an isolated checkout of that exact commit."""
        published = self._done(plan, "pr", fork)

        def follow(_step, _key, _claim, _previous):
            pull = publication.status(published["number"])
            if pull.commit != published["testedHead"]:
                raise IntegrationError("The pull request head changed after testing")
            if pull.state != "merged":
                state = StepState.WAITING if pull.state == "open" else StepState.BLOCKED
                return state, {"pullRequest": pull.number, "state": pull.state}
            evidence = merge_record(pull, self.mirror.objects, default_head=publication.default_head(),
                                    tested_head=published["testedHead"], plan_upstream=fork.upstream)
            if not evidence["testedTreeMatches"]:
                required = self._required_checks(fork)
                checks, environment, _ = self._check_commit(evidence["mergedCommit"], required)
                evidence["retest"] = checks
                if checks["failed"]:
                    return (StepState.BLOCKED if environment else StepState.FAILED), evidence
                evidence.update(incorporatedUpstream=fork.upstream, upstreamEvidence="retested plan")
            return StepState.DONE, {**evidence, "repository": fork.repository, "upstreamBase": fork.upstream_base,
                                    "selected": {fork.component: {"repo": fork.repository,
                                                                  "commit": evidence["mergedCommit"]}}}

        return self._step(plan, fork, "merged", follow)
