#!/usr/bin/env python3
"""Prepare deployment repository updates against the update fixture's local repositories and LocalForge."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_deploy_repo import DeployRepoError, Move, add_fix, inside, prepare, publish  # noqa: E402
from engineer_forge import Pull  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_update_policy import preserve_defaults  # noqa: E402
from engineer_update_fixture import (KIT_FIX, TEMPLATE_HELPER, LocalForge, UpdateFixture,  # noqa: E402
                                     git, load_runtime, tag)

IDENTITY = ("Example Engineer", "engineer@example.com")
HELPER = TEMPLATE_HELPER.removeprefix("deployment-repo/template/")


def run_locally(check, worktree):
    """The check runner's receipt for check, run directly in worktree: the sandbox is engineer_checks' to test."""
    done = subprocess.run(check.run, cwd=worktree, capture_output=True, text=True, timeout=check.timeout_seconds,
                          env={"PATH": os.environ["PATH"], "HOME": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    return {"name": check.name, "outcome": "exited", "exitCode": done.returncode, "tail": done.stdout + done.stderr}


class LocalPublication:
    """engineer_forge's Forge and Publication over LocalForge, for one deployment repository."""

    def __init__(self, forge, repo):
        self.forge, self.repo = forge, repo

    def push(self, store, _runner, branch, commit):
        git("push", "--quiet", str(self.forge.repositories[self.repo]), f"{commit}:refs/heads/{branch}", cwd=store)

    def publication(self, branch, base):
        self.branch, self.base = branch, base
        return self

    def find_or_create(self, commit, title, body):
        pull = self.forge.find(self.repo, self.branch) or self.forge.create(self.repo, self.branch, self.base,
                                                                             title, body)
        return Pull(pull["number"], commit, pull["state"], pull["merge_commit_sha"])


class DeploymentUpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.fx = UpdateFixture(self.root / "fixture")
        self.candidate = self.fx.clean_release()
        self.remote = self.fx.fleet_deployment()
        self.move = Move(self.fx.base, self.candidate, self.fx.st2, {"subspace": tag("1.1.0"), "stargate": "v0.2.0"})
        self.sources = {"subspace": self.fx.subspace_oss, "stargate": self.fx.stargate_oss}

    def store(self):
        """A private bare copy of the deployment remote, as a work store holds it, and its default head."""
        store = Path(tempfile.mkdtemp(dir=self.root)) / "deployment.git"
        git("clone", "--quiet", "--bare", str(self.remote), str(store))
        store.chmod(0o700)
        return store, git("rev-parse", "main", cwd=store)

    def prepare(self, store, base, move=None, **options):
        workdir = Path(tempfile.mkdtemp(dir=self.root))
        return prepare(run, run_locally, store, base, self.sources, move or self.move, workdir, identity=IDENTITY,
                       **options)

    def shown(self, store, commit, path):
        return git("show", f"{commit}:{path}", cwd=store)

    def test_pins_templates_and_settings_move_together_and_the_kit_check_is_recorded(self):
        store, base = self.store()
        prepared = self.prepare(store, base, settings={("stargate", "exampleTimeout"): 30, ("irc", "auth"): "x"})
        pins = json.loads(self.shown(store, prepared.commit, "pins.json"))
        self.assertEqual((pins["subspace"]["commit"], pins["subspace"]["release"]), (self.candidate, tag("1.1.0")))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (self.fx.st2, "v0.2.0"))
        self.assertEqual(self.shown(store, prepared.commit, HELPER), "#!/bin/sh\necho helper")
        self.assertEqual(json.loads(self.shown(store, prepared.commit, "fleet/fleet.json")),
                         {"irc": {"auth": "password"}, "stargate": {"exampleTimeout": 30}})
        self.assertEqual(prepared.settings, ("stargate.exampleTimeout",), "a set value is never replaced")
        self.assertEqual(sorted(prepared.changed), ["fleet/fleet.json", "pins.json", HELPER])
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=store), prepared.commit)
        self.assertTrue(prepared.branch.startswith("engineer/pins-"))
        kit = next(receipt for receipt in prepared.receipts if receipt["name"] == "kit")
        self.assertNotEqual(kit["exitCode"], 0, "the synced helper is not yet in scripts/kit-files.txt")
        self.assertIn("new-helper.sh", kit["tail"])

    def test_a_rerun_makes_the_same_commit_and_finds_the_same_pull_request(self):
        store, base = self.store()
        forge = LocalForge(self.root / "forge", {"example-org/fleet-deployment": self.remote})
        publication = LocalPublication(forge, "example-org/fleet-deployment")
        first = self.prepare(store, base)
        again = self.prepare(store, base)
        self.assertEqual((again.branch, again.commit), (first.branch, first.commit))
        pulls = [publish(publication, store, run, prepared, "main") for prepared in (first, again)]
        self.assertEqual(pulls[0].number, pulls[1].number)
        self.assertEqual(len(forge.pulls()), 1)
        self.assertTrue(forge.pulls()[0]["title"].startswith("chore(pins): move Subspace to"))

    def test_a_locally_modified_template_file_is_kept_for_review(self):
        self.fx.commit_files(self.remote, {HELPER: "#!/bin/sh\necho our helper\n"}, "feat: our own helper")
        store, base = self.store()
        prepared = self.prepare(store, base)
        self.assertEqual(prepared.kept, {HELPER: "locally modified since it was scaffolded"})
        self.assertEqual(self.shown(store, prepared.commit, HELPER), "#!/bin/sh\necho our helper")
        self.assertIn("Left for review: scripts/new-helper.sh", git("log", "-1", "--format=%B", prepared.commit,
                                                                     cwd=store))

    def test_an_untagged_pin_moves_by_commit_and_the_agent_kit_syncs_from_the_new_pin(self):
        fork, private = self.fx.stargate_fork()
        self.sources["stargate"] = fork
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": AGENT_KIT}, "chore: add the agent kit")
        store, base = self.store()
        move = Move(self.fx.base, self.candidate, private, {"subspace": tag("1.1.0")})
        prepared = self.prepare(store, base, move)
        pins = json.loads(self.shown(store, prepared.commit, "pins.json"))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (private, ""))
        self.assertEqual(self.shown(store, prepared.commit, "agent-kit/synced.txt"), self.candidate)
        self.assertEqual([receipt["name"] for receipt in prepared.receipts[:2]], ["update-pins", "agent-kit"])

    def test_nothing_to_change_makes_no_commit_and_a_failed_script_stops_the_update(self):
        store, base = self.store()
        same = Move(self.fx.base, self.fx.base, self.fx.st1, {"subspace": tag("1.0.0"), "stargate": "v0.1.0"})
        self.assertIsNone(self.prepare(store, base, same).commit)
        self.fx.commit_files(self.remote, {"pins.json": "{}\n"}, "chore: break the pins")
        store, base = self.store()
        with self.assertRaisesRegex(DeployRepoError, "pins.json does not name both repositories"):
            self.prepare(store, base)
        broken = {name: {"repository": f"oss/{name}", "tag_pattern": "v*"} for name in ("subspace", "stargate")}
        self.fx.commit_files(self.remote, {"pins.json": json.dumps(broken)}, "chore: pins without commits")
        store, base = self.store()
        with self.assertRaises(DeployRepoError) as raised:
            self.prepare(store, base)
        self.assertEqual(raised.exception.receipt["name"], "update-pins")

    def test_template_paths_cannot_leave_the_repository(self):
        workdir = Path(tempfile.mkdtemp(dir=self.root))
        tree = workdir / "deployment"
        tree.mkdir()
        (tree / "scripts").symlink_to(workdir)
        with self.assertRaisesRegex(DeployRepoError, "leaves the deployment repository"):
            inside(tree, HELPER)

    def test_settings_need_a_json_object_of_fleet_inputs(self):
        self.fx.commit_files(self.remote, {"fleet/fleet.json": "[]\n"}, "chore: not an object")
        store, base = self.store()
        with self.assertRaisesRegex(DeployRepoError, "fleet/fleet.json is not a JSON object"):
            self.prepare(store, base, settings={("stargate", "exampleTimeout"): 30})

    def test_a_failed_check_is_repaired_forward_and_rechecked_on_the_same_pull_request(self):
        store, base = self.store()
        forge = LocalForge(self.root / "forge", {"example-org/fleet-deployment": self.remote})
        publication = LocalPublication(forge, "example-org/fleet-deployment")
        prepared = self.prepare(store, base)
        first = publish(publication, store, run, prepared, "main")
        self.assertEqual(forge.run_ci("example-org/fleet-deployment", first.number)["conclusion"], "failure")

        def fix(tree):
            for path, text in KIT_FIX.items():
                (tree / path).write_text(text)

        fixed = add_fix(run, run_locally, store, prepared, Path(tempfile.mkdtemp(dir=self.root)), fix,
                        "fix(kit): list the synced helper\n", identity=IDENTITY)
        self.assertEqual(git("rev-parse", f"{fixed.commit}^", cwd=store), prepared.commit, "a commit on top")
        self.assertEqual([receipt["exitCode"] for receipt in fixed.receipts], [0])
        again = publish(publication, store, run, fixed, "main")
        self.assertEqual(again.number, first.number)
        self.assertEqual(forge.run_ci("example-org/fleet-deployment", again.number)["conclusion"], "success")
        self.assertEqual(len(forge.commits("example-org/fleet-deployment", again.number)), 2)
        self.assertIs(add_fix(run, run_locally, store, fixed, Path(tempfile.mkdtemp(dir=self.root)), fix, "again\n",
                              identity=IDENTITY), fixed, "an empty fix adds nothing")


