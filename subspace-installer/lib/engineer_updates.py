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
    {"components": {name: {"repository", "commit"}}, "deployment"?: {"repository", "commit"}, "settings"?: {...}}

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
from engineer_decisions import (DecisionsUnavailable, Option, Question, decide_step, decision_body, ensure, poll,
                                question_record)
from engineer_forge import (RECONCILIATION_SECONDS, CreateRejected, CredentialUnavailable, HTTPFailure,
                            PublicationPrerequisite, PublicationScopeError, PushRejected, ReconciliationUnavailable,
                            RetryableForgeError)
from engineer_plan_model import PLAN_FINAL, PlanState, StepState
from engineer_plans import VALUE_LIMIT, PlanStore, Step, digest
from engineer_releases import Release, RecommendedStargate, ReleaseCatalogue, Stream, recommended_stargate, release_candidates
from engineer_repository_lease import RetryableStoreError
from engineer_update_policy import Reason, preserve_defaults
from fleet_validate import COMMIT_SHA

if TYPE_CHECKING:
    from engineer_update_deploy import DeploymentContext, PublicationDecision, PublicationReview

LOCK = "updates.lock"
BACKOFF = (3600, 6 * 3600)  # after a failed step; then it waits until what it reads changes
HELD = 2 ** 62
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

    def __post_init__(self):
        if (self.state is StepState.BLOCKED) != (self.block is not None):
            raise ValueError("Classify a blocked outcome as an operator prerequisite or a refusal")

    @classmethod
    def blocked(cls, result, external=None, *, operator: bool):
        return cls(StepState.BLOCKED, result, external, retry_after=3600 if operator else 0,
                   block="operator" if operator else "refusal")


def error_text(error):
    """An error's message, bounded, as a step's result keeps it."""
    return str(error)[:ERROR_TEXT]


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


def start_reconciliation(started, passes, now):
    """Reserve one attempt in a bounded window, before any forge I/O."""
    if started is None and passes == 0:
        started = now
    if (type(started) is not int or started < 0 or type(passes) is not int
            or not 0 <= passes < MAX_RECONCILIATION_PASSES or reconciliation_left(started, now) <= 0):
        raise ReconciliationUnavailable()
    return {"reconcile_started": started, "reconcile_passes": passes + 1}


def bound_reconciliation(outcome, started, now):
    """Wake at the durable deadline even if a transport retry asks for a longer delay."""
    if started is not None and outcome.state is StepState.WAITING:
        return replace(outcome, retry_after=min(outcome.retry_after or 60, max(1, reconciliation_left(started, now))))
    return outcome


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
    reconcile_deployment: Callable[[object, StepContext], "tuple[Outcome, PublicationReview | None]"] | None = None
    confirm_deployment: Callable[[dict], str | None] | None = None  # last read before selecting a deployment


