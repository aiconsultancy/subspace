#!/usr/bin/python3
"""The Chief Engineer's update planner (SUB-174 design §1–§7): one check finds the newest candidate for a scope, keeps
one plan for it in the plan store, and moves that plan step by step to READY, with exact build inputs, or to the
state that says what it waits on. It never deploys: SUB-175 deploys a READY plan.

    check(db, steps, scope=…, baseline=…, state_dir=…, decisions=None)   one run, under updates.lock
    show(db, plan_id)                                                the plan, its steps and decisions
    status(db)                                                       the plans in flight and the latest ready ones
    target_digest(selected)                                          what a rollout pins a READY plan by

Steps, in the plan store's stage order: resolve (the target), compare, integrate:<component> for a fork,
effective (settings kept or a question), decide:<key> for a question, deploy-repo for a deployment repository, and
pair-test. Each is a callable seam (Steps) returning an Outcome; integrate is engineer_integrate's and deploy-repo
engineer_update_deploy.DeployRepoStep. A step is re-run only when what it reads changes
(PlanStore.evaluate), started and settled under a claim, so a step interrupted by a restart is requeued once
(recover_running) and never settled twice.

selected, a READY plan's exact build inputs:
    {"components": {name: {"repository", "commit"}}, "deployment"?: {"repository", "commit"}, "settings"?: {...}, "upgrade"?: True}

The installed check entry point remains release-gated. Standard library only."""

import argparse
from collections.abc import Callable
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass, replace
import fcntl
from functools import partial
import json
from pathlib import Path
import sqlite3
import sys
import time
from typing import TYPE_CHECKING, Literal

from engineer_compare import bounded_record, compare
from engineer_decisions import (Answer, Closed, CreateUncertain, DecisionMissing, DecisionsUnavailable, InvalidDecision, Option, Pending,
                                ProposalRefused, Question, attached, decide_step, decision_body, ensure, poll,
                                question_record, recover_candidate, verified_proposal)
from engineer_forge import (RECONCILIATION_SECONDS, CreateRejected, CredentialUnavailable, HTTPFailure,
                            PublicationPrerequisite, PublicationScopeError, PushRejected, ReconciliationUnavailable,
                            RetryableForgeError)
from engineer_plan_model import PLAN_FINAL, PlanState, StepState
from engineer_plans import VALUE_LIMIT, PlanStore, Step, digest
from engineer_releases import Release, RecommendedStargate, ReleaseCatalogue, Stream, recommended_stargate, release_candidates
from engineer_repository_lease import RetryableStoreError
from engineer_update_policy import Reason, preserve_defaults, refusal_action
from fleet_validate import COMMIT_SHA
from engineer_plan_history import NAMES, changed_installation, history_key, proved_new_release

if TYPE_CHECKING:
    from engineer_update_deploy import DeploymentContext

LOCK = "updates.lock"
BACKOFF = (3600, 6 * 3600)  # after a failed step; then it waits until what it reads changes
HELD = 2 ** 62
CONFIRM_DEPLOYMENT = "pair-test:deployment-confirmation"
LINE_LIMIT = 300
WAITS = {StepState.WAITING: PlanState.WAITING, StepState.BLOCKED: PlanState.BLOCKED,
         StepState.FAILED: PlanState.FAILED}
NEXT = {PlanState.READY: "deploy it", PlanState.WAITING: "wait for its pull request or checks",
        PlanState.DECIDING: "answer its decision", PlanState.BLOCKED: "see engineer_updates.py show",
        PlanState.FAILED: "see engineer_updates.py show", PlanState.PREPARING: "none"}
ERROR_TEXT = 256  # characters of an error message kept in the step's result


@dataclass(frozen=True)
class Outcome:
    """A bounded result, durable external evidence, and build inputs selected by a completed step."""
    state: StepState
    result: dict | None = None
    external: dict | None = None
    retry_after: int = 0
    selected: dict | None = None
    block: Literal["operator", "refusal"] | None = None
    hold: bool = False
    withdraw: str | None = None
    confirmed_merge: str | None = None  # Merge commit rechecked during READY review.

    def __post_init__(self):
        if (self.state is StepState.BLOCKED) != (self.block is not None):
            raise ValueError("Classify a blocked outcome as an operator prerequisite or a refusal")

    @classmethod
    def blocked(cls, result, external=None, *, operator: bool):
        return cls(StepState.BLOCKED, result, external, retry_after=3600 if operator else 0,
                   block="operator" if operator else "refusal")


# How long a decision the Engineer cannot read as its own waits before it is read again.
INVALID_DECISION_RETRY = 15 * 60


def error_text(error):
    """An error's message, bounded, as a step's result keeps it."""
    return str(error)[:ERROR_TEXT]


class RepairDeferred(RetryableStoreError):
    """The repair seam could not start a repair in this run (too little time, the model unreachable): the step waits
    for a later run, and the round reserved for it is refunded."""


TOO_LATE = "This planner run had too little time left for a repair; the next run repairs it"
REPAIR_DEFERRALS = 3  # Consecutive uncharged deferrals of one model repair before its result says what to check.


def deferred(outcome, previous):
    """A model repair's uncharged deferral (too little time, or its model unavailable), counted in the step's result
    from its previous one. Advisory only: the step still waits and every later due run tries again; from the
    REPAIR_DEFERRALS-th in a row its result also says what to check. Any other outcome, as an attempt that starts
    gives, drops the count."""
    count = (previous or {}).get("deferrals")
    result = {**(outcome.result or {}), "deferrals": (count if type(count) is int and count > 0 else 0) + 1}
    if result["deferrals"] >= REPAIR_DEFERRALS:
        result["action"] = (
            f"{result['deferrals']} planner runs in a row had too little time left for a repair"
            if TOO_LATE in str(result.get("reason") or result.get("error")) else
            f"The Chief Engineer's model has been unavailable for {result['deferrals']} runs: check its provider access")
    return replace(outcome, result=result)


