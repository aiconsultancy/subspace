#!/usr/bin/env python3
"""The planner's deploy-repo step over the update fixture's repositories: the real DeploymentStore and Publication,
a LocalForge behind a loopback GitHub API, and pushes that reach LocalForge's bare repository. Covers the design's
AC1b (the deployment pin's pull request, followed to its squash merge), AC3a (a preserved default made explicit in
the deployment's inputs) and AC3c (a failed check, failed or repaired forward). Local only."""

from contextlib import contextmanager
from dataclasses import dataclass
from email.message import Message
from io import BytesIO
import json
from pathlib import Path
import os
import re
import signal
import stat
import subprocess
import sys
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_deploy_repo import DeploymentStore  # noqa: E402
from engineer_deploy_repo_test import IDENTITY, run_locally  # noqa: E402
from engineer_forge import CredentialUnavailable, Forge, PublicationScopeError  # noqa: E402
from engineer_git import GroupUncertain, Result, Terminated, run  # noqa: E402
from engineer_inventory_fixture import url  # noqa: E402
from engineer_plan_model import StepState  # noqa: E402
from engineer_plans import PlanStore  # noqa: E402
from engineer_repository_lease import intent_path  # noqa: E402
from engineer_releases import GitHubReleases  # noqa: E402
from engineer_update_acceptance_test import PlannerTestCase  # noqa: E402
import engineer_update_deploy  # noqa: E402
from engineer_update_deploy import STEP, Checkpoint  # noqa: E402
from engineer_source_cache import SURVEY_STORE, UPDATE_STORE, SourceCache, Store  # noqa: E402
from engineer_update_fixture import KIT_FIX, TEMPLATE_HELPER, LocalForge, ResponseLost, git, tag  # noqa: E402
import engineer_update_runner as runner  # noqa: E402
import engineer_updates as updates  # noqa: E402

REPO = "example-org/fleet-deployment"
URL = f"https://github.com/{REPO}.git"
TOKEN = "fixture_secret_not_a_real_token"
HELPER = TEMPLATE_HELPER.removeprefix("deployment-repo/template/")
# The check group stand-in: a supplementary group of this user where there is one, to show the group really moves.
CHECK_GID = next((gid for gid in os.getgroups() if gid != os.getgid()), os.getgid())


