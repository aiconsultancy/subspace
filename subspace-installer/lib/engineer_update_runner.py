"""Production adapters for the release-gated update planner. Never applies an installation."""

import argparse
from contextlib import ExitStack, closing, contextmanager
from copy import deepcopy
from dataclasses import dataclass, is_dataclass, replace
from datetime import date
from functools import partial
import grp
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
from engineer_decisions import DecisionsClient, DecisionsUnavailable, Option, Question
from engineer_deploy_repo import DeploymentStore
from engineer_forge import ForgeError, branch_ref
from engineer_git import git
from engineer_inventory import COMPONENTS, host_for
from engineer_model import APP, ENGINEER_CHECK_GROUP, ENGINEER_CONFIG, STATE, SUDO
from engineer_pair import PairSources, PlanInputs, bounded_scratch, effective_settings, projection_check, run_pair
from engineer_plan_model import StepState
from engineer_plans import PlanStore, digest
from engineer_releases import Stream, release_candidates, release_stream
from engineer_source_cache import credential_config, source_cache
from engineer_survey import collect_snapshot
from engineer_systemd import command
from engineer_trust import FILE, read_trusted, trusted_uids, untrusted_path
from engineer_update_credentials import DecisionsSigner, PublicationCredentials
from engineer_update_deploy import DeployRepoStep
from engineer_update_policy import Reason
from engineer_updates import Decisions, Outcome, Steps, check, compared, fork_inputs, kept_defaults, release_target, show
from fleet_validate import COMMIT_SHA, plain_absolute
from git_source import remote_key
from stargate_pin import release_pattern
from stargate_source import StargateSelection, file_digest

NAMES = ("subspace", "stargate")
# The Engineer's commit identity, as engineer_integrate's commits carry it.
IDENTITY = ("Subspace Engineer", "engineer@example.com")
PROJECTION = "update-check-inputs.json"
ROOT = frozenset({0})


def read_object(path, owners):
    text, why = read_trusted(path, owners)
    result = json.loads(text) if text is not None and why is None else None
    if not isinstance(result, dict):
        raise ValueError("An update input could not be verified")
    return result


@dataclass(frozen=True)
class UpdateInputs:
    fleet: dict
    fixture_secrets: dict
    bun: str
    bun_digest: str
    bun_cache: str
    tag_patterns: dict
    fork_branches: dict

    @classmethod
    def from_json(cls, data):
        required = {"fleet", "fixtureSecrets", "bun", "bunDigest", "bunCache"}
        optional = {"tagPatterns", "forkBranches"}
        if (not isinstance(data, dict) or not required <= data.keys() <= required | optional
                or not all(isinstance(data[key], dict) for key in ("fleet", "fixtureSecrets"))
                or not all(isinstance(data[key], str) and plain_absolute(data[key]) for key in ("bun", "bunCache"))
                or not isinstance(data["bunDigest"], str) or not re.fullmatch(r"[0-9a-f]{64}", data["bunDigest"])):
            raise ValueError("A trusted compatibility projection with fixture inputs and a pinned Bun is required")
        patterns, branches = data.get("tagPatterns", {}), data.get("forkBranches", {})
        if any(not isinstance(items, dict) or not items.keys() <= set(NAMES) for items in (patterns, branches)):
            raise ValueError("Update tag patterns and fork branches must name supported components")
        for pattern in patterns.values():
            release_pattern(pattern)
        for branch in branches.values():
            branch_ref(branch)
        json.dumps(data, allow_nan=False)
        return cls(deepcopy(data["fleet"]), deepcopy(data["fixtureSecrets"]), data["bun"], data["bunDigest"],
                   data["bunCache"], dict(patterns), dict(branches))

    def wire(self):
        return {"fleet": self.fleet, "fixtureSecrets": self.fixture_secrets, "bun": self.bun,
                "bunDigest": self.bun_digest, "bunCache": self.bun_cache, "tagPatterns": self.tag_patterns,
                "forkBranches": self.fork_branches}


def projection_path(config_path):
    return config_path.parent / "engineer" / PROJECTION


