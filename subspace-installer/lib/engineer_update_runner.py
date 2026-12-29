"""Production adapters for the release-gated update planner. Never applies an installation."""

import argparse
from contextlib import ExitStack, closing, contextmanager
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import date
from functools import partial
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
from tempfile import NamedTemporaryFile
import time

from durable_file import sync_directory, write_durable
from engineer_checks import run_check
from engineer_config import check_inventory
from engineer_decisions import DecisionsClient, DecisionsUnavailable, Option, Question, checked_base
from engineer_deploy_repo import DeploymentStore, reclaim_as_root
from engineer_forge import CredentialUnavailable, ForgeError, PublicationScopeError, branch_ref
from engineer_git import GIT_TIMEOUT, GroupUncertain, git_operation, run as run_command
from engineer_integrate import Fork, Integrator, RepairNotConfirmed
from engineer_integration import IntegrationWorker
from engineer_repair import DeploymentRepair, InstalledRunner, ModelRepair
from engineer_inventory import COMPONENTS, host_for
from engineer_model import (APP, ENGINEER_CHECK_GROUP, ENGINEER_CONFIG, ENGINEER_IDENTITY, STATE, SUDO,
                            check_group_id)
from engineer_pair import PairSources, PlanInputs, bounded_scratch, effective_settings, pair_inputs, run_pair
from engineer_plan_model import StepState
from engineer_plans import PlanStore, digest
from engineer_releases import (CatalogueError, GitHubReleases, RecommendedStargate, ReleaseCatalogue, Stream,
                               release_candidates, release_stream)
from engineer_repository_lease import FetchError, RetryableStoreError, StoreNeedsReconciliation, check_stop
from engineer_source_cache import MIRROR_REFS, UPDATE_STORE, StoreUnavailable, credential_config, source_cache
from engineer_survey import collect_snapshot
from engineer_systemd import command
from engineer_trust import FILE, read_trusted, trusted_uids, untrusted_path
from engineer_update_credentials import DecisionsSigner, PublicationCredentials
from engineer_update_deploy import DeployRepoStep, publication_access_failure, publication_hold, read_default
from engineer_update_policy import Reason
from engineer_updates import (NAMES, Baseline, Decisions, Outcome, Steps, UnprovedBaseline, check, compared, forge_outcome, kept_defaults,
                              release_target, show)
from fleet_validate import COMMIT_SHA, SLUG, plain_absolute
from git_source import remote_key
from stargate_pin import release_pattern
from stargate_source import StargateSelection, file_digest

UNREPORTED_BASE = ("check the installed snapshot, sandbox and effective-config support before retrying "
                   "the installed revision")
PROJECTION = "update-check-inputs.json"
ROOT = frozenset({0})


def read_object(path, owners):
    text, why = read_trusted(path, owners)
    result = json.loads(text) if text is not None and why is None else None
    if not isinstance(result, dict):
        raise ValueError("An update input could not be verified")
    return result


class MissingBaseline(ValueError):
    """Fixed operator guidance safe to include in a unit log."""


