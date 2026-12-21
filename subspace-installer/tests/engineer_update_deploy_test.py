#!/usr/bin/env python3
"""The planner's deploy-repo step over the update fixture's repositories: the real DeploymentStore and Publication,
a LocalForge behind a loopback GitHub API, and pushes that reach LocalForge's bare repository. Covers the design's
AC1b (the deployment pin's pull request, followed to its squash merge), AC3a (a preserved default made explicit in
the deployment's inputs) and AC3c (a failed check, failed or repaired forward). Local only."""

from contextlib import contextmanager
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
import re
import sys
import tempfile
from types import SimpleNamespace
import unittest
from urllib.error import HTTPError
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_deploy_repo import DeploymentStore  # noqa: E402
from engineer_deploy_repo_test import IDENTITY, run_locally  # noqa: E402
from engineer_forge import Forge  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_plan_model import StepState  # noqa: E402
from engineer_plans import PlanStore  # noqa: E402
from engineer_update_acceptance_test import PlannerTestCase  # noqa: E402
from engineer_update_deploy import STEP, Checkpoint, DeployRepoStep  # noqa: E402
from engineer_update_fixture import KIT_FIX, TEMPLATE_HELPER, LocalForge, git, tag  # noqa: E402
import engineer_updates as updates  # noqa: E402

REPO = "example-org/fleet-deployment"
URL = f"https://github.com/{REPO}.git"
TOKEN = "fixture_secret_not_a_real_token"
HELPER = TEMPLATE_HELPER.removeprefix("deployment-repo/template/")


class LocalGitHub:
    """The GitHub REST endpoints Forge and Publication use, answered from a LocalForge: the repository, a branch
    head, pull requests by head (listed, created, read) and a head's check runs from the pull request's CI."""

    def __init__(self, forge):
        self.forge = forge

    def row(self, pull):
        return {"number": pull["number"], "state": "open" if pull["state"] == "open" else "closed",
                "merged": pull["state"] == "merged", "merge_commit_sha": pull["merge_commit_sha"],
                "head": {"ref": pull["head"], "sha": self.forge.ref(REPO, pull["head"]), "repo": {"full_name": REPO}},
                "base": {"ref": pull["base"], "repo": {"full_name": REPO}}}

    def open(self, request, *, timeout):
        url = urlsplit(request.full_url)
        assert (url.netloc, request.get_header("Authorization")) == ("api.github.com", f"Bearer {TOKEN}")
        path, query = url.path.removeprefix(f"/repos/{REPO}"), parse_qs(url.query)
        if path == "":
            value = {"default_branch": "main"}
        elif path.startswith("/git/ref/heads/"):
            branch = unquote(path.removeprefix("/git/ref/heads/"))
            sha = self.forge.ref(REPO, branch)
            if sha is None:
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            value = {"ref": f"refs/heads/{branch}", "object": {"type": "commit", "sha": sha}}
        elif path == "/pulls" and request.method == "POST":
            data = json.loads(request.data)
            value = self.row(self.forge.create(REPO, data["head"], data["base"], data["title"], data["body"]))
        elif path == "/pulls":
            head = query["head"][0].partition(":")[2]
            value = [self.row(pull) for pull in self.forge.pulls(REPO) if pull["head"] == head]
        elif match := re.fullmatch(r"/pulls/(\d+)", path):
            value = self.row(self.forge.find_number(REPO, int(match[1])))
        elif match := re.fullmatch(r"/commits/([0-9a-f]{40})/check-runs", path):
            runs = [check for pull in self.forge.pulls(REPO) for ci in pull["ci"] if ci["head"] == match[1]
                    for check in ci["checks"]]
            value = {"total_count": len(runs), "check_runs": [
                {"id": number, "head_sha": match[1], "name": check["name"], "status": "completed",
                 "conclusion": "success" if check["exit"] == 0 else "failure"} for number, check in enumerate(runs, 1)]}
        elif match := re.fullmatch(r"/commits/([0-9a-f]{40})/status", path):
            value = {"sha": match[1], "total_count": 0, "statuses": []}
        else:
            raise AssertionError(path)
        return BytesIO(json.dumps(value).encode())


def fix_kit(prepared, failures):
    """The scripted repair: list the synced helper in the kit's file list."""
    assert any(failure["name"] == "kit" for failure in failures), failures

    def change(tree):
        for path, text in KIT_FIX.items():
            (tree / path).write_text(text)

    return change, "fix(kit): list the synced helper"


