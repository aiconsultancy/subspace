"""Production adapters for the explicitly gated update planner."""

import argparse
from collections.abc import Mapping
from contextlib import ExitStack, closing, contextmanager
from copy import deepcopy
from datetime import date
from functools import partial
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
from tempfile import NamedTemporaryFile
import time

from durable_file import sync_directory
from engineer_declare import Declaration, State
from engineer_decisions import Option, Question
from engineer_git import run as git_run
from engineer_inventory import COMPONENTS, LocalReport, provenance
from engineer_model import ENGINEER_CONFIG, SUDO, SURVEY, UPDATE_SCRATCH
from engineer_pair import PairSources, PlanInputs, bounded_scratch, effective_settings, projection_check, run_pair
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_releases import Stream, release_candidates, release_stream
from engineer_source_cache import credential_config, source_cache
from engineer_survey import STORE, latest, wait_for_survey
from engineer_systemd import SYSTEMCTL, command
from engineer_trust import read_trusted, trusted_uids
from engineer_update_entry import ready
from engineer_update_policy import Reason
from engineer_updates import Outcome, Steps, check, compared, done, kept_defaults, release_target
from fleet_validate import COMMIT_SHA, HTTPS_GIT_URL
from stargate_source import StargateSelection

NAMES = ("subspace", "stargate")


def read_object(path, owners):
    text, why = read_trusted(path, owners)
    result = json.loads(text) if text is not None and why is None else None
    if not isinstance(result, dict):
        raise ValueError("An update input could not be verified")
    return result


def base_from_inventory(inventory, settings_digest):
    components, forks = {}, {}
    for name in NAMES:
        report = inventory["components"][name]
        desired = report["desiredPin"]
        observed = report.get("deployedSource") if name == "subspace" else report.get("runningRevision")
        commit, repo = desired["commit"], desired["repo"]
        if (report["status"] != "match" or (observed or {}).get("commit") != commit
                or (observed or {}).get("localChanges") is True or not COMMIT_SHA.fullmatch(commit)
                or not HTTPS_GIT_URL.fullmatch(repo)):
            raise ValueError("An installed component revision is not proved")
        entry = {"repository": repo, "commit": commit, "release": desired.get("release") or ""}
        if report["sourceModel"] == "private-fork":
            upstream, fork = report.get("incorporatedUpstream"), report.get("organisationRepository")
            if not isinstance(upstream, str) or not COMMIT_SHA.fullmatch(upstream) or fork != repo:
                raise ValueError("A fork needs its private commit and verified upstream base")
            entry["incorporatedUpstream"] = upstream
            forks[name] = fork
        components[name] = entry
    return {"components": components, "forks": forks, "settingsDigest": settings_digest}


def privileged(*argv, **options):
    return command(*SUDO, "--", *argv, **options)


def supervisor(argv, **options):
    return subprocess.Popen((*SUDO, "--", *argv), **options)


@contextmanager
def check_workspace(source, scope):
    target = scope / "checkout"
    shutil.copytree(source, target, symlinks=True)
    yield target


def pin(entry):
    return StargateSelection(entry["repository"], entry["commit"], entry.get("release", ""))