@dataclass(frozen=True)
class UpdateInputs:
    fleet: dict
    fixture_secrets: dict
    bun: str
    bun_digest: str
    bun_cache: str
    tag_patterns: dict
    fork_branches: dict
    # The operator's credential-free stand-in for the installed fleet.json an upgrade starts from, staged beside the
    # fixture fleet, or None where the operator declared that the fixture fleet is also the installed one
    # (installedIsFixture). One or the other is required: never a silent choice.
    installed: dict | None

    @classmethod
    def from_json(cls, data):
        required = {"fleet", "fixtureSecrets", "bun", "bunDigest", "bunCache"}
        optional = {"tagPatterns", "forkBranches", "installed", "installedIsFixture"}
        if (not isinstance(data, dict) or not required <= data.keys() <= required | optional
                or not all(isinstance(data[key], dict) for key in ("fleet", "fixtureSecrets"))
                or not all(isinstance(data[key], str) and plain_absolute(data[key]) for key in ("bun", "bunCache"))
                or not isinstance(data["bunDigest"], str) or not re.fullmatch(r"[0-9a-f]{64}", data["bunDigest"])):
            raise ValueError("A trusted compatibility projection with fixture inputs and a pinned Bun is required")
        if not (isinstance(data.get("installed"), dict)) ^ (data.get("installedIsFixture") is True) or (
                "installed" in data and "installedIsFixture" in data):
            raise MissingBaseline("Stage installed.json or set installedIsFixture to true in options.json, "
                                  "then republish compatibility inputs")
        patterns, branches = data.get("tagPatterns", {}), data.get("forkBranches", {})
        if any(not isinstance(items, dict) or not items.keys() <= set(NAMES) for items in (patterns, branches)):
            raise ValueError("Update tag patterns and fork branches must name supported components")
        for pattern in patterns.values():
            release_pattern(pattern)
        for branch in branches.values():
            branch_ref(branch)
        json.dumps(data, allow_nan=False)
        return cls(deepcopy(data["fleet"]), deepcopy(data["fixtureSecrets"]), data["bun"], data["bunDigest"],
                   data["bunCache"], dict(patterns), dict(branches), deepcopy(data.get("installed")))

    @property
    def installed_fleet(self):
        """The installed fleet.json an upgrade starts from: the staged one, or the fixture fleet, as declared."""
        return self.fleet if self.installed is None else self.installed

    def wire(self):
        return {"fleet": self.fleet, "fixtureSecrets": self.fixture_secrets, "bun": self.bun,
                "bunDigest": self.bun_digest, "bunCache": self.bun_cache, "tagPatterns": self.tag_patterns,
                "forkBranches": self.fork_branches,
                **({"installedIsFixture": True} if self.installed is None else {"installed": self.installed})}


def projection_path(config_path):
    return config_path.parent / "engineer" / PROJECTION


def offline_input(path):
    if (not plain_absolute(path) or path.resolve(strict=True) != path
            or any(path.is_relative_to(root) for root in (ENGINEER_CONFIG.parent, APP, STATE, Path("/run")))):
        raise ValueError("Compatibility input must be staged outside the live installation")
    return path


def produce_inputs(destination, *, fixtures, bun, bun_cache, owners=ROOT):
    """Publish the operator's separately staged synthetic fixture inputs, never the active fleet or credentials:
    fleet.json, fixture-secrets.json and installed.json, the installed fleet an upgrade starts from, unless
    options.json declares installedIsFixture: the fixture fleet is the installed one too."""
    fixtures, bun, bun_cache = map(offline_input, (fixtures, bun, bun_cache))
    if untrusted_path(bun, owners, FILE) or untrusted_path(bun_cache, owners):
        raise ValueError("Compatibility Bun inputs must be trusted")
    options_path = fixtures / "options.json"
    options = read_object(options_path, owners) if os.path.lexists(options_path) else {}
    if options.keys() - {"tagPatterns", "forkBranches", "installedIsFixture"}:
        raise ValueError("Unknown compatibility projection options")
    installed = fixtures / "installed.json"
    if os.path.lexists(installed):
        options = {**options, "installed": read_object(installed, owners)}
    inputs = UpdateInputs.from_json({**options, "fleet": read_object(fixtures / "fleet.json", owners),
                                    "fixtureSecrets": read_object(fixtures / "fixture-secrets.json", owners),
                                    "bun": str(bun), "bunCache": str(bun_cache), "bunDigest": file_digest(bun)})
    parent = destination.parent
    if untrusted_path(parent.parent, owners):
        raise ValueError("Compatibility projection needs a trusted installation directory")
    try:
        parent.mkdir(mode=0o755)
    except FileExistsError:
        pass
    else:
        parent.chmod(0o755)  # The root-owned, synthetic projection is readable by the update service.
    if untrusted_path(parent, owners):
        raise ValueError("Compatibility projection needs a trusted destination")
    write_durable(destination, json.dumps(inputs.wire(), ensure_ascii=False, allow_nan=False), 0o644)


