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
from typing import Literal, NamedTuple

from engineer_checks import LIMIT, included_makefiles, makefile_arguments, parse_checks, protected_paths, run_check
from engineer_forge import ForgeError, NoAnswer, Pull, branch_ref, commit_sha, merge_record
from engineer_git import commit_file, git, run
from engineer_integration import IntegrationResult, IntegrationWorker
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_scratch import bounded_scratch, installer_checks, named_checks, run_check_group
from engineer_updates import Outcome, fork_repository
from git_source import remote_key


MAX_PATCH = 256 * 1024
MAX_TAIL = 1024
MAX_PROMPT_PATHS = 64
MAX_CHECKS = 96
COMPONENT = re.compile(r"[a-z][a-z0-9-]{0,31}")
OFFLINE_GIT = (("protocol.allow", "never"), ("commit.gpgSign", "false"), ("rerere.enabled", "false"),
               ("user.name", "Subspace Engineer"), ("user.email", "engineer@example.com"))
CHECK_MANIFEST = ".subspace/engineer-checks.json"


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

    @classmethod
    def from_plan(cls, plan, component):
        spec = plan.base["forks"][component]
        current = plan.base["components"][component]
        branch = spec.get("branch") if isinstance(spec, dict) else current.get("branch")
        return cls(component, fork_repository(spec), branch, current["commit"], current["incorporatedUpstream"],
                   plan.target[component]["commit"])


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

    def __call__(self, plan, step, prompt) -> bytes:
        name = f"{step}:repair-{prompt.round}"
        key = digest([plan.target, plan.base, step, prompt.kind, prompt.round])
        plans = self.worker.plans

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
        state = StepState.FAILED if attempt and attempt.state == StepState.FAILED else StepState.BLOCKED
        raise RepairNotConfirmed(state, f"{prompt.kind} repair not confirmed")


class ForgePublication:
    """Use the already authorised forge adapter; this adapter never approves or merges a PR."""

    def __init__(self, forge, mirror, fork, runner=run):
        if remote_key(fork.repository) != remote_key(f"https://github.com/{forge.repository}.git"):
            raise IntegrationError("The forge does not belong to the recorded fork repository")
        self.forge, self.mirror, self.runner = forge, mirror, runner
        self.pull = forge.publication(fork.integration_branch, fork.branch)

    def publish(self, commit, title, body):
        self.pull.push(self.mirror.path, self.runner, commit)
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


class Preparation(NamedTuple):
    state: StepState
    result: dict


def _check_batch(receipts) -> CheckBatch:
    """Check receipts are evidence, not instructions. Keep the durable result bounded."""
    rows = tuple(receipts)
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