class Production:
    def __init__(self, cache, inventory, projection, scratch, state, scope):
        self.cache, self.inventory, self.scratch, self.state, self.scope = cache, inventory, scratch, state, scope
        self.inputs = PlanInputs(projection["fleet"], projection["fixtureSecrets"])
        self.bun, self.bun_digest, self.bun_cache = (projection[key] for key in ("bun", "bunDigest", "bunCache"))
        self.patterns = projection.get("tagPatterns", {})

    def resolve(self, base):
        subspace, gateway = (self.inventory["components"][name] for name in NAMES)
        targets = release_target(self.cache, self.stream("subspace", subspace), gateway["ossOrigin"], today=date.today())
        if targets is not None and gateway["sourceModel"] == "private-deployment":
            release = next(release_candidates(self.cache, self.stream("stargate", gateway)), None)
            if release is None:
                return None
            targets["stargate"] = {"repository": release.repo, "commit": release.commit, "tag": release.tag}
        return targets

    def stream(self, name, component):
        raw = component["desiredPin"]
        desired = Declaration(raw["source"], raw["kind"], State.PIN, raw["repo"], raw["commit"], raw.get("release"))
        oss = component["ossOrigin"]
        source = provenance(desired, oss)
        if source.model == "private-deployment" and name not in self.patterns:
            raise ValueError("A deployment pin needs its declared release pattern")
        stream = release_stream(COMPONENTS[name], LocalReport(component, (desired, oss), False, source), self.patterns.get(name))
        if not isinstance(stream, Stream):
            raise ValueError("This component does not have an independent release stream")
        return stream

    def effective(self, base, target, answers):
        def evaluate(entry, inputs):
            repo = entry["repository"]
            with self.cache.work_store(repo, pins=[(repo, entry["commit"])]) as store:
                return effective_settings(store.path, entry["commit"], PlanInputs(inputs, self.inputs.fixture_secrets),
                                          self.scratch, state_dir=self.state, spawn=supervisor, run=privileged)

        before = evaluate(base["components"]["subspace"], self.inputs.config)
        candidate = evaluate(target["subspace"], self.inputs.config)
        if before is None or candidate is None:
            return Outcome(StepState.BLOCKED, {"action": "verify both effective configurations offline"})
        outcome = kept_defaults(before, candidate, self.inputs.config, lambda inputs: evaluate(target["subspace"], inputs))
        paths = outcome.result["remaining"]
        if not paths:
            return outcome
        if base["forks"]:
            return Outcome(StepState.BLOCKED, {"action": "test a verified integrated fork before asking"})
        question = Question(Reason.BEHAVIOUR_CHOICE, self.scope, "Keep the current tested pair",
                            "Prepare the candidate with the listed settings changes",
                            (Option("prepare", "Prepare candidate", "Candidate pair checks passed."),
                             Option("keep", "Keep current", "Current pair checks passed.")),
                            "keep", "The current installation continues unchanged.",
                            tuple(tuple(path.split(".")) for path in paths))
        answer = answers.get(question.key)
        if answer == "keep":
            return Outcome(StepState.BLOCKED, {"action": "the administrator kept the current installation"})
        candidate_inputs = {"components": {name: {**entry, "release": entry.get("tag", "")} for name, entry in target.items()},
                            "settings": outcome.result["selected"]["settings"]}
        if not all(self.pair(selection).state is StepState.DONE for selection in (base, candidate_inputs)):
            return Outcome(StepState.BLOCKED, {"action": "both options must pass pair checks before asking"})
        return outcome if answer == "prepare" else done({**outcome.result, "question": question})

    def pair(self, selected):
        subspace, stargate = (selected["components"][name] for name in NAMES)
        with ExitStack() as stack:
            mirrors = []
            for entry in (subspace, stargate):
                repo = entry["repository"]
                mirrors.append(stack.enter_context(self.cache.work_store(repo, pins=[(repo, entry["commit"])])).path)
            sources = PairSources(subspace["commit"], pin(stargate), *mirrors, Path(self.bun), self.bun_digest,
                                  Path(self.bun_cache))
            inputs = PlanInputs(with_settings(self.inputs.config, selected.get("settings", {})), self.inputs.fixture_secrets)
            receipts = run_pair(sources, inputs, self.scratch, state_dir=self.state, check_workspace=check_workspace,
                                check_runner=partial(projection_check, spawn=supervisor, run=privileged),
                                spawn=supervisor, run=privileged)
        summary = [{"name": record.name, "status": record.outcome.status, "exitCode": record.exit_code}
                   for record in receipts]
        return Outcome(StepState.DONE if receipts and all(item.exit_code == 0 for item in receipts) else StepState.FAILED,
                       {"receipts": summary})

    def steps(self):
        return Steps(self.resolve, compared(self.cache, partial(save_detail, self.state)), self.effective, self.pair)


def save_detail(state, key, data):
    """Keep private comparison evidence under a total budget, while the planner holds updates.lock."""
    directory = state / "update-evidence"
    directory.mkdir(mode=0o700, exist_ok=True)
    path = directory / key
    if path.exists():
        if path.read_bytes() != data:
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
        parts = path.split(".")
        parent = edited
        for key in parts[:-1]:
            parent = parent.setdefault(key, {})
        parent[parts[-1]] = value
    return edited


def check_installation(config_path):
    if config_path != ENGINEER_CONFIG or not ready():
        raise ValueError("Update preparation is disabled for this payload")
    config = read_object(config_path, frozenset({0}))
    state = Path(config["stateDir"])
    if config.get("deploymentRepositoryUrl"):
        raise ValueError("Deployment repository preparation is not wired")
    projection = read_object(config_path.parent / "engineer/update-check-inputs.json", frozenset({0}))
    if (not isinstance(projection.get("fleet"), Mapping) or not isinstance(projection.get("fixtureSecrets"), Mapping)
            or any(not isinstance(projection.get(key), str) for key in ("bun", "bunDigest", "bunCache"))):
        raise ValueError("A trusted credential-free compatibility projection is required")
    scratch = bounded_scratch(UPDATE_SCRATCH, state)
    previous = (latest(state) or {}).get("at")
    requested = max(int(time.time()), previous + 1 if type(previous) is int else 0)
    if privileged(SYSTEMCTL, "start", "--no-block", "--", SURVEY).returncode or not wait_for_survey(
            state, requested):
        raise ValueError("No fresh source survey was published")
    inventory = read_object(state / STORE, trusted_uids())
    if type(inventory.get("at")) is not int or inventory["at"] < requested:
        raise ValueError("The source survey changed before its inputs were acquired")
    base = base_from_inventory(inventory, digest(projection))
    with scratch.tempdir("engineer-update-") as work:
        cache, _ = source_cache(work / "sources", git_run, credentials=credential_config())
        if cache is None:
            raise ValueError("A verified source cache is required")
        production = Production(cache, inventory, projection, work, state, config["fleet"])
        with closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
            # Q1/Q2 and the fork/deployment steps are separate activation conditions; never substitute identities.
            return check(db, production.steps(), scope=production.scope, base=base, state_dir=state)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    command = actions.add_parser("check", allow_abbrev=False)
    command.add_argument("--config", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(check_installation(args.config)))
    except (OSError, RuntimeError, sqlite3.Error, TypeError, KeyError, ValueError) as error:
        parser.exit(1, f"Engineer update check unavailable ({type(error).__name__}).\n")


if __name__ == "__main__":
    main()