def base_from_inventory(snapshot, inputs, deployment=None):
    components, forks = {}, {}
    for name in NAMES:
        local = snapshot.components.get(name)
        pin = local.installed if local else None
        if pin is None or local.upstream is None or not COMMIT_SHA.fullmatch(pin.commit) or remote_key(pin.repo) is None:
            raise UnprovedBaseline("An installed component revision is not proved")
        entry = {"repository": pin.repo, "commit": pin.commit, "release": pin.release or ""}
        if local.provenance.model == "private-fork":
            upstream = local.incorporated
            branch = inputs.fork_branches.get(name)
            if not isinstance(upstream, str) or not COMMIT_SHA.fullmatch(upstream):
                raise UnprovedBaseline("A fork needs a verified upstream base")
            entry.update(incorporatedUpstream=upstream, branch=branch)
            forks[name] = pin.repo
        components[name] = entry
    base = {"components": components, "forks": forks, "settingsDigest": digest(inputs.wire())}
    if deployment:
        base["deployment"] = deployment_base(snapshot, deployment)
    return base


def deployment_base(snapshot, deployment):
    head = snapshot.deployment_head
    if remote_key(deployment) is None or not isinstance(head, str) or not COMMIT_SHA.fullmatch(head):
        raise UnprovedBaseline("The deployment repository revision is not proved")
    return {"repository": deployment, "commit": head}


def proves_recorded_base(snapshot, inputs, deployment, base):
    """Whether fresh evidence independently proves the installation the publication was prepared for."""
    try:
        current = deployment_base(snapshot, deployment)
    except ValueError:
        return False
    if remote_key(current["repository"]) != remote_key(base["deployment"].get("repository")):
        return False
    if base.get("settingsDigest") != digest(inputs.wire()):
        return False
    for name in NAMES:
        local = snapshot.components.get(name)
        running = local.observed_installation if local else None
        entry = base["components"].get(name, {})
        repo = remote_key(entry.get("repository"))
        if (running is None or running.commit != entry.get("commit") or repo is None
                or running.repository not in (None, repo)):
            return False
    return True


def privileged(*argv, **options):
    return command(*SUDO, "--", *argv, **options)


def supervisor(argv, **options):
    return subprocess.Popen((*SUDO, "--", *argv), **options)


@contextmanager
def check_workspace(source, scope):
    target = scope / "checkout"
    shutil.copytree(source, target, symlinks=True, ignore=shutil.ignore_patterns(".git"))
    yield target


def require_fork_repair(_plan, _step, _prompt):
    raise RepairNotConfirmed(StepState.BLOCKED, "Provide a reviewed fork repair before publishing this update")


