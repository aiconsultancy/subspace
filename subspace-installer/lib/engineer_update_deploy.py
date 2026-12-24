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
from contextlib import AbstractContextManager, ExitStack, contextmanager
from dataclasses import asdict, dataclass, field, replace
from functools import partial
from pathlib import Path
import re
import time

from engineer_deployment_evidence import (PublicationState, brief, compare_paths, failures_for, forge_checks,
                                          merge_currentness, read_default, selection_currentness)
from engineer_deploy_repo import (FLEET_INPUTS, PINS, DeploymentStore, DeployRepoError, Move, Pin, Prepared,
                                  Unchanged)
from engineer_forge import (CREATE_POLLS, BranchMissing, BranchMoved, CreateLag, CreateRejected, Forge, ForgeError, HTTPFailure,
                            PublicationPrerequisite, Pull, PushRejected, PushUnavailable, ReconciliationUnavailable, RetryableForgeError,
                            Unconfirmed, VisibilityLag, branch_ref, engineer_branch, require_commit)
from engineer_git import ORIGINAL_OBJECTS
from engineer_plan_model import StepState
from engineer_plans import CreateReservation, PlanStore, digest, encoded
from engineer_repository_lease import FetchError, RetryableStoreError, StoreNeedsReconciliation
from engineer_source_cache import StoreUnavailable
from engineer_updates import (Outcome, RepairDeferred, bound_reconciliation, done, error_text, expired, forge_outcome,
                              reconciliation_left, start_reconciliation)
from fleet_validate import COMMIT_SHA

STEP = "deploy-repo"
REFRESH_HEAD = "refresh the surveyed deployment default HEAD"
REPAIR_ROUNDS = 2


DELIVERY_POLLS = 5
REDELIVERY_POLLS = 2
MAX_REDELIVERIES = 2
SUPERSEDED = 5  # earlier pull requests a checkpoint remembers
CLEANUP_NOTES = 3  # clean-up failures kept beside a failed step's own error
class DeploymentUnavailable(FetchError):
    """The selected deployment work stores could not be opened for this attempt."""


@dataclass(frozen=True)
class Pending:
    intended: str
    delivered: bool = False
    observations: int = 0  # Old ref reads before a guarded redelivery.
    visibility_polls: int = 0  # Successful reads that do not yet show the acknowledged result.
    redeliveries: int = 0
    attempted: bool = False  # Written before calling Git, including when its return never arrives.
    create_attempted: bool = False
    create_polls: int = 0
    refused: str | None = None
    reconcile_started: int | None = None
    reconcile_passes: int = 0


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
    repository: str | None = None
    earlier: dict = field(default_factory=dict)  # Durable evidence by (repository, Engineer branch), not display history.

    @property
    def can_repair(self):
        return self.repairs < REPAIR_ROUNDS

    @staticmethod
    def published(external):
        pull = external.get("pull") if isinstance(external, dict) else None
        return type(pull) is int and pull > 0

    @classmethod
    def intent(cls, external):
        """The saved first-publication intent, complete enough for a read-only lookup."""
        if not isinstance(external, dict) or external.get("pull") is not None or external.get("head") is not None:
            return None
        checkpoint = cls.load(external)
        inputs, intended = checkpoint.inputs, checkpoint.pending.intended if checkpoint.pending else None
        if not (isinstance(inputs, str) and re.fullmatch(r"[0-9a-f]{64}", inputs)
                and isinstance(intended, str) and COMMIT_SHA.fullmatch(intended)):
            return None
        try:
            if engineer_branch(checkpoint.branch) == branch_ref(checkpoint.base):
                return None
        except ForgeError:
            return None
        return checkpoint

    @property
    def observing(self):
        """A numbered head being checked read-only, not a reservation to push another head."""
        return (self.pull is not None and self.pending is not None and self.head == self.pending.intended
                and not (self.pending.attempted or self.pending.create_attempted))

    @classmethod
    def load(cls, external):
        stored = dict(external) if isinstance(external, dict) else {}
        try:
            intended, delivered = stored.pop("intended", None), stored.pop("delivered", False)
            polls = stored.pop("delivery_polls", 0)
            stored.pop("create_pull", None)  # Legacy checkpoints cached PR text; the tested commit owns it now.
            if isinstance(stored.get("pending"), dict):
                # Recovery no longer needs the fields older checkpoints kept for it.
                saved = {key: value for key, value in stored["pending"].items()
                         if key not in ("create_recovered", "recovery_windows")}
                stored["pending"] = Pending(**{"attempted": True, "create_attempted": True, **saved})
            elif intended is not None:
                stored["pending"] = Pending(intended, delivered, 0 if delivered else polls, polls if delivered else 0,
                                            attempted=True, create_attempted=stored.get("pull") is None)
            previous = cls(**{**stored, "superseded": tuple(stored.get("superseded") or ())})
        except TypeError:
            if stored.get("branch") is not None or stored.get("earlier") or stored.get("pending") is not None:
                raise ValueError("The stored deployment publication evidence is unreadable") from None
            previous = cls("")
        if not isinstance(previous.earlier, dict) or (previous.pending is not None and not isinstance(previous.pending, Pending)):
            raise ValueError("The stored deployment publication evidence is unreadable")
        return previous

    @classmethod
    def resume(cls, external, inputs, repository=None):
        """Retain the old branch's evidence even when the planner selects different inputs."""
        repository = repository.lower() if repository is not None else None
        previous = cls.load(external)
        if previous.inputs == inputs:
            if repository is not None and previous.repository not in (None, repository):
                raise ValueError("The stored deployment publication belongs to a different repository")
            if previous.repository is None and repository is not None:
                return replace(previous, repository=repository)
            return previous
        replaced = ({"branch": previous.branch, "pull": previous.pull},) if previous.pull is not None else ()
        recent = (*previous.superseded, *replaced)[-SUPERSEDED:]
        earlier = dict(previous.earlier)
        if previous.branch is not None:
            key = digest([previous.repository, previous.branch])
            evidence = replace(previous, earlier={}, superseded=()).wire()
            earlier[key] = evidence
            # Completed creates remain reserved in the journal. Limit the
            # local cache of confirmed PRs without losing unfinished pushes.
            retained = {(row["branch"], row["pull"]) for row in recent}
            earlier = {k: row for k, row in earlier.items() if row.get("pending") or not row.get("pull")
                       or (row.get("branch"), row["pull"]) in retained}
            encoded(earlier)
        return cls(inputs, superseded=recent, repository=repository,
                   earlier=earlier)

    def revisit(self, branch):
        key = digest([self.repository, branch])
        if key not in self.earlier:
            # An older checkpoint has no repository field. Its full input digest
            # still includes the repository; only that exact input can reclaim it.
            key = digest([None, branch])
        if key not in self.earlier:
            return self
        previous = self.load(self.earlier[key])
        # A fresh preparation can encounter an earlier create on the same branch. Retain the no-POST reservation
        # and reconcile it read-only even if the full installation generation changed.
        observing_create = (previous.pull is None and previous.pending is not None and previous.pending.delivered
                            and previous.pending.create_attempted)
        if (previous.branch != branch or previous.repository not in (None, self.repository)
                or (previous.inputs != self.inputs and not observing_create)):
            raise StoreNeedsReconciliation("The earlier publication of this Engineer branch needs reconciliation")
        return replace(previous, inputs=self.inputs, repository=self.repository,
                       earlier={key_: value for key_, value in self.earlier.items() if key_ != key},
                       superseded=tuple(row for row in self.superseded if row["branch"] != branch))

    def wire(self):
        return {**asdict(self), "superseded": list(self.superseded)}