def credential_blocked(error):
    """Credential changes are external to plan inputs; never exhaust the plan's retry budget on them."""
    return Outcome.blocked({"action": f"Configure the scoped publication credential: {error_text(error)}"}, operator=True)


def scope_blocked(error):
    return Outcome.blocked({"action": f"Verify the recorded publication repository scope: {error_text(error)}"}, operator=True)


def forge_outcome(error, noun="Engineer"):
    if isinstance(error, CredentialUnavailable):
        return credential_blocked(error)
    if isinstance(error, PublicationScopeError):
        return scope_blocked(error)
    if isinstance(error, PublicationPrerequisite):
        return Outcome.blocked({"action": error.action(noun)}, operator=True)
    if isinstance(error, ReconciliationUnavailable):
        return Outcome.blocked({"action": error_text(error), "reason": "ReconciliationUnavailable"}, operator=False)
    if isinstance(error, (PushRejected, CreateRejected)):
        return Outcome.blocked({"action": error_text(error)}, operator=False)
    if isinstance(error, RetryableForgeError):
        return Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=error.retry_after)
    if isinstance(error, HTTPFailure) and error.code >= 500:
        return Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=60)
    return Outcome(StepState.FAILED, {"error": error_text(error), "reason": type(error).__name__})


MAX_RECONCILIATION_PASSES = 60  # A wall-clock rollback cannot buy an unlimited number of calls.


def reconciliation_left(started, now):
    return RECONCILIATION_SECONDS - max(0, now - started)


def expired(started, now):
    """Whether a started window has run out: from its last second, when start_reconciliation refuses another pass."""
    return type(started) is int and started >= 0 and reconciliation_left(started, now) <= 0


def recovery_due(started, now):
    """Leave a full retry interval after expiry before looking for a restored pull request."""
    return type(started) is int and started >= 0 and reconciliation_left(started, now) <= -60


def start_reconciliation(started, passes, now):
    """Reserve one attempt in a bounded window, before any forge I/O."""
    if started is None and passes == 0:
        started = now
    if (type(started) is not int or started < 0 or type(passes) is not int
            or not 0 <= passes < MAX_RECONCILIATION_PASSES or reconciliation_left(started, now) <= 0):
        raise ReconciliationUnavailable()
    return {"reconcile_started": started, "reconcile_passes": passes + 1}


def bound_reconciliation(outcome, started, now):
    """Wake at the durable deadline even if a transport retry asks for a longer delay. Once the deadline has passed
    the wait keeps its own delay: recovery reads next, and a shorter one would only spin."""
    if started is None or outcome.state is not StepState.WAITING:
        return outcome
    left = reconciliation_left(started, now)
    return replace(outcome, retry_after=min(outcome.retry_after or 60, left) if left > 0 else outcome.retry_after or 60)


def done(result=None, external=None, *, selected=None):
    return Outcome(StepState.DONE, result, external, selected=selected)


@dataclass(frozen=True)
class StepContext:
    """The running step: its name, input digest, claim token and the step as stored before this run. save(external)
    records its external reference under the claim before it acts outside (False if the claim is lost). store is
    the planner's writer, already open under updates.lock."""
    name: str
    digest: str
    token: str
    previous: Step
    store: PlanStore
    save: Callable[[dict], bool] | None = None


@dataclass(frozen=True)
class ForkInput:
    repository: str
    branch: str | None


@dataclass(frozen=True)
class Baseline:
    """Produce a fresh base, or independently prove that a recorded one still describes the installation."""
    fresh: Callable[[], dict]
    proves: Callable[[dict], bool]

    @classmethod
    def fixed(cls, base: dict):
        return cls(lambda: base, lambda _: False)


class UnprovedBaseline(ValueError):
    """The current installation cannot supply a fresh base for this scope."""


@dataclass(frozen=True)
class Steps:
    """The planner's seams, each with typed inputs: base and target are the plan's, answers {key: option}."""
    resolve: Callable[[dict], dict | None]  # base -> target {component: {repository, tag, commit}}, or None
    compare: Callable[[dict, dict], dict]  # (base, target) -> the bounded comparison
    effective: Callable[[dict, dict, dict], Outcome]  # (base, candidate revisions, answers) -> settings or question
    pair_test: Callable[[dict], Outcome]  # selected -> the pair test's receipts
    integrate: Callable[[object, str, StepContext], Outcome] | None = None
    deploy_repo: Callable[[object, dict, "DeploymentContext"], Outcome] | None = None
    deployment_head: str | None = None  # freshly surveyed, never taken from the plan's baseline
    guarded_deployment: bool = False


@dataclass(frozen=True)
class Decisions:
    """Where the planner asks: the Decisions client, the installation's project and admin, and who asks."""
    client: object
    project_id: str
    assignee_id: str | None
    agent: tuple
    today: Callable[[], str]
    recorder: str | None = None


def target_digest(selected):
    """The SHA-256 of selected's canonical JSON (sorted keys, no whitespace): a rollout pins a READY plan by it."""
    return digest(selected)