class Production:
    """Each publication step has one composition path, using persistent stores and a lazy scoped forge.

    Optional step factories and the shared forge resolver replace those boundaries for tests. The check group
    ID is resolved once by the installed entry point; missing inputs block the affected step.
    """

    def __init__(self, cache, snapshot, inputs, scratch, state, scope, *, catalogue: ReleaseCatalogue, decisions=None,
                 publication=None, pair_runner=run_pair, effective_runner=effective_settings,
                 integrate_step=Integrator, deploy_step=DeployRepoStep, forge_resolver=None,
                 check_runner=None, check_group=None, deployment_repair=None, repair_runner=None, deadline=None):
        self.cache, self.snapshot, self.inputs = cache, snapshot, inputs
        self.scratch, self.state, self.scope = scratch, state, scope
        self.decisions = decisions
        self.publication, self.forges = publication, {}
        self.pair_runner, self.effective_runner, self.catalogue = pair_runner, effective_runner, catalogue
        self.integrate_step, self.deploy_step = integrate_step, deploy_step
        self.forge_resolver = forge_resolver
        self.check_group, self.deployment_repair = check_group, deployment_repair
        self.repair_runner, self.deadline = repair_runner, deadline  # Model repairs fit the planner run (deadline).
        self.check_runner = check_runner or partial(run_check, spawn=supervisor, run=privileged)

    def release_source(self, name):
        local = self.snapshot.components[name]
        return release_stream(COMPONENTS[name], local, self.inputs.tag_patterns.get(name))

    def resolve(self, base):
        stream = self.release_source("subspace")
        if not isinstance(stream, Stream):
            raise ValueError("Subspace does not have an independent release stream")
        newest = next(release_candidates(self.cache, stream, catalogue=self.catalogue), None)
        if newest is None:
            return None
        source = self.release_source("stargate")
        if not isinstance(source, (RecommendedStargate, Stream)):
            raise ValueError("Invalid Stargate release source")
        return release_target(self.cache, newest, source, catalogue=self.catalogue)

    def effective(self, base, target, answers):
        config = self.inputs.fleet
        installed = self.inputs.installed_fleet

        def evaluate(components, edited, snapshot):
            # snapshot: the installed fleet.json, for the upgrade from it, or None for a fresh install.
            entry = components["subspace"]
            repo = entry["repository"]
            pin = components["stargate"]
            inputs = pair_inputs(PlanInputs(edited, self.inputs.fixture_secrets, installed=snapshot),
                                 StargateSelection(pin["repository"], pin["commit"], pin.get("release", "")))
            with self.cache.work_store(repo, pins=[(repo, entry["commit"])]) as store:
                report = self.effective_runner(store.path, entry["commit"], inputs, self.scratch, spawn=supervisor,
                                               run=privileged)
            # Revision changes are already part of the selection. Never preserve the old pin as a default.
            if report is None or "stargate" not in report.settings:
                return report
            if not isinstance(report.settings["stargate"], dict):
                return None
            settings = dict(report.settings["stargate"])
            for key in ("repo", "ref"):
                if key in settings and settings.pop(key) != inputs.config["stargate"][key]:
                    return None
            return report._replace(settings={**report.settings, "stargate": settings})

        # Older bases can only report the configuration as installed. Never use that
        # limitation to substitute a fresh install for the candidate upgrade.
        before = evaluate(base["components"], installed, installed)
        if before is None:
            return Outcome.blocked({"action": UNREPORTED_BASE}, operator=False)
        candidate = evaluate(target, config, installed)
        if candidate is None or not candidate.upgrade:
            return Outcome.blocked({"action": "verify the candidate as an upgrade from the installed fleet"},
                                   operator=False)

        def revalidate(edited):
            evaluated = evaluate(target, edited, installed)
            return evaluated.settings if evaluated is not None and evaluated.upgrade else None

        # The candidate's validate() reads the edited inputs, so its report says where each setting is set.
        outcome = kept_defaults(before.settings, candidate.settings, config, revalidate, candidate.input_paths,
                                baseline=(installed, before))
        outcome = replace(outcome, result={**outcome.result, "mode": "upgrade"},
                          selected={**(outcome.selected or {}), "upgrade": True})
        paths = outcome.result["remaining"]
        if not paths:
            return outcome
        if not before.upgrade:
            return Outcome.blocked({"action": "verify installed upgrade behaviour before offering tested choices"},
                                   operator=False)
        # The planner supplies the integrated fork revisions here, not the upstream source candidates.
        selection = outcome.selected or {}
        candidate_inputs = {"components": target, "settings": selection.get("settings", {}),
                            "upgrade": True}
        # An answer is about these two options, not a later installation or a rebuilt integration.
        pair_key = digest([base, candidate_inputs, installed, before.upgrade, config])
        question = Question(Reason.BEHAVIOUR_CHOICE, self.scope, "Keep the current tested pair",
                            f"Prepare the candidate with the listed settings changes (tested choices {pair_key})",
                            (Option("prepare", "Prepare candidate", "Candidate pair checks passed."),
                             Option("keep", "Keep current", "Current pair checks passed.")),
                            "keep", "The current installation continues unchanged.",
                            tuple(tuple(path.split(".")) for path in paths), tested_pair=True)
        answer = answers.get(question.key)
        if answer == "keep":
            return Outcome.blocked({"action": "the administrator kept the current installation"}, operator=False)
        if answer == "prepare":
            return outcome  # The planner's pair-test checks the selected candidate, not the question again.
        pairs = {name: self.pair(option) for name, option in
                 (("installed", {**base, "upgrade": before.upgrade, "current": True}), ("candidate", candidate_inputs))}
        if not all(pair.state is StepState.DONE for pair in pairs.values()):
            # Each option's receipts are kept, reasons included, so the plan says why one did not pass.
            return Outcome.blocked({"action": "both options must pass pair checks before asking",
                                               "pairs": {name: pair.result for name, pair in pairs.items()}}, operator=False)
        return replace(outcome, result={**outcome.result, "question": question})

    def pair(self, selected):
        """The pair checks of the selected revisions, as the upgrade from the installed fleet when the comparison was
        one (selected["upgrade"]), else as a fresh install."""
        subspace, stargate = (selected["components"][name] for name in NAMES)
        release = stargate.get("release") or stargate.get("tag") or ""
        with ExitStack() as stack:
            mirrors = []
            for entry in (subspace, stargate):
                repo = entry["repository"]
                mirrors.append(stack.enter_context(self.cache.work_store(repo, pins=[(repo, entry["commit"])])).path)
            pin = StargateSelection(stargate["repository"], stargate["commit"], release)
            sources = PairSources(subspace["commit"], pin, *mirrors, Path(self.inputs.bun), self.inputs.bun_digest,
                                  Path(self.inputs.bun_cache))
            config = (self.inputs.installed_fleet if selected.get("current") else
                      with_settings(self.inputs.fleet, selected.get("settings", {})))
            inputs = PlanInputs(config,
                                self.inputs.fixture_secrets,
                                installed=self.inputs.installed_fleet if selected.get("upgrade") else None)
            receipts = self.pair_runner(sources, inputs, self.scratch.path, state_dir=self.state,
                                        check_workspace=check_workspace,
                                        spawn=supervisor, run=privileged)
        summary = [{"name": record.name, "status": record.outcome, "exitCode": record.exit_code,
                    **({"reason": record.reason} if record.reason else {}),
                    # Why a check could not launch (sudo's or systemd-run's words), for this step's result only.
                    **({"client": record.client} if getattr(record, "client", None) else {})} for record in receipts]
        passed = receipts and all(item.outcome == "exited" and item.exit_code == 0 for item in receipts)
        return Outcome(StepState.DONE if passed else StepState.FAILED, {"receipts": summary})

    def forge_for(self, repository):
        if self.publication is None:
            raise CredentialUnavailable("The update unit has no configured publication credential")
        url = remote_key(repository) or ""
        prefix = "https://github.com/"
        if not url.startswith(prefix) or url[len(prefix):] not in self.forges:
            raise PublicationScopeError("The recorded repository is outside the configured publication scope")
        repo = url[len(prefix):]
        if self.forges[repo] is None:
            self.forges[repo] = self.publication.forge(repo)
        return self.forges[repo]

    def deployment_forge(self, repository):
        forge = self.forge_for(repository)
        self.publication.preflight(forge.repository)
        return forge

    def _publication_inputs(self, repository, noun):
        if self.check_group is None:
            return Outcome.blocked({"action": f"install the Engineer check group {ENGINEER_CHECK_GROUP}"}, operator=True)
        try:
            resolver = self.forge_resolver or (self.deployment_forge if noun == "deployment" else self.forge_for)
            return resolver(repository)
        except ForgeError as error:
            return forge_outcome(error, noun)

    def fork_store(self, fork, upstream_repository):
        """Open the update-owned fork store and admit abandoned-lock recovery."""
        path = self.state / f"fork-{digest(remote_key(fork.repository))}.git"
        return self.cache.persistent_work_store(fork.repository, path,
                                                pins=((fork.repository, fork.head), (upstream_repository, fork.upstream)))

    def integrate(self, plan, component, context):
        fork = Fork.preflight(plan, component)
        if isinstance(fork, Outcome):
            return fork
        forge = self._publication_inputs(fork.repository, "fork")
        if isinstance(forge, Outcome):
            return forge
        try:
            with self.fork_store(fork, plan.target[component]["repository"]) as mirror:
                step = self.integrate_step(context.store, mirror, self.scratch.path, state_dir=self.state, forge=forge,
                                           repair=self.model_repair(context.store, mirror=mirror)
                                           or require_fork_repair,
                                           check_workspace=check_workspace,
                                           check_runner=partial(self.check_runner, private_copy=True), runner=mirror.runner)
                return step(plan, fork, context)
        except StoreNeedsReconciliation as error:
            return Outcome.blocked({"action": str(error)}, operator=True)
        except FetchError:
            return Outcome.blocked({"action": "make the recorded fork and upstream commits readable"}, operator=True)
        except (OSError, StoreUnavailable):
            return Outcome.blocked({"action": "provide a protected writable fork store in the Engineer's state directory"}, operator=True)
        except ForgeError as error:
            return forge_outcome(error, "fork")

    @contextmanager
    def deployment_store(self, repository, base, selected):
        """The deployment store, with the locked stores of the selected components as its sources. It is kept in the
        state directory, unlike the run's source cache, so the Engineer branches it holds (refs/heads/engineer/*,
        repairs included) outlive a restart: a retry continues the same branch and pull request. Each run copies in
        the repository's default branch and base as the source cache fetches them now."""
        path = self.state / UPDATE_STORE

        def plain(*args, **kwargs):
            check_stop(self.cache.signals)
            try:
                result = self.cache.runner(*args, **kwargs)
            except GroupUncertain as error:
                check_stop(self.cache.signals, error)
                raise RetryableStoreError("A component or scratch Git group did not confirm exit; retry with fresh scratch") from error
            check_stop(self.cache.signals)
            return result

        with self.cache.persistent_work_store(repository, path, pins=[(repository, base)],
                                              recover_legacy_shallow=True) as store, ExitStack() as stack:
            sources = {name: stack.enter_context(self.cache.work_store(
                entry["repository"], pins=[(entry["repository"], entry["commit"])])).path
                for name, entry in selected["components"].items()}
            # What a killed script leaves only root can remove: through the same sudo launchers as every unit.
            yield DeploymentStore(store.runner, self.check_runner, store.path, sources, ENGINEER_IDENTITY,
                                  persistent(self.state, "deployment-private"), self.check_group, plain,
                                  reclaim_root=partial(reclaim_as_root, spawn=supervisor, run=privileged))

    def deploy(self, plan, selected, context, *, configured=None):
        """The deploy-repo step: deploy_step for the plan's deployment repository, publishing through its forge.
        Missing publication inputs block the step and say what to provide."""
        deployment = plan.base["deployment"]
        repository, base = deployment["repository"], deployment["commit"]
        if configured is not None and (remote_key(configured) != remote_key(repository)
                                       or not self.publication_matches(configured, plan.base)):
            return publication_hold("PublicationScopeUnproved",
                                    "The deployment repository scope is not proved; verify the repository or reset the plan")
        forge = self._publication_inputs(repository, "deployment")
        if isinstance(forge, Outcome):
            if context is not None and context.guarded:
                return publication_access_failure(context, forge)
            return forge
        repair = self.deployment_repair
        if repair is None and context is not None and (model := self.model_repair(context.plans)) is not None:
            repair = DeploymentRepair(model, plan, context.plans)
        step = self.deploy_step(forge, partial(self.deployment_store, repository, base, selected),
                                self.scratch.path, repair)
        # The step names the repository as its forge does (owner/name); the plan keeps the proved remote.
        bound = replace(plan, base={**plan.base, "deployment": {**deployment, "repository": forge.repository}})
        if context is not None:
            context = replace(context, original_base=plan.base, history=partial(self.deployment_history, repository))
        return remote_selection(step(bound, selected, context), forge.repository, repository)

    def model_repair(self, plans, *, mirror=None):
        """The Engineer's model repair for one planner writer, or None with no runner configured."""
        if self.repair_runner is None or plans is None:
            return None
        worker = lambda launch, wait, area: IntegrationWorker(plans, self.state, privileged, launch=launch, wait=wait,
                                                              area=area)
        return ModelRepair(worker, self.repair_runner, persistent(self.state, "repair-patches"), self.scratch.path,
                           deadline=self.deadline, objects=mirror.path / "objects" if mirror is not None else None)

    def steps(self):
        return Steps(self.resolve, compared(self.cache, partial(save_detail, self.state)), self.effective, self.pair,
                     integrate=self.integrate, deploy_repo=self.deploy,
                     deployment_head=self.snapshot.deployment_head if self.snapshot else None)

    @contextmanager
    def deployment_history(self, repository, branch):
        """Currentness needs the complete deployment history, not work stores for the component pair."""
        with self.cache.persistent_work_store(repository, self.state / UPDATE_STORE, recover_legacy_shallow=True) as store:
            yield read_default(store.objects, f"{MIRROR_REFS}heads/{branch}")

    def publication_matches(self, deployment, base):
        if self.publication is None:
            return True
        remotes = (*base["forks"].values(), *([deployment] if deployment else []))
        return {remote_key(remote) for remote in remotes} == {f"https://github.com/{repo}" for repo in self.forges}

    def fresh_base(self, deployment):
        base = base_from_inventory(self.snapshot, self.inputs, deployment)
        if not self.publication_matches(deployment, base):
            raise ValueError("Publication scope does not match the proved fork and deployment remotes")
        return base

    def proves_base(self, deployment, recorded):
        return (proves_recorded_base(self.snapshot, self.inputs, deployment, recorded)
                and self.publication_matches(deployment, recorded))

    def run(self, db, deployment=None, *, clock=time.time):
        if self.publication is not None:
            self.forges = dict.fromkeys(self.publication.repositories)
        baseline = Baseline(partial(self.fresh_base, deployment), partial(self.proves_base, deployment))
        steps = self.steps()
        if deployment is not None:
            steps = replace(steps, deploy_repo=partial(self.deploy, configured=deployment), guarded_deployment=True)
        return check(db, steps, scope=self.scope, baseline=baseline, state_dir=self.state,
                     decisions=self.decisions, clock=clock)