def publication_generation(plan, selected):
    """Use the original plan base (before adapting its repository name for the forge)."""
    return digest(["deployment-publication", plan.id, plan.base, plan.target, selected])


def legacy_generation(plan, selected, repository):
    """The former digest, checked only alongside independent installation and publication evidence."""
    return digest([repository, plan.base["deployment"]["commit"], [list(pin) for pin in move_for(plan, selected)],
                   sorted([list(path), value] for path, value in settings_for(selected).items())])


def publication_hold(reason, action, external=None, reference=None):
    return replace(Outcome.blocked({**(reference or {}), "reason": reason, "action": action}, external,
                                   operator=True), hold=True, withdraw=action if reason == "PublicationWithdrawn" else None)


@dataclass(frozen=True)
class PublicationReview:
    state: PublicationState
    checkpoint: Checkpoint
    pull: Pull | None = None  # A complete read can establish that a create not yet sent has no PR.
    action: str | None = None
    retry_after: int = 60
    prerequisite: PublicationPrerequisite | None = None

    def outcome(self, now):
        checkpoint = self.checkpoint
        external = checkpoint.wire()
        if self.prerequisite is not None:
            return replace(forge_outcome(self.prerequisite, "deployment"), external=external)
        if self.state is PublicationState.WITHDRAWN:
            if self.pull is None:
                return publication_hold("PublicationWithdrawn", self.action, external, {"publicationObsolete": True})
            return publication_hold("PublicationWithdrawn", f"{self.action}; reconcile the pull request or reset the plan",
                                    external, {"pull": self.pull.number, "testedHead": self.pull.commit,
                                               "mergedCommit": self.pull.merged_commit, "publicationObsolete": True})
        if self.state is PublicationState.NEEDS_OPERATOR:
            return publication_hold("PublicationIdentityUnproved", self.action, external)
        if self.state in (PublicationState.NO_PRIOR_CREATE, PublicationState.RECONCILED):
            return Outcome(StepState.WAITING, external=external)
        action = self.action or "Verify the recorded deployment pull request on GitHub"
        pending = checkpoint.pending
        try:
            start_reconciliation(pending.reconcile_started, pending.reconcile_passes, now)
        except ReconciliationUnavailable:
            # The next attempt would exceed Batch D's durable window or pass count.
            return publication_hold("ReconciliationUnavailable", f"{action}; reconcile the pull request or reset the plan",
                                    external)
        return bound_reconciliation(Outcome(StepState.WAITING, {"action": action}, external,
                                            retry_after=self.retry_after), pending.reconcile_started, now)


def begin_observation(checkpoint, now):
    # Use Batch D's existing wire fields even for a settled, numbered head. An observer never sends a push or POST.
    pending = checkpoint.pending or Pending(checkpoint.head, delivered=True)
    fields = start_reconciliation(pending.reconcile_started, pending.reconcile_passes, now)
    return replace(checkpoint, pending=replace(pending, **fields))


def has_publication(checkpoint):
    pending = checkpoint.pending
    return checkpoint.pull is not None or (pending is not None and pending.create_attempted)