@contextmanager
def updates_lock(state_dir):
    """True while this run holds updates.lock, False if another run does. The repair loop never takes it."""
    with open(Path(state_dir) / LOCK, "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        yield True


def question_from(record):
    return Question(Reason(record["reason"]), record["installation"], record["current"], record["proposed"],
                    tuple(Option(**option) for option in record["options"]), record["recommended"],
                    record["deferral"], tuple(map(tuple, record["paths"])), tested_pair=record.get("tested_pair") is True)


def question_json(question):
    result = {**asdict(question), "reason": Reason(question.reason).value}
    if not question.tested_pair:
        del result["tested_pair"]  # Keep historic ordinary question digests unchanged.
    return result


def selected_revision(entry, repository):
    return (isinstance(entry, dict) and isinstance(repository, str) and bool(repository)
            and entry.get("repository") == repository and isinstance(entry.get("commit"), str)
            and COMMIT_SHA.fullmatch(entry["commit"]))


class UnprovedRevision(ValueError):
    """The planner cannot use this step's revision as a checked candidate."""


def integrated_revision(selection, component, repository):
    components = selection.get("components") if isinstance(selection, dict) else None
    entry = components.get(component) if isinstance(components, dict) else None
    if not selected_revision(entry, repository):
        raise UnprovedRevision(f"Integration must select the fork repository and an exact commit for {component}")
    return {"repository": entry["repository"], "commit": entry["commit"]}


def fork_inputs(base):
    """Decode the serialized fork declarations at the planner boundary."""
    return {name: ForkInput(entry["repository"], entry.get("branch")) if isinstance(entry, dict)
            else ForkInput(entry, base["components"].get(name, {}).get("branch"))
            for name, entry in base.get("forks", {}).items()}


class Planner:
    def __init__(self, db, steps, decisions=None, clock=time.time):
        self.store = PlanStore(db, clock)
        self.steps, self.decisions, self.clock = steps, decisions, clock

    def check(self, scope, baseline: Baseline):
        """Plan the scope's newest candidate and advance its plan in flight: {"plan", "state"}, or no plan."""
        unproved = None
        try:
            fresh = baseline.fresh()
        except UnprovedBaseline as error:
            unproved = error
            fresh = None  # No preparation without fresh inputs. A verified rollout may still queue a release.

        rolling = self.review_ready_scope(scope, fresh) if self.steps.guarded_deployment else None
        if fresh is None and rolling and baseline.proves(rolling.base):
            self.observe_release(rolling)
        else:
            rolling = None
        installed = self.discover(scope, fresh) if fresh is not None else None
        plan = self.store.active(scope)
        if plan is None and fresh is not None:
            plan = self.store.promote(scope)
        if plan is None:
            if unproved is not None:
                if rolling:
                    return {"plan": rolling.id, "state": rolling.state.value, "rolling": True}
                raise unproved
            return {"plan": None, "state": None}
        predecessor = self.review_predecessor(plan)
        if predecessor is not None:
            # This review never publishes. A held historical question must not pin the release stream.
            if self.executable_successor(plan) and self.replaceable(plan):
                return self.supersede(plan)
            return self.check_ready_history(plan, predecessor)
        if installed is not None and all(entry["commit"] == installed.get(name) for name, entry in plan.target.items()):
            return self.supersede(plan)
        deployment = None
        if self.steps.guarded_deployment:
            for name in ("deploy-repo", CONFIRM_DEPLOYMENT):
                try:
                    receipt = self.store.step(plan.id, name)
                except json.JSONDecodeError:
                    return self.invalid_receipt(plan)
                if receipt is None:
                    continue
                if any(value is not None and not isinstance(value, dict)
                       for value in (receipt.result, receipt.external, receipt.selected)):
                    return self.invalid_receipt(plan)
                if (fresh and receipt.due == HELD and (receipt.result or {}).get("reason") == "PublicationWithdrawn"
                        and self.executable_successor(plan)):
                    return self.supersede(plan)
                if name == "deploy-repo":
                    deployment = receipt
                    if deployment.due == HELD:
                        break
        if deployment is not None and deployment.due == HELD:
            result = deployment.result or {}
            action = result.get("action") or "The deployment publication could not be verified; reconcile the pull request or reset the plan"
            if not result.get("reason") and "reset" not in action:
                action = f"{action}; reconcile the pull request or reset the plan"
            return self.finish(plan, PlanState.BLOCKED, action=action, reason=result.get("reason", "PublicationHeld"))
        may_select = fresh == plan.base or bool(deployment and baseline.proves(plan.base))
        if not may_select and fresh is None:
            raise unproved
        # A recorded deployment keeps its identity until the deploy operation reconciles it. A known PR is not
        # a permission to refresh and prepare the same update again merely because the installed base changed.
        base = plan.base if deployment and deployment.external else fresh
        if base is None:
            raise unproved
        if not self.steps.guarded_deployment and self.store.queued(scope) and plan.base == base and self.replaceable(plan):
            self.supersede(plan)
            plan = self.store.active(scope) or self.store.promote(scope)
            if all(entry["commit"] == installed.get(name) for name, entry in plan.target.items()):
                return self.supersede(plan)
        if plan.base != base:
            self.store.refresh_base(plan, base)
            may_select = True
        # A saved DONE confirmation is only valid in the check that observed it.
        self.store.recover_running(plan.id, confirmation=CONFIRM_DEPLOYMENT if self.steps.guarded_deployment else None)
        state, selected, report = self.advance_with_report(self.store.get(plan.id), may_select=may_select,
                                                          may_create=fresh == base)
        plan = self.store.get(plan.id)  # Evaluation moves the version: transition from what is stored now.
        result = self.finish(plan, state, selected, report.get("action"), report.get("reason"))
        if not self.steps.guarded_deployment and fresh is not None and state in PLAN_FINAL:
            self.store.promote(scope)
        return result

    def finish(self, plan, state, selected=None, action=None, reason=None):
        if state is not plan.state:
            def report(run_id):
                if reason and action:
                    message = f"Engineer #{run_id}: update plan {plan.id} is {state.value} ({reason}): {action}"
                    return "".join(char if char.isprintable() else " " for char in message)[:LINE_LIMIT]
                return self.report(run_id, plan, state)

            self.store.transition(plan, state, selected, report=report)
            plan = self.store.get(plan.id)
        return {"plan": plan.id, "state": plan.state.value,
                **({"action": action} if action else {}), **({"reason": reason} if reason else {})}

    def invalid_receipt(self, plan):
        return self.finish(plan, PlanState.BLOCKED, reason="PublicationIdentityUnproved",
                           action="Unreadable deployment receipt; verify it or reset the plan")

    def executable_successor(self, plan):
        def commits(item):
            return {name: entry["commit"] for name, entry in item.target.items()}
        # A new baseline must run the full retest even when the upstream commits are identical.
        return any(self.review_predecessor(other) is None and
                   (commits(other) != commits(plan) or any("retestOf" in item for item in other.target.values()))
                   for other in self.store.queued(plan.scope))

    def review_successor(self, predecessor, base):
        active = self.store.active(predecessor.scope)
        for other in (active, *self.store.queued(predecessor.scope)):
            if other and self.review_predecessor(other) == predecessor:
                return other
        target = {name: {**entry, "replacesPlan": predecessor.id, "reviewVersion": predecessor.version}
                  for name, entry in predecessor.target.items()}
        return self.store.create(predecessor.scope, target, base)

    def review_predecessor(self, plan):
        if not self.steps.guarded_deployment:
            return None
        ids = {entry.get("replacesPlan") for entry in plan.target.values()}
        if len(ids) != 1:
            return None
        old = next(iter(ids))
        prior = self.store.get(old) if type(old) is int and old < plan.id else None
        return prior if prior and prior.scope == plan.scope and (prior.selected or {}).get("deployment") else None

    def deployment_receipt(self, plan):
        """Decode one historical receipt for both the scope sweep and the claimed review."""
        from engineer_update_deploy import Checkpoint, has_publication
        if history_key(plan) is None:
            return None
        step = self.store.step(plan.id, "deploy-repo")
        if (not step or (step.result is not None and not isinstance(step.result, dict))
                or (step.external is not None and not isinstance(step.external, dict))):
            return None
        try:
            proof = Checkpoint.load(step.external)
        except ValueError:
            return None
        if (step.result or {}).get("unchanged") is True:
            unchanged = plan.selected["deployment"]["commit"] == plan.base["deployment"]["commit"]
            return step if unchanged and not has_publication(proof) and not proof.pending else None
        if Checkpoint.published(step.external) and isinstance(proof.head, str) and COMMIT_SHA.fullmatch(proof.head):
            return step
        return None

    def check_ready_history(self, plan, predecessor):
        name = CONFIRM_DEPLOYMENT
        inputs = digest(["review earlier deployment selection", predecessor.id, predecessor.selected])
        self.store.recover_running(plan.id)
        self.store.evaluate(plan.id, {name: inputs})
        step = self.store.step(plan.id, name)
        def operation(current, context, steps):
            from engineer_update_deploy import publication_hold
            try:
                prior = self.deployment_receipt(predecessor)
            except json.JSONDecodeError:
                prior = None
            if prior is None:
                return publication_hold("PublicationIdentityUnproved",
                                        "Unreadable deployment receipt; verify it or reset the plan")
            return self.perform_deployment(current, context, steps, mode="withdrawal", prior=prior,
                                           selected=predecessor.selected, may_select=False, may_create=False,
                                           source=predecessor)

        outcome = self.run(plan, name, inputs, {name: step}, operation,
                           predecessor=predecessor if predecessor.state is PlanState.READY else None)
        report = (outcome.result if outcome is not None else step.result) or {}
        if report.get("reason") == "PublicationAlreadySelected":
            return self.supersede(self.store.get(plan.id))
        state = self.waiting(name, outcome.state if outcome is not None else step.state)
        return self.finish(self.store.get(plan.id), state, action=report.get("action"), reason=report.get("reason"))

    def review_ready_scope(self, scope, base):
        """Check older READY selections even when discovery names a different release.

        This read-only sweep never creates a plan, repairs a branch or treats a failed read as withdrawal.
        The matching target uses the journalled successor for uncertain observations.
        """
        rolling = None
        for prior in self.store.ready_for_scope(scope):
            try:
                reason, context = self.withdrawal_inputs(prior, base)
            except json.JSONDecodeError:
                # Never leave unverifiable evidence eligible. Storage and execution failures propagate.
                reason = "unreadable deployment evidence; verify the installation and reset the plan"
            else:
                if context is not None:
                    observed = self.steps.deploy_repo(prior, prior.selected, context)
                    reason = observed.withdraw
                    if (not reason and rolling is None and observed.confirmed_merge
                            and observed.confirmed_merge == self.steps.deployment_head):
                        rolling = prior
                    if (observed.result or {}).get("reason") == "PublicationIdentityUnproved":
                        reason = "unproved deployment identity; verify the installation and reset the plan"
            if reason:
                self.store.withdraw_ready(prior, reason)
        return rolling

    def withdrawal_inputs(self, prior, base):
        from engineer_update_deploy import DeploymentContext
        deployment = (prior.selected or {}).get("deployment")
        if not deployment or not self.steps.deploy_repo:
            return None, None
        invalid = "the recorded deployment selection is incomplete; verify the installation and reset the plan"
        if changed_installation(prior, base):
            return "the installed baseline changed", None
        step = self.deployment_receipt(prior)
        if step is None:
            return invalid, None
        context = DeploymentContext(mode="withdrawal", guarded=True, may_select=False, may_create=False,
                                    clock=self.store.now, deployment_head=self.steps.deployment_head,
                                    evidence=step.external, unchanged=(step.result or {}).get("unchanged") is True,
                                    selected_commit=deployment["commit"])
        return None, context

    def observe_release(self, prior):
        """During rollout remember raw releases only. Never choose a retest on the old base."""
        target = self.resolve_release(prior.scope, prior.base)
        if target and proved_new_release(prior.target, target):
            installed = prior.base["components"]
            if any(target[n]["commit"] != (installed[n].get("incorporatedUpstream") or installed[n]["commit"])
                   for n in NAMES):
                self.store.remember_release(prior.id, target)

    def discover(self, scope, base):
        """Discover and queue only against the fresh scope baseline."""
        if not self.steps.guarded_deployment:
            self.store.invalidate_ready(scope, base)
        installed = {name: entry.get("incorporatedUpstream") or entry["commit"] for name, entry in base["components"].items()}
        if self.steps.guarded_deployment:
            for key, plan_id, saved in self.store.discoveries(scope):
                prior = self.store.get(plan_id)
                if (prior.state is PlanState.READY and not changed_installation(prior, base)
                        and proved_new_release(prior.target, saved)):
                    self.queue_release(scope, base, installed, saved)
                self.store.forget_release(key)
        self.queue_release(scope, base, installed, self.resolve_release(scope, base))
        return installed

    def resolve_release(self, scope, base):
        try:
            return self.steps.resolve(base)
        except Exception:
            if self.store.active(scope) is None and not self.store.queued(scope):
                raise
            return None  # A pinned release can still progress through a catalogue outage.

    def queue_release(self, scope, base, installed, target):
        if target is not None and any(entry["commit"] != installed.get(name) for name, entry in target.items()):
            # An invalidated build remains immutable. Distinguish the replacement from its historical target.
            previous = self.store.find(scope, target)
            while self.steps.guarded_deployment and previous and (previous.selected or {}).get("deployment"):
                if previous.state is PlanState.SUPERSEDED and changed_installation(previous, base):
                    # An installation change needs a full new comparison, independent of the old PR's status.
                    target = {name: {**entry, "retestOf": previous.id} for name, entry in target.items()}
                    previous = self.store.find(scope, target)
                    continue
                self.review_successor(previous, base)
                return
            while previous and previous.state is PlanState.SUPERSEDED and previous.selected is not None:
                target = {name: {**entry, "replacesPlan": previous.id} for name, entry in target.items()}
                previous = self.store.find(scope, target)
            self.store.create(scope, target, base)

    def replaceable(self, plan):
        return (plan.state in (PlanState.FAILED, PlanState.BLOCKED)
                and any(step.state in (StepState.FAILED, StepState.BLOCKED)
                        and step.due == HELD
                        for step in self.store.steps(plan.id)))

    def supersede(self, plan):
        self.store.transition(plan, PlanState.SUPERSEDED,
                              report=lambda run_id: self.report(run_id, plan, PlanState.SUPERSEDED))
        return {"plan": plan.id, "state": PlanState.SUPERSEDED.value}

    @staticmethod
    def report(run_id, plan, state):
        """The IRC line for a plan's change of state; the store writes it with the change, sent once through
        outages."""
        hint = NEXT.get(state, "none")
        line = f"Engineer #{run_id}: update plan {plan.id} for {plan.scope} is {state.value}; next: {hint}"
        return "".join(char if char.isprintable() else " " for char in line)[:LINE_LIMIT]

    def advance(self, plan):
        """Advance a plan through the existing state-and-selection seam."""
        state, selected, _ = self.advance_with_report(plan)
        return state, selected

    def advance_with_report(self, plan, *, may_select=True, may_create=True):
        """Run due steps in order until one is not done, returning its status or the READY selection."""
        while True:
            wanted = self.wanted(plan, {step.name: step for step in self.store.steps(plan.id)})
            self.store.evaluate(plan.id, wanted)
            steps = {step.name: step for step in self.store.steps(plan.id)}
            pending = next((name for name in wanted if steps[name].state is not StepState.DONE), None)
            if pending is None:
                return PlanState.READY, self.selected(plan, steps), {}
            perform = self.perform
            if pending in ("deploy-repo", CONFIRM_DEPLOYMENT):
                perform = partial(self.perform_deployment, may_select=may_select, may_create=may_create,
                                  mode="confirm" if pending == CONFIRM_DEPLOYMENT else "execute")
            outcome = self.run(plan, pending, wanted[pending], steps, perform)
            if outcome is None:  # Not due: still backing off, or settled by a concurrent run.
                previous = steps[pending]
                report = previous.result if pending == CONFIRM_DEPLOYMENT else None
                return self.waiting(pending, previous.state), None, report or {}
            if outcome.state is not StepState.DONE:
                report = (outcome.result or {}) if outcome.hold or pending == CONFIRM_DEPLOYMENT else {}
                return self.waiting(pending, outcome.state), None, report

    def answers(self, plan):
        """{question key: option} for each of the plan's answered decisions."""
        return {decision.key: decision.answer for decision in self.store.plan_decisions(plan.id)
                if decision.answer is not None}

    @staticmethod
    def waiting(name, state):
        if state is StepState.WAITING and name.startswith("decide:"):
            return PlanState.DECIDING
        return WAITS.get(state, PlanState.PREPARING)

    def wanted(self, plan, steps):
        """{step: digest of what it reads}, in order, for each step whose earlier steps are done."""
        def ok(name):
            return (name in steps and steps[name].state is StepState.DONE
                    and steps[name].input_digest == wanted[name])

        wanted = {"resolve": digest(plan.target)}
        if not ok("resolve"):
            return wanted
        wanted["compare"] = digest([plan.base, plan.target])
        if not ok("compare"):
            return wanted
        for component in sorted(fork_inputs(plan.base)):
            if component in plan.target:
                name = f"integrate:{component}"
                wanted[name] = digest([plan.base, plan.target, name])
                if not ok(name):
                    return wanted
        try:
            candidate = self.effective_candidate(plan, steps)
        except UnprovedRevision as error:
            wanted["effective"] = digest([plan.base, plan.target, str(error)])
            return wanted  # Record the refusal at the effective step and stop there.
        wanted["effective"] = self.effective_inputs(plan, candidate, steps.get("effective"))
        if not ok("effective"):
            return wanted
        question = (steps["effective"].result or {}).get("question")
        if question is not None:
            asked = question_from(question)
            decision = decide_step(asked.key)
            inputs = [plan.base, plan.target, question]
            wanted[decision] = digest(inputs)
            if not ok(decision):
                return wanted
        partial = self.deployment_inputs(plan, steps)
        if plan.base.get("deployment"):
            head = self.steps.deployment_head
            wanted["deploy-repo"] = digest([partial, head] if head and not self.steps.guarded_deployment else partial)
            if not ok("deploy-repo"):
                return wanted
            partial = self.selected(plan, steps)
        wanted["pair-test"] = digest(partial)
        if self.steps.guarded_deployment and ok("pair-test") and partial.get("deployment"):
            receipt = steps["pair-test"]
            wanted[CONFIRM_DEPLOYMENT] = digest([receipt.input_digest, receipt.result, receipt.attempts])
        return wanted

    def effective_inputs(self, plan, candidate, previous):
        answers = self.answers(plan)
        if previous is not None and previous.state is StepState.DONE:
            saved = (previous.result or {}).get("question")
            if saved is not None:
                question = question_from(saved)
                if question.tested_pair:
                    before_answer = {key: value for key, value in answers.items() if key != question.key}
                    recorded = digest([plan.base, candidate, before_answer])
                    if recorded == previous.input_digest:
                        # The tested pair is unchanged. Keep the pending question (including a pre-pair-key tag)
                        # and its tested settings. Decide applies the answer without re-running effective.
                        return recorded
        return digest([plan.base, candidate, answers])

    def effective_candidate(self, plan, steps):
        """Only completed fork integration steps can replace a candidate's upstream pins."""
        candidate = dict(plan.target)
        for name, entry in plan.target.items():
            repository = entry.get("repository") if isinstance(entry, dict) else None
            if not selected_revision(entry, repository):
                raise UnprovedRevision(f"Candidate must select a repository and an exact commit for {name}")
        for name, fork in fork_inputs(plan.base).items():
            step = steps.get(f"integrate:{name}")
            if name in candidate and step is not None and step.state is StepState.DONE:
                revision = integrated_revision(step.selected or (step.result or {}).get("selected"), name, fork.repository)
                if any(candidate[name][key] != value for key, value in revision.items()):
                    candidate[name] = revision  # An upstream release tag does not identify this fork commit.
        return candidate

    def deployment_inputs(self, plan, steps):
        """The deployment step reads upstream and integrated commits, never its own output."""
        return self.selected(plan, {name: step for name, step in steps.items() if name != "deploy-repo"})

    def selected(self, plan, steps):
        """The build inputs the plan's steps give: each target component's commit, overridden by an integrated fork
        commit, with the deployment repository's merged commit and the explicit settings when there are any."""
        selected = {"components": {name: {"repository": entry["repository"], "commit": entry["commit"]}
                                   for name, entry in sorted(plan.target.items())}}
        forks = fork_inputs(plan.base)
        for step in steps.values():
            if step.state is not StepState.DONE or step.name.startswith("pair-test"):
                continue
            # Previously settled steps stored the same selection in their result.
            part = step.selected or (step.result or {}).get("selected") or {}
            stage, _, component = step.name.partition(":")
            if stage == "integrate" and component in forks:
                selected["components"][component] = integrated_revision(part, component, forks[component].repository)
            elif step.name == "deploy-repo" and plan.base.get("deployment"):  # Not its repair attempts.
                selected["deployment"] = part["deployment"]
            elif stage == "effective":
                if part.get("settings"):
                    selected["settings"] = part["settings"]
                if "upgrade" in part:
                    selected["upgrade"] = part["upgrade"]
        return selected

    def run(self, plan, name, inputs, steps, perform, *, predecessor=None):
        """Claim the step, perform it and settle it for exactly those inputs; None if it was not startable."""
        claim = self.store.start_step(plan.id, name, inputs)
        if claim is None:
            return None
        try:
            context = StepContext(name, inputs, claim.token, steps[name], self.store, lambda external: self.store.checkpoint_step(
                plan.id, name, inputs, external, claim=claim.token))
            outcome = perform(plan, context, steps)
        except DecisionsUnavailable as error:
            outcome = Outcome(StepState.WAITING, {**(steps[name].result or {}), "error": error_text(error)})
        except RepairDeferred as error:
            outcome = deferred(Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=60),
                               steps[name].result)
        except RetryableStoreError as error:
            outcome = Outcome(StepState.WAITING, {"error": error_text(error)}, retry_after=60)
        except UnprovedRevision as error:
            outcome = Outcome.blocked({"action": str(error)}, operator=False)
        except Exception as error:  # noqa: BLE001 - a seam's failure is the step's, never the planner's.
            outcome = Outcome(StepState.FAILED, {"error": type(error).__name__})
        charged = outcome.state is StepState.FAILED or outcome.block == "refusal"
        due = int(self.clock()) + outcome.retry_after if outcome.retry_after else 0
        if charged:
            failure = claim.failures + 1  # Polls of a waiting step and recovered claims are not failures.
            due = int(self.clock()) + BACKOFF[failure - 1] if failure <= len(BACKOFF) else HELD
        if outcome.hold or name == "deploy-repo" and (outcome.result or {}).get("reason") == "ReconciliationUnavailable":
            due = HELD  # Do not back off again after a durable observation budget is exhausted.
        self.store.finish_step(plan.id, name, inputs, outcome.state, outcome.result, outcome.external, due,
                               claim=claim.token, selected=outcome.selected, charged=charged,
                               withdrawal=(predecessor, outcome.withdraw) if predecessor and outcome.withdraw else None)
        return outcome

    def perform(self, plan, context, steps):
        stage, _, qualifier = context.name.partition(":")
        if stage == "resolve":
            return done({"target": plan.target})
        if stage == "compare":
            return done({"comparison": self.steps.compare(plan.base, plan.target)})
        if stage == "effective":
            outcome = self.steps.effective(plan.base, self.effective_candidate(plan, steps), self.answers(plan))
            question = (outcome.result or {}).get("question")
            if isinstance(question, Question):
                outcome = replace(outcome, result={**outcome.result, "question": question_json(question)})
            selected = {key: value for key, value in (outcome.selected or {}).items()
                        if key == "upgrade" or (key == "settings" and value)}
            return replace(outcome, selected=selected or None)
        if stage == "integrate":
            if self.steps.integrate is None:
                return Outcome.blocked({"action": "configure fork integration"}, operator=True)
            outcome = self.steps.integrate(plan, qualifier, context)
            if outcome.state is StepState.DONE:
                component = integrated_revision(outcome.selected, qualifier, fork_inputs(plan.base)[qualifier].repository)
                return replace(outcome, selected={"components": {qualifier: component}})
            return outcome
        if stage == "decide":
            return self.decide(plan, question_from(steps["effective"].result["question"]), context)
        return replace(self.steps.pair_test(self.selected(plan, steps)), selected=None)

    def perform_deployment(self, plan, context, steps, *, mode, may_select, may_create, source=None, prior=None, selected=None):
        from engineer_update_deploy import DeploymentContext

        if self.steps.deploy_repo is None:
            return Outcome.blocked({"action": "configure deployment repository updates"}, operator=True)
        if mode == "confirm":
            selected, prior = self.selected(plan, steps), steps.get("deploy-repo")
        elif mode == "execute":
            selected = self.deployment_inputs(plan, steps)
        deploy = DeploymentContext(plans=context.store, external=context.previous.external, save=context.save,
                                   deployment_head=self.steps.deployment_head, clock=context.store.now,
                                   attempts=context.previous.attempts, prior_action=(context.previous.result or {}).get("action"),
                                   may_select=may_select, may_create=may_create, guarded=self.steps.guarded_deployment,
                                   mode=mode, evidence=prior.external if prior else None,
                                   unchanged=bool(prior and (prior.result or {}).get("unchanged") is True),
                                   selected_commit=(selected.get("deployment") or {}).get("commit"))
        outcome = self.steps.deploy_repo(source or plan, selected, deploy)
        if mode == "execute" and outcome.state is StepState.DONE:
            deployment = (outcome.selected or {}).get("deployment", {})
            if not selected_revision(deployment, plan.base["deployment"]["repository"]):
                return Outcome.blocked({"action": "verify the merged deployment revision"}, operator=False)
            return replace(outcome, selected={"deployment": deployment})
        return outcome

    def decide(self, plan, question, context):
        """Ask once, find the answer: a standing answer, a local one, or the Decisions API's."""
        key = question.key
        record = {**question_record(question), "key": key}

        def answered(option, external=None):
            result = {**record, "answer": option}
            if option not in record["options"]:
                return Outcome.blocked({**result, "action": "verify the recorded decision answer"}, external, operator=True)
            if question.tested_pair and option == "keep":
                return Outcome.blocked({**result, "action": "the administrator kept the current installation"},
                                       external, operator=False)
            return done(result, external)

        def recorded(option, by, external=None):
            """Record option unless an answer is already there, and act on the one the journal holds."""
            self.store.answer(plan.id, key, option, by=by)
            return answered(self.store.decision(plan.id, key).answer, external)

        decision = self.store.ask(plan.id, key)
        standing = self.store.standing_answer(key)
        if decision.answer is None and standing is not None and standing.answer in record["options"]:
            return recorded(standing.answer, f"standing:{standing.plan}")
        if decision.answer is not None:
            return answered(decision.answer)
        if self.decisions is None:
            return Outcome(StepState.WAITING, {**record, "action": "answer locally or configure a Decisions identity"})
        try:
            body = decision_body(question, project_id=self.decisions.project_id.lower(), assignee_id=self.decisions.assignee_id,
                                 agent=self.decisions.agent, decided_on=self.decisions.today())
            if not self.store.offer(plan.id, context, record):
                raise DecisionsUnavailable("Lost claim before offering the question")
            client = self.decisions.client
            scope = digest([client.base, body["projectId"]])
            history = self.store.proposal_history(context.name, scope)
            found = recover_candidate(client, body["projectId"], question, history)
            if found is None:
                found = self.propose(plan, context, body, question, scope)
            identity, identifier, floor = found.id, found.identifier, found.version
            if identifier is None and identity == decision.decision_id:
                identifier = decision.identifier

            def observe(row):
                nonlocal found, external
                external = {"scope": scope, "decision": identity, "identifier": identifier, "version": row["version"]}
                # Even a rejected edit must prevent an older acceptance from being replayed.
                if not self.store.save_proposal(plan.id, context, scope, external):
                    raise DecisionsUnavailable("Lost claim while recording the decision version")
                verified_proposal(row, body, self.decisions.recorder)
                found = attached(row)

            external = {"scope": scope, "decision": identity, "identifier": identifier, "version": floor}
            if not self.store.save_proposal(plan.id, context, scope, external):
                raise DecisionsUnavailable("Lost claim before reading the decision")
            result = poll(client, identity, record["options"], floor, observe=observe)
            if not self.store.save_proposal(plan.id, context, scope, external, verified=found):
                raise DecisionsUnavailable("Lost claim before decision attachment")
            decision = self.store.decision(plan.id, key)
        except ProposalRefused as error:
            self.store.refuse_proposal(plan.id, context, scope, error.status)
            action = refusal_action(error.status, error.problem)
            return Outcome(StepState.WAITING, {**record, "error": error_text(error), "action": action}, retry_after=60)
        except CreateUncertain as error:
            if retry := self.store.offer_reask(plan.id, context, scope):
                record = {**record, "reask": retry}
            return Outcome(StepState.WAITING, {**record, "error": error_text(error),
                                               "action": "verify the earlier proposal or answer locally"})
        except DecisionsUnavailable as error:
            return Outcome(StepState.WAITING, {**record, "error": error_text(error), "action": "retry or answer locally"})
        except InvalidDecision as error:
            # Never an answer and never an outage: polled again on a slower schedule, and woken by a local answer.
            return Outcome(StepState.WAITING, {**record, "error": error_text(error),
                                               "action": "verify the decision in Subspace Decisions"},
                           retry_after=INVALID_DECISION_RETRY)
        if isinstance(result, Pending):
            return Outcome(StepState.WAITING, record, external)
        if isinstance(result, Closed):
            return Outcome.blocked({**record, "action": f"the decision was {result.status}. Answer locally"},
                                   external, operator=False)
        assert isinstance(result, Answer)
        return recorded(result.option, f"decisions:{decision.identifier or decision.decision_id}", external)

    def propose(self, plan, context, body, question, scope):
        reask = self.store.authorised_reask(plan.id, context, scope)

        def reserve():
            # A scoped tag match wins. Only check old unscoped IDs when a POST would otherwise follow.
            # An edited attachment can veto a duplicate but must never override the current answer.
            for candidate in self.store.legacy_proposals(context.name):
                try:
                    self.decisions.client.get(candidate)
                except DecisionMissing:
                    continue
                raise InvalidDecision("Check the existing decision whose question tag is missing")
            if not self.store.reserve_proposal(plan.id, context, scope, reask):
                raise DecisionsUnavailable("Proposal no longer authorised")

        may_create = reask is not None or self.store.may_send_first(context.name, scope)
        row = ensure(self.decisions.client, question, body, before_send=reserve, may_create=may_create)
        try:
            return attached(row)
        except InvalidDecision:
            if not self.store.save_proposal(plan.id, context, scope, None):
                raise DecisionsUnavailable("Lost claim before recording a malformed match")
            raise