def remote_selection(outcome, published, remote):
    """outcome with its selected deployment named by the remote the plan records, not the forge's owner/name
    (published), every other selected key kept, and outcome.selected and result["selected"] the same value."""
    result = outcome.result or {}
    part = outcome.selected or result.get("selected") or {}
    chosen = part.get("deployment") or {}
    if outcome.state is not StepState.DONE or chosen.get("repository") != published:
        return outcome
    part = {**part, "deployment": {**chosen, "repository": remote}}
    return replace(outcome, selected=part, result={**result, "selected": part})


def persistent(state, name):
    """A directory of the Engineer's own in the state directory, kept across runs."""
    path = state / name
    path.mkdir(mode=0o700, exist_ok=True)
    if untrusted_path(path, trusted_uids()):
        raise ValueError(f"{name} in the state directory must be the Engineer's own")
    return path


def save_detail(state, key, data):
    """Keep private comparison evidence under a total budget, while the planner holds updates.lock."""
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise ValueError("Invalid comparison evidence destination")
    directory = persistent(state, "update-evidence")
    path = directory / key
    if path.exists():
        text, why = read_trusted(path, trusted_uids(), max_bytes=len(data))
        if why or text is None or text.encode() != data:
            raise ValueError("Stored comparison evidence does not match its digest")
        return
    if len(data) + sum(file.stat().st_size for file in directory.iterdir()) > 32 * 1024**2:
        raise ValueError("Private comparison evidence budget is exhausted")
    with NamedTemporaryFile(dir=directory) as draft:
        draft.write(data)
        draft.flush()
        os.fsync(draft.fileno())
        os.link(draft.name, path)
        sync_directory(directory)