def observe_publication(forge, checkpoint, history, surveyed, now, save, prior_action=None, *, pull=None, selected=None):
    """Spend one saved observation under the caller's claim, before contacting the forge."""
    if not has_publication(checkpoint) and selected is None:
        if checkpoint.earlier:
            return PublicationReview(PublicationState.NEEDS_OPERATOR, checkpoint, action=
                                     "Earlier deployment publications could not be tied to this plan; reconcile them or reset the plan")
        return PublicationReview(PublicationState.NO_PRIOR_CREATE, checkpoint)
    try:
        reserved = begin_observation(checkpoint, now)
    except ReconciliationUnavailable:
        # Never hold on an expired window without one read-only look first. The read's kind decides: a pull request
        # found is followed, an outage waits, a lag is counted, and a lookup that finds nothing or a definite failure
        # keeps the expired window, which is held as before. A look never pushes or posts.
        return reconcile_publication(forge, checkpoint, history, surveyed, pull=pull, selected=selected)
    if save is not None and not save(reserved.wire()):
        raise DeployRepoError("the deploy-repo step no longer holds its reconciliation claim")
    return reconcile_publication(forge, reserved, history, surveyed, pull=pull, selected=selected)


TEMPORARY, LAG, DEFINITE = "temporary", "lag", "definite"


def read_failure(error):
    """How a failed publication read spends the observation budget: TEMPORARY, an outage that waits uncounted; LAG, a
    completed read that does not yet show the publication, or a failure that cannot be told apart from an outage,
    counted; or DEFINITE, which keeps the window and is held when it expires."""
    if isinstance(error, StoreNeedsReconciliation):
        return DEFINITE
    if isinstance(error, (RetryableStoreError, StoreUnavailable)) or (
            isinstance(error, RetryableForgeError) and not isinstance(error, VisibilityLag)):
        return TEMPORARY
    if isinstance(error, HTTPFailure):
        return TEMPORARY if error.code >= 500 else LAG if error.code == 404 else DEFINITE
    if isinstance(error, (VisibilityLag, FetchError, OSError)):
        return LAG
    return DEFINITE


def spend_observation(checkpoint, kind):
    """The checkpoint after a failed read of that kind. A temporary failure clears the observation window, so an
    outage waits without expiring it. A lag counts one visibility poll and clears the window while the count is
    below DELIVERY_POLLS; at the limit the window stays, expires and is held. A definite failure keeps it."""
    pending = checkpoint.pending
    if pending is None or kind == DEFINITE:
        return checkpoint
    if kind == TEMPORARY:
        return replace(checkpoint, pending=replace(pending, reconcile_started=None, reconcile_passes=0))
    polls = min(DELIVERY_POLLS, pending.visibility_polls + 1)
    window = {"reconcile_started": None, "reconcile_passes": 0} if polls < DELIVERY_POLLS else {}
    return replace(checkpoint, pending=replace(pending, visibility_polls=polls, **window))


def reconcile_publication(forge, checkpoint, history, surveyed, *, pull=None, selected=None):
    """Read exact forge facts once, then establish currentness separately from CI and historical proof. A read that
    fails spends the observation window by its kind (read_failure): until this change, every unreadable publication
    was held once the window ran out; now an outage waits and a lag is counted."""
    observed = checkpoint

    def unverified(action, retry_after=60, kind=DEFINITE):
        return PublicationReview(PublicationState.RETRY, spend_observation(observed, kind), pull, action, retry_after)

    def remember(number):
        nonlocal observed
        observed = replace(observed, pull=number)

    if checkpoint.repository not in (None, forge.repository.lower()):
        return PublicationReview(PublicationState.NEEDS_OPERATOR, checkpoint, action=
                                 "The recorded deployment repository does not match; verify its scope or reset the plan")
    try:
        pending = None if checkpoint.observing else checkpoint.pending
        unchanged = selected is not None and not has_publication(checkpoint)
        if pull is None and not unchanged:
            publication = forge.publication(checkpoint.branch, checkpoint.base)
            if checkpoint.pull is None:
                pull = publication.find(pending.intended, delivered=pending.delivered, remember=remember)
                if pull is None:
                    if pending.create_attempted:
                        return unverified("The deployment pull request is not visible after an unconfirmed create")
                    return PublicationReview(PublicationState.NO_PRIOR_CREATE, checkpoint)
            else:
                pull = publication.status(checkpoint.pull)
        if not unchanged and (pending is None or pull.commit != checkpoint.head):
            expected = pending.intended if pending is not None else checkpoint.head
            require_commit(pull.commit, expected, "the deployment pull request")
            checkpoint = replace(checkpoint, pull=pull.number, head=pull.commit, pending=None,
                                 repository=forge.repository.lower())
        if not unchanged and (pull.state != "merged" or (selected is not None and pull.merged_commit != selected)):
            if selected is not None:
                return unverified("The pull request did not confirm the selected deployment merge")
            return PublicationReview(PublicationState.RECONCILED, checkpoint, pull)
        branch = forge.default_branch()
        tip = forge.remote_head(branch)
        if not tip or (surveyed is not None and surveyed != tip):
            return unverified(REFRESH_HEAD, kind=LAG)
        with history(branch) as (objects, fetched):
            if fetched != tip:
                return unverified("The fetched deployment default ref does not match the forge-confirmed tip", kind=LAG)
            if unchanged:
                state, action = selection_currentness(objects, selected, tip)
                if state is PublicationState.RECONCILED:
                    return PublicationReview(state, replace(checkpoint, pending=None))
            else:
                state, action = merge_currentness(objects, pull, tip)
        return PublicationReview(state, observed if state is PublicationState.RETRY else checkpoint, pull, action)
    except PublicationPrerequisite as error:
        # Preserve write evidence but let the operator repair access outside the observation budget.
        pending = observed.pending
        if pending:
            observed = replace(observed, pending=replace(pending, reconcile_started=None, reconcile_passes=0))
        return PublicationReview(PublicationState.RETRY, observed, prerequisite=error)
    except (ForgeError, FetchError, RetryableStoreError, StoreNeedsReconciliation, StoreUnavailable, OSError) as error:
        return unverified(f"Verify the deployment pull request: {error_text(error)}", getattr(error, "retry_after", 60),
                          read_failure(error))