@dataclass(frozen=True)
class Decisions:
    """Where the planner asks: the Decisions client, the installation's project and admin, and who asks."""
    client: object
    project_id: str
    assignee_id: str
    agent: tuple
    today: Callable[[], str]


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
        active = self.store.active(scope)
        obsolete = self.obsolete_publication(active)
        publication = None if obsolete else self.recorded_publication(active, baseline)
        unproved = None
        try:
            fresh = baseline.fresh()
        except UnprovedBaseline as error:
            unproved = error
            fresh = None  # No scope-level discovery, invalidation or new work without fresh inputs.

        installed = self.discover(scope, fresh) if fresh is not None else None
        plan = self.store.active(scope)
        if plan is None and fresh is not None:
            plan = self.store.promote(scope)
        if plan is None:
            if unproved is not None:
                raise unproved
            return {"plan": None, "state": None}
        bound = publication if publication is not None and plan.id == publication.plan_id else None
        base = plan.base if bound is not None else fresh
        if installed is not None and all(entry["commit"] == installed.get(name) for name, entry in plan.target.items()):
            return self.supersede(plan)
        held = self.held_publication(plan)
        if not (obsolete or held or bound) and (fresh is not None or self.proves_installation(plan, baseline)):
            review, stopped = self.review_publication(plan)
            plan = self.store.get(plan.id)
            if stopped is not None and not self.obsolete_publication(plan):
                return self.finish(plan, stopped)
            obsolete = self.obsolete_publication(plan)
            if review is not None and not obsolete:
                bound = self.bind_review(plan, baseline, review)
                if bound is not None:
                    base = plan.base
        if (obsolete or held) and not self.store.queued(scope):
            if plan.state is not PlanState.BLOCKED:
                self.store.transition(plan, PlanState.BLOCKED,
                                      report=lambda run_id: self.report(run_id, plan, PlanState.BLOCKED))
            return {"plan": plan.id, "state": PlanState.BLOCKED.value}
        if self.store.queued(scope) and (obsolete or held or (plan.base == base and self.replaceable(plan))):
            ended = self.supersede(plan)
            if fresh is None:
                return ended  # Leave the replacement queued until its own installation can be proved.
            plan = self.store.active(scope) or self.store.promote(scope)
            if all(entry["commit"] == installed.get(name) for name, entry in plan.target.items()):
                return self.supersede(plan)
            bound, base = None, fresh
        if base is None:
            if unproved is not None:
                raise unproved
            raise UnprovedBaseline("A fresh installation baseline is required to advance this plan")
        if plan.base != base:
            self.store.refresh_base(plan, base)
        self.store.recover_running(plan.id)
        state, selected = self.advance(self.store.get(plan.id), publication=bound)
        plan = self.store.get(plan.id)  # Evaluation moves the version: transition from what is stored now.
        action = None
        if state is PlanState.READY and self.steps.confirm_deployment and selected.get("deployment"):
            action = self.steps.confirm_deployment(selected["deployment"])
            if action is not None:
                state, selected = PlanState.WAITING, None
        result = self.finish(plan, state, selected, action)
        if fresh is not None and state in PLAN_FINAL:
            self.store.promote(scope)
        return result

    def finish(self, plan, state, selected=None, action=None):
        if state is not plan.state:
            self.store.transition(plan, state, selected, report=lambda run_id: self.report(run_id, plan, state))
            plan = self.store.get(plan.id)
        return {"plan": plan.id, "state": plan.state.value, **({"action": action} if action else {})}

    @staticmethod
    def proves_installation(plan, baseline):
        return bool(plan.base.get("deployment") and baseline.proves(plan.base))

    def review_publication(self, plan):
        from engineer_update_deploy import STEP, Checkpoint, PublicationState

        step = self.store.step(plan.id, STEP)
        reconcile = self.steps.reconcile_deployment
        if reconcile is None or step is None or not step.external:
            return None, None
        if not (Checkpoint.published(step.external) or Checkpoint.intent(step.external)):
            return None, None
        self.store.recover_running(plan.id)
        if step.state is StepState.DONE:
            # A fresh-base fallback must recheck even a deployment that was previously ready for pair testing.
            self.store.evaluate(plan.id, {STEP: digest(["reconcile-before-refresh", step.input_digest])})
        step = self.store.step(plan.id, STEP)
        review = None

        def perform(plan, context, _):
            nonlocal review
            outcome, review = reconcile(plan, context)
            return outcome

        outcome = self.run(plan, STEP, step.input_digest, {STEP: step}, perform)
        if outcome is None or review is None or review.state is not PublicationState.USABLE:
            return review, self.waiting(STEP, outcome.state if outcome else step.state)
        return review, None

    def bind_review(self, plan, baseline, review):
        from engineer_update_deploy import STEP, PublicationDecision, legacy_generation, publication_generation

        if review.pull is None or not self.proves_installation(plan, baseline):
            return None
        steps = {step.name: step for step in self.store.steps(plan.id)}
        if STEP not in self.wanted(plan, steps):
            return None  # A refresh invalidates the earlier proofs before a new publication can bind.
        selected = self.deployment_inputs(plan, steps)
        generation = publication_generation(plan, selected)
        checkpoint = review.checkpoint
        if checkpoint.inputs == generation:
            return PublicationDecision(plan.id, checkpoint, review.pull)
        if (review.pull.state == "merged"
                and checkpoint.inputs == legacy_generation(plan, selected, checkpoint.repository)):
            return PublicationDecision(plan.id, checkpoint, review.pull, upgrade=generation)
        return None

    def recorded_publication(self, plan, baseline) -> "PublicationDecision | None":
        from engineer_update_deploy import STEP, Checkpoint, PublicationDecision, publication_generation

        if plan is None or not plan.base.get("deployment"):
            return None
        steps = {step.name: step for step in self.store.steps(plan.id)}
        deploy = steps.get(STEP)
        if not deploy or deploy.external is None or STEP not in self.wanted(plan, steps):
            return None  # A refresh invalidates the earlier input proofs before a new publication can bind.
        generation = publication_generation(plan, self.deployment_inputs(plan, steps))
        checkpoint = Checkpoint.for_generation(deploy.external, generation)
        if checkpoint is None or checkpoint.pull is None or not baseline.proves(plan.base):
            return None
        return PublicationDecision(plan.id, checkpoint) if checkpoint.inputs == generation else None

    def obsolete_publication(self, plan):
        from engineer_update_deploy import STEP, Checkpoint

        deploy = self.store.step(plan.id, STEP) if plan and plan.base.get("deployment") else None
        return deploy is not None and Checkpoint.obsolete(deploy.external, deploy.result)

    def held_publication(self, plan):
        step = self.store.step(plan.id, "deploy-repo") if plan and plan.base.get("deployment") else None
        return bool(step and step.due == HELD and (step.result or {}).get("reason") == "ReconciliationUnavailable")

    def discover(self, scope, base):
        """Discover and queue only against the fresh scope baseline."""
        self.store.invalidate_ready(scope, base)
        try:
            target = self.steps.resolve(base)
        except Exception:
            if self.store.active(scope) is None:
                raise
            target = None  # The pinned release can still progress through a discovery outage.
        installed = {name: entry.get("incorporatedUpstream") or entry["commit"] for name, entry in base["components"].items()}
        if target is not None and any(entry["commit"] != installed.get(name) for name, entry in target.items()):
            # An invalidated build remains immutable. Distinguish the replacement from its historical target.
            previous = self.store.find(scope, target)
            while previous and previous.state is PlanState.SUPERSEDED and previous.selected is not None:
                target = {name: {**entry, "replacesPlan": previous.id} for name, entry in target.items()}
                previous = self.store.find(scope, target)
            self.store.create(scope, target, base)
        return installed

    def replaceable(self, plan):
        from engineer_update_deploy import STEP, Checkpoint

        return (plan.state in (PlanState.FAILED, PlanState.BLOCKED)
                and any(step.state in (StepState.FAILED, StepState.BLOCKED)
                        and (step.due == HELD or
                             step.name == STEP and Checkpoint.closed_unmerged(step.external, step.result))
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

    def advance(self, plan, *, publication: "PublicationDecision | None" = None):
        """Run due steps in order until one is not done: (the plan's state, its selected inputs when READY)."""
        while True:
            wanted = self.wanted(plan, {step.name: step for step in self.store.steps(plan.id)})
            self.store.evaluate(plan.id, wanted)
            steps = {step.name: step for step in self.store.steps(plan.id)}
            pending = next((name for name in wanted if steps[name].state is not StepState.DONE), None)
            if pending is None:
                return PlanState.READY, self.selected(plan, steps)
            perform = (partial(self.perform_deployment, publication=publication) if pending == "deploy-repo"
                       else self.perform)
            outcome = self.run(plan, pending, wanted[pending], steps, perform)
            if outcome is None:  # Not due: still backing off, or settled by a concurrent run.
                return self.waiting(pending, steps[pending].state), None
            if outcome.state is not StepState.DONE:
                return self.waiting(pending, outcome.state), None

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
            wanted["deploy-repo"] = digest([partial, head] if head else partial)
            if not ok("deploy-repo"):
                return wanted
            partial = self.selected(plan, steps)
        wanted["pair-test"] = digest(partial)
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
            elif stage == "deploy-repo" and plan.base.get("deployment"):
                selected["deployment"] = part["deployment"]
            elif stage == "effective" and part.get("settings"):
                selected["settings"] = part["settings"]
        return selected

    def run(self, plan, name, inputs, steps, perform):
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
            if name == "deploy-repo" and (outcome.result or {}).get("reason") == "ReconciliationUnavailable":
                due = HELD  # Batch D's saved time/pass limit already exhausted the observation budget.
        self.store.finish_step(plan.id, name, inputs, outcome.state, outcome.result, outcome.external, due,
                               claim=claim.token, selected=outcome.selected, charged=charged)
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
            settings = (outcome.selected or {}).get("settings")
            return replace(outcome, selected={"settings": settings} if settings else None)
        if stage == "integrate":
            if self.steps.integrate is None:
                return Outcome.blocked({"action": "configure fork integration"}, operator=True)
            outcome = self.steps.integrate(plan, qualifier, context)
            if outcome.state is StepState.DONE:
                component = integrated_revision(outcome.selected, qualifier, fork_inputs(plan.base)[qualifier].repository)
                return replace(outcome, selected={"components": {qualifier: component}})
            return outcome
        if stage == "decide":
            return self.decide(plan, question_from(steps["effective"].result["question"]))
        return replace(self.steps.pair_test(self.selected(plan, steps)), selected=None)

    def perform_deployment(self, plan, context, steps, *, publication: "PublicationDecision | None"):
        from engineer_update_deploy import DeploymentContext, publication_generation

        if self.steps.deploy_repo is None:
            return Outcome.blocked({"action": "configure deployment repository updates"}, operator=True)
        selected = self.deployment_inputs(plan, steps)
        deploy = DeploymentContext(publication_generation(plan, selected), context.previous.external, context.save,
                                   self.steps.deployment_head, publication, context.store.now, context.previous.attempts,
                                   prior_action=(context.previous.result or {}).get("action"))
        outcome = self.steps.deploy_repo(plan, selected, deploy)
        if outcome.state is StepState.DONE:
            deployment = (outcome.selected or {}).get("deployment", {})
            if not selected_revision(deployment, plan.base["deployment"]["repository"]):
                return Outcome.blocked({"action": "verify the merged deployment revision"}, operator=False)
            return replace(outcome, selected={"deployment": deployment})
        return outcome

    def decide(self, plan, question):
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
        decision = self.store.ask(plan.id, key)
        standing = self.store.standing_answer(key)
        if decision.answer is None and standing is not None and standing.answer in record["options"]:
            self.store.answer(plan.id, key, standing.answer)
            decision = self.store.decision(plan.id, key)
        if decision.answer is not None:
            return answered(decision.answer)
        if self.decisions is None:
            return Outcome.blocked({**record, "action": "give the Engineer a Subspace Decisions identity"}, operator=True)
        if decision.decision_id is None:
            body = decision_body(question, project_id=self.decisions.project_id,
                                 assignee_id=self.decisions.assignee_id, agent=self.decisions.agent,
                                 decided_on=self.decisions.today())
            found = ensure(self.decisions.client, question, body)
            self.store.attach(plan.id, key, found["id"], found.get("identifier"))
            decision = self.store.decision(plan.id, key)
        external = {"decision": decision.decision_id, "identifier": decision.identifier}
        answer = poll(self.decisions.client, decision.decision_id, record["options"])
        if answer is None:
            return Outcome(StepState.WAITING, record, external)
        if answer.option is None:
            return Outcome.blocked({**record, "action": "the decision was rejected; ask again"}, external, operator=False)
        self.store.answer(plan.id, key, answer.option)
        return answered(answer.option, external)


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
        return {"plans": {}, "updates": []}
    return {"plans": store.counts(), "updates": [{"plan": plan.id, "scope": plan.scope, "state": plan.state.value}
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


def kept_defaults(before, candidate, inputs, validate_candidate):
    """The effective outcome when no option needs a person: each changed default kept by setting its old value
    explicitly (preserve_defaults), and what still differs."""
    preserved, remaining = preserve_defaults(before, candidate, inputs, validate_candidate)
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
