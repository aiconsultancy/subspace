"""The update planner's deploy-repo step (SUB-174 §4): update the deployment repository for a plan's selected
components and settings, publish it as one Engineer pull request, follow that pull request to its merge and select
the merged commit. engineer_update_runner.Production composes it from the installation's services.

    DeployRepoStep(forge, deployment, scratch, repair=None)(plan, selected, context) -> Outcome

One run of the step does what is due and settles:
1. Prepare (engineer_deploy_repo.DeploymentStore.prepare): pins, templates, the agent kit and the explicit settings
   in one reproducible commit, and the repository's checks through the sandboxed check runner. A failed check is
   repaired forward (DeploymentStore.add_fix) by the injected repair seam, at most REPAIR_ROUNDS times, and fails
   the step without one. An update that changes nothing selects the deployment commit as it is and publishes
   nothing.
2. Publish (engineer_forge.Publication): push the tested commit to its Engineer branch and find or create its pull
   request.
3. Follow: wait for the pull request's checks (a failed one is repaired forward; a cancelled one, or none, is
   waited on) and its merge (merge commit or squash), then select the merged commit once it lands exactly the
   tested update on its base (Run.merged).

The publication is checkpointed in the step's external field (Checkpoint), which a planner reset keeps: the same
inputs follow the same pull request without preparing again, and new inputs record the pull request they replace.
The commit a push is for, and the repairs counted, are saved to the journal under the step's claim before the push
(StepContext.save), so a push whose answer is lost, or a run that dies after it, is reconciled with the same pull
request on the next run: never repaired or counted again, and delivered again if it never landed."""

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import asdict, dataclass, replace
import os
from pathlib import Path
import re

from engineer_checks import CheckReceipt
from engineer_deploy_repo import (FLEET_INPUTS, PINS, DeploymentStore, DeployRepoError, Move, Pin, Prepared,
                                  Unchanged)
from engineer_forge import (Forge, ForgeError, PublicationPrerequisite, Unconfirmed, branch_ref, engineer_branch,
                            require_commit, retryable)
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_repository_lease import RetryableStoreError, StoreNeedsReconciliation
from engineer_updates import Outcome, done, error_text
from fleet_validate import COMMIT_SHA

STEP = "deploy-repo"
REFRESH_HEAD = "refresh the surveyed deployment default HEAD"
REPAIR_ROUNDS = 2
TAIL = 1000  # characters of a failed check's output kept in the step's result
SUPERSEDED = 5  # earlier pull requests a checkpoint remembers
PASSED = {"success", "neutral", "skipped"}  # check run conclusions that pass the head
# Check run conclusions that fail the head and call for a repair. Any other (cancelled, stale) proves nothing.
FAILURES = {"failure", "timed_out", "action_required", "startup_failure"}


@dataclass(frozen=True)
class Checkpoint:
    """The step's publication, kept in its external field: the inputs it was prepared for (a digest), its Engineer
    branch and pull request base, the tested commit once its push is confirmed, the commit a push is under way for
    (intended, recorded with the repairs counted so far before the push), the pull request number once found or
    created, and the pull requests of earlier inputs, for a person to close."""
    inputs: str
    branch: str | None = None
    base: str | None = None
    head: str | None = None
    pull: int | None = None
    repairs: int = 0
    superseded: tuple = ()
    intended: str | None = None

    @staticmethod
    def published(external):
        pull = external.get("pull") if isinstance(external, dict) else None
        return type(pull) is int and pull > 0

    @classmethod
    def intent(cls, external):
        """The saved first-publication intent, complete enough for a read-only lookup."""
        if not isinstance(external, dict) or external.get("pull") is not None or external.get("head") is not None:
            return None
        inputs, intended = external.get("inputs"), external.get("intended")
        if not (isinstance(inputs, str) and re.fullmatch(r"[0-9a-f]{64}", inputs)
                and isinstance(intended, str) and COMMIT_SHA.fullmatch(intended)):
            return None
        checkpoint = cls.resume(external, inputs)
        try:
            if engineer_branch(checkpoint.branch) == branch_ref(checkpoint.base):
                return None
        except ForgeError:
            return None
        return checkpoint

    def identify(self, forge):
        """Adopt exactly the PR GitHub confirms for this recorded branch, base and intended head."""
        try:
            pull = forge.publication(self.branch, self.base).find(self.intended)
        except ForgeError:
            return None
        return replace(self, head=pull.commit, pull=pull.number, intended=None) if pull is not None else None

    @classmethod
    def closed_unmerged(cls, external, result):
        """The planner may replace this publication, but a retry can still follow it if reopened."""
        return (cls.published(external) and cls.published(result) and result["pull"] == external["pull"]
                and result.get("closedWithoutMerge") is True)

    @classmethod
    def obsolete(cls, external, result):
        return (cls.published(external) and cls.published(result) and result["pull"] == external["pull"]
                and result.get("publicationObsolete") is True)

    @classmethod
    def resume(cls, external, inputs):
        """The stored checkpoint for these inputs, or a new one that remembers the stored pull request it replaces."""
        stored = external if isinstance(external, dict) else {}
        try:
            previous = cls(**{**stored, "superseded": tuple(stored.get("superseded") or ())})
        except TypeError:
            previous = cls("")
        if previous.inputs == inputs:
            return previous
        replaced = ({"branch": previous.branch, "pull": previous.pull},) if previous.pull is not None else ()
        return cls(inputs, superseded=(*previous.superseded, *replaced)[-SUPERSEDED:])

    @classmethod
    def for_generation(cls, external, generation):
        candidate = cls.resume(external, generation)
        record = candidate.wire()
        return candidate if cls.published(record) else cls.intent(record)

    def wire(self):
        return {**asdict(self), "superseded": list(self.superseded)}