class DeployStepTestCase(PlannerTestCase):
    def setUp(self):
        super().setUp()
        self.forge = LocalForge(self.root / "forge", {})
        self.checks_run = []
        self.repair = None

    def deployment_remote(self, fixed=True):
        """The fixture's deployment repository, with its kit file list already naming the synced helper (fixed) or
        not, so that its kit check fails; the plan's base records it at its default head."""
        remote = self.fx.fleet_deployment()
        if fixed:
            self.fx.commit_files(remote, KIT_FIX, "chore(kit): list the new helper")
        self.forge.repositories[REPO] = remote
        self.base["deployment"] = {"repository": REPO, "commit": git("rev-parse", "main", cwd=remote)}
        return remote

    def run_check(self, check, worktree):
        self.checks_run.append(check.name)
        return run_locally(check, worktree)

    @contextmanager
    def deployment(self):
        """The locked deployment store, holding the remote's default branch as fetched for this run."""
        store, private = self.root / "work" / "deployment.git", self.root / "work" / "private"
        if store.exists():
            git("fetch", "--quiet", str(self.forge.repositories[REPO]), "+refs/heads/main:refs/heads/main", cwd=store)
        else:
            git("clone", "--quiet", "--bare", str(self.forge.repositories[REPO]), str(store))
            store.chmod(0o700)
            private.mkdir(mode=0o700)
        yield DeploymentStore(run, self.run_check, store, {"subspace": self.fx.subspace_oss,
                                                           "stargate": self.fx.stargate_oss}, IDENTITY, private)

    @contextmanager
    def workdir(self):
        yield Path(tempfile.mkdtemp(dir=self.root))

    def transport(self, argv, env, **kwargs):
        """The Engineer's Git, with the push's GitHub URL mapped to LocalForge's bare repository as Git resolves it."""
        if "--porcelain" in argv:
            index = argv.index("push")
            argv = [*argv[:index], "-c", "protocol.file.allow=always", "-c",
                    f"url.{self.forge.repositories[REPO].as_uri()}.insteadOf={URL}", *argv[index:]]
            env = {key: value for key, value in env.items() if not key.startswith("GIT_CONFIG_")}
        return run(argv, env, **kwargs)

    def checkpoint(self, plan):
        stored = PlanStore(self.db).step(plan.id, STEP)
        return stored.external if stored else None

    def deploy_step(self):
        return DeployRepoStep(Forge(REPO, TOKEN, opener=LocalGitHub(self.forge).open), self.deployment, self.workdir,
                              self.transport, self.checkpoint, self.repair)

    def plan(self):
        return self.check(self.steps(deploy_repo=self.deploy_step()))

    def shown(self, commit, path):
        return git("show", f"{commit}:{path}", cwd=self.forge.repositories[REPO])

    def deploy(self, plan):
        return self.step(plan, STEP)