class LocalGitHub:
    """The GitHub REST endpoints Forge and Publication use, answered from a LocalForge: the repository, a branch
    head, pull requests by head (listed, created, read) and a head's check runs from the pull request's CI."""

    def __init__(self, forge):
        self.forge = forge
        self.verdicts = {}  # head: a conclusion to report for its check runs in place of CI's
        self.omit_list = False
        self.lagging_head = None
        self.lagging_ref = None
        self.missing_ref = False
        self.pull_error = None
        self.post_error = None
        self.read_heads = []
        self.requests = []
        self.posts = 0
        self.numbered_reads = 0
        self.list_reads = 0
        self.lose_lookup = False  # the next pull request lookup times out
        self.default_branch = "main"
        self.calls = self.requests

    def row(self, pull):
        return {"number": pull["number"], "state": "open" if pull["state"] == "open" else "closed",
                "merged": pull["state"] == "merged", "merge_commit_sha": pull["merge_commit_sha"],
                "head": {"ref": pull["head"], "sha": self.lagging_head or self.forge.ref(REPO, pull["head"]) or pull["tested_head"],
                         "repo": {"full_name": REPO}},
                "base": {"ref": pull["base"], "repo": {"full_name": REPO}}}

    def open(self, request, *, timeout):
        url = urlsplit(request.full_url)
        assert (url.netloc, request.get_header("Authorization")) == ("api.github.com", f"Bearer {TOKEN}")
        path, query = url.path.removeprefix(f"/repos/{REPO}"), parse_qs(url.query)
        self.requests.append((request.method, path))
        if path == "":
            value = {"default_branch": self.default_branch} if self.default_branch is not None else {}
        elif path.startswith("/git/ref/heads/"):
            branch = unquote(path.removeprefix("/git/ref/heads/"))
            sha = None if self.missing_ref else self.lagging_ref or self.forge.ref(REPO, branch)
            if sha is None:
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            value = {"ref": f"refs/heads/{branch}", "object": {"type": "commit", "sha": sha}}
        elif path == "/pulls" and request.method == "POST":
            self.posts += 1
            if self.post_error is not None:
                code, headers, *body = self.post_error
                raise HTTPError(request.full_url, code, "fixture", headers, BytesIO(body[0] if body else b"{}"))
            data = json.loads(request.data)
            try:
                value = self.row(self.forge.create(REPO, data["head"], data["base"], data["title"], data["body"]))
            except ResponseLost:
                self.lose_lookup = True
                raise URLError("lost create response") from None
        elif path == "/pulls":
            self.list_reads += 1
            if self.lose_lookup:
                self.lose_lookup = False
                raise URLError("timed out")
            head = query["head"][0].partition(":")[2]
            value = [] if self.omit_list else [self.row(pull) for pull in self.forge.pulls(REPO) if pull["head"] == head]
        elif match := re.fullmatch(r"/pulls/(\d+)", path):
            self.numbered_reads += 1
            if self.pull_error is not None:
                code, headers, body = self.pull_error
                raise HTTPError(request.full_url, code, "fixture", headers, BytesIO(body))
            value = self.row(self.forge.find_number(REPO, int(match[1])))
            if self.read_heads:
                value["head"]["sha"] = self.read_heads.pop(0)
        elif match := re.fullmatch(r"/commits/([0-9a-f]{40})/check-runs", path):
            runs = [check for pull in self.forge.pulls(REPO) for ci in pull["ci"] if ci["head"] == match[1]
                    for check in ci["checks"]]
            value = {"total_count": len(runs), "check_runs": [
                {"id": number, "head_sha": match[1], "name": check["name"], "status": "completed",
                 "conclusion": self.verdicts.get(match[1], "success" if check["exitCode"] == 0 else "failure")}
                for number, check in enumerate(runs, 1)]}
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
        self.shared = set()
        self.projected = []
        self.push_count = 0
        self.push_error = None
        self.scratch = self.root / "scratch"
        self.scratch.mkdir(mode=0o700)
        self.repair = None
        self.github = LocalGitHub(self.forge)
        self.lose_push = False  # the next push lands, but Git reports a failure
        self.drop_push = False  # the next push never reaches the forge
        self.die_after_push = False  # the process dies as soon as the next push lands

    def deployment_remote(self, fixed=True, *, inputs=None):
        """The fixture's deployment repository, with its kit file list already naming the synced helper (fixed) or
        not, so that its kit check fails; the plan's base records it at its default head."""
        remote = self.fx.fleet_deployment(inputs=inputs)
        if fixed:
            self.fx.commit_files(remote, KIT_FIX, "chore(kit): list the new helper")
        self.forge.add(REPO, remote)
        self.base["deployment"] = {"repository": REPO, "commit": git("rev-parse", "main", cwd=remote)}
        return remote

    def run_check(self, check, worktree, *, private_copy=False, writable=None):
        """Run the check locally, after checking the scratch area it sees is shared with the check group only."""
        self.checks_run.append(check.name)
        workdir = next(path for path in (worktree, *worktree.parents) if path.parent == self.scratch)
        for folder, dirs, files in os.walk(workdir):
            for name in (Path(folder), *(Path(folder) / entry for entry in (*dirs, *files))):
                info = os.lstat(name)
                if stat.S_ISLNK(info.st_mode):
                    continue
                projected = writable is not None and name.is_relative_to(writable)
                self.assertFalse(info.st_mode & (0o007 if projected else 0o027), f"{name} is {oct(info.st_mode)}")
                if stat.S_ISDIR(info.st_mode):
                    self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)),
                                     (os.getuid(), CHECK_GID, 0o770 if projected else 0o750), name)
        if writable is not None:
            self.assertEqual(writable, workdir / "deployment", "a script writes only the deployment projection")
            self.projected.append(check.name)
        self.shared.add(workdir)
        mask = os.umask(0o077)  # The check unit's UMask: what a script writes is its own.
        try:
            return run_locally(check, worktree, private_copy=private_copy)
        finally:
            os.umask(mask)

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
        yield DeploymentStore(self.transport, self.run_check, store, {"subspace": self.fx.subspace_oss,
                                                           "stargate": self.fx.stargate_oss}, IDENTITY, private,
                              CHECK_GID, run)

    def transport(self, argv, env, **kwargs):
        """The Engineer's Git, with the push's GitHub URL mapped to LocalForge's bare repository as Git resolves it."""
        if "--porcelain" in argv:
            self.push_count += 1
            if self.push_error is not None:
                return self.push_error
            index = argv.index("push")
            argv = [*argv[:index], "-c", "protocol.file.allow=always", "-c",
                    f"url.{self.forge.repositories[REPO].as_uri()}.insteadOf={URL}", *argv[index:]]
            env = {key: value for key, value in env.items() if not key.startswith("GIT_CONFIG_")}
            if self.die_after_push:
                self.die_after_push = False
                run(argv, env, **kwargs)
                raise SystemExit("the Engineer stopped")
            if self.drop_push:
                self.drop_push = False
                return Result(128, "", "the connection closed")
            if self.lose_push:
                self.lose_push = False
                run(argv, env, **kwargs)
                return Result(128, "", "the connection closed")
        return run(argv, env, **kwargs)

    def deploy_step(self):
        forge = Forge(REPO, TOKEN, opener=self.github.open)
        return engineer_update_deploy.DeployRepoStep(forge, self.deployment, self.scratch, self.repair)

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
        self.assertTrue(self.shared, "the checks ran in a shared scratch area")
        self.assertEqual(list(self.scratch.iterdir()), [], "each scratch area is removed after its run")
        self.assertEqual(self.deploy(first["plan"]).result["checks"], "none", "no checks yet is not a pass")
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
        generation = engineer_update_deploy.publication_generation(plan, selected)
        outcome = self.deploy_step()(plan, selected, engineer_update_deploy.DeploymentContext(generation))
        self.assertEqual((outcome.state, outcome.selected["deployment"]),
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
        self.forge.run_ci(REPO, 1)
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
        restored = Checkpoint.resume(fresh.wire(), "a" * 64, REPO).revisit("engineer/pins-old")
        self.assertEqual((restored.repository, restored.pull, restored.head, restored.superseded),
                         (REPO, 7, "b" * 40, ()))
        self.assertEqual(Checkpoint.resume({"unexpected": 1}, "c" * 64), Checkpoint("c" * 64))


def add_notes(prepared, failures):
    """A scripted repair after a failed forge check: a further commit the local checks pass."""
    def change(tree):
        (tree / "NOTES.md").write_text("Checked again after the forge's check failed.\n")

    return change, "fix: answer the forge check"


class ForgeCheckTests(DeployStepTestCase):
    def published(self):
        """A plan waiting on its pull request, whose head the forge's checks fail; (plan, pull number, head)."""
        self.fx.clean_release()
        self.deployment_remote()
        self.repair = add_notes
        plan = self.plan()["plan"]
        pull, = self.forge.pulls(REPO)
        head = self.forge.ref(REPO, pull["head"])
        self.forge.run_ci(REPO, pull["number"])
        self.github.verdicts[head] = "failure"
        return plan, pull["number"], head

    def test_an_empty_pull_list_does_not_make_a_known_pull_post_again(self):
        plan, number, first = self.published()
        self.github.omit_list = True
        listings = self.github.list_reads
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first)
        self.assertEqual({key: self.deploy(plan).external[key] for key in ("head", "pending", "repairs", "pull")},
                         {"head": repaired, "pending": None, "repairs": 1, "pull": number})
        self.assertEqual(self.plan()["state"], "waiting", "the repaired pull request is followed, not refused")
        self.assertEqual((self.github.list_reads, self.github.posts), (listings, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")
        self.assertEqual(self.deploy(plan).external["repairs"], 1)
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_repeated_stale_pull_reads_wait_without_spending_failures_or_republishing(self):
        plan, number, first = self.published()
        self.github.lagging_head = first
        self.github.lagging_ref = first
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first)
        pushes = self.push_count
        checks = list(self.checks_run)
        for _ in range(2):
            self.clock.now += 60
            reads = self.github.numbered_reads
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.github.numbered_reads, reads + 1)
            row = self.deploy(plan)
            self.assertEqual((row.external["head"], row.external["pending"]["intended"], row.failures), (first, repaired, 0))
            self.assertTrue(row.external["pending"]["delivered"])
        self.github.lagging_head = None
        self.github.lagging_ref = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        row = self.deploy(plan)
        self.assertEqual((row.external["head"], row.external["pending"], row.external["repairs"]), (repaired, None, 1))
        self.assertEqual(self.push_count, pushes)
        self.assertEqual(self.checks_run, checks)
        self.assertEqual(len(self.forge.pulls(REPO)), 1)
        self.assertEqual(self.github.posts, 1)

    def test_published_branches_are_logged_and_never_rewritten(self):
        _plan, number, first = self.published()
        self.assertEqual(self.plan()["state"], "waiting")
        branch = self.forge.find_number(REPO, number)["head"]
        repaired = self.forge.ref(REPO, branch)
        self.assertNotEqual(repaired, first)
        self.assertEqual(self.forge.pushed_heads(REPO, branch), [repaired, first])
        with self.forge.worktree(REPO, branch) as checkout:
            for refspec in (f"+{first}:refs/heads/{branch}", f":refs/heads/{branch}"):
                with self.subTest(refspec=refspec), self.assertRaises(subprocess.CalledProcessError):
                    git("push", "origin", refspec, cwd=checkout)
        self.assertEqual(self.forge.pushed_heads(REPO, branch), [repaired, first])
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.forge.pushed_heads(REPO, "main"), [merged])

    def test_a_lost_lookup_after_a_repair_push_keeps_the_repaired_head(self):
        plan, number, first = self.published()
        before, request = self.push_count, self.github.open

        def drop_numbered_after_write(req, *, timeout):
            if self.push_count > before and urlsplit(req.full_url).path.endswith(f"/pulls/{number}"):
                raise URLError("lost numbered read after repair")
            return request(req, timeout=timeout)

        with patch.object(self.github, "open", side_effect=drop_numbered_after_write):
            self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        checkpoint = self.deploy(plan)
        self.assertEqual((checkpoint.external["head"], checkpoint.external["pending"]["intended"],
                          checkpoint.external["repairs"], checkpoint.external["pull"], checkpoint.failures),
                         (first, repaired, 1, number, 0))
        self.clock.now = checkpoint.due
        self.assertEqual(self.plan()["state"], "waiting")
        recovered = self.deploy(plan).external
        self.assertEqual((recovered["head"], recovered["pending"], self.push_count), (repaired, None, before + 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_a_lost_push_acknowledgement_is_reconciled_without_a_second_repair(self):
        plan, number, first = self.published()
        self.lose_push = True
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first, "the push landed")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"]["intended"], checkpoint["repairs"]), (first, repaired, 1))
        self.github.lagging_head = first
        self.github.lagging_ref = first
        pushes, checked = self.push_count, list(self.checks_run)
        for _ in range(engineer_update_deploy.REDELIVERY_POLLS):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertFalse(self.deploy(plan).external["pending"]["delivered"], "both reads were stale after the lost reply")
            self.assertEqual((self.push_count, self.deploy(plan).failures), (pushes, 0))
        self.github.lagging_ref = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertTrue(self.deploy(plan).external["pending"]["delivered"], "a single positive branch read is durable delivery evidence")
        self.github.lagging_ref = first
        for _ in range(2):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.checks_run, self.deploy(plan).failures), (pushes, checked, 0))
        self.github.lagging_head = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"], checkpoint["repairs"]), (repaired, None, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_a_push_that_never_landed_is_pushed_again_without_a_second_repair(self):
        plan, number, first = self.published()
        self.drop_push = True
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), first)
        intended = self.deploy(plan).external["pending"]["intended"]
        checked = list(self.checks_run)
        for _ in range(engineer_update_deploy.REDELIVERY_POLLS + 1):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), intended)
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "the recorded repair is pushed, not made again")
        self.assertEqual(self.deploy(plan).external["repairs"], 1)
        self.assertEqual(self.checks_run, checked, "redelivery uses the prepared ref without re-running checks")

    def test_a_run_that_dies_after_its_repair_push_is_reconciled_from_the_journal(self):
        plan, number, first = self.published()
        self.die_after_push = True
        with self.assertRaises(SystemExit):
            self.plan()
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first, "the push landed before the run died")
        stored = self.deploy(plan)
        self.assertEqual((stored.state, stored.external["pending"]["intended"], stored.external["repairs"]),
                         (StepState.RUNNING, repaired, 1), "the intent was saved before the push")
        self.assertEqual(self.plan()["state"], "waiting")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"], checkpoint["repairs"]), (repaired, None, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")

    def test_the_final_repair_is_delivered_again_without_another_round(self):
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            plan, number, first = self.published()
            self.drop_push = True
            self.assertEqual(self.plan()["state"], "waiting")
            intended = self.deploy(plan).external["pending"]["intended"]
            for _ in range(engineer_update_deploy.REDELIVERY_POLLS + 1):
                self.clock.now += 60
                self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), intended)
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_completed_final_local_repair_survives_death_before_push_intent(self):
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            plan, number, first = self.published()
            original = engineer_update_deploy.Run.record

            def interrupt(run, checkpoint):
                if checkpoint.pending is not None and checkpoint.pending.intended != checkpoint.head:
                    raise SystemExit("before recording intent")
                return original(run, checkpoint)

            for verdict in ("failure", "cancelled"):
                self.github.verdicts[first] = verdict
                with patch.object(engineer_update_deploy.Run, "record", interrupt), self.assertRaises(SystemExit):
                    self.plan()
                checkpoint = self.deploy(plan).external
                self.assertEqual((checkpoint["repairs"], checkpoint["repairing"], checkpoint["pending"]), (1, first, None))
                self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), first)
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_a_cancelled_check_is_waited_on_and_never_repaired(self):
        plan, number, head = self.published()
        self.github.verdicts[head] = "cancelled"
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.deploy(plan).result["checks"], "cancelled")
        self.assertEqual(len(self.forge.commits(REPO, number)), 1)
        self.assertEqual(self.deploy(plan).external["repairs"], 0)

    def test_declined_repair_clears_the_reservation(self):
        plan, number, head = self.published()
        self.repair = lambda *_: None
        self.assertEqual(self.plan()["state"], "failed")
        external = self.deploy(plan).external
        self.assertIsNone(external["repairing"])
        self.assertEqual(external["repairs"], 0)
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), head)

    def test_final_local_repair_failure_does_not_override_a_later_green_remote(self):
        plan, number, first = self.published()

        def ruin_check(_prepared, _failures):
            def change(tree):
                (tree / "scripts/kit-files.txt").write_text("")
            return change, "fix: fixture repair fails its local check"

        self.repair = ruin_check
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            self.assertEqual(self.plan()["state"], "failed")
            self.assertIsNone(self.deploy(plan).external["repairing"])
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.github.verdicts[first] = "success"
            self.clock.now = self.deploy(plan).due
            checked = list(self.checks_run)
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.checks_run, checked)

    def test_delivered_numbered_pull_blocks_after_bounded_lag_polls(self):
        plan, number, first = self.published()
        self.github.lagging_head = first
        for _ in range(engineer_update_deploy.DELIVERY_POLLS):
            result = self.plan()
            self.clock.now += 60
        self.assertEqual(result["state"], "blocked")
        row = self.deploy(plan)
        self.assertIn(f"#{number}", row.result["action"])
        self.assertEqual(row.failures, 0)
        self.assertTrue(row.external["pending"]["delivered"])

    def test_forge_retry_delay_is_persisted_without_a_failure(self):
        plan, _, _ = self.published()
        headers = Message()
        headers["Retry-After"] = "75"
        self.github.pull_error = (403, headers, b'{}')
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.deploy(plan).due, self.deploy(plan).failures), (self.clock.now + 75, 0))

    def test_closed_pull_is_recheckable_after_seven_hours(self):
        plan, number, _ = self.published()
        self.forge.update(REPO, number, state="closed")
        for elapsed in (0, 3600, 6 * 3600, 3600):
            self.clock.now += elapsed
            self.assertEqual(self.plan()["state"], "blocked")
            self.assertEqual(self.deploy(plan).failures, 0)
        self.forge.update(REPO, number, state="open")
        self.clock.now += 3600
        self.assertEqual(self.plan()["state"], "waiting")

    def test_recovery_preparation_failure_settles_reservation_except_when_transient(self):
        plan, number, first = self.published()
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            self.repair = lambda *_: (_ for _ in ()).throw(SystemExit("crash after reservation"))
            with self.assertRaises(SystemExit):
                self.plan()
            from engineer_deploy_repo import DeployRepoError
            from engineer_forge import NoAnswer

            with patch.object(DeploymentStore, "prepare", side_effect=NoAnswer("fixture outage")):
                self.assertEqual(self.plan()["state"], "waiting")
            row = self.deploy(plan)
            self.assertEqual((row.external["repairing"], row.failures), (first, 0))
            self.clock.now = row.due
            with patch.object(DeploymentStore, "prepare", side_effect=DeployRepoError("fixture script missing")):
                self.assertEqual(self.plan()["state"], "failed")
            row = self.deploy(plan)
            self.assertIsNone(row.external["repairing"])
            self.github.verdicts[first] = "success"
            self.clock.now = row.due
            with patch.object(DeploymentStore, "prepare", side_effect=self.fail):
                self.assertEqual(self.plan()["state"], "waiting")

    def test_first_push_ref_404_does_not_repeat_preparation_or_charge_a_failure(self):
        self.fx.clean_release()
        self.deployment_remote()
        self.github.missing_ref = True
        plan = self.plan()["plan"]
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures), (StepState.WAITING, 0))
        self.assertTrue(row.external["pending"]["delivered"])
        self.assertIn("missing", row.result["error"])
        intended = row.external["pending"]["intended"]
        text = git("show", "-s", "--format=%s%x00%b", intended, cwd=self.root / "work" / "deployment.git")
        title, _, body = text.partition("\0")
        checked = list(self.checks_run)
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 0, checked))
        self.github.missing_ref = False
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 1, checked))
        pull, = self.forge.pulls(REPO)
        self.assertEqual((pull["title"], pull["body"]), (title, body.rstrip("\n") + "\n"))