def publication_generation(plan, selected):
    """Use the original plan base (before adapting its repository name for the forge)."""
    return digest(["deployment-publication", plan.id, plan.base, plan.target, selected])


@dataclass(frozen=True)
class PublicationDecision:
    """Permission to follow just this plan's checkpoint, for its exact publication inputs."""
    plan_id: int
    checkpoint: Checkpoint

    def applies(self, plan_id, generation):
        return self.plan_id == plan_id and self.checkpoint.inputs == generation


@dataclass(frozen=True)
class DeploymentContext:
    generation: str
    external: dict | None = None
    save: Callable[[dict], bool] | None = None
    deployment_head: str | None = None
    publication: PublicationDecision | None = None


def brief(receipt):
    """A check receipt's bounded record for the step's result."""
    wired = receipt.wire() if isinstance(receipt, CheckReceipt) else dict(receipt)
    if wired.get("tail"):
        wired["tail"] = wired["tail"][-TAIL:]
    return wired


def failed_receipts(receipts):
    """The receipts of checks that ran and did not pass; a check not run (offline) fails nothing."""
    return tuple(receipt for receipt in receipts if receipt.outcome != "notRun"
                 and (receipt.outcome != "exited" or receipt.exit_code != 0))


def forge_checks(checks):
    """(failed, state) for a head's forge checks (Forge.checks): the checks that failed, and "pending" while any
    runs, "cancelled" when one ended without a verdict (cancelled or stale: not a failure, so never repaired), "none"
    when the forge reports no checks, or "passed"."""
    failed, states = [], set()
    for run in checks["runs"]:
        if run["status"] != "completed":
            states.add("pending")
        elif run["conclusion"] in FAILURES:
            failed.append({"name": run["name"], "conclusion": run["conclusion"]})
        elif run["conclusion"] not in PASSED:
            states.add("cancelled")
    for status in checks["statuses"]:
        if status["state"] in ("failure", "error"):
            failed.append({"name": status["context"], "conclusion": status["state"]})
        elif status["state"] != "success":
            states.add("pending")
    state = next((name for name in ("pending", "cancelled") if name in states), None)
    return failed, state or ("passed" if checks["runs"] or checks["statuses"] else "none")


def move_for(plan, selected):
    """The pins to move to: each selected component's commit, with the plan target's release tag while the commit is
    the target's own (an integrated fork commit moves by its commit)."""
    pins = []
    for name in ("subspace", "stargate"):
        entry, target = selected["components"].get(name), plan.target.get(name) or {}
        if entry is None:
            raise DeployRepoError(f"the plan selects no {name} commit to pin")
        pins.append(Pin.of(entry["commit"], target.get("tag", "") if target.get("commit") == entry["commit"] else ""))
    return Move(*pins)