class PrivateDeploymentPinTests(DeployStepTestCase):
    def test_ac1b_one_pull_request_followed_to_its_squash_merge_selects_the_merged_pins(self):
        v110 = self.fx.clean_release()
        remote = self.deployment_remote()
        first = self.plan()
        self.assertEqual(first["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        self.assertTrue(pull["head"].startswith("engineer/pins-"))
        head = self.forge.ref(REPO, pull["head"])
        changed = git("diff", "--name-only", "main", head, cwd=remote).split()
        self.assertEqual(sorted(changed), sorted(["pins.json", HELPER]), "pins and the synced kit move together")
        self.assertEqual(self.deploy(first["plan"]).external["head"], head)
        self.assertEqual(self.forge.run_ci(REPO, pull["number"])["conclusion"], "success")
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.deploy(first["plan"]).result["checks"], "passed")
        merged = self.forge.merge(REPO, pull["number"], "squash")
        self.assertEqual(self.plan(), {"plan": first["plan"], "state": "ready"})
        selected = updates.show(self.db, first["plan"])["selected"]
        self.assertEqual(selected["deployment"], {"repository": REPO, "commit": merged})
        pins = json.loads(self.shown(merged, "pins.json"))
        self.assertEqual((pins["subspace"]["commit"], pins["subspace"]["release"]), (v110, tag("1.1.0")))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (self.fx.st2, "v0.2.0"))
        self.assertEqual(self.calls[-1], ("pair-test", selected))
        self.assertEqual(len(self.forge.pulls(REPO)), 1, "a rerun creates no new pull request")
        self.assertEqual(self.plan()["state"], None)
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

        # The merged deployment already holds the update: the same step selects it as it is and publishes nothing.
        plan = SimpleNamespace(id=first["plan"], target=self.resolve(self.base),
                               base={**self.base, "deployment": {"repository": REPO, "commit": merged}})
        outcome = replace(self.deploy_step(), checkpoint=lambda plan: None)(plan, selected)
        self.assertEqual((outcome.state, outcome.result["selected"]["deployment"]),
                         (StepState.DONE, {"repository": REPO, "commit": merged}))
        self.assertTrue(outcome.result["unchanged"])
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_a_planner_reset_follows_the_same_pull_request_without_preparing_again(self):
        self.fx.clean_release()
        self.deployment_remote()
        plan = self.plan()["plan"]
        prepared = len(self.checks_run)
        PlanStore(self.db).evaluate(plan, {STEP: "0" * 64})  # A reset: the step's result goes, its external stays.
        self.assertIsNone(self.deploy(plan).result)
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(len(self.checks_run), prepared, "the checkpoint is followed, not rebuilt")
        self.assertEqual(len(self.forge.pulls(REPO)), 1)
        merged = self.forge.merge(REPO, 1, "merge")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_without_the_deployment_commit_in_the_base_the_step_is_blocked(self):
        self.fx.clean_release()
        self.deployment_remote()
        del self.base["deployment"]["commit"]
        result = self.plan()
        self.assertEqual(result["state"], "blocked")
        self.assertIn("deployment repository and its commit", self.deploy(result["plan"]).result["action"])
        self.assertEqual(self.forge.pulls(REPO), [])

    def test_new_inputs_remember_the_pull_request_they_replace(self):
        stored = Checkpoint("a" * 64, "engineer/pins-old", "main", "b" * 40, 7).wire()
        self.assertEqual(Checkpoint.resume(stored, "a" * 64), Checkpoint("a" * 64, "engineer/pins-old", "main",
                                                                        "b" * 40, 7))
        fresh = Checkpoint.resume(stored, "c" * 64)
        self.assertEqual((fresh.inputs, fresh.pull, fresh.superseded),
                         ("c" * 64, None, ({"branch": "engineer/pins-old", "pull": 7},)))
        self.assertEqual(Checkpoint.resume({"unexpected": 1}, "c" * 64), Checkpoint("c" * 64))


class PreservedDefaultTests(DeployStepTestCase):
    def test_ac3a_a_changed_default_is_made_explicit_in_the_deployment_inputs_without_a_decision(self):
        self.fx.default_change_release()
        self.deployment_remote()
        result = self.plan()
        self.assertEqual(result["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        head = self.forge.ref(REPO, pull["head"])
        self.assertEqual(json.loads(self.shown(head, "fleet/fleet.json")),
                         {"irc": {"auth": "password"}, "stargate": {"exampleTimeout": 30}})
        self.assertIn("Made explicit: stargate.exampleTimeout.", pull["body"])
        self.assertEqual(self.counts()["plan_decisions"], 0)


class FailedCheckTests(DeployStepTestCase):
    def test_ac3c_a_failed_check_fails_the_step_and_publishes_nothing(self):
        self.fx.clean_release()
        self.deployment_remote(fixed=False)
        result = self.plan()
        self.assertEqual(result["state"], "failed")
        failed = self.deploy(result["plan"]).result["failed"]
        self.assertEqual([check["name"] for check in failed], ["kit"])
        self.assertIn("new-helper.sh", failed[0]["tail"])
        self.assertEqual(self.forge.pulls(REPO), [])

    def test_ac3c_a_failed_check_is_repaired_forward_and_published_with_both_commits(self):
        self.fx.clean_release()
        self.deployment_remote(fixed=False)
        self.repair = fix_kit
        result = self.plan()
        self.assertEqual(result["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        commits = self.forge.commits(REPO, pull["number"])
        self.assertEqual(len(commits), 2, "the repair is a second commit, never a rewrite")
        self.assertEqual(self.shown(commits[1], "scripts/kit-files.txt"), KIT_FIX["scripts/kit-files.txt"].rstrip())
        self.assertEqual(self.deploy(result["plan"]).external["repairs"], 1)
        self.assertEqual(self.forge.run_ci(REPO, pull["number"])["conclusion"], "success")
        merged = self.forge.merge(REPO, pull["number"], "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, result["plan"])["selected"]["deployment"]["commit"], merged)


if __name__ == "__main__":
    unittest.main()