def with_settings(config, settings):
    edited = deepcopy(config)
    for path, value in settings.items():
        *parents, key = path.split(".")
        parent = edited
        for part in parents:
            parent = parent.setdefault(part, {})
        parent[key] = value
    return edited


def configured_publication(config):
    """Single-fleet installations publish locally. Peers follow the same immutable branch and PR."""
    settings = config.get("publication")
    if not settings:
        return None
    local = config["fleet"]
    publisher = settings.get("fleet", local)
    if not all(isinstance(slug, str) and SLUG.fullmatch(slug) for slug in (local, publisher)):
        raise ValueError("Invalid publication fleet")
    return PublicationCredentials(settings["mode"], settings["repositories"], writer=local == publisher)


def configured_decisions(config):
    settings = config.get("decisions")
    if settings is None:
        return None  # No substitute identity: the planner waits for a local answer.
    keys = ("baseUrl", "projectId", "agentName", "agentModel")
    if not isinstance(settings, dict) or any(not isinstance(settings.get(key), str) or not settings[key] for key in keys):
        raise ValueError("Incomplete update Decisions identity")

    base, project, name, model = (settings[key] for key in keys)
    admin = settings.get("assigneeId")
    if admin is not None and (not isinstance(admin, str) or not admin):
        raise ValueError("Invalid enrolled Decisions assignee")
    recorder = settings.get("recorderId")
    if not recorder:
        return None  # Older settings can still use the local answer channel.
    origin = checked_base(base)
    return Decisions(DecisionsClient(origin, DecisionsSigner(origin)), project, admin,
                     (name, model), lambda: date.today().isoformat(), recorder)