def settings_for(selected):
    """The plan's explicit settings ({"a.b": value}) as prepare() takes them ({("a", "b"): value})."""
    return {tuple(key.split(".")): value for key, value in (selected.get("settings") or {}).items()}


def default_tip(forge):
    return forge.remote_head(forge.default_branch())


@dataclass(frozen=True)
class DeployRepoStep:
    """The deploy-repo seam (engineer_updates.Steps.deploy_repo), over injected services:
    - forge: the deployment repository's Forge;
    - deployment(): the locked DeploymentStore, its store holding the deployment repository's default branch as
      fetched for this run and its sources the commits to pin. Use its repository-bound runner for the push;
      retryable store errors preserve the checkpoint and wait in the planner;
    - scratch: the directory each run's scratch areas are made in (DeploymentStore.scratch: Engineer-owned, mode
      0750, in the check group);
    - repair(prepared, failures): (change(tree), commit summary) to add after failed checks, or None to give up.
    The planner's StepContext gives the stored checkpoint (previous.external) and saves it before a push (save).
    """
    forge: Forge
    deployment: Callable[[], AbstractContextManager[DeploymentStore]]
    scratch: Path
    repair: Callable[[Prepared, tuple], tuple[Callable[[Path], None], str] | None] | None = None

    def __call__(self, plan, selected, context: DeploymentContext):
        deployment = plan.base.get("deployment") or {}
        repository, base = deployment.get("repository"), deployment.get("commit")
        if repository != self.forge.repository or not (isinstance(base, str) and COMMIT_SHA.fullmatch(base)):
            return Outcome(StepState.BLOCKED, {"action": "record the deployment repository and its commit in the "
                                                         "installation's base"})
        try:
            move, settings = move_for(plan, selected), settings_for(selected)
        except DeployRepoError as error:
            return Outcome(StepState.BLOCKED, {"action": str(error)})
        bound = context.publication
        if bound is not None and not bound.applies(plan.id, context.generation):
            return Outcome(StepState.WAITING, {"action": "recheck the deployment publication against a fresh baseline"})
        stored = context.external
        checkpoint = bound.checkpoint if bound is not None else Checkpoint.resume(stored, context.generation)
        run = Run(self, repository, base, move, settings, checkpoint, context.save, context.deployment_head)
        try:
            outcome = run.advance()
        except RetryableStoreError:
            if run.checkpoint.wire() != stored:
                run.record(run.checkpoint)
            raise
        except StoreNeedsReconciliation as error:
            outcome = Outcome(StepState.BLOCKED, {"action": str(error)})
        except PublicationPrerequisite as error:
            outcome = Outcome(StepState.BLOCKED, {"action": error.action("deployment")})
        except Unconfirmed as error:
            outcome = Outcome(StepState.WAITING, {"error": error_text(error)})
        except ForgeError as error:
            outcome = (Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=60) if retryable(error)
                       else Outcome(StepState.FAILED, {"error": error_text(error)}))
        except DeployRepoError as error:
            receipt = getattr(error, "receipt", None)
            outcome = Outcome(StepState.FAILED, {"error": error_text(error),
                                                 **({"receipt": brief(receipt)} if receipt else {})})
        # The checkpoint as far as this run got, even when it stopped part way: a push it recorded is reconciled.
        checkpoint = run.checkpoint
        result = {**(outcome.result or {}), **({"superseded": list(checkpoint.superseded)}
                                               if checkpoint.superseded else {})}
        return replace(outcome, result=result, external=checkpoint.wire())


