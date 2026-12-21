"""The update planner's deploy-repo step (SUB-174 §4): update the deployment repository for a plan's selected
components and settings, publish it as one Engineer pull request, follow that pull request to its merge and select
the merged commit. No service loads it yet; the caller injects every service.

    DeployRepoStep(forge, deployment, workdir, runner, checkpoint, repair=None)(plan, selected) -> Outcome

One run of the step does what is due and settles:
1. Prepare (engineer_deploy_repo.DeploymentStore.prepare): pins, templates, the agent kit and the explicit settings
   in one reproducible commit, and the repository's checks through the sandboxed check runner. A failed check is
   repaired forward (DeploymentStore.add_fix) by the injected repair seam, at most REPAIR_ROUNDS times, and fails
   the step without one. An update that changes nothing selects the deployment commit as it is and publishes
   nothing.
2. Publish (engineer_forge.Publication): push the tested commit to its Engineer branch and find or create its pull
   request.
3. Follow: wait for the pull request's checks and its merge (merge commit or squash), then select the merged
   commit once it holds the tested pins.

The publication is checkpointed in the step's external field (Checkpoint), which a planner reset keeps: the same
inputs follow the same pull request without preparing again, and new inputs record the pull request they replace."""

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import asdict, dataclass, replace
from pathlib import Path

from engineer_checks import CheckReceipt
from engineer_deploy_repo import PINS, DeploymentStore, DeployRepoError, Move, Pin, Prepared, Unchanged
from engineer_forge import Forge, ForgeError, NoAnswer, Unconfirmed, require_commit
from engineer_git import commit_file
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_updates import Outcome, done
from fleet_validate import COMMIT_SHA

STEP = "deploy-repo"
REPAIR_ROUNDS = 2
TAIL = 1000  # characters of a failed check's output kept in the step's result
SUPERSEDED = 5  # earlier pull requests a checkpoint remembers
PASSED = {"success", "neutral", "skipped"}  # check run conclusions that do not fail the head


@dataclass(frozen=True)
class Checkpoint:
    """The step's publication, kept in its external field: the inputs it was prepared for (a digest), its Engineer
    branch and pull request base, the tested commit once pushed, the pull request number once found or created, the
    repairs made after a failed check, and the pull requests of earlier inputs, for a person to close."""
    inputs: str
    branch: str | None = None
    base: str | None = None
    head: str | None = None
    pull: int | None = None
    repairs: int = 0
    superseded: tuple = ()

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

    def wire(self):
        return {**asdict(self), "superseded": list(self.superseded)}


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


def failed_checks(checks):
    """(failed, pending) for a head's forge checks (Forge.checks): the names of those that failed, and whether any
    is still running."""
    failed, pending = [], False
    for run in checks["runs"]:
        if run["status"] != "completed":
            pending = True
        elif run["conclusion"] not in PASSED:
            failed.append({"name": run["name"], "conclusion": run["conclusion"]})
    for status in checks["statuses"]:
        if status["state"] == "pending":
            pending = True
        elif status["state"] != "success":
            failed.append({"name": status["context"], "conclusion": status["state"]})
    return failed, pending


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