def installed_gate():
    try:
        from engineer_update_entry import UPDATE_ENABLED, ready
    except ModuleNotFoundError as error:
        if error.name != "engineer_update_entry":
            raise
        return False
    return ready(APP, enabled=UPDATE_ENABLED)


def transfer_runner(deadline, *, clock=time.monotonic, execute=run_command):
    """At launch, after any lease setup. Offline Git and host observations retain their own limits."""
    def launch(args, env=None, timeout=GIT_TIMEOUT, binary=False, umask=-1, *, grouped=False):
        operation = git_operation(args)
        transfer = operation in ("fetch", "ls-remote", "push", "clone")
        if transfer:
            remaining = deadline - clock()
            if remaining <= 0:
                raise RetryableStoreError("Update transfer budget exhausted")
            timeout = min(timeout, remaining)
        result = execute(args, env, timeout=timeout, binary=binary, umask=umask, grouped=grouped)
        # A timed-out push may have landed. The forge must reconcile the original result.
        if transfer and operation != "push" and result.returncode == 124 and clock() >= deadline:
            raise RetryableStoreError("Update transfer budget exhausted")
        return result

    return launch


def check_installation(config_path):
    started = time.monotonic()
    if config_path != ENGINEER_CONFIG or not installed_gate():
        raise ValueError("Update preparation is disabled for this payload")
    from engineer_model import UPDATE_SCRATCH, UPDATE_START_TIMEOUT  # Shipped only with the gate's installation support.

    config = check_inventory(read_object(config_path, ROOT))
    state = Path(config["stateDir"])
    inputs = UpdateInputs.from_json(read_object(projection_path(config_path), ROOT))
    scratch = bounded_scratch(UPDATE_SCRATCH, state)
    credentials = credential_config()
    host = host_for(config, runner=transfer_runner(started + UPDATE_START_TIMEOUT - 120), credentials=credentials)
    with closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
        try:
            snapshot, deployment_failure = collect_snapshot(config, host, plans=PlanStore.reader(db))
        except RetryableStoreError:
            return {"busy": True}
        except StoreNeedsReconciliation as error:
            return {"state": "blocked", "action": str(error)}
    if deployment_failure:
        raise ValueError("No verified deployment repository inventory")
    with scratch.tempdir("engineer-update-") as work:
        cache, _ = source_cache(work / "sources", host.runner, credentials=credentials, temporary=True)
        if cache is None:
            raise ValueError("A verified source cache is required")
        publication = configured_publication(config)
        production = Production(cache, snapshot, inputs, scratch, state, config["fleet"], catalogue=GitHubReleases(),
                                decisions=configured_decisions(config), publication=publication,
                                check_group=check_group_id(), repair_runner=InstalledRunner(config_path),
                                deadline=started + UPDATE_START_TIMEOUT)
        with closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
            return production.run(db, config.get("deploymentRepositoryUrl"))