class MergeVerificationTests(DeployStepTestCase):
    def test_a_squash_onto_a_moved_default_branch_is_selected(self):
        self.fx.clean_release()
        remote = self.deployment_remote()
        plan = self.plan()["plan"]
        self.fx.commit_files(remote, {"README.md": "Example fleet deployment.\n"}, "docs: describe the deployment")
        self.forge.run_ci(REPO, 1)
        merged = self.forge.merge(REPO, 1, "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_a_merged_commit_that_lands_something_else_is_not_selected(self):
        self.fx.clean_release()
        remote = self.deployment_remote()
        plan = self.plan()["plan"]
        self.forge.run_ci(REPO, 1)
        self.forge.merge(REPO, 1, "squash")
        self.fx.commit_files(remote, {"README.md": "Example fleet deployment.\n"}, "docs: describe the deployment")
        other = git("rev-parse", "main", cwd=remote)  # The same pins and inputs, but more than was tested.
        self.forge.update(REPO, 1, merge_commit_sha=other)  # GitHub names a commit it did not test
        self.assertEqual(self.plan()["state"], "blocked")
        self.assertIn("not the tested update", self.deploy(plan).result["action"])
        self.assertNotIn("publicationObsolete", self.deploy(plan).result)
        self.assertIsNone(updates.show(self.db, plan)["selected"])

    def test_a_pull_request_merged_without_passing_checks_is_not_selected(self):
        self.fx.clean_release()
        self.deployment_remote()
        plan = self.plan()["plan"]
        self.forge.merge(REPO, 1, "squash")  # No CI ran on the tested head.
        self.assertEqual(self.plan()["state"], "blocked")
        self.assertEqual(self.deploy(plan).result["checks"], "none")
        self.assertIsNone(updates.show(self.db, plan)["selected"])
        self.forge.run_ci(REPO, 1)
        self.github.verdicts[self.forge.ref(REPO, self.forge.find_number(REPO, 1)["head"])] = "failure"
        self.clock.now += 3600
        self.assertEqual(self.plan()["state"], "blocked")
        self.assertEqual([check["name"] for check in self.deploy(plan).result["failed"]], ["kit"])
        self.assertIsNone(updates.show(self.db, plan)["selected"])

    def test_a_malformed_or_unknown_merged_commit_is_not_selected(self):
        self.fx.clean_release()
        self.deployment_remote()
        plan = self.plan()["plan"]
        self.forge.run_ci(REPO, 1)
        self.forge.update(REPO, 1, state="merged", merge_commit_sha="not-a-commit")
        self.assertEqual(self.plan()["state"], "waiting", "malformed forge evidence stays unverified")
        self.assertNotIn("publicationObsolete", self.deploy(plan).result)
        self.forge.update(REPO, 1, merge_commit_sha="e" * 40)
        self.clock.now = self.deploy(plan).due
        self.assertEqual(self.plan()["state"], "blocked")
        self.assertIn("no longer on the default branch", self.deploy(plan).result["action"])
        self.assertTrue(self.deploy(plan).result["publicationObsolete"])
        self.assertIsNone(updates.show(self.db, plan)["selected"])

    def test_a_merge_that_changes_the_tested_settings_is_not_selected(self):
        self.fx.clean_release()
        remote = self.deployment_remote()
        plan = self.plan()["plan"]
        self.fx.commit_files(remote, {"fleet/fleet.json": '{"irc": {"auth": "certificate"}}\n'}, "chore: sign in")
        self.forge.run_ci(REPO, 1)
        self.forge.merge(REPO, 1, "squash")  # A clean merge, but not of the inputs that were tested.
        self.assertEqual(self.plan()["state"], "blocked")
        self.assertIsNone(updates.show(self.db, plan)["selected"])


class ProductionDeployFixture(DeployStepTestCase):
    """The deploy-repo step as Production composes it: the source cache's work stores, the check runner, the update
    scratch shared with the check group, and the forge the publication credentials give for the proved remote."""

    def production(self, forge=None, *, check_group=CHECK_GID, cache="production-cache", publication=None):
        cache_root = self.root / cache
        cache_root.mkdir(mode=0o700, exist_ok=True)
        cache = SourceCache(cache_root, self.transport, schemes=("file",), temporary=True)
        return runner.Production(cache, None, None, SimpleNamespace(path=self.scratch), self.state, "fleet",
                                 catalogue=GitHubReleases(),
                                 forge_resolver=forge, check_runner=self.run_check, check_group=check_group,
                                 deployment_repair=self.repair, publication=publication)

    def deployment_forge(self, repository):
        self.assertEqual(repository, self.base["deployment"]["repository"])
        return Forge(REPO, TOKEN, opener=self.github.open)

    def remote(self):
        remote = self.deployment_remote()
        self.base["deployment"]["repository"] = url(remote)  # The proved remote, as the inventory records it.
        return remote

    def plan_with(self, production):
        return self.check(self.steps(deploy_repo=production.steps().deploy_repo))



class ProductionDeployTests(ProductionDeployFixture):
    def test_mirror_outage_does_not_spend_the_reserved_final_local_repair(self):
        self.fx.clean_release()
        self.remote()
        self.repair = add_notes
        production = self.production(self.deployment_forge)
        plan = self.plan_with(production)["plan"]
        pull, = self.forge.pulls(REPO)
        first = self.forge.ref(REPO, pull["head"])
        self.forge.run_ci(REPO, pull["number"])
        self.github.verdicts[first] = "failure"
        record = engineer_update_deploy.Run.record

        def interrupt(run, checkpoint):
            if checkpoint.pending is not None and checkpoint.pending.intended != checkpoint.head:
                raise SystemExit("after local repair, before push intent")
            record(run, checkpoint)

        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            with patch.object(engineer_update_deploy.Run, "record", interrupt), self.assertRaises(SystemExit):
                self.plan_with(production)
            with patch.object(production.cache, "fetch", return_value=Result(128, "", "fixture mirror offline")):
                self.assertEqual(self.plan_with(production)["state"], "waiting")
            row = self.deploy(plan)
            self.assertIn("could not mirror", row.result["error"])
            self.assertEqual((row.external["repairing"], row.external["repairs"], row.failures), (first, 1, 0))
            self.clock.now = row.due
            production.deployment_repair = self.fail
            self.assertEqual(self.plan_with(production)["state"], "waiting")
        self.assertEqual(len(self.forge.commits(REPO, pull["number"])), 2)
        self.assertIsNone(self.deploy(plan).external["repairing"])

    def credential_production(self, credentials):
        production = self.production(publication=credentials)
        production.forges = dict.fromkeys(credentials.repositories)
        # Keep the real deployment composition; give the local Git fixture its bound GitHub identity.
        original = production.forge_for

        def fixture_identity(repository):
            self.assertEqual(repository, self.base["deployment"]["repository"])
            return original(f"https://github.com/{REPO}")

        production.forge_for = fixture_identity
        return production

    def test_scoped_app_outage_is_only_observed_after_local_deployment_checks(self):
        from engineer_update_credentials import PublicationCredentials
        from github_app import GitHubAppUnavailable

        self.fx.clean_release()
        self.remote()
        minted = []

        def mint(_, permissions, repositories, **proof):
            self.assertTrue(self.checks_run, "the deployment was checked before contacting the App")
            minted.append((repositories, proof["repository_owner"]))
            raise GitHubAppUnavailable("fixture service unavailable")

        credentials = PublicationCredentials("app", [REPO], "/fixture", mint=mint, inspect=lambda *_: None)
        production = self.credential_production(credentials)
        result = self.plan_with(production)
        self.assertEqual(result["state"], "waiting")
        self.assertEqual(minted, [([REPO.split("/")[1]], REPO.split("/")[0])])
        self.assertEqual(self.forge.pulls(REPO), [])
        self.assertIsNone(self.deploy(result["plan"]).external["pending"])

    def test_permanent_app_mint_refusal_blocks_with_a_credential_action(self):
        from engineer_update_credentials import PublicationCredentials
        from github_app import GitHubAppError

        self.fx.clean_release()
        self.remote()

        def mint(*args, **proof):
            self.assertTrue(self.checks_run)
            raise GitHubAppError("GitHub App installation owner does not match the publication scope.")

        credentials = PublicationCredentials("app", [REPO], "/fixture", mint=mint, inspect=lambda *_: None)
        result = self.plan_with(self.credential_production(credentials))
        self.assertEqual(result["state"], "blocked")
        self.assertIn("installation owner does not match", self.deploy(result["plan"]).result["action"])
        self.assertEqual(self.forge.pulls(REPO), [])

    def test_missing_deployment_default_branch_blocks_before_pushing(self):
        self.fx.clean_release()
        self.remote()
        self.github.default_branch = None
        result = self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(result["state"], "blocked")
        self.assertIn("verify the deployment repository's default branch", self.deploy(result["plan"]).result["action"])
        self.assertFalse(self.forge.pulls(REPO))
        branches = git("for-each-ref", "--format=%(refname)", "refs/heads/engineer/", cwd=self.forge.repositories[REPO])
        self.assertFalse(branches)

    def test_update_waits_without_unlinking_another_updaters_live_git_lock(self):
        self.fx.clean_release()
        remote = self.remote()
        production = self.production(self.deployment_forge)
        destination = self.state / "deployment.git"
        with production.cache.persistent_work_store(url(remote), destination):
            lock = destination / "HEAD.lock"
            lock.write_text("live update\n")
            result = self.plan_with(self.production(self.deployment_forge))
            self.assertEqual(result["state"], "waiting")
            self.assertIn("persistent Git store is busy", self.deploy(result["plan"]).result["error"])
            self.assertEqual(lock.read_text(), "live update\n")
            self.assertEqual(self.github.calls, [])
            self.assertEqual(self.forge.pulls(REPO), [])

    def seed_legacy_store(self, remote):
        base = self.base["deployment"]["commit"]
        destination = self.state / UPDATE_STORE
        git("init", "--quiet", "--bare", str(destination))
        destination.chmod(0o700)
        git("fetch", "--quiet", "--depth=1", url(remote), base, cwd=destination)
        git("update-ref", "--no-deref", "HEAD", base, cwd=destination)
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=destination), "true")
        return destination

    def test_update_recovers_a_legacy_store_with_an_abandoned_shallow_lock(self):
        remote = self.remote()
        destination = self.seed_legacy_store(remote)
        abandoned = destination / "shallow.lock"
        abandoned.write_text("interrupted fixture fetch\n")
        production = self.production(self.deployment_forge)
        with production.deployment_store(url(remote), self.base["deployment"]["commit"], self.base) as store:
            self.assertEqual(store.store, destination)
            self.assertEqual(store.objects()("rev-parse", "--is-shallow-repository").stdout.strip(), "false")
        self.assertFalse(abandoned.exists())

    def test_lost_create_then_merge_and_branch_deletion_does_not_push_again(self):
        self.fx.clean_release()
        remote = self.remote()
        self.forge.lose_next_create = True
        with patch.object(self, "transport", wraps=self.transport) as git_transport:
            result = self.plan_with(self.production(self.deployment_forge))
            self.assertEqual(result["state"], "waiting")
            self.assertIsNone(self.deploy(result["plan"]).external["pull"])
            [pull] = self.forge.pulls(REPO)
            self.forge.run_ci(REPO, pull["number"])
            merged = self.forge.merge(REPO, pull["number"], "squash")
            git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=remote)
            restart = self.production(self.deployment_forge, cache="after-lost-create")
            self.clock.now += 61
            self.assertEqual(self.plan_with(restart)["state"], "ready")
            self.assertEqual(self.deploy(result["plan"]).external["pull"], pull["number"])
            self.assertIsNone(self.forge.ref(REPO, pull["head"]))
            self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)
            self.assertEqual(sum("--porcelain" in call.args[0] for call in git_transport.call_args_list), 1)
            self.assertEqual(updates.show(self.db, result["plan"])["selected"]["deployment"]["commit"], merged)

    def test_uncertain_deployment_writer_quarantines_destination_not_component_cache(self):
        self.fx.clean_release()
        self.remote()
        invoke = self.transport

        def stuck(argv, *args, **kwargs):
            if f"--git-dir={self.state / 'deployment.git'}" in argv and "read-tree" in argv:
                raise GroupUncertain(123456)
            return invoke(argv, *args, **kwargs)

        with patch.object(self, "transport", side_effect=stuck):
            production = self.production(self.deployment_forge)
            result = self.plan_with(production)
        self.assertEqual(result["state"], "waiting")
        self.assertIn("Git store is quarantined", self.deploy(result["plan"]).result["error"])
        self.assertEqual((self.state / "deployment.git.lock").read_text(), "123456 \n")
        self.assertTrue(all(not path.read_bytes() for path in production.cache.root.glob("*.git.lock")))

    def test_throttled_deployment_create_retries_without_pushing_again(self):
        self.fx.clean_release()
        self.remote()
        request = self.github.open
        refused = []

        def throttle(req, *, timeout):
            if req.method == "POST":
                refused.append(req.full_url)
                raise HTTPError(req.full_url, 403, "fixture", {}, BytesIO(b'{"message":"secondary rate limit"}'))
            return request(req, timeout=timeout)

        with patch.object(self, "transport", wraps=self.transport) as transport:
            with patch.object(self.github, "open", side_effect=throttle):
                first = self.plan_with(self.production(self.deployment_forge))
            self.assertEqual(first["state"], "waiting")
            self.assertEqual(len(refused), 1)
            checkpoint = self.deploy(first["plan"]).external
            self.assertIsNone(checkpoint["pull"])
            self.assertIsNotNone(checkpoint["pending"]["intended"])
            self.assertEqual(self.forge.pulls(REPO), [])
            self.clock.now += 61
            self.assertEqual(self.plan_with(self.production(self.deployment_forge))["state"], "waiting")
            [pull] = self.forge.pulls(REPO)
            self.assertEqual(self.deploy(first["plan"]).external["pull"], pull["number"])
            self.assertEqual(sum("--porcelain" in call.args[0] for call in transport.call_args_list), 1)

    def test_component_uncertainty_waits_without_stamping_deployment(self):
        self.fx.clean_release()
        self.remote()
        invoke = self.transport

        def stuck(argv, *args, **kwargs):
            if Path(argv[2].removeprefix("--git-dir=")).name.startswith("integration-") and "cat-file" in argv:
                raise GroupUncertain(123456)
            return invoke(argv, *args, **kwargs)

        with patch.object(self, "transport", side_effect=stuck):
            result = self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(result["state"], "waiting")
        self.assertIn("component or scratch Git group", self.deploy(result["plan"]).result["error"])
        self.assertEqual((self.state / "deployment.git.lock").read_bytes(), b"")
        self.assertFalse(intent_path(self.state / "deployment.git").exists())

    def test_uncertain_component_mirror_fetch_waits_without_stamping_deployment(self):
        self.fx.clean_release()
        remote = self.remote()
        invoke = self.transport
        failed = []

        def stuck(argv, *args, **kwargs):
            if "fetch" in argv and any(arg.startswith("file://") and arg != url(remote) for arg in argv):
                path = Path(next(arg.removeprefix("--git-dir=") for arg in argv if arg.startswith("--git-dir=")))
                failed.append(path)
                raise GroupUncertain(123456)
            return invoke(argv, *args, **kwargs)

        with patch.object(self, "transport", side_effect=stuck):
            result = self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(result["state"], "waiting")
        self.assertIn("fresh cache", self.deploy(result["plan"]).result["error"])
        [mirror] = failed
        self.assertEqual(Path(f"{mirror}.lock").read_text(), "123456 \n")
        self.assertFalse(intent_path(mirror).exists())
        self.assertEqual((self.state / "deployment.git.lock").read_bytes(), b"")
        self.assertFalse(intent_path(self.state / "deployment.git").exists())

    def test_pending_signal_in_plain_component_git_stops_without_a_deployment_stamp(self):
        self.fx.clean_release()
        self.remote()
        invoke = self.transport

        def stuck(argv, *args, **kwargs):
            if Path(argv[2].removeprefix("--git-dir=")).name.startswith("integration-") and "cat-file" in argv:
                error = GroupUncertain(123456)
                error.pending_signal = signal.SIGTERM
                raise error
            return invoke(argv, *args, **kwargs)

        with patch.object(self, "transport", side_effect=stuck), self.assertRaises(Terminated) as stop:
            self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(stop.exception.code, 143)
        self.assertEqual((self.state / "deployment.git.lock").read_bytes(), b"")
        self.assertFalse(intent_path(self.state / "deployment.git").exists())

    def test_deployment_intent_requires_operator_action(self):
        self.fx.clean_release()
        self.remote()
        marker = intent_path(self.state / "deployment.git")
        marker.write_bytes(b"not a complete owner")
        result = self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(result["state"], "blocked")
        self.assertIn(str(marker), self.deploy(result["plan"]).result["action"])
        self.assertEqual(self.github.calls, [])

    def test_ac1b_through_production_publishes_once_and_selects_the_merged_deployment_commit(self):
        v110 = self.fx.clean_release()
        remote = self.remote()
        production = self.production(self.deployment_forge)
        first = self.plan_with(production)
        self.assertEqual(first["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        head = self.forge.ref(REPO, pull["head"])
        self.assertEqual(sorted(git("diff", "--name-only", "main", head, cwd=remote).split()),
                         sorted(["pins.json", HELPER]))
        self.assertTrue(self.projected, "the scripts ran on their writable projection")
        self.assertEqual(self.deploy(first["plan"]).external["head"], head)
        self.forge.run_ci(REPO, pull["number"])
        self.assertEqual(self.plan_with(production)["state"], "waiting")
        merged = self.forge.merge(REPO, pull["number"], "squash")
        self.assertEqual(self.plan_with(production), {"plan": first["plan"], "state": "ready"})
        selected = updates.show(self.db, first["plan"])["selected"]
        self.assertEqual(selected["deployment"], {"repository": url(remote), "commit": merged})
        self.assertEqual(self.deploy(first["plan"]).result["selected"], {"deployment": selected["deployment"]},
                         "the result names the same selection")
        pins = json.loads(self.shown(merged, "pins.json"))
        self.assertEqual((pins["subspace"]["commit"], pins["stargate"]["commit"]), (v110, self.fx.st2))
        self.assertEqual(len(self.forge.pulls(REPO)), 1)
        self.assertEqual(list(self.scratch.iterdir()), [], "no scratch area outlives its run")

    def checked_settings_update(self):
        candidate, remote = self.fx.clean_release(), self.remote()
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=candidate, release=tag("1.1.0"))
        pins["stargate"].update(commit=self.fx.st2, release="v0.2.0")
        self.base["deployment"]["commit"] = self.fx.commit_files(
            remote, {"pins.json": json.dumps(pins, indent=2) + "\n"}, "Fixture: pins already prepared")
        destination = self.seed_legacy_store(remote)
        production = self.production(self.deployment_forge)
        steps = self.steps(effective=lambda *_: updates.done(selected={"settings": {"stargate.exampleTimeout": 30}}),
                           deploy_repo=production.steps().deploy_repo)
        first = self.check(steps)
        self.assertEqual(first["state"], "waiting", self.deploy(first["plan"]).result)
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=destination), "false")
        [pull] = self.forge.pulls(REPO)
        self.assertEqual(self.forge.run_ci(REPO, pull["number"])["conclusion"], "success")
        return remote, steps, first["plan"], pull

    def survey_merged_deployment(self, remote, merged):
        sources = self.state / "survey-sources"
        sources.mkdir(mode=0o700)
        survey = SourceCache(sources, run, schemes=("file",))
        survey.refresh_deployment(url(remote))
        snapshot = survey.store_path(url(remote), Store.DEPLOYMENT)
        self.assertEqual(snapshot, self.state / SURVEY_STORE)
        self.assertEqual(git("rev-parse", "HEAD", cwd=snapshot), merged)
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=snapshot), "true")
        self.assertEqual(git("rev-list", "--parents", "-n", "1", merged, cwd=snapshot), merged)
        destination = self.state / UPDATE_STORE
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=destination), "false")
        return destination

    def test_selects_an_ordinary_settings_merge_after_a_shallow_survey(self):
        remote, steps, plan, pull = self.checked_settings_update()
        merged = self.forge.merge(REPO, pull["number"], "merge")
        base = self.base["deployment"]["commit"]
        self.assertEqual(git("diff", "--name-only", base, merged, cwd=remote), "fleet/fleet.json")
        destination = self.survey_merged_deployment(remote, merged)

        self.assertEqual(self.check(steps), {"plan": plan, "state": "ready"}, self.deploy(plan).result)
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=destination), "false")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"],
                         {"repository": url(remote), "commit": merged})

    def test_refuses_a_tampered_merge_using_the_full_update_store(self):
        remote, steps, plan, pull = self.checked_settings_update()
        with self.forge.worktree(REPO, pull["base"]) as work:
            git("fetch", "--quiet", "origin", pull["head"], cwd=work)
            git("merge", "--quiet", "--no-ff", "--no-commit", "FETCH_HEAD", cwd=work)
            (Path(work) / "NOT-TESTED.txt").write_text("Fixture: not in the tested update\n")
            git("add", "NOT-TESTED.txt", cwd=work)
            git("commit", "--quiet", "-m", "Fixture: changed merge tree", cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            merged = git("rev-parse", "HEAD", cwd=work)
        self.forge.update(REPO, pull["number"], state="merged", merge_commit_sha=merged)
        tested = self.deploy(plan).external["head"]
        self.assertEqual(git("diff", "--name-only", tested, merged, cwd=remote), "NOT-TESTED.txt")
        destination = self.survey_merged_deployment(remote, merged)

        self.assertEqual(self.check(steps), {"plan": plan, "state": "blocked"})
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=destination), "false",
                         "the refusal must come from the merge proof, not a shallow boundary")
        self.assertEqual(git("rev-list", "--parents", "-n", "1", merged, cwd=destination).split()[-1], tested)
        self.assertIn("not the tested update landed on its base", self.deploy(plan).result["action"])
        self.assertNotIn("publicationObsolete", self.deploy(plan).result)
        self.assertIsNone(updates.show(self.db, plan)["selected"])

    def test_a_restart_after_publication_continues_the_same_branch_and_pull_request(self):
        self.fx.clean_release()
        self.deployment_remote(fixed=False)  # The kit check fails until the model's repair, new each time.
        self.base["deployment"]["repository"] = url(self.forge.repositories[REPO])
        repairs = []

        def model_repair(prepared, failures):
            repairs.append(uuid.uuid4().hex)

            def change(tree):
                fix_kit(prepared, failures)[0](tree)
                (tree / "REPAIR.txt").write_text(repairs[-1] + "\n")

            return change, "fix(kit): list the synced helper"

        self.repair = model_repair
        self.die_after_push = True
        with self.assertRaises(SystemExit):  # The first run stops as soon as its repaired head is published.
            self.plan_with(self.production(self.deployment_forge))
        self.assertEqual(self.forge.pulls(REPO), [])
        self.assertEqual(len(repairs), 1)
        # The restart has a new source cache, as each run of the update unit does, and the same state directory.
        restarted = self.production(self.deployment_forge, cache="restarted-cache")
        result = self.plan_with(restarted)
        self.assertEqual(result["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        commits = self.forge.commits(REPO, pull["number"])
        self.assertEqual(len(commits), 2)
        self.assertEqual(self.shown(commits[1], "REPAIR.txt"), repairs[0], "the first run's repair, continued")
        self.assertEqual(len(repairs), 1, "never repaired again")
        self.assertEqual(self.deploy(result["plan"]).external["repairs"], 1)

    def test_missing_publication_inputs_block_the_step_with_what_to_provide(self):
        from engineer_update_credentials import PublicationCredentials

        self.fx.clean_release()
        self.remote()

        def unscoped(repository):
            raise PublicationScopeError("Repository is outside the Engineer publication scope")

        minted = []
        publication = SimpleNamespace(repositories=frozenset({REPO}), forge=lambda repo: minted.append(repo))
        scoped = self.production(publication=publication)
        scoped.forges = dict.fromkeys(publication.repositories)  # As Production.run sets it: nothing minted yet.
        missing = PublicationCredentials("app", [REPO], "")
        unreadable = PublicationCredentials("token", [REPO], self.root / "missing")
        missing_app_files = PublicationCredentials("app", [REPO], self.root / "missing")

        for production, action in ((scoped, "outside the configured publication scope"),
                                   (self.production(), "publication credential"),
                                   (self.credential_production(missing), "no publication credentials"),
                                   (self.credential_production(unreadable), "cannot read its forge credential"),
                                   (self.credential_production(missing_app_files), "Could not read the GitHub App"),
                                   (self.production(unscoped), "outside the Engineer publication scope"),
                                   (self.production(self.deployment_forge, check_group=None),
                                    "install the Engineer check group ss-fleet-engineer-check")):
            with self.subTest(action=action):
                result = self.plan_with(production)
                self.assertEqual(result["state"], "blocked")
                row = self.deploy(result["plan"])
                self.assertIn(action, row.result["action"])
                self.clock.now = max(self.clock.now, row.due)
        self.assertEqual(self.forge.pulls(REPO), [])
        self.assertEqual(self.checks_run, [], "local setup refusals block before running deployment checks")
        self.assertEqual(minted, [], "no token is requested for a repository outside the scope")

    def test_correcting_invalid_app_metadata_resumes_the_same_plan(self):
        from engineer_update_credentials import PublicationCredentials, app_credentials

        self.fx.clean_release()
        self.remote()
        owner = REPO.split("/")[0]
        metadata, key = (self.root / name for name in app_credentials(owner))
        key.write_text("fixture key material\n")
        metadata.touch()
        for path in (metadata, key):
            path.chmod(0o600)
        credentials = PublicationCredentials("app", [REPO], self.root, mint=lambda *_args, **_kw: TOKEN,
                                             opener=self.github.open)
        production = self.credential_production(credentials)
        for raw in ('{"installationId":' + '9' * 5000 + '}', '[' * 10000 + ']' * 10000):
            metadata.write_text(raw)
            blocked = self.plan_with(production)
            self.assertEqual(blocked["state"], "blocked")
            row = self.deploy(blocked["plan"])
            self.assertIn("metadata JSON", row.result["action"])
            self.assertEqual((row.due, row.failures, self.checks_run), (self.clock.now + 3600, 0, []))
            self.clock.now = row.due
        metadata.write_text('{"installationId":42,"clientId":"fixture"}')
        self.assertEqual(self.plan_with(production), {"plan": blocked["plan"], "state": "waiting"})
        self.assertEqual(len(self.forge.pulls(REPO)), 1)


@dataclass(frozen=True)
class BoundPlan:
    base: dict


@dataclass(frozen=True)
class ScriptedStep:
    """A deploy step Production builds through its deploy_step factory, as it builds DeployRepoStep: it records the
    plan it was given and answers outcome."""
    forge: object
    outcome: object
    seen: list

    def __call__(self, plan, selected, context):
        self.seen.append((self.forge.repository, plan.base["deployment"]["repository"]))
        return self.outcome


class ProductionSelectionTests(unittest.TestCase):
    """Production's publication paths name the deployment by the remote the plan records, keep the rest of the
    selection, and pass every other outcome through as it is."""

    REMOTE = f"https://github.com/{REPO}"

    def production(self, outcome, repositories=frozenset({REPO})):
        self.seen = []
        publication = SimpleNamespace(repositories=repositories, forge=lambda repo: SimpleNamespace(repository=repo),
                                      preflight=lambda repo: None)
        production = runner.Production(SimpleNamespace(runner=None), None, None, SimpleNamespace(path=None), None,
                                       "fleet", catalogue=GitHubReleases(), publication=publication, check_group=CHECK_GID,
                                       deploy_step=lambda forge, *_: ScriptedStep(forge, outcome, self.seen))
        production.forges = dict.fromkeys(publication.repositories)
        return production

    def test_the_one_deploy_path_binds_the_forge_and_blocks_without_a_scoped_credential(self):
        plan = BoundPlan({"deployment": {"repository": self.REMOTE, "commit": "a" * 40}})
        waiting = updates.Outcome(StepState.WAITING, {"pull": 1})
        production = self.production(waiting)
        self.assertEqual(production.steps().deploy_repo, production.deploy)
        production.steps().deploy_repo(plan, {}, None)
        self.assertEqual(self.seen, [(REPO, REPO)], "the step runs on the forge's owner/name")
        blocked = self.production(waiting, frozenset({"other/repo"})).deploy(plan, {}, None)
        self.assertEqual(blocked.state, StepState.BLOCKED)
        self.assertIn("publication repository scope", blocked.result["action"])
        self.assertEqual(self.seen, [])

    def test_waiting_blocked_and_failed_outcomes_pass_through_the_injected_step(self):
        plan = BoundPlan({"deployment": {"repository": self.REMOTE, "commit": "a" * 40}})
        for outcome in (updates.Outcome(StepState.WAITING, {"pull": 1}), updates.Outcome.blocked(
                        {"action": "reopen it"}, operator=True), updates.Outcome(StepState.FAILED, {"error": "push"})):
            with self.subTest(state=outcome.state):
                self.assertEqual(self.production(outcome).steps().deploy_repo(plan, {}, None), outcome)

    def test_a_selection_is_named_by_the_remote_keeping_its_other_keys_in_both_places(self):
        plan = BoundPlan({"deployment": {"repository": self.REMOTE, "commit": "a" * 40}})
        chosen = {"deployment": {"repository": REPO, "commit": "b" * 40}, "settings": {"a.b": 1}}
        for outcome in (updates.done({"pull": 1}, selected=chosen), updates.done({"pull": 1, "selected": chosen})):
            with self.subTest(selected_in="outcome" if outcome.selected else "result"):
                mapped = self.production(outcome).steps().deploy_repo(plan, {}, None)
                expected = {"deployment": {"repository": self.REMOTE, "commit": "b" * 40}, "settings": {"a.b": 1}}
                self.assertEqual((mapped.selected, mapped.result["selected"], mapped.result["pull"]),
                                 (expected, expected, 1))
        unchanged = updates.done(selected={"deployment": {"repository": "other/repo", "commit": "c" * 40}})
        self.assertIs(runner.remote_selection(unchanged, REPO, self.REMOTE), unchanged)


class PreservedDefaultTests(DeployStepTestCase):
    def test_explicit_settings_are_written_to_a_deployment_that_started_empty(self):
        self.fx.clean_release()
        self.deployment_remote(inputs={})

        def exact_settings(*_):
            return updates.done(selected={"settings": {"stargate.exampleTimeout": 30}})

        result = self.check(self.steps(effective=exact_settings, deploy_repo=self.deploy_step()))
        self.assertEqual(result["state"], "waiting")
        pull, = self.forge.pulls(REPO)
        head = self.forge.ref(REPO, pull["head"])
        self.assertEqual(json.loads(self.shown(head, "fleet/fleet.json")), {"stargate": {"exampleTimeout": 30}})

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
    def test_local_failure_spends_the_repair_budget_across_runs(self):
        self.fx.clean_release()
        self.deployment_remote(fixed=False)
        self.repair = add_notes
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            result = self.plan()
            self.assertEqual(result["state"], "failed")
            self.assertEqual(self.deploy(result["plan"]).external["repairs"], 1)
            self.repair = fix_kit
            self.assertEqual(self.plan()["state"], "failed")
            self.assertEqual(self.forge.pulls(REPO), [])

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