def offline_input(path):
    if (not plain_absolute(path) or path.resolve(strict=True) != path
            or any(path.is_relative_to(root) for root in (ENGINEER_CONFIG.parent, APP, STATE, Path("/run")))):
        raise ValueError("Compatibility input must be staged outside the live installation")
    return path


def produce_inputs(destination, *, fixtures, bun, bun_cache, owners=ROOT):
    """Publish the operator's separately staged synthetic fixture inputs, never the active fleet or credentials."""
    fixtures, bun, bun_cache = map(offline_input, (fixtures, bun, bun_cache))
    if untrusted_path(bun, owners, FILE) or untrusted_path(bun_cache, owners):
        raise ValueError("Compatibility Bun inputs must be trusted")
    options_path = fixtures / "options.json"
    options = read_object(options_path, owners) if os.path.lexists(options_path) else {}
    if options.keys() - {"tagPatterns", "forkBranches"}:
        raise ValueError("Unknown compatibility projection options")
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
            raise ValueError("An installed component revision is not proved")
        entry = {"repository": pin.repo, "commit": pin.commit, "release": pin.release or ""}
        if local.provenance.model == "private-fork":
            upstream = local.incorporated
            branch = inputs.fork_branches.get(name)
            if not isinstance(upstream, str) or not COMMIT_SHA.fullmatch(upstream) or branch is None:
                raise ValueError("A fork needs its private commit, publication branch and verified upstream base")
            entry.update(incorporatedUpstream=upstream, branch=branch)
            forks[name] = pin.repo
        components[name] = entry
    base = {"components": components, "forks": forks, "settingsDigest": digest(inputs.wire())}
    if deployment:
        head = snapshot.deployment_head
        if remote_key(deployment) is None or not isinstance(head, str) or not COMMIT_SHA.fullmatch(head):
            raise ValueError("The deployment repository revision is not proved")
        base["deployment"] = {"repository": deployment, "commit": head}
    return base


def privileged(*argv, **options):
    return command(*SUDO, "--", *argv, **options)


def supervisor(argv, **options):
    return subprocess.Popen((*SUDO, "--", *argv), **options)


@contextmanager
def check_workspace(source, scope):
    target = scope / "checkout"
    shutil.copytree(source, target, symlinks=True, ignore=shutil.ignore_patterns(".git"))
    yield target