class PreservedDefaultsTest(unittest.TestCase):
    """The update policy's preserved defaults, made explicit in the deployment's fleet inputs."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.fx = UpdateFixture(self.root / "fixture")

    def validate(self, commit):
        """The candidate's validator as preserve_defaults takes it: settings, or None when it refuses the inputs."""
        runtime = load_runtime(self.fx.subspace_oss, commit)

        def validate(inputs):
            try:
                return runtime["validate"](inputs, {})
            except runtime["Invalid"]:
                return None

        return validate

    def test_a_changed_default_is_kept_explicitly_in_the_deployment(self):
        inputs = {"irc": {"auth": "password"}}
        before = self.validate(self.fx.base)(inputs)
        candidate = self.fx.default_change_release()
        validate = self.validate(candidate)
        preserved, remaining = preserve_defaults(before, validate(inputs), inputs, validate)
        self.assertEqual((preserved, remaining), ({("stargate", "exampleTimeout"): 30}, {}))
        remote = self.fx.fleet_deployment(inputs)
        store = self.root / "deployment.git"
        git("clone", "--quiet", "--bare", str(remote), str(store))
        store.chmod(0o700)
        move = Move(self.fx.base, candidate, self.fx.st2, {"subspace": tag("1.1.0"), "stargate": "v0.2.0"})
        prepared = prepare(run, run_locally, store, git("rev-parse", "main", cwd=store),
                           {"subspace": self.fx.subspace_oss, "stargate": self.fx.stargate_oss}, move,
                           Path(tempfile.mkdtemp(dir=self.root)), identity=IDENTITY, settings=preserved)
        self.assertEqual(json.loads(git("show", f"{prepared.commit}:fleet/fleet.json", cwd=store)),
                         {"irc": {"auth": "password"}, "stargate": {"exampleTimeout": 30}})
        self.assertIn("Made explicit: stargate.exampleTimeout.", git("log", "-1", "--format=%B", prepared.commit,
                                                                      cwd=store))

    def test_an_incompatible_change_is_left_for_a_decision(self):
        inputs = {"irc": {"auth": "password"}}
        validate = self.validate(self.fx.incompatible_release())
        self.assertIsNone(validate(inputs), "the candidate refuses the installation's inputs as they are")


AGENT_KIT = '''import subprocess, sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
commit = __import__("json").loads((root / "pins.json").read_text())["subspace"]["commit"]
assert sys.argv[1:] == ["sync", "--source", "subspace"], sys.argv
subprocess.run(["git", "-C", sys.argv[3], "cat-file", "-e", commit + "^{commit}"], check=True)
(root / "agent-kit").mkdir(exist_ok=True)
(root / "agent-kit" / "synced.txt").write_text(commit)
'''


if __name__ == "__main__":
    unittest.main()