def check(db, steps, *, scope, baseline: Baseline, state_dir, decisions=None, clock=time.time):
    """One planner run under updates.lock; busy if locked or initial discovery needs a retry."""
    with updates_lock(state_dir) as held:
        if not held:
            return {"busy": True}
        try:
            return Planner(db, steps, decisions, clock).check(scope, baseline)
        except RetryableStoreError:
            return {"busy": True}


def show(db, plan_id):
    """The plan, its steps and decisions, and the digest a rollout would pin: None for an unknown plan."""
    store = PlanStore.reader(db)
    if store is None:
        return None
    plan = store.get(plan_id)
    if plan is None:
        return None
    return {"id": plan.id, "scope": plan.scope, "state": plan.state.value, "target": plan.target, "base": plan.base,
            "selected": plan.selected,
            "targetDigest": target_digest(plan.selected) if plan.selected is not None else None,
            "steps": [{"name": step.name, "state": step.state.value, "attempts": step.attempts, "result": step.result,
                       "external": step.external} for step in store.steps(plan.id)],
            "decisions": [{"key": item.key, "decision": item.decision_id, "identifier": item.identifier,
                           "answer": item.answer} for item in store.plan_decisions(plan.id)]}


def status(db):
    """The plans not yet final, and the latest ready plan of each scope: the `updates` part of status."""
    store = PlanStore.reader(db)
    if store is None:
        return {"plans": {}, "updates": [], "decisions": {"unanswered": 0, "answered": 0}}
    return {"plans": store.counts(), "decisions": store.decision_counts(),
            "updates": [{"plan": plan.id, "scope": plan.scope, "state": plan.state.value}
                        for plan in (*store.unfinished(), *store.latest_ready())]}