@dataclass
class Run:
    """One run of the step for one set of inputs, its checkpoint updated as it goes."""
    step: DeployRepoStep
    repository: str
    base: str
    move: Move
    settings: dict
    checkpoint: Checkpoint
    save: Callable[[dict], bool] | None = None
    deployment_head: str | None = None

    def record(self, checkpoint):
        """Keep checkpoint, saved to the journal under the step's claim before anything is pushed for it."""
        if self.save is not None and not self.save(checkpoint.wire()):
            raise DeployRepoError("the deploy-repo step no longer holds its claim; nothing was pushed")
        self.checkpoint = checkpoint

    def advance(self):
        """The Outcome after doing what is due: prepare and publish until a pull request exists, then follow it,
        repairing forward when its checks fail."""
        if self.checkpoint.pull is None:
            published = self.publish()
            if published is not None:
                return published
        outcome, failed = self.follow()
        if outcome is None:  # A repair to make, or an intended commit to deliver again.
            published = self.publish(tuple(failed))
            if published is not None:
                return published
            return Outcome(StepState.WAITING, {"pull": self.checkpoint.pull, "testedHead": self.checkpoint.head,
                                               **({"repaired": failed} if failed else {"delivered": True})})
        return outcome

    def publish(self, failures=()):
        """Prepare (reproducibly, resuming a repaired branch), repair failed checks forward, push the tested commit
        and find or create its pull request; None, or the Outcome that ends the run. failures are the forge checks the
        published head failed, if any. A commit already intended for a push was repaired and counted: it is pushed as
        it is, never repaired or counted again."""
        step, checkpoint = self.step, self.checkpoint
        with step.deployment() as store:
            with store.scratch(step.scratch) as workdir:
                prepared = store.prepare(self.base, self.move, workdir, settings=self.settings)
            if isinstance(prepared, Unchanged):
                if checkpoint.pull is not None:
                    return Outcome(StepState.BLOCKED, {"action": "the prepared update no longer matches the bound publication"})
                return done({"unchanged": True, "kept": dict(prepared.kept)},
                            selected={"deployment": {"repository": self.repository, "commit": self.base}})
            repairs = checkpoint.repairs
            if prepared.commit == checkpoint.intended:
                failures = ()
            else:
                failures = failures or tuple(map(brief, failed_receipts(prepared.receipts)))
            while failures:
                change = step.repair(prepared, failures) if step.repair and repairs < REPAIR_ROUNDS else None
                if change is None:
                    return Outcome(StepState.FAILED, {"branch": prepared.branch, "commit": prepared.commit,
                                                      "failed": list(failures)})
                repairs += 1
                self.record(replace(checkpoint, repairs=repairs))
                with store.scratch(step.scratch) as workdir:
                    prepared = store.add_fix(prepared, workdir, *change)
                failures = tuple(map(brief, failed_receipts(prepared.receipts)))
            if checkpoint.pull is not None and prepared.branch != checkpoint.branch:
                raise DeployRepoError("the prepared branch is not the bound deployment publication")
            publication = step.forge.publication(prepared.branch, checkpoint.base or step.forge.default_branch())
            # A head already published moves on only by a fast-forward from it (Publication.push, previous=).
            previous = checkpoint.head if checkpoint.head not in (None, prepared.commit) else None
            # The intent first, in the journal: a push whose answer is lost, or a run that dies after it, is
            # reconciled on the next run, not repaired or counted again.
            self.record(replace(checkpoint, branch=prepared.branch, base=publication.base, intended=prepared.commit,
                                repairs=repairs))
            checkpoint = self.checkpoint
            if checkpoint.pull is None:
                pull = publication.publish(store.store, store.runner, prepared.commit, prepared.title, prepared.body,
                                           previous=previous)
            else:
                if previous is not None:
                    publication.push(store.store, store.runner, prepared.commit, previous=previous)
                pull = publication.status(checkpoint.pull)
                require_commit(pull.commit, prepared.commit, "the bound deployment pull request")
        self.checkpoint = replace(checkpoint, head=prepared.commit, intended=None, pull=pull.number)
        return None

    def follow(self):
        """(outcome, failed checks to repair) for the published pull request: selected once merged as tested,
        waiting while open, failed when its checks fail and no repair is left."""
        checkpoint = self.checkpoint
        publication = self.step.forge.publication(checkpoint.branch, checkpoint.base)
        pull = publication.status(checkpoint.pull)
        if checkpoint.intended is not None and pull.commit == checkpoint.intended:
            self.checkpoint = checkpoint = replace(checkpoint, head=checkpoint.intended, intended=None)
        require_commit(pull.commit, checkpoint.head, "the deployment pull request")
        reference = {"pull": pull.number, "testedHead": checkpoint.head}
        if pull.state == "closed":
            return Outcome(StepState.BLOCKED, {**reference, "closedWithoutMerge": True,
                                               "action": f"pull request #{pull.number} was closed "
                                                         "without merging; reopen it"}), ()
        if pull.state == "open" and checkpoint.intended is not None:
            return None, ()  # The intended commit never landed: deliver it, as it is.
        failed, state = forge_checks(self.step.forge.checks(checkpoint.head))
        if pull.state == "merged":
            if state == "pending" and not failed:
                return Outcome(StepState.WAITING, {**reference, "checks": state}), ()
            if failed or state != "passed":
                return Outcome(StepState.BLOCKED, {**reference, "checks": state, "failed": failed,
                                                   "action": f"pull request #{pull.number} merged without its checks "
                                                             "passing on the tested head; review it"}), ()
            return self.merged(pull.merged_commit, reference), ()
        if failed and (self.step.repair is None or checkpoint.repairs >= REPAIR_ROUNDS):
            return Outcome(StepState.FAILED, {**reference, "failed": failed}), ()
        if failed:
            return None, failed
        return Outcome(StepState.WAITING, {**reference, "checks": state}), ()

    def merged(self, merged, reference):
        """The Outcome for a merged pull request. The merged commit (a full SHA: Publication.status) is selected once
        the deployment store holds it and it lands exactly what was tested: one parent, or two with the tested head
        second; that parent descends from the base; its tree is the tested head merged onto that parent; and its pins
        and fleet inputs are the tested head's. Anything else is for a person to review."""
        head, reference = self.checkpoint.head, {**reference, "mergedCommit": merged}
        with self.step.deployment() as store:
            objects = store.objects()
            if not objects("cat-file", "-e", f"{merged}^{{commit}}").ok:
                return Outcome(StepState.WAITING, {**reference, "action": "fetch the merged deployment commit"})
            listed = objects("rev-list", "--parents", "-n", "1", merged)
            parents = listed.stdout.split()[1:] if listed.ok else []
            onto = parents[0] if len(parents) == 1 or (len(parents) == 2 and parents[1] == head) else None
            if onto and objects("merge-base", "--is-ancestor", self.base, onto).ok:
                expected = objects("merge-tree", "--write-tree", onto, head)
                actual = objects("rev-parse", "--verify", f"{merged}^{{tree}}")
                same_tree = expected.ok and actual.ok and expected.stdout.split("\n", 1)[0] == actual.stdout.strip()
            else:
                same_tree = False
            same_files = objects("diff", "--quiet", "--no-ext-diff", "--no-textconv", head, merged,
                                 "--", PINS, FLEET_INPUTS).ok
            if not (same_tree and same_files):
                return Outcome(StepState.BLOCKED, {**reference, "action": "the merged deployment commit is not the tested "
                                                                        "update landed on its base; review it"})
            if problem := self.current_merge(objects, onto, merged, head, reference):
                return problem
        return done(reference, selected={"deployment": {"repository": self.repository, "commit": merged}})

    def current_merge(self, objects, onto, merged, tested, reference):
        tip = default_tip(self.step.forge)
        if not tip or (self.deployment_head is not None and self.deployment_head != tip):
            return Outcome(StepState.WAITING, {**reference, "action": REFRESH_HEAD})
        if not objects("cat-file", "-e", f"{tip}^{{commit}}").ok:
            return Outcome(StepState.WAITING, {**reference, "action": "fetch the current deployment default HEAD"})
        ancestry = objects("merge-base", "--is-ancestor", merged, tip)
        if ancestry.returncode == 1:
            return obsolete(reference, "the deployment merge is no longer on the default branch")
        if not ancestry.ok:
            return Outcome(StepState.WAITING, {**reference, "action": "verify the current deployment default ancestry"})
        changed = objects("diff", "--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "-z",
                          onto, merged, "--", binary=True)
        if not changed.ok or (changed.stdout and not changed.stdout.endswith(b"\0")):
            return Outcome(StepState.WAITING, {**reference, "action": "verify the paths changed by the deployment merge"})
        paths = list(dict.fromkeys((PINS, FLEET_INPUTS, *map(os.fsdecode, changed.stdout.split(b"\0")[:-1]))))
        same = objects("--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", tested, tip, "--", *paths)
        if same.returncode == 1:
            return obsolete(reference, "the default branch no longer has the tested pins, fleet inputs or other deployment changes")
        if not same.ok:
            return Outcome(StepState.WAITING, {**reference, "action": "verify the tested paths at the deployment default HEAD"})
        return None


def obsolete(reference, action):
    return Outcome(StepState.BLOCKED, {**reference, "publicationObsolete": True, "action": action})
