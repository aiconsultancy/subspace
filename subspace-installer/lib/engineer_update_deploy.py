"""The update planner's deploy-repo step (SUB-174 §4): update the deployment repository for a plan's selected
components and settings, publish it as one Engineer pull request, follow that pull request to its merge and select
the merged commit. engineer_update_runner.Production composes it from the installation's services.

    DeployRepoStep(forge, deployment, scratch, runner, repair=None)(plan, selected, context) -> Outcome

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
from pathlib import Path

from engineer_checks import CheckReceipt
from engineer_deploy_repo import (FLEET_INPUTS, PINS, DeploymentStore, DeployRepoError, Move, Pin, Prepared,
                                  Unchanged)
from engineer_forge import Forge, ForgeError, PushUnconfirmed, StaleHead, Unconfirmed, require_commit
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_updates import Outcome, done, error_text, forge_outcome
from fleet_validate import COMMIT_SHA

STEP = "deploy-repo"
REPAIR_ROUNDS = 2
DELIVERY_POLLS = 5
REDELIVERY_POLLS = 2
CREATE_BODY_BYTES = 2048  # Leave room for escaped text and other fields in the 16 KiB plan checkpoint.
TAIL = 1000  # characters of a failed check's output kept in the step's result
SUPERSEDED = 5  # earlier pull requests a checkpoint remembers
PASSED = {"success", "neutral", "skipped"}  # check run conclusions that pass the head
# Check run conclusions that fail the head and call for a repair. Any other (cancelled, stale) proves nothing.
FAILURES = {"failure", "timed_out", "action_required", "startup_failure"}


@dataclass(frozen=True)
class CreatePull:
    title: str
    body: str

    @classmethod
    def from_prepared(cls, prepared):
        body = prepared.body
        raw = body.encode()
        if len(raw) > CREATE_BODY_BYTES:
            body = raw[:CREATE_BODY_BYTES].decode(errors="ignore") + "\n\nSee the tested diff for remaining review details."
        return cls(prepared.title, body)


@dataclass(frozen=True)
class Pending:
    intended: str
    delivered: bool = False
    polls: int = 0
    create: CreatePull | None = None  # Needed only when no pull number has been bound yet.


@dataclass(frozen=True)
class Checkpoint:
    """The step's publication, kept in its external field: the inputs it was prepared for (a digest), its Engineer
    branch and pull request base, the tested commit once the pull request confirms it, the commit a push is under way for
    (intended, recorded with the repairs counted so far before the push), the pull request number once found or
    created, and the pull requests of earlier inputs, for a person to close."""
    inputs: str
    branch: str | None = None
    base: str | None = None
    head: str | None = None
    pull: int | None = None
    repairs: int = 0
    superseded: tuple = ()
    repairing: str | None = None  # Local parent of a repair reserved but not yet reconciled.
    pending: Pending | None = None

    @property
    def can_repair(self):
        return self.repairs < REPAIR_ROUNDS

    @classmethod
    def resume(cls, external, inputs):
        """The stored checkpoint for these inputs, or a new one that remembers the stored pull request it replaces."""
        stored = dict(external) if isinstance(external, dict) else {}
        try:
            intended, delivered = stored.pop("intended", None), stored.pop("delivered", False)
            polls, create = stored.pop("delivery_polls", 0), stored.pop("create_pull", None)
            if intended is not None:
                stored["pending"] = Pending(intended, delivered, polls, CreatePull(**create) if create else None)
            previous = cls(**{**stored, "superseded": tuple(stored.get("superseded") or ())})
        except TypeError:
            previous = cls("")
        if previous.inputs == inputs:
            return previous
        replaced = ({"branch": previous.branch, "pull": previous.pull},) if previous.pull is not None else ()
        return cls(inputs, superseded=(*previous.superseded, *replaced)[-SUPERSEDED:])

    def wire(self):
        row = asdict(self)
        pending = row.pop("pending") or {}
        return {**row, "superseded": list(self.superseded), "intended": pending.get("intended"),
                "delivered": pending.get("delivered", False), "delivery_polls": pending.get("polls", 0),
                "create_pull": pending.get("create")}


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


def failures_for(checkpoint, prepared, remote=()):
    """Remote failures belong to the published SHA; a saved push intent already passed local preparation."""
    if checkpoint.pending is not None and checkpoint.pending.intended == prepared.commit:
        return ()
    if prepared.commit == checkpoint.head and remote:
        return tuple(remote)
    return tuple(map(brief, failed_receipts(prepared.receipts)))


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


@dataclass(frozen=True)
class DeployRepoStep:
    """The deploy-repo seam (engineer_updates.Steps.deploy_repo), over injected services:
    - forge: the deployment repository's Forge;
    - deployment(): the locked DeploymentStore, its store holding the deployment repository's default branch as
      fetched for this run and its sources the commits to pin;
    - scratch: the directory each run's scratch areas are made in (DeploymentStore.scratch: Engineer-owned, mode
      0750, in the check group);
    - runner: the Engineer's Git runner, for Publication.push;
    - repair(prepared, failures): (change(tree), commit summary) to add after failed checks, or None to give up.
    The planner's StepContext gives the stored checkpoint (previous.external) and saves it before a push (save).
    """
    forge: Forge
    deployment: Callable[[], AbstractContextManager[DeploymentStore]]
    scratch: Path
    runner: Callable
    repair: Callable[[Prepared, tuple], tuple[Callable[[Path], None], str] | None] | None = None

    def __call__(self, plan, selected, context):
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
        stored = context.previous.external if context.previous is not None else None
        run = Run(self, repository, base, move, settings, Checkpoint.resume(stored, inputs), context.save)
        try:
            outcome = run.advance()
        except ForgeError as error:
            outcome = forge_outcome(error)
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

    def record(self, checkpoint):
        """Keep checkpoint, saved to the journal under the step's claim before anything is pushed for it."""
        if self.save is not None and not self.save(checkpoint.wire()):
            raise DeployRepoError("the deploy-repo step no longer holds its claim; nothing was pushed")
        self.checkpoint = checkpoint

    def advance(self):
        """The Outcome after doing what is due: prepare and publish until a pull request exists, then follow it,
        repairing forward when its checks fail."""
        checkpoint = self.checkpoint
        if checkpoint.pending is not None and (checkpoint.pull is not None or checkpoint.pending.create is not None):
            waiting = self.reconcile_delivery()
            if waiting is not None:
                return waiting
        elif checkpoint.pull is None:
            # Also upgrades an initial intent from before the journal retained the PR text.
            waiting = self.publish()
            if waiting is not None:
                return waiting
        outcome, failed = self.follow()
        return outcome if outcome is not None else self.publish(failed) or Outcome(
            StepState.WAITING, {"pull": self.checkpoint.pull, "testedHead": self.checkpoint.head})

    def publication(self):
        return self.step.forge.publication(self.checkpoint.branch, self.checkpoint.base)

    def reserve_repair(self, parent):
        checkpoint = self.checkpoint
        self.record(replace(checkpoint, repairs=checkpoint.repairs + 1, repairing=parent))

    def clear_repair(self):
        if self.checkpoint.repairing is not None:
            self.record(replace(self.checkpoint, repairing=None))

    def refund_declined_repair(self):
        checkpoint = self.checkpoint
        self.record(replace(checkpoint, repairs=checkpoint.repairs - 1, repairing=None))

    def repair_forward(self, store, prepared, remote):
        try:
            outcome = self._repair_forward(store, prepared, remote)
        except Exception:
            self.clear_repair()  # A normal failure is settled; only a crashed worker needs reconciliation.
            raise
        if isinstance(outcome, Outcome):
            self.clear_repair()
        return outcome

    def _repair_forward(self, store, prepared, remote):
        failures = failures_for(self.checkpoint, prepared, remote)
        if self.checkpoint.repairing == prepared.commit and not failures:
            return Outcome(StepState.WAITING, {"pull": self.checkpoint.pull, "testedHead": self.checkpoint.head})
        while failures:
            if self.step.repair is None or not self.checkpoint.can_repair:
                break
            parent = prepared.commit
            self.reserve_repair(parent)
            change = self.step.repair(prepared, failures)
            if change is None:
                self.refund_declined_repair()
                break
            with store.scratch(self.step.scratch) as workdir:
                prepared = store.add_fix(prepared, workdir, *change)
            if prepared.commit != parent:
                failures = failures_for(self.checkpoint, prepared, remote)
            else:
                self.clear_repair()  # A no-op cannot turn a failed forge check into a pass.
        if failures:
            return Outcome(StepState.FAILED, {"branch": prepared.branch, "commit": prepared.commit, "failed": list(failures)})
        return prepared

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
                self.clear_repair()
                return done({"unchanged": True, "kept": dict(prepared.kept)},
                            selected={"deployment": {"repository": self.repository, "commit": self.base}})
            prepared = self.repair_forward(store, prepared, failures)
            if isinstance(prepared, Outcome):
                return prepared
            checkpoint = self.checkpoint
            base = checkpoint.base or step.forge.default_branch()
            create = CreatePull.from_prepared(prepared) if checkpoint.pull is None else None
            pending = checkpoint.pending or Pending(prepared.commit)
            require_commit(prepared.commit, pending.intended, "the prepared Engineer branch")
            self.record(replace(checkpoint, branch=prepared.branch, base=base, repairing=None,
                                pending=replace(pending, create=create)))
            publication = self.publication()
            if not pending.delivered:
                self.push_pending(store, publication)
        return self.bind_pending(publication)

    def confirm(self, pull):
        self.record(replace(self.checkpoint, head=pull.commit, pending=None, pull=pull.number))

    def push_pending(self, store, publication):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        previous = checkpoint.head if checkpoint.head != pending.intended else None
        publication.push(store.store, self.step.runner, pending.intended, previous=previous)
        self.mark_delivered()

    def mark_delivered(self):
        checkpoint = self.checkpoint
        self.record(replace(checkpoint, pending=replace(checkpoint.pending, delivered=True, polls=0)))

    def wait_delivery(self, error):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        polls = min(DELIVERY_POLLS, pending.polls + 1)
        self.record(replace(checkpoint, pending=replace(pending, polls=polls)))
        if pending.delivered and polls == DELIVERY_POLLS:
            name = f"pull request #{checkpoint.pull}" if checkpoint.pull is not None else f"branch {checkpoint.branch}"
            return Outcome(StepState.BLOCKED, {"action": f"Verify {name} on GitHub: {error_text(error)}"},
                           retry_after=3600, backoff=False)
        return forge_outcome(error)

    def bind_pending(self, publication, pull=None):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        try:
            if checkpoint.pull is None:
                pull = publication.find_or_create(pending.intended, pending.create.title, pending.create.body)
            else:
                pull = pull if pull is not None else publication.status(checkpoint.pull)
                pull = publication.require_head(pull, pending.intended, delivered=True)
        except Unconfirmed as error:
            return self.wait_delivery(error)
        except StaleHead:
            if checkpoint.pull is not None or not pending.delivered:
                raise
            return self.wait_delivery(Unconfirmed("The bound pull request does not yet report the tested commit"))
        self.confirm(pull)
        return None

    def reconcile_delivery(self):
        checkpoint = self.checkpoint
        publication = self.publication()
        pending = checkpoint.pending
        pull = publication.status(checkpoint.pull) if checkpoint.pull is not None else None
        if pull is not None and pull.commit == pending.intended:
            self.confirm(pull)
            return None
        if pull is not None and pull.state != "open":
            return Outcome(StepState.BLOCKED, {"action": f"Review pull request #{pull.number}: it closed without the tested update"})
        if pending.delivered:
            return self.bind_pending(publication, pull)
        seen = self.step.forge.remote_head(checkpoint.branch)
        if seen == pending.intended:
            self.mark_delivered()
            return self.bind_pending(publication, pull)
        require_commit(seen, checkpoint.head, "the remote Engineer branch")
        if pending.polls < REDELIVERY_POLLS:
            return self.wait_delivery(Unconfirmed("The Engineer branch has not confirmed the attempted push"))
        # Two read-only polls did not confirm delivery. Try the recorded commit under the original lease, no checks.
        self.record(replace(checkpoint, pending=replace(pending, polls=0)))
        try:
            with self.step.deployment() as store:
                self.push_pending(store, publication)
        except PushUnconfirmed as error:
            return self.wait_delivery(error)
        return self.bind_pending(publication)

    def follow(self):
        """(outcome, failed checks to repair) for the published pull request: selected once merged as tested,
        waiting while open, failed when its checks fail and no repair is left."""
        checkpoint = self.checkpoint
        publication = self.publication()
        pull = publication.status(checkpoint.pull)
        require_commit(pull.commit, checkpoint.head, "the deployment pull request")
        reference = {"pull": pull.number, "testedHead": checkpoint.head}
        if pull.state == "closed":
            return Outcome(StepState.BLOCKED, {**reference, "action": f"pull request #{pull.number} was closed "
                                                                    "without merging; reopen it"}), ()
        failed, state = forge_checks(self.step.forge.checks(checkpoint.head))
        if pull.state == "merged":
            if state == "pending" and not failed:
                return Outcome(StepState.WAITING, {**reference, "checks": state}), ()
            if failed or state != "passed":
                return Outcome(StepState.BLOCKED, {**reference, "checks": state, "failed": failed,
                                                   "action": f"pull request #{pull.number} merged without its checks "
                                                             "passing on the tested head; review it"}), ()
            return self.merged(pull.merged_commit, reference), ()
        if checkpoint.repairing is not None:
            return None, failed  # The local repair may have completed regardless of the old head's current verdict.
        if failed and (self.step.repair is None or not checkpoint.can_repair):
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
        return done(reference, selected={"deployment": {"repository": self.repository, "commit": merged}})