def read_plan(path, plan_id):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        return show(db, plan_id)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    run = actions.add_parser("check", allow_abbrev=False)
    run.add_argument("--config", required=True, type=Path)
    prepare = actions.add_parser("prepare-inputs", allow_abbrev=False)
    for option in ("--fixtures", "--bun", "--bun-cache"):
        prepare.add_argument(option, required=True, type=Path)
    readable = actions.add_parser("show", allow_abbrev=False)
    readable.add_argument("plan", type=int)
    args = parser.parse_args(argv)
    try:
        if args.action == "check":
            print(json.dumps(check_installation(args.config)))
        elif args.action == "prepare-inputs":
            if os.geteuid() != 0:
                raise ValueError("Only the installer operator may publish compatibility inputs")
            produce_inputs(projection_path(ENGINEER_CONFIG), fixtures=args.fixtures, bun=args.bun,
                           bun_cache=args.bun_cache, owners=ROOT)
        else:
            config = check_inventory(read_object(ENGINEER_CONFIG, ROOT))
            path = Path(config["stateDir"]) / "engineer.sqlite3"
            print(json.dumps(read_plan(path, args.plan)))
    except (CatalogueError, MissingBaseline) as error:
        parser.exit(1, f"Engineer update operation unavailable: {error}\n")
    except (OSError, RuntimeError, sqlite3.Error, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"Engineer update operation unavailable ({type(error).__name__}).\n")


if __name__ == "__main__":
    main()