class Integrator:
    def __init__(self, store, mirror, scratch, *, state_dir, repair, check_workspace, check_runner=run_check, runner=run,
                 verify_scratch=bounded_scratch, publication=None):
        self.store, self.mirror = store, mirror
        self.scratch = verify_scratch(scratch, state_dir)
        self.repair, self.runner = repair, runner
        self.check_workspace, self.check_runner = check_workspace, check_runner
        self.publication = publication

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

    def _worktree(self, plan, fork, key):
        self.scratch.require(self.scratch.path)
        path = self.scratch.path / f"plan-{plan.id}-{fork.component}"
        objects = self.mirror.objects
        ref = f"refs/heads/{fork.integration_branch}"
        prefix = f"refs/engineer/preparation/{fork.integration_branch}/"
        owner = f"{prefix}{plan.id}/{key}"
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
        if previous.ok:
            if not recorded:
                raise IntegrationError("An interrupted integration branch needs reconciliation")
            _checked(objects("update-ref", "-d", ref, commit_sha(previous.stdout.strip())), "resetting a recorded branch")
        if not recorded:
            _checked(objects("update-ref", owner, fork.head, ""), "recording the preparation owner")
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

    def _repair_guard(self, fork, required):
        objects = self.mirror.objects
        included = set()
        roots = {path for _, check in required for path in makefile_arguments(check)}
        for commit in (fork.head, fork.upstream):
            listed = objects("ls-tree", "-r", "--name-only", "-z", commit, binary=True)
            if not listed.ok:
                raise IntegrationError("Could not list pinned makefile definitions")
            paths = tuple(os.fsdecode(path) for path in listed.stdout.split(b"\0") if path)

            def read(path):
                text, why = commit_file(objects, commit, path, LIMIT)
                if why is not None or text is None:
                    raise IntegrationError("Could not safely read a pinned makefile definition")
                return text

            try:
                included.update(included_makefiles(paths, read, roots=roots))
            except ValueError as error:
                raise IntegrationError(str(error)) from None
        return protected_paths((check for _, check in required), included=included)

    def _apply(self, plan, fork, step, prompt, key, claim, required):
        with self.scratch.tempdir("engineer-repair-") as scope:
            projection = scope / "source"
            shutil.copytree(prompt.worktree, projection, symlinks=True, ignore=shutil.ignore_patterns(".git"))
            self.scratch.require(projection)
            patch_bytes = self.repair(plan, step, replace(prompt, worktree=projection))
            if not self.store.owns_step_claim(plan.id, step, key, claim):
                raise IntegrationError("The repair's parent claim was retired before patch import")
            if not isinstance(patch_bytes, bytes) or not 1 <= len(patch_bytes) <= MAX_PATCH:
                raise IntegrationError("The repair patch is empty or exceeds its bound")
            with NamedTemporaryFile(dir=scope) as patch:
                patch.write(patch_bytes)
                patch.flush()
                listing = self._git(prompt.worktree, "apply", "--numstat", "-z", "--", patch.name, binary=True)
                if not listing.ok:
                    raise IntegrationError("Git could not inspect the repair patch")
                touched = _patch_paths(listing.stdout)
                if any(map(self._repair_guard(fork, required), touched)):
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

    def _merge_commit(self, worktree, fork, message):
        tree = _checked(self._git(worktree, "write-tree"), "the resolved merge tree")
        merged = _checked(self._git(worktree, "commit-tree", tree, "-p", fork.head, "-p", fork.upstream,
                                   "-m", message), "the explicit-base merge commit")
        _checked(self._git(worktree, "update-ref", f"refs/heads/{fork.integration_branch}",
                           commit_sha(merged), fork.head), "advancing the integration branch")

    def _prepare(self, plan, fork, step, key, claim):
        required = self._required_checks(fork)
        self._verify_base(fork)
        worktree = self._worktree(plan, fork, key)
        try:
            return self._prepare_checkout(plan, fork, step, key, claim, required, worktree)
        finally:
            _checked(self.mirror.objects("worktree", "remove", "--force", "--", str(worktree)),
                     "removal of the integration checkout")

    def _prepare_checkout(self, plan, fork, step, key, claim, required, worktree) -> Preparation:
        message = (f"Integrate upstream {fork.component}\n\nUpstream-Base: {fork.upstream_base}\n"
                   f"Upstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}")
        rounds, checks, repaired = 0, [], set()

        def outcome(state, reason=None, **extra):
            return Preparation(state, {"repairs": rounds, "checks": checks, "repairPaths": sorted(repaired),
                                       **({"reason": reason} if reason else {}), **extra})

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
                rounds += 1
                repaired.update(self._apply(plan, fork, step, self._prompt(fork, worktree, "conflict", rounds, paths),
                                            key, claim, required))
            self._merge_commit(worktree, fork, message)
            for remaining in (1, 0):
                head = commit_sha(_checked(self._git(worktree, "rev-parse", "HEAD"), "the candidate head"))
                summary, environment, tails = self._check_commit(head, required)
                checks.append(summary)
                if not summary["failed"]:
                    return outcome(StepState.DONE, testedHead=head)
                if environment:
                    return outcome(StepState.BLOCKED, summary.get("reason", "check environment"))
                if not remaining:
                    return outcome(StepState.FAILED, "repair budget exhausted")
                rounds += 1
                repaired.update(self._apply(plan, fork, step, self._prompt(fork, worktree, "check", rounds, diagnostics=tails),
                                            key, claim, required))
                _checked(self._git(worktree, "commit", "-m", "fix: preserve fork behaviour after integrating upstream"),
                         "the check repair commit")
        except RepairNotConfirmed as error:
            return outcome(error.state, str(error))
        except (IntegrationError, OSError, ValueError) as error:
            return outcome(StepState.BLOCKED, str(error) if isinstance(error, IntegrationError) else type(error).__name__)

    def __call__(self, plan, component) -> Outcome:
        """Planner's integrate hook: advance one phase and let the planner settle its claim."""
        step = f"integrate:{component}"
        running = self.store.running_claim(plan.id, step)
        if running is None:
            raise IntegrationError("The planner must claim the integration before running it")
        key, claim = running
        checkpoint = dict(self.store.step(plan.id, step).result or {})
        first_failure = checkpoint.pop("reason", None)
        if first_failure:
            details = {"reason": first_failure}
            if not checkpoint.get("testedHead") and checkpoint.get("checks"):
                details["checks"] = checkpoint["checks"]
            checkpoint.setdefault("firstFailure", details)
        try:
            fork = Fork.from_plan(plan, component)
            if not checkpoint.get("testedHead"):
                state, result = self._prepare(plan, fork, step, key, claim)
                return Outcome(StepState.WAITING if state is StepState.DONE else state, {**checkpoint, **result})
            if self.publication is None:
                raise IntegrationError("Configure the fork's integration forge")
            publication = self.publication(fork)
            if not checkpoint.get("number"):
                pull = self._publish(plan, fork, publication, checkpoint)
                return Outcome(StepState.WAITING, {**checkpoint, "number": pull.number})
            return self._follow(fork, publication, checkpoint)
        except NoAnswer:
            return Outcome(StepState.WAITING, checkpoint, retry_after=60)
        except (IntegrationError, ForgeError, OSError, ValueError) as error:
            state = StepState.BLOCKED if isinstance(error, IntegrationError) else StepState.FAILED
            reason = str(error) if isinstance(error, IntegrationError) else type(error).__name__
            return Outcome(state, {**checkpoint, "reason": reason})

    def _publish(self, plan, fork, publication, prepared):
        commit = prepared["testedHead"]
        ref = f"refs/heads/{fork.integration_branch}"
        if _checked(self.mirror.objects("rev-parse", "--verify", f"{ref}^{{commit}}"), "publication branch") != commit:
            raise IntegrationError("The integration branch no longer names the tested commit")
        title = f"Integrate upstream {fork.component}"
        count = prepared["checks"][-1]["run"]
        listing = "".join(f"    {json.dumps(path)}\n" for path in prepared["repairPaths"]) or "None.\n"
        body = (f"Integrate upstream `{fork.upstream}` from `{fork.upstream_base}`.\n\n"
                f"Preserve fork behaviour; all {count} local checks passed on `{commit}`.\n\n"
                f"Files changed by repair:\n\n{listing}\n"
                f"Upstream-Base: {fork.upstream_base}\nUpstream-Commit: {fork.upstream}\nEngineer-Plan: {plan.id}\n")
        pull = publication.publish(commit, title, body)
        if pull.commit != commit:
            raise IntegrationError("The pull request does not name the tested head")
        return pull

    def _follow(self, fork, publication, checkpoint):
        pull = publication.pull.status(checkpoint["number"])
        tested = checkpoint["testedHead"]
        if pull.commit != tested:
            raise IntegrationError("The pull request head changed after testing")
        if pull.state != "merged":
            return Outcome(StepState.WAITING if pull.state == "open" else StepState.BLOCKED,
                           {**checkpoint, "state": pull.state}, retry_after=60)
        objects = self.mirror.objects
        evidence = {**checkpoint, **merge_record(pull, objects, default_head=publication.forge.default_head(),
                                                tested_head=tested, plan_upstream=fork.upstream)}
        merged = evidence["mergedCommit"]
        if not evidence["testedTreeMatches"]:
            checks, environment, _ = self._check_commit(merged, self._required_checks(fork))
            evidence["retest"] = checks
            if checks["failed"]:
                return Outcome(StepState.BLOCKED if environment else StepState.FAILED, evidence)
            if not clean_landing(objects, tested, merged):
                return Outcome(StepState.BLOCKED, {**evidence, "incorporationVerified": False,
                                                  "reason": "Merged tree differs from clean integration on its parent"})
            evidence.update(incorporatedUpstream=fork.upstream, upstreamEvidence="clean parent integration and retest")
        selection = {"components": {fork.component: {"repository": fork.repository, "commit": merged}}}
        return Outcome(StepState.DONE, {**evidence, "repository": fork.repository, "upstreamBase": fork.upstream_base,
                                        "incorporationVerified": True, "selected": selection})


def clean_landing(objects, tested, merged):
    """A changed landing is reusable only if its tree equals a clean merge on its actual first parent."""
    parents = _checked(objects("show", "-s", "--format=%P", merged), "the landed commit's parents").split()
    if len(parents) != 1 and (len(parents) != 2 or parents[1] != tested):
        return False
    expected = objects("merge-tree", "--write-tree", "--no-messages", commit_sha(parents[0]), tested)
    actual = _checked(objects("rev-parse", "--verify", f"{merged}^{{tree}}"), "the landed tree")
    return expected.ok and expected.stdout.strip() == actual