class Production:
    """Without an injected deploy_repo, the deploy-repo step is the real DeployRepoStep (deploy()). It publishes
    through forge_for, the scoped publication credentials, whose token is requested when the step first needs it;
    deployment_forge(repository) replaces that for tests. check_group is the check group's ID (ENGINEER_CHECK_GROUP),
    None when it is not installed. deployment_repair is the repair seam for failed checks (the model's repair job);
    without one, a failed check fails the step."""

    def __init__(self, cache, snapshot, inputs, scratch, state, scope, *, integrate=None, deploy_repo=None,
                 decisions=None, publication=None, pair_runner=run_pair, effective_runner=effective_settings,
                 today=date.today, deployment_forge=None, check_runner=None, check_group=None,
                 deployment_repair=None):
        self.cache, self.snapshot, self.inputs = cache, snapshot, inputs
        self.scratch, self.state, self.scope = scratch, state, scope
        self.integrate, self.deploy_repo, self.decisions = integrate, deploy_repo, decisions
        self.publication, self.forges = publication, {}
        self.pair_runner, self.effective_runner, self.today = pair_runner, effective_runner, today
        self.deployment_forge, self.check_group, self.deployment_repair = deployment_forge, check_group, deployment_repair
        self.check_runner = check_runner or partial(run_check, spawn=supervisor, run=privileged)

    def stream(self, name):
        local = self.snapshot.components[name]
        pattern = self.inputs.tag_patterns.get(name)
        if local.provenance.model == "private-deployment" and pattern is None:
            raise ValueError("A deployment pin needs its declared release pattern")
        stream = release_stream(COMPONENTS[name], local, pattern)
        if not isinstance(stream, Stream):
            raise ValueError("This component does not have an independent release stream")
        return stream

    def resolve(self, base):
        gateway = self.snapshot.components["stargate"]
        targets = release_target(self.cache, self.stream("subspace"), gateway.upstream[1], today=self.today())
        if targets is not None and gateway.provenance.model == "private-deployment":
            release = next(release_candidates(self.cache, self.stream("stargate")), None)
            if release is None:
                return None
            targets["stargate"] = {"repository": release.repo, "commit": release.commit, "tag": release.tag}
        return targets

    def effective(self, base, target, answers):
        def evaluate(entry, config):
            repo = entry["repository"]
            with self.cache.work_store(repo, pins=[(repo, entry["commit"])]) as store:
                return self.effective_runner(store.path, entry["commit"], PlanInputs(config, self.inputs.fixture_secrets),
                                             self.scratch, spawn=supervisor, run=privileged)

        config = self.inputs.fleet
        before, candidate = (evaluate(inputs["subspace"], config) for inputs in (base["components"], target))
        if before is None or candidate is None:
            return Outcome(StepState.BLOCKED, {"action": "verify both effective configurations offline"})
        outcome = kept_defaults(before, candidate, config, lambda edited: evaluate(target["subspace"], edited))
        paths = outcome.result["remaining"]
        if not paths:
            return outcome
        # The planner supplies the integrated fork revisions here, not the upstream source candidates.
        selection = outcome.selected or {}
        candidate_inputs = {"components": target, "settings": selection.get("settings", {})}
        # An answer is about these two options, not a later installation or a rebuilt integration.
        pair_key = digest([base, candidate_inputs])
        question = Question(Reason.BEHAVIOUR_CHOICE, self.scope, "Keep the current tested pair",
                            f"Prepare the candidate with the listed settings changes (tested choices {pair_key})",
                            (Option("prepare", "Prepare candidate", "Candidate pair checks passed."),
                             Option("keep", "Keep current", "Current pair checks passed.")),
                            "keep", "The current installation continues unchanged.",
                            tuple(tuple(path.split(".")) for path in paths))
        answer = answers.get(question.key)
        if answer == "keep":
            return Outcome(StepState.BLOCKED, {"action": "the administrator kept the current installation"})
        if answer == "prepare":
            return outcome  # The planner's pair-test checks the selected candidate, not the question again.
        if not all(self.pair(option).state is StepState.DONE for option in (base, candidate_inputs)):
            return Outcome(StepState.BLOCKED, {"action": "both options must pass pair checks before asking"})
        return replace(outcome, result={**outcome.result, "question": question})

    def pair(self, selected):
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
            inputs = PlanInputs(with_settings(self.inputs.fleet, selected.get("settings", {})), self.inputs.fixture_secrets)
            receipts = self.pair_runner(sources, inputs, self.scratch.path, state_dir=self.state,
                                        check_workspace=check_workspace,
                                        check_runner=partial(projection_check, spawn=supervisor, run=privileged),
                                        spawn=supervisor, run=privileged)
        summary = [{"name": record.name, "status": record.outcome, "exitCode": record.exit_code} for record in receipts]
        passed = receipts and all(item.outcome == "exited" and item.exit_code == 0 for item in receipts)
        return Outcome(StepState.DONE if passed else StepState.FAILED, {"receipts": summary})

    def forge_for(self, repository):
        url = remote_key(repository) or ""
        prefix = "https://github.com/"
        if not url.startswith(prefix) or url[len(prefix):] not in self.forges:
            raise ForgeError("No scoped publication credential for the recorded repository")
        repo = url[len(prefix):]
        if self.forges[repo] is None:
            self.forges[repo] = self.publication.forge(repo)
        return self.forges[repo]

    def integrate_with_forge(self, plan, component, context):
        forge = self.forge_for(fork_inputs(plan.base)[component].repository)
        return self.integrate(plan, component, context, forge=forge)

    def deploy_with_forge(self, plan, selected, context):
        deployment = plan.base["deployment"]
        repository = deployment["repository"]
        forge = self.forge_for(repository)
        if not (is_dataclass(self.deploy_repo) and hasattr(self.deploy_repo, "forge")):
            return self.deploy_repo(plan, selected, context, forge=forge)
        # DeployRepoStep takes owner/name, while the planner journals the proved remote URL.
        bound = replace(plan, base={**plan.base, "deployment": {**deployment, "repository": forge.repository}})
        outcome = replace(self.deploy_repo, forge=forge)(bound, selected, context)
        return remote_selection(outcome, forge.repository, repository)

    def persistent(self, name):
        """A directory of the Engineer's own in the state directory, kept across runs."""
        path = self.state / name
        path.mkdir(mode=0o700, exist_ok=True)
        if untrusted_path(path, trusted_uids()):
            raise ValueError(f"{name} in the state directory must be the Engineer's own")
        return path

    @contextmanager
    def deployment_store(self, repository, base, selected, group):
        """The deployment store, with the locked stores of the selected components as its sources. It is kept in the
        state directory, unlike the run's source cache, so the Engineer branches it holds (refs/heads/engineer/*,
        repairs included) outlive a restart: a retry continues the same branch and pull request. Each run brings
        in the repository's default branch and base as the source cache fetched them now."""
        private = self.persistent("deployment-private")
        store = self.persistent("deployment.git")
        if not (store / "HEAD").exists() and not git(self.cache.runner, store, "init", "--quiet", "--bare",
                                                     "--template=").ok:
            raise ValueError("Could not create the deployment store")
        with ExitStack() as stack:
            fetched = stack.enter_context(self.cache.work_store(repository, pins=[(repository, base)]))
            if not git(self.cache.runner, store, "fetch", "--quiet", "--no-tags", "--", str(fetched.path),
                       "+refs/engineer/mirror/*:refs/engineer/mirror/*",
                       "+refs/engineer/inputs/*:refs/engineer/inputs/*").ok:
                raise ValueError("Could not bring the deployment repository into its store")
            sources = {name: stack.enter_context(self.cache.work_store(
                entry["repository"], pins=[(entry["repository"], entry["commit"])])).path
                for name, entry in selected["components"].items()}
            yield DeploymentStore(self.cache.runner, self.check_runner, store, sources, IDENTITY, private, group)

    def deploy(self, plan, selected, context):
        """The deploy-repo step: DeployRepoStep for the plan's deployment repository, publishing through its forge.
        Missing publication inputs block the step and say what to provide."""
        deployment = plan.base["deployment"]
        repository, base = deployment["repository"], deployment.get("commit")
        if self.check_group is None:
            return Outcome(StepState.BLOCKED, {"action": f"install the Engineer check group {ENGINEER_CHECK_GROUP}"})
        publish = self.deployment_forge or (self.forge_for if self.publication else None)
        if publish is None:
            return Outcome(StepState.BLOCKED, {"action": "give the update unit a publication credential for the "
                                                         "deployment repository"})
        try:
            forge = publish(repository)  # The token is requested here, when this step first needs it.
        except ForgeError as error:
            return Outcome(StepState.BLOCKED, {"action": f"give the update unit a publication credential for the "
                                                         f"deployment repository ({str(error)[:160]})"})
        step = DeployRepoStep(forge, partial(self.deployment_store, repository, base, selected, self.check_group),
                              self.scratch.path, self.cache.runner, self.check_group, self.deployment_repair)
        # DeployRepoStep names the repository as its forge does (owner/name); the plan keeps the proved remote.
        bound = replace(plan, base={**plan.base, "deployment": {**deployment, "repository": forge.repository}})
        return remote_selection(step(bound, selected, context), forge.repository, repository)

    def steps(self):
        if self.deploy_repo is None:
            deploy_repo = self.deploy
        else:
            deploy_repo = self.deploy_with_forge if self.publication else self.deploy_repo
        return Steps(self.resolve, compared(self.cache, partial(save_detail, self.state)), self.effective, self.pair,
                     integrate=self.integrate_with_forge if self.publication and self.integrate else self.integrate,
                     deploy_repo=deploy_repo)

    def run(self, db, deployment=None, *, clock=time.time):
        base = base_from_inventory(self.snapshot, self.inputs, deployment)
        if self.publication:
            remotes = (*base["forks"].values(), *([deployment] if deployment else []))
            urls = {remote_key(remote) for remote in remotes}
            allowed = {f"https://github.com/{repo}" for repo in self.publication.repositories}
            if urls != allowed:
                raise ValueError("Publication scope does not match the proved fork and deployment remotes")
            self.forges = dict.fromkeys(self.publication.repositories)
        return check(db, self.steps(), scope=self.scope, base=base, state_dir=self.state,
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


def save_detail(state, key, data):
    """Keep private comparison evidence under a total budget, while the planner holds updates.lock."""
    directory = state / "update-evidence"
    directory.mkdir(mode=0o700, exist_ok=True)
    if not re.fullmatch(r"[0-9a-f]{64}", key) or untrusted_path(directory, trusted_uids()):
        raise ValueError("Invalid comparison evidence destination")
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


def configured_decisions(config):
    settings = config.get("decisions")
    if settings is None:
        return None  # No substitute identity: the planner exposes the blocked decision action.
    keys = ("baseUrl", "projectId", "assigneeId", "agentName", "agentModel")
    if not isinstance(settings, dict) or any(not isinstance(settings.get(key), str) or not settings[key] for key in keys):
        raise ValueError("Incomplete update Decisions identity")

    base, project, admin, name, model = (settings[key] for key in keys)
    return Decisions(DecisionsClient(base, DecisionsSigner(base.rstrip("/"))), project, admin,
                     (name, model), lambda: date.today().isoformat())


def installed_gate():
    try:
        from engineer_update_entry import UPDATE_ENABLED, ready
    except ModuleNotFoundError as error:
        if error.name != "engineer_update_entry":
            raise
        return False
    return ready(APP, enabled=UPDATE_ENABLED)


def check_installation(config_path, *, integrate=None, deploy_repo=None):
    if config_path != ENGINEER_CONFIG or not installed_gate():
        raise ValueError("Update preparation is disabled for this payload")
    from engineer_model import UPDATE_SCRATCH  # Shipped only with the gate's installation support.

    config = check_inventory(read_object(config_path, ROOT))
    state = Path(config["stateDir"])
    inputs = UpdateInputs.from_json(read_object(projection_path(config_path), ROOT))
    scratch = bounded_scratch(UPDATE_SCRATCH, state)
    credentials = credential_config()
    host = host_for(config, credentials=credentials)
    with closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
        snapshot, deployment_failure = collect_snapshot(config, host, plans=PlanStore.reader(db))
    if deployment_failure:
        raise ValueError("No verified deployment repository inventory")
    with scratch.tempdir("engineer-update-") as work:
        cache, _ = source_cache(work / "sources", host.runner, credentials=credentials)
        if cache is None:
            raise ValueError("A verified source cache is required")
        settings = config.get("publication")
        publication = PublicationCredentials(settings["mode"], settings["repositories"]) if settings else None
        try:
            check_group = grp.getgrnam(ENGINEER_CHECK_GROUP).gr_gid
        except KeyError:
            check_group = None  # The deploy-repo step then says to install it.
        production = Production(cache, snapshot, inputs, scratch, state, config["fleet"], integrate=integrate,
                                deploy_repo=deploy_repo, decisions=configured_decisions(config), publication=publication,
                                check_group=check_group)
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
            produce_inputs(projection_path(ENGINEER_CONFIG), fixtures=args.fixtures, bun=args.bun, bun_cache=args.bun_cache)
        else:
            config = check_inventory(read_object(ENGINEER_CONFIG, ROOT))
            path = Path(config["stateDir"]) / "engineer.sqlite3"
            print(json.dumps(read_plan(path, args.plan)))
    except (OSError, RuntimeError, sqlite3.Error, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"Engineer update operation unavailable ({type(error).__name__}).\n")


if __name__ == "__main__":
    main()