@dataclass(frozen=True)
class DeploymentContext:
    plans: PlanStore | None = None
    external: dict | None = None
    save: Callable[[dict], bool] | None = None
    deployment_head: str | None = None
    clock: Callable[[], float] = time.time
    attempts: int | None = None
    history: Callable[[str], AbstractContextManager] | None = None
    prior_action: str | None = None
    original_base: dict | None = None
    may_select: bool = True
    may_create: bool = True
    guarded: bool = False
    mode: str = "execute"
    evidence: dict | None = None
    selected_commit: str | None = None
    unchanged: bool = False


def publication_access_failure(context: DeploymentContext, access: Outcome):
    """Settle a failed forge setup through the same saved read budget, without dropping publication evidence."""
    detail = (access.result or {}).get("action") or (access.result or {}).get("error") or "forge access unavailable"
    action = f"The deployment pull request could not be verified ({detail})"
    stored = context.external or context.evidence
    checkpoint = Checkpoint.load(stored)
    if access.state is StepState.BLOCKED and checkpoint.pending:
        pending = replace(checkpoint.pending, reconcile_started=None, reconcile_passes=0)
        return replace(access, external=replace(checkpoint, pending=pending).wire())
    if access.state is not StepState.WAITING or not (checkpoint.pending or checkpoint.head or context.selected_commit):
        return replace(access, external=stored)
    if not (checkpoint.pending or checkpoint.head):
        checkpoint = replace(checkpoint, head=context.selected_commit)
    # A waiting forge setup failure is temporary: it waits uncounted and does not keep an observation window open,
    # so it cannot be held once the window would have run out (until this change, it was).
    checkpoint = spend_observation(checkpoint, TEMPORARY)
    return Outcome(StepState.WAITING, {"action": action}, checkpoint.wire(), retry_after=access.retry_after or 60)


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
      fetched for this run and its sources the commits to pin. Use its repository-bound runner for the push;
      retryable store errors preserve the checkpoint and wait in the planner;
    - scratch: the directory each run's scratch areas are made in (DeploymentStore.scratch: Engineer-owned, mode
      0750, in the check group);
    - repair(prepared, failures): (change(tree), commit summary) to add after failed checks, or None to give up.
    The planner's deployment context supplies the checkpoint and a writer under the deploy step's claim.
    """
    forge: Forge
    deployment: Callable[[], AbstractContextManager[DeploymentStore]]
    scratch: Path
    repair: Callable[[Prepared, tuple], tuple[Callable[[Path], None], str] | None] | None = None

    def __call__(self, plan, selected, context: DeploymentContext):
        deployment = plan.base.get("deployment") or {}
        repository, base = deployment.get("repository"), deployment.get("commit")
        if repository != self.forge.repository or not (isinstance(base, str) and COMMIT_SHA.fullmatch(base)):
            return Outcome.blocked({"action": "record the deployment repository and its commit in the installation's base"},
                                   operator=True)
        generation = publication_generation(replace(plan, base=context.original_base) if context.original_base else plan,
                                            selected)
        if context.mode != "execute":
            return self.check_selection(context, generation)
        try:
            move, settings = move_for(plan, selected), settings_for(selected)
        except DeployRepoError as error:
            return Outcome.blocked({"action": str(error)}, operator=True)
        stored = context.external
        try:
            checkpoint = Checkpoint.load(stored)
            observe = context.guarded
            if not observe:
                checkpoint = Checkpoint.resume(stored, generation, repository)
            encoded(checkpoint.wire())
        except (ValueError, TypeError):
            return publication_hold("PublicationIdentityUnproved",
                                    "The deployment evidence could not be read; reconcile the pull request or reset the plan", stored)
        run = Run(self, repository, base, move, settings, checkpoint, context.save, context.clock,
                  context.deployment_head, context.history, context.prior_action, context.plans)
        try:
            if context.attempts == 0:
                run.reset_refusal()
            if observe:
                legacy = legacy_generation(plan, selected, repository)
                outcome = run.observe(generation, legacy, context.may_select, context.may_create)
            else:
                outcome = run.advance()
        except DeploymentUnavailable as error:
            outcome = Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=60)
        except RetryableStoreError:
            if run.checkpoint.wire() != stored:
                run.record(run.checkpoint)
            raise
        except StoreNeedsReconciliation as error:
            outcome = Outcome.blocked({"action": error_text(error)}, operator=True)
        except ForgeError as error:
            outcome = forge_outcome(error, "deployment")
            if isinstance(error, PublicationPrerequisite) and run.checkpoint.pending is not None:
                run.suspend_reconciliation()
            elif outcome.state is StepState.WAITING and run.checkpoint.pull is not None and run.checkpoint.pending:
                # A waiting failure reading a known pull request spends the observation window by its kind: an
                # outage uncounted, a lag counted, neither keeping the window the next run would find expired.
                run.record(spend_observation(run.checkpoint, read_failure(error)))
        except DeployRepoError as error:
            receipt = getattr(error, "receipt", None)
            # What else failed meanwhile, such as reclaiming the scratch area after the script's own failure: the
            # Engineer's own messages (DeployRepoError.cleanup), a few of them, bounded.
            cleanup = [error_text(note) for note in getattr(error, "cleanup", ())[:CLEANUP_NOTES]]
            outcome = Outcome(StepState.FAILED, {"error": error_text(error),
                                                 **({"receipt": brief(receipt)} if receipt else {}),
                                                 **({"cleanup": cleanup} if cleanup else {})})
        # The checkpoint as far as this run got, even when it stopped part way: a push it recorded is reconciled.
        checkpoint = run.checkpoint
        if checkpoint.pending is not None:
            outcome = bound_reconciliation(outcome, checkpoint.pending.reconcile_started, int(context.clock()))
        result = {**(outcome.result or {}), **({"superseded": list(checkpoint.superseded)}
                                               if checkpoint.superseded else {})}
        return replace(outcome, result=result, external=checkpoint.wire())

    def check_selection(self, context, generation):
        """The claimed continuation: preserve the pair receipt and never enter a write path."""
        evidence = Checkpoint.load(context.evidence)
        # A new receipt has its own continuation. evaluate() keeps external evidence, but resets attempts
        # when this step's digest changes; the previous receipt's read budget must not carry over.
        checkpoint = Checkpoint.load(context.external) if context.external and context.attempts != 0 else evidence
        commit = context.selected_commit
        if not isinstance(commit, str) or not COMMIT_SHA.fullmatch(commit):
            return publication_hold("PublicationIdentityUnproved",
                                    "The selected deployment commit is not proved; reconcile the pull request or reset the plan")
        if context.mode == "withdrawal" and not evidence.pull and not context.unchanged:
            return publication_hold("PublicationIdentityUnproved",
                                    "The earlier READY deployment has no identified pull request; reconcile the selection or reset the plan")
        pull = (Pull(evidence.pull, evidence.head, "merged", commit)
                if context.mode == "confirm" and evidence.pull is not None else None)
        if context.history is None:
            return publication_hold("PublicationIdentityUnproved", "Verify the deployment history or reset the plan")
        if not has_publication(checkpoint) and checkpoint.pending is None:
            checkpoint = Checkpoint(generation, head=commit)
        now = int(context.clock())
        review = observe_publication(self.forge, checkpoint, context.history, context.deployment_head,
                                     now, context.save, context.prior_action, pull=pull, selected=commit)
        if review.state is not PublicationState.RECONCILED:
            return review.outcome(now)
        if context.mode == "withdrawal":
            if not context.unchanged and (review.pull is None or review.pull.state != "merged" or review.pull.merged_commit != commit):
                return publication_hold("PublicationIdentityUnproved",
                                        "The earlier READY merge was not confirmed; reconcile the pull request or reset the plan",
                                        review.checkpoint.wire())
            hold = publication_hold("PublicationAlreadySelected",
                                    "The same target already has a deployment; review the earlier READY plan or reset the plan",
                                    review.checkpoint.wire())
            return replace(hold, confirmed_merge=None if context.unchanged else commit)
        if not context.may_select:
            return publication_hold("PublicationGenerationUnproved",
                                    "The selected deployment's installation baseline is not proved; verify it or reset the plan",
                                    review.checkpoint.wire())
        return done(external=review.checkpoint.wire())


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
    clock: Callable[[], float] = time.time
    deployment_head: str | None = None
    read_history: Callable[[str], AbstractContextManager] | None = None
    prior_action: str | None = None
    plans: PlanStore | None = None

    def record(self, checkpoint):
        """Keep checkpoint, saved to the journal under the step's claim before anything is pushed for it."""
        if self.save is not None and not self.save(checkpoint.wire()):
            raise DeployRepoError("the deploy-repo step no longer holds its claim; nothing was pushed")
        self.checkpoint = checkpoint

    def update_pending(self, **fields):
        checkpoint = self.checkpoint
        self.record(replace(checkpoint, pending=replace(checkpoint.pending, **fields)))

    def reset_refusal(self):
        pending = self.checkpoint.pending
        if pending is not None and pending.refused is not None:
            # A planner refresh can reopen polling, but it does not prove a POST failed.
            renewed_window = not pending.create_attempted
            self.update_pending(refused=None, attempted=False, observations=0, redeliveries=0,
                                create_polls=0, visibility_polls=0,
                                **({"reconcile_started": None, "reconcile_passes": 0} if renewed_window else {}))

    def start_reconciliation(self):
        pending = self.checkpoint.pending
        self.update_pending(**start_reconciliation(pending.reconcile_started, pending.reconcile_passes, int(self.clock())))

    def suspend_reconciliation(self):
        """A confirmed operator prerequisite is not an unavailable read; retain write evidence."""
        self.update_pending(reconcile_started=None, reconcile_passes=0)

    def within_budget(self):
        if reconciliation_left(self.checkpoint.pending.reconcile_started, int(self.clock())) <= 0:
            raise ReconciliationUnavailable()

    @contextmanager
    def deployment(self):
        with ExitStack() as stack:
            try:
                store = stack.enter_context(self.step.deployment())
            except StoreNeedsReconciliation:
                raise
            except FetchError as error:
                raise DeploymentUnavailable(error_text(error)) from error
            yield store

    @contextmanager
    def history(self, branch):
        if self.read_history is not None:
            with self.read_history(branch) as history:
                yield history
            return
        with self.deployment() as store:
            objects = partial(store.objects(), env={"GIT_NO_LAZY_FETCH": "1", **ORIGINAL_OBJECTS})
            yield read_default(objects, f"refs/heads/{branch}")

    def observe(self, generation, legacy, may_select, may_create):
        checkpoint = self.checkpoint
        def reserve(wire):
            self.record(Checkpoint.load(wire))
            return True

        now = int(self.clock())
        review = observe_publication(self.step.forge, checkpoint, self.history, self.deployment_head,
                                     now, reserve, self.prior_action)
        if review.state is PublicationState.NO_PRIOR_CREATE:
            if may_create:
                self.record(Checkpoint.resume(checkpoint.wire(), generation, self.repository))
                return self.advance()
            return publication_hold("DeploymentBaselineUnproved",
                                    "A fresh deployment baseline for publication is not proved; verify it or reset the plan")
        if review.state is not PublicationState.RECONCILED:
            self.record(review.checkpoint)
            return review.outcome(now)
        pull = review.pull
        if pull.state == "closed":
            self.record(review.checkpoint)
            return publication_hold("PublicationClosed", f"Pull request #{pull.number} closed without merging; reconcile it or reset the plan")
        allowed = may_select and checkpoint.inputs in (generation, legacy)
        if not allowed or checkpoint.inputs != generation and pull.state == "open":
            if pull.state == "open":
                observed = replace(review.checkpoint, pending=self.checkpoint.pending)
                self.record(observed)
                return PublicationReview(PublicationState.RETRY, observed, pull,
                                         "The open deployment pull request has no proved selection authority").outcome(now)
            self.record(review.checkpoint)
            return publication_hold("PublicationGenerationUnproved",
                                    "The merge does not have a proved installation generation; reconcile the pull request or reset the plan")
        self.record(review.checkpoint)
        outcome = self.advance(pull)
        if outcome.state is StepState.DONE and checkpoint.inputs == legacy:
            self.record(replace(self.checkpoint, inputs=generation))
        return outcome

    def advance(self, verified=None):
        """The Outcome after doing what is due: prepare and publish until a pull request exists, then follow it,
        repairing forward when its checks fail."""
        checkpoint = self.checkpoint
        if checkpoint.branch is None and checkpoint.earlier:
            with self.deployment() as store:
                restored = checkpoint.revisit(store.branch_for(self.base, self.move, self.settings))
            if restored is not checkpoint:
                self.record(restored)
                self.reset_refusal()  # Reopen reads after an input refresh, not the original create reservation.
                checkpoint = self.checkpoint
        if verified is not None:
            if checkpoint.pending is None:
                self.confirm(verified)
                pull = verified
            else:
                pull = self.reconcile_delivery(verified)
        elif checkpoint.pull is not None and not (checkpoint.pending and checkpoint.pending.refused):
            try:
                self.record(begin_observation(checkpoint, int(self.clock())))
            except ReconciliationUnavailable:
                pass  # An expired window still gets one read-only look before it can be held (observe_publication).
            review = reconcile_publication(self.step.forge, self.checkpoint, self.history, self.deployment_head)
            self.record(review.checkpoint)
            if review.state is not PublicationState.RECONCILED:
                return review.outcome(int(self.clock()))
            pull = verified = review.pull
            if self.checkpoint.pending is not None:
                pull = self.reconcile_delivery(verified)
        elif checkpoint.pending is not None:
            pull = self.reconcile_delivery(verified)
        else:
            pull = self.publish()
        if isinstance(pull, Outcome):
            return pull
        if pull.state == "merged" and pull != verified:
            try:
                self.record(begin_observation(self.checkpoint, int(self.clock())))
            except ReconciliationUnavailable:
                pass  # As above: look once, read-only, before an expired window can be held.
            review = reconcile_publication(self.step.forge, self.checkpoint, self.history, self.deployment_head, pull=pull)
            self.record(review.checkpoint)
            if review.state is not PublicationState.RECONCILED:
                return review.outcome(int(self.clock()))
        outcome, failed = self.follow(pull)
        if outcome is not None:
            return outcome
        repaired = self.publish(failed)
        return repaired if isinstance(repaired, Outcome) else Outcome(
            StepState.WAITING, {"pull": repaired.number, "testedHead": repaired.commit})

    def publication(self):
        return self.step.forge.publication(self.checkpoint.branch, self.checkpoint.base, plans=self.plans)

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
        except (RetryableForgeError, RetryableStoreError, StoreNeedsReconciliation):
            raise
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
            parent = prepared.commit
            # A repair a killed run reserved for this head is still in flight: finish it without counting it twice.
            resumed = self.checkpoint.repairing == parent
            if self.step.repair is None or not (resumed or self.checkpoint.can_repair):
                break
            if not resumed:
                self.reserve_repair(parent)
            # Only a round reserved by this run is refunded: a resumed one was spent by the run that reserved it.
            unreserve = self.clear_repair if resumed else self.refund_declined_repair
            try:
                change = self.step.repair(prepared, failures)
                if change is None:
                    unreserve()
                    break
                with store.scratch(self.step.scratch) as workdir:
                    prepared = store.add_fix(prepared, workdir, *change)
            except RepairDeferred:
                # Deferred before the repair ran (no time left in this run). This run's own round is refunded; a
                # resumed one stays reserved, so the run that finishes it counts it once.
                if not resumed:
                    self.refund_declined_repair()
                raise
            if prepared.commit != parent:
                failures = failures_for(self.checkpoint, prepared, remote)
            else:
                self.clear_repair()  # A no-op cannot turn a failed forge check into a pass.
        if failures:
            return Outcome(StepState.FAILED, {"branch": prepared.branch, "commit": prepared.commit, "failed": list(failures)})
        return prepared

    def publish(self, failures=()):
        try:
            return self.prepare_and_publish(failures)
        except (RetryableForgeError, DeploymentUnavailable, RetryableStoreError, StoreNeedsReconciliation):
            raise  # An unreadable transient reply does not settle a possibly completed repair.
        except Exception:
            self.clear_repair()  # Includes failures entering the store or preparing the recovered local tip.
            raise

    def prepare_and_publish(self, failures):
        """Prepare (reproducibly, resuming a repaired branch), repair failed checks forward, push the tested commit
        and find or create its pull request; None, or the Outcome that ends the run. failures are the forge checks the
        published head failed, if any. A commit already intended for a push was repaired and counted: it is pushed as
        it is, never repaired or counted again."""
        step, checkpoint = self.step, self.checkpoint
        with self.deployment() as store:
            with store.scratch(step.scratch) as workdir:
                prepared = store.prepare(self.base, self.move, workdir, settings=self.settings)
            if isinstance(prepared, Unchanged):
                if checkpoint.pull is not None:
                    return Outcome.blocked({"action": "the prepared update no longer matches the bound publication"},
                                           operator=False)
                self.clear_repair()
                return done({"unchanged": True, "kept": dict(prepared.kept)},
                            selected={"deployment": {"repository": self.repository, "commit": self.base}})
            prepared = self.repair_forward(store, prepared, failures)
            if isinstance(prepared, Outcome):
                return prepared
            checkpoint = self.checkpoint
            if checkpoint.pull is not None and prepared.branch != checkpoint.branch:
                raise DeployRepoError("the prepared branch is not the bound deployment publication")
            base = checkpoint.base or step.forge.default_branch()
            self.record(replace(checkpoint, branch=prepared.branch, base=base, repairing=None,
                                pending=Pending(prepared.commit)))
            self.start_reconciliation()
            publication = self.publication()
            existing = self.push_pending(store, publication)
            return existing if existing is not None else self.bind_pending(publication, store)

    def confirm(self, pull):
        self.record(replace(self.checkpoint, head=pull.commit, pending=None, pull=pull.number))

    def push_pending(self, store, publication):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        previous = checkpoint.head if checkpoint.head != pending.intended else None
        def reserve_write():
            self.within_budget()
            self.update_pending(attempted=True, redeliveries=pending.redeliveries + int(pending.attempted), observations=0)

        try:
            existing = publication.push(store.store, store.runner, pending.intended, previous=previous,
                                        before_write=reserve_write, remember=self.remember_pull)
        except PushUnavailable:
            self.update_pending(attempted=pending.attempted, redeliveries=pending.redeliveries,
                                observations=pending.observations)
            raise
        except PushRejected as error:
            self.update_pending(refused=error_text(error))
            raise
        except RetryableForgeError:
            # The number belongs to an earlier head. Until reserve_write runs there is no repair write to reconcile.
            saved = self.checkpoint.pending
            if (checkpoint.pull is not None and saved is not None and saved.intended != checkpoint.head
                    and not (saved.attempted or saved.delivered or saved.create_attempted)):
                self.suspend_reconciliation()
            raise
        if existing is not None:
            self.confirm(existing)
            return existing
        self.mark_delivered()

    def mark_delivered(self):
        checkpoint = self.checkpoint
        self.record(replace(checkpoint, pending=replace(checkpoint.pending, delivered=True, observations=0)))

    def wait_delivery(self, error):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        polls = min(DELIVERY_POLLS, pending.visibility_polls + 1)
        if checkpoint.pull is not None:
            # A completed read of a known pull request that lags: counted, and below the limit it does not keep the
            # observation window open, as with reconcile_publication's lags (spend_observation).
            self.record(spend_observation(checkpoint, LAG))
        else:
            self.record(replace(checkpoint, pending=replace(pending, visibility_polls=polls)))
        if pending.delivered and polls == DELIVERY_POLLS:
            name = f"pull request #{checkpoint.pull}" if checkpoint.pull is not None else f"branch {checkpoint.branch}"
            if checkpoint.pull is None and isinstance(error, (BranchMissing, BranchMoved)):
                action = f"Restore the tested {name} before resetting the plan: {error_text(error)}"
                return self.refuse_publication(PushRejected(action))
            self.suspend_reconciliation()
            return Outcome.blocked({"action": f"Verify {name} on GitHub: {error_text(error)}"}, operator=True)
        return forge_outcome(error)

    def create_message(self, intended, store):
        """Recover the untruncated message from the tested branch, not from checkpoint text."""
        objects = store.objects()
        # The first deployment commit owns the review text regardless of a repair commit's format.
        chain = objects("rev-list", "--first-parent", "--reverse", f"{self.base}..{intended}")
        if not chain.ok or not chain.stdout.splitlines():
            raise DeployRepoError("Could not recover the original deployment commit's message")
        message = objects("show", "-s", "--format=%s%x00%b", chain.stdout.splitlines()[0])
        if not message.ok:
            raise DeployRepoError("Could not read the original deployment commit's message")
        title, _, body = message.stdout.partition("\0")
        return title, body.rstrip("\n") + "\n"

    def remember_pull(self, number):
        self.record(replace(self.checkpoint, pull=number))

    def bind_pending(self, publication, store=None):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        if checkpoint.pull is None and not pending.create_attempted and store is None:
            # A POST shares the repository lease. Pure reconciliation needs no work-store access.
            with self.deployment() as store:
                return self.bind_pending(publication, store)
        try:
            if checkpoint.pull is None:
                def record_create(attempted):
                    if attempted:
                        self.within_budget()
                    self.update_pending(create_attempted=attempted)

                if self.plans is None:
                    raise CreateRejected("Publication requires a persistent plan store")
                creation = CreateReservation(self.plans, pending.create_attempted, record_create, self.within_budget)
                pull = publication.bind(pending.intended, lambda: self.create_message(pending.intended, store),
                                        delivered=pending.delivered, remember=self.remember_pull, creation=creation)
            else:
                return self.observe_delivered_pull(publication, publication.pending_status(checkpoint.pull))
        except CreateLag as error:
            polls = self.checkpoint.pending.create_polls + 1
            self.update_pending(create_polls=polls)
            if polls >= CREATE_POLLS:
                return self.refuse_publication(CreateRejected("Verify or restore the pull request before resetting the plan; GitHub did not confirm creation"))
            return forge_outcome(error)
        except CreateRejected as error:
            return self.refuse_publication(error)
        except VisibilityLag as error:
            return self.wait_delivery(error)
        self.confirm(pull)
        return pull

    def refuse_publication(self, error):
        self.update_pending(refused=error_text(error))
        return forge_outcome(error)

    def closed_pending(self, pull):
        if pull is not None and pull.commit != self.checkpoint.pending.intended and pull.state != "open":
            if pull.state == "closed":
                self.suspend_reconciliation()
            return Outcome.blocked({"action": f"Review pull request #{pull.number}: it closed without the tested update"},
                                   operator=pull.state == "closed")

    def observe_delivered_pull(self, publication, pull):
        if closed := self.closed_pending(pull):
            return closed
        try:
            publication.confirm_delivery(pull, self.checkpoint.pending.intended, previous=self.checkpoint.head)
        except PushRejected as error:
            return self.refuse_publication(error)
        except VisibilityLag as error:
            return self.wait_delivery(error)
        self.confirm(pull)
        return pull

    def reconcile_delivery(self, verified=None):
        checkpoint = self.checkpoint
        pending = checkpoint.pending
        if pending.refused is not None:
            return Outcome.blocked({"action": pending.refused}, operator=False)
        if verified is None:
            # A PR number can belong to the previous head. Only evidence
            # recorded for this pending commit starts its recovery window.
            if not (pending.attempted or pending.delivered or pending.create_attempted):
                self.suspend_reconciliation()
                pending = self.checkpoint.pending
            now = int(self.clock())
            read_only = (pending.create_attempted and checkpoint.pull is None) or (checkpoint.pull is not None
                                                                                   and not pending.delivered)
            if read_only and expired(pending.reconcile_started, now):
                # A create may have been sent, or a known PR waits for an unconfirmed push: only a read-only lookup
                # may resume it. A temporary read failure waits uncharged.
                pull = self.publication().recover(checkpoint.pull, pending.intended)
                self.confirm(pull)
                return pull
            if not read_only and expired(pending.reconcile_started, now):
                # Nothing was posted, or a delivered head's PR is known: renew the window as soon as it has run out
                # and run the in-window flow, whose counters bound every completed read that lags.
                self.update_pending(reconcile_started=now, reconcile_passes=1)
            else:
                self.start_reconciliation()
        publication = self.publication()
        try:
            pull = verified or (publication.pending_status(checkpoint.pull) if checkpoint.pull is not None else None)
        except VisibilityLag as error:
            return self.wait_delivery(error)
        if pull is not None and pull.commit == pending.intended:
            self.confirm(pull)
            return pull
        if closed := self.closed_pending(pull):
            return closed
        if pending.delivered:
            return self.observe_delivered_pull(publication, pull) if pull is not None else self.bind_pending(publication)
        if self.step.forge.observing and not (checkpoint.pull or pending.attempted or pending.create_attempted):
            pull = publication.find(pending.intended, remember=self.remember_pull)
            if pull is None:
                self.suspend_reconciliation()
                return Outcome(StepState.WAITING, {"action": "Waiting for the publishing fleet"}, retry_after=60)
            self.confirm(pull)
            return pull
        seen = self.step.forge.remote_head(checkpoint.branch)
        if seen == pending.intended:
            self.mark_delivered()
            return self.observe_delivered_pull(publication, pull) if pull is not None else self.bind_pending(publication)
        require_commit(seen, checkpoint.head, "the remote Engineer branch")
        if pending.attempted and pending.observations < REDELIVERY_POLLS:
            observed = replace(checkpoint, pending=replace(pending, observations=pending.observations + 1))
            # A completed read of the old ref, counted in observations; for a known pull request it does not keep the
            # observation window open (spend_observation), which would be held before the next read.
            self.record(spend_observation(observed, TEMPORARY) if checkpoint.pull is not None else observed)
            return forge_outcome(Unconfirmed("The Engineer branch has not confirmed the attempted push"))
        if pending.redeliveries >= MAX_REDELIVERIES:
            return self.refuse_publication(PushRejected("Git did not confirm delivery after guarded retries; verify the Engineer branch"))
        # Two read-only polls did not confirm delivery. Try the recorded commit under the original lease, no checks.
        with self.deployment() as store:
            existing = self.push_pending(store, publication)
            return existing if existing is not None else self.bind_pending(publication, store)

    def follow(self, pull):
        """(outcome, failed checks to repair) for the published pull request: selected once merged as tested,
        waiting while open, failed when its checks fail and no repair is left."""
        checkpoint = self.checkpoint
        require_commit(pull.commit, checkpoint.head, "the deployment pull request")
        reference = {"pull": pull.number, "testedHead": checkpoint.head}
        if pull.state == "closed":
            return Outcome.blocked({**reference, "closedWithoutMerge": True,
                                    "action": f"pull request #{pull.number} was closed "
                                                           "without merging; reopen it"}, operator=True), ()
        failed, state = forge_checks(self.step.forge.checks(checkpoint.head))
        if pull.state == "merged":
            if state == "pending" and not failed:
                return Outcome(StepState.WAITING, {**reference, "checks": state}), ()
            if failed or state != "passed":
                return Outcome.blocked({**reference, "checks": state, "failed": failed,
                                                   "action": f"pull request #{pull.number} merged without its checks "
                                                             "passing on the tested head; review it"}, operator=False), ()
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
            same_files = same_tree and compare_paths(objects, head, merged, (PINS, FLEET_INPUTS)).ok
            if not (same_tree and same_files):
                return Outcome.blocked({**reference, "action": "the merged deployment commit is not the tested "
                                                               "update landed on its base; review it"}, operator=False)
        return done(reference, selected={"deployment": {"repository": self.repository, "commit": merged}})