def release_target(cache, newest: Release, stargate_source: RecommendedStargate | Stream, *,
                   catalogue: ReleaseCatalogue):
    """Resolve the Stargate source for an already proved Subspace release."""
    match stargate_source:
        case RecommendedStargate(repo):
            stargate = recommended_stargate(cache, newest, repo)
        case Stream() as independent:
            stargate = next(release_candidates(cache, independent, catalogue=catalogue), None)
            if stargate is None:
                return None
        case _:
            raise ValueError("Invalid Stargate release source")
    return {name: {"repository": release.repo, "tag": release.tag, "commit": release.commit}
            for name, release in (("subspace", newest), ("stargate", stargate))}


def compared(cache, save_detail):
    """The compare seam: each moved component's range, compared in its locked work store and bounded."""
    def run(base, target):
        result = {}
        forks = fork_inputs(base)
        for name, entry in sorted(target.items()):
            current = base["components"][name]
            before = current.get("incorporatedUpstream") or current["commit"]
            if before == entry["commit"]:
                continue
            spec = forks.get(name)
            repo = spec.repository if spec else entry["repository"]
            fork = current["commit"] if repo != entry["repository"] else None
            pins = [(entry["repository"], entry["commit"])] if fork else []
            with cache.work_store(repo, pins=pins) as store:
                # compare verifies ancestry, including on a resumed plan with a newer installed baseline.
                result[name] = bounded_record(compare(store.objects, before, entry["commit"], fork=fork), save_detail,
                                              limit=(VALUE_LIMIT - 1024) // len(target))
        return result
    return run


def kept_defaults(before, candidate, inputs, validate_candidate, input_paths, *, baseline=None):
    """The effective outcome when no option needs a person: each changed default kept by setting its old value
    explicitly at its raw input path (preserve_defaults, with the candidate runtime's input_paths), and what still
    differs."""
    preserved, remaining = preserve_defaults(before, candidate, inputs, validate_candidate, input_paths,
                                               baseline=baseline)
    settings = {".".join(path): value for path, value in preserved.items()}
    return done({"remaining": sorted(".".join(path) for path in remaining)},
                selected={"settings": settings} if settings else None)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Show the Chief Engineer's update plans.")
    parser.add_argument("journal", type=Path)
    parser.add_argument("plan", type=int, nargs="?", help="a plan to show; all plans' states without one")
    args = parser.parse_args(argv)
    with closing(sqlite3.connect(args.journal.absolute().as_uri() + "?mode=ro", uri=True)) as db:
        shown = show(db, args.plan) if args.plan is not None else status(db)
    if shown is None:
        sys.exit("No such plan")
    print(json.dumps(shown, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