@dataclass(frozen=True)
class DeployRepoStep:
    """The deploy-repo seam (engineer_updates.Steps.deploy_repo), over injected services:
    - forge: the deployment repository's Forge;
    - deployment(): the locked DeploymentStore, its store holding the deployment repository's default branch as
      fetched for this run and its sources the commits to pin;
    - workdir(): a fresh scratch area for prepare() (see DeploymentStore);
    - runner: the Engineer's Git runner, for Publication.push;
    - checkpoint(plan): the step's stored external field (PlanStore.step(plan.id, STEP).external), or None;
    - repair(prepared, failures): (change(tree), commit summary) to add after failed checks, or None to give up.
    """
    forge: Forge
    deployment: Callable[[], AbstractContextManager[DeploymentStore]]
    workdir: Callable[[], AbstractContextManager[Path]]
    runner: Callable
    checkpoint: Callable[[object], dict | None]
    repair: Callable[[Prepared, tuple], tuple[Callable[[Path], None], str] | None] | None = None

    def __call__(self, plan, selected):
        deployment = plan.base.get("deployment") or {}
        repository, base = deployment.get("repository"), deployment.get("commit")
        if repository != self.forge.repository or not (isinstance(base, str) and COMMIT_SHA.fullmatch(base)):
            return Outcome(StepState.BLOCKED, {"action": "record the deployment repository and its commit in the "
                                                         "installation's base"})
        try:
            move, settings = move_for(plan, selected), settings_for(selected)
        except DeployRepoError as error:
            return Outcome(StepState.BLOCKED, {"action": str(error)})
        inputs = digest([repository, base, [list(pin) for pin in move], sorted([list(path), value]
                                                                            for path, value in settings.items())])
        checkpoint = Checkpoint.resume(self.checkpoint(plan), inputs)
        try:
            outcome, checkpoint = self.advance(repository, base, move, settings, checkpoint)
        except (NoAnswer, Unconfirmed) as error:  # Seen again on the next run, never repeated blindly.
            outcome = Outcome(StepState.WAITING, {"error": str(error)[:256]})
        except (DeployRepoError, ForgeError) as error:
            receipt = getattr(error, "receipt", None)
            outcome = Outcome(StepState.FAILED, {"error": str(error)[:256],
                                                 **({"receipt": brief(receipt)} if receipt else {})})
        result = {**(outcome.result or {}), **({"superseded": list(checkpoint.superseded)}
                                               if checkpoint.superseded else {})}
        return replace(outcome, result=result, external=checkpoint.wire())

    def advance(self, repository, base, move, settings, checkpoint):
        """(outcome, checkpoint) after doing what is due: prepare and publish until a pull request exists, then follow
        it, repairing forward once when its checks fail."""
        if checkpoint.pull is None:
            published = self.publish(base, move, settings, checkpoint)
            if isinstance(published, Outcome):
                return published, checkpoint
            checkpoint = published
        outcome, failed = self.follow(repository, base, checkpoint)
        if failed:
            published = self.publish(base, move, settings, checkpoint, tuple(failed))
            if isinstance(published, Outcome):
                return published, checkpoint
            return Outcome(StepState.WAITING, {"pull": published.pull, "testedHead": published.head,
                                               "repaired": failed}), published
        return outcome, checkpoint

    def publish(self, base, move, settings, checkpoint, failures=()):
        """Prepare (reproducibly, resuming a repaired branch), repair failed checks forward, push the tested commit
        and find or create its pull request: the new checkpoint, or the Outcome that ends the run. failures are the
        forge checks the published head failed, if any."""
        with self.deployment() as store:
            with self.workdir() as workdir:
                prepared = store.prepare(base, move, workdir, settings=settings)
            if isinstance(prepared, Unchanged):
                return done({"selected": {"deployment": {"repository": self.forge.repository, "commit": base}},
                             "unchanged": True, "kept": dict(prepared.kept)})
            repairs = checkpoint.repairs
            failures = failures or tuple(map(brief, failed_receipts(prepared.receipts)))
            while failures:
                change = self.repair(prepared, failures) if self.repair and repairs < REPAIR_ROUNDS else None
                if change is None:
                    return Outcome(StepState.FAILED, {"branch": prepared.branch, "commit": prepared.commit,
                                                      "failed": list(failures)})
                repairs += 1
                with self.workdir() as workdir:
                    prepared = store.add_fix(prepared, workdir, *change)
                failures = tuple(map(brief, failed_receipts(prepared.receipts)))
            publication = self.forge.publication(prepared.branch, checkpoint.base or self.forge.default_branch())
            # A head already published moves on only by a fast-forward from it (Publication.push, previous=).
            previous = checkpoint.head if checkpoint.head not in (None, prepared.commit) else None
            publication.push(store.store, self.runner, prepared.commit, previous=previous)
        checkpoint = replace(checkpoint, branch=prepared.branch, base=publication.base, head=prepared.commit,
                             repairs=repairs)
        pull = publication.find_or_create(prepared.commit, prepared.title, prepared.body)
        return replace(checkpoint, pull=pull.number)

    def follow(self, repository, base, checkpoint):
        """(outcome, failed checks to repair) for the published pull request: selected once merged with the tested
        pins, waiting while open, failed when its checks fail and no repair is left."""
        publication = self.forge.publication(checkpoint.branch, checkpoint.base)
        pull = publication.status(checkpoint.pull)
        require_commit(pull.commit, checkpoint.head, "the deployment pull request")
        reference = {"pull": pull.number, "testedHead": checkpoint.head}
        if pull.state == "merged":
            return self.merged(repository, base, checkpoint, pull, reference), ()
        if pull.state == "closed":
            return Outcome(StepState.BLOCKED, {**reference, "action": f"pull request #{pull.number} was closed "
                                                                    "without merging; reopen it"}), ()
        failed, pending = failed_checks(self.forge.checks(checkpoint.head))
        if failed and (self.repair is None or checkpoint.repairs >= REPAIR_ROUNDS):
            return Outcome(StepState.FAILED, {**reference, "failed": failed}), ()
        if failed:
            return None, failed
        return Outcome(StepState.WAITING, {**reference, "checks": "pending" if pending else "passed"}), ()

    def merged(self, repository, base, checkpoint, pull, reference):
        """The Outcome for a merged pull request: the merged commit, once the deployment store has it, it descends
        from the base and it pins exactly what the tested head pins."""
        merged = pull.merged_commit
        with self.deployment() as store:
            objects = store.objects()
            if not objects("cat-file", "-e", f"{merged}^{{commit}}").ok:
                return Outcome(StepState.WAITING, {**reference, "mergedCommit": merged,
                                                   "action": "fetch the merged deployment commit"})
            if not objects("merge-base", "--is-ancestor", base, merged).ok:
                raise DeployRepoError("the merged deployment commit does not descend from the base")
            pins = [commit_file(objects, commit, PINS)[0] for commit in (checkpoint.head, merged)]
        if pins[0] is None or pins[0] != pins[1]:
            raise DeployRepoError(f"the merged deployment commit does not pin what the tested head pins ({PINS})")
        return done({**reference, "mergedCommit": merged,
                     "selected": {"deployment": {"repository": repository, "commit": merged}}})
