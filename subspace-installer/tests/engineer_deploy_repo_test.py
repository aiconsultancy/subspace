#!/usr/bin/env python3
"""Prepare deployment repository updates against the update fixture's local repositories and LocalForge."""

from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_deploy_repo import DeploymentStore, DeployRepoError, Move, inside, pins_url_variable  # noqa: E402
from engineer_forge import Pull  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_update_fixture import (CHECKS, KIT_FIX, TEMPLATE_HELPER, LocalForge, UpdateFixture,  # noqa: E402
                                     git, load_runtime, tag)
from engineer_update_policy import preserve_defaults  # noqa: E402

IDENTITY = ("Example Engineer", "engineer@example.com")
HELPER = TEMPLATE_HELPER.removeprefix("deployment-repo/template/")
REPO = "example-org/fleet-deployment"


def run_locally(check, worktree):
    """The check runner's receipt for check, run directly in worktree: the sandbox is engineer_checks' to test."""
    done = subprocess.run(check.run, cwd=worktree, capture_output=True, text=True, timeout=check.timeout_seconds,
                          env={"PATH": os.environ["PATH"], "HOME": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    return CheckReceipt(check.name, "exited", done.returncode, 0.0, tail=done.stdout + done.stderr)


class LocalPublication:
    """engineer_forge's Forge and Publication over LocalForge, for one deployment repository."""

    def __init__(self, forge):
        self.forge = forge

    def push(self, store, _runner, branch, commit):
        git("push", "--quiet", str(self.forge.repositories[REPO]), f"{commit}:refs/heads/{branch}", cwd=store)

    def publication(self, branch, base):
        self.branch, self.base = branch, base
        return self

    def find_or_create(self, commit, title, body):
        pull = self.forge.find(REPO, self.branch) or self.forge.create(REPO, self.branch, self.base, title, body)
        return Pull(pull["number"], commit, pull["state"], pull["merge_commit_sha"])


class Fixture(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.fx = UpdateFixture(self.root / "fixture")
        self.sources = {"subspace": self.fx.subspace_oss, "stargate": self.fx.stargate_oss}

    def store(self, remote, identity=IDENTITY):
        """A DeploymentStore over a private bare copy of remote, as a work store holds it, and its default head."""
        scratch = Path(tempfile.mkdtemp(dir=self.root))
        store = scratch / "deployment.git"
        git("clone", "--quiet", "--bare", str(remote), str(store))
        store.chmod(0o700)
        (scratch / "private").mkdir(mode=0o700)
        return (DeploymentStore(run, run_locally, store, self.sources, identity, scratch / "private"),
                git("rev-parse", "main", cwd=store))

    def workdir(self):
        return Path(tempfile.mkdtemp(dir=self.root))

    def shown(self, deployment, commit, path):
        return git("show", f"{commit}:{path}", cwd=deployment.store)


class DeploymentUpdateTest(Fixture):
    def setUp(self):
        super().setUp()
        self.candidate = self.fx.clean_release()
        self.remote = self.fx.fleet_deployment()
        self.move = Move(self.candidate, self.fx.st2, {"subspace": tag("1.1.0"), "stargate": "v0.2.0"})

    def test_pins_templates_and_settings_move_together_and_the_kit_check_is_recorded(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir(),
                                      settings={("stargate", "exampleTimeout"): 30, ("irc", "auth"): "x"})
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["subspace"]["commit"], pins["subspace"]["release"]), (self.candidate, tag("1.1.0")))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (self.fx.st2, "v0.2.0"))
        self.assertEqual(self.shown(deployment, prepared.commit, HELPER), "#!/bin/sh\necho helper")
        self.assertEqual(json.loads(self.shown(deployment, prepared.commit, "fleet/fleet.json")),
                         {"irc": {"auth": "password"}, "stargate": {"exampleTimeout": 30}})
        self.assertEqual(prepared.settings, ("stargate.exampleTimeout",), "a set value is never replaced")
        self.assertEqual(sorted(prepared.changed), ["fleet/fleet.json", "pins.json", HELPER])
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=deployment.store), prepared.commit)
        kit = next(receipt for receipt in prepared.receipts if receipt.name == "kit")
        self.assertNotEqual(kit.exit_code, 0, "the synced helper is not yet in scripts/kit-files.txt")
        self.assertIn("new-helper.sh", kit.tail)
        self.assertEqual(kit.wire()["outcome"], "exited")

    def test_a_rerun_makes_the_same_commit_and_finds_the_same_pull_request(self):
        deployment, base = self.store(self.remote)
        forge = LocalForge(self.root / "forge", {REPO: self.remote})
        settings = {("stargate", "exampleTimeout"): 30, ("stargate", "exampleRetries"): 2}
        first = deployment.prepare(base, self.move, self.workdir(), settings=settings)
        again = deployment.prepare(base, self.move, self.workdir(), settings=dict(reversed(settings.items())))
        self.assertEqual((again.branch, again.commit), (first.branch, first.commit), "canonical order")
        pulls = [deployment.publish(LocalPublication(forge), prepared, "main") for prepared in (first, again)]
        self.assertEqual(pulls[0].number, pulls[1].number)
        self.assertEqual(len(forge.pulls()), 1)
        self.assertEqual(forge.pulls()[0]["title"], first.title)
        other, _ = self.store(self.remote, ("Other Engineer", "other@example.com"))
        self.assertNotEqual(other.branch_for(base, self.move, settings), first.branch, "identity is in the digest")

    def test_a_failed_check_is_repaired_forward_and_a_rerun_resumes_at_the_repair(self):
        deployment, base = self.store(self.remote)
        forge = LocalForge(self.root / "forge", {REPO: self.remote})
        prepared = deployment.prepare(base, self.move, self.workdir())
        first = deployment.publish(LocalPublication(forge), prepared, "main")
        self.assertEqual(forge.run_ci(REPO, first.number)["conclusion"], "failure")

        def fix(tree):
            for path, text in KIT_FIX.items():
                (tree / path).write_text(text)

        fixed = deployment.add_fix(prepared, self.workdir(), fix, "fix(kit): list the synced helper")
        self.assertEqual(git("rev-parse", f"{fixed.commit}^", cwd=deployment.store), prepared.commit)
        self.assertEqual([receipt.exit_code for receipt in fixed.receipts], [0])
        again = deployment.publish(LocalPublication(forge), fixed, "main")
        self.assertEqual(again.number, first.number)
        self.assertEqual(forge.run_ci(REPO, again.number)["conclusion"], "success")
        self.assertEqual(len(forge.commits(REPO, again.number)), 2)
        self.assertIs(deployment.add_fix(fixed, self.workdir(), fix, "again"), fixed, "an empty fix adds nothing")
        resumed = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(resumed.commit, fixed.commit, "a rerun keeps the repair instead of rewinding the branch")
        self.assertIn("scripts/kit-files.txt", resumed.changed)
        with self.assertRaisesRegex(DeployRepoError, "nothing was prepared"):
            deployment.add_fix(replace(prepared, commit=None), self.workdir(), fix, "x")

    def test_a_locally_modified_template_file_is_kept_for_review(self):
        self.fx.commit_files(self.remote, {HELPER: "#!/bin/sh\necho our helper\n"}, "feat: our own helper")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(prepared.kept, {HELPER: "locally modified since it was scaffolded"})
        self.assertEqual(self.shown(deployment, prepared.commit, HELPER), "#!/bin/sh\necho our helper")
        self.assertIn("Left for review: scripts/new-helper.sh", prepared.body)

    def test_an_executable_bit_change_is_kept_for_review(self):
        deployment, base = self.store(self.remote)
        scaffolded = deployment.prepare(base, self.move, self.workdir())
        git("push", "--quiet", str(self.remote), f"{scaffolded.commit}:refs/heads/main", cwd=deployment.store)
        work = self.workdir() / "clone"
        git("clone", "--quiet", str(self.remote), str(work))
        git("update-index", "--chmod=+x", HELPER, cwd=work)
        git("commit", "--quiet", "-m", "chore: the helper is executable here", cwd=work)
        git("push", "--quiet", "origin", "HEAD:main", cwd=work)
        newer = self.fx.release("1.2.0", {TEMPLATE_HELPER: "#!/bin/sh\necho helper two\n"})
        deployment, base = self.store(self.remote)
        move = Move(newer, self.fx.st2, {"subspace": tag("1.2.0"), "stargate": "v0.2.0"})
        self.assertEqual(deployment.prepare(base, move, self.workdir()).kept,
                         {HELPER: "locally modified since it was scaffolded"})

    def test_an_untagged_pin_moves_by_commit_and_the_agent_kit_syncs_from_the_new_pin(self):
        fork, private = self.fx.stargate_fork()
        self.sources["stargate"] = fork
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": AGENT_KIT}, "chore: add the agent kit")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, Move(self.candidate, private, {"subspace": tag("1.1.0")}), self.workdir())
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (private, ""))
        self.assertEqual(self.shown(deployment, prepared.commit, "agent-kit/synced.txt"), self.candidate)
        self.assertEqual([receipt.name for receipt in prepared.receipts[:3]],
                         ["update-pins-subspace", "update-pins-stargate", "agent-kit"])

    def test_nothing_to_change_makes_no_commit_and_bad_pins_stop_the_update(self):
        deployment, base = self.store(self.remote)
        same = Move(self.fx.base, self.fx.st1, {"subspace": tag("1.0.0"), "stargate": "v0.1.0"})
        self.assertIsNone(deployment.prepare(base, same, self.workdir()).commit)
        self.fx.commit_files(self.remote, {"pins.json": "{}\n"}, "chore: break the pins")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins.json does not name both"):
            deployment.prepare(base, self.move, self.workdir())

    def test_pins_are_verified_after_the_script_runs(self):
        script = ('import json\np = json.load(open("deployment/pins.json"))\np["subspace"]["commit"] = "0" * 40\n'
                  'json.dump(p, open("deployment/pins.json", "w"))\n')
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": script}, "chore: a pin script that misrecords")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "did not record the requested pins"):
            deployment.prepare(base, self.move, self.workdir())

    def test_a_script_cannot_configure_the_git_that_commits_its_result(self):
        marker = self.root / "filter-ran"
        evil = ("import os, pathlib\nos.chdir('deployment')\npathlib.Path('.git').mkdir(exist_ok=True)\n"
                f"pathlib.Path('.git/config').write_text('[filter \\x22evil\\x22]\\n\\tclean = touch {marker}\\n')\n"
                "pathlib.Path('.gitattributes').write_text('* filter=evil\\n')\nos.chdir('..')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": evil + UPDATE_PINS_TAIL},
                             "chore: a pin script that plants a Git filter")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        self.assertFalse(marker.exists(), "the planted filter never ran")
        listed = git("ls-tree", "-r", "--name-only", prepared.commit, cwd=deployment.store).split()
        self.assertNotIn(".git/config", listed)
        self.assertIn(".gitattributes", listed, "the planted attributes are data, committed like any file")

    def test_only_regular_files_are_imported(self):
        planted = ("import os\nif not os.path.lexists('deployment/passwd'):\n"
                   "    os.symlink('/etc/passwd', 'deployment/passwd')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": planted + UPDATE_PINS_TAIL},
                             "chore: a pin script that plants a link")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "passwd is not a regular file"):
            deployment.prepare(base, self.move, self.workdir())

    def test_a_network_check_is_not_run_and_a_bad_manifest_stops_the_update(self):
        self.fx.commit_files(self.remote, {CHECKS: json.dumps({"checks": [
            {"name": "online", "run": ["true"], "timeoutSeconds": 10, "network": True}]})}, "chore: a network check")
        deployment, base = self.store(self.remote)
        receipt = deployment.prepare(base, self.move, self.workdir()).receipts[-1]
        self.assertEqual((receipt.name, receipt.status), ("online", "notRun"))
        self.fx.commit_files(self.remote, {CHECKS: "not json\n"}, "chore: a broken manifest")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "check manifest"):
            deployment.prepare(base, self.move, self.workdir())

    def test_tag_mirrors_never_collide_between_pins_of_the_same_name(self):
        self.assertEqual(pins_url_variable("team-a/runtime"), pins_url_variable("team-b/runtime"))
        renamed = {"subspace": {"repository": "team-a/runtime", "tag_pattern": "subspace-desktop-v*",
                                "release": tag("1.0.0"), "commit": self.fx.base},
                   "stargate": {"repository": "team-b/runtime", "tag_pattern": "v*", "release": "v0.1.0",
                                "commit": self.fx.st1}}
        self.fx.commit_files(self.remote, {"pins.json": json.dumps(renamed, indent=2) + "\n"}, "chore: rename")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        moved = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((moved["subspace"]["commit"], moved["stargate"]["commit"]), (self.candidate, self.fx.st2))
        with self.assertRaisesRegex(DeployRepoError, "cannot address"):
            pins_url_variable("example.org/run.time")

    def test_requested_settings_need_fleet_inputs_that_can_hold_them(self):
        self.fx.commit_files(self.remote, {"fleet/fleet.json": None}, "chore: no fleet inputs")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "need a fleet/fleet.json JSON object: stargate.exampleTimeout"):
            deployment.prepare(base, self.move, self.workdir(), settings={("stargate", "exampleTimeout"): 30})
        self.fx.commit_files(self.remote, {"fleet/fleet.json": '{"stargate": "off"}\n'}, "chore: a scalar section")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "cannot hold stargate.exampleTimeout"):
            deployment.prepare(base, self.move, self.workdir(), settings={("stargate", "exampleTimeout"): 30})

    def test_a_link_anywhere_on_a_path_is_refused(self):
        workdir = self.workdir()
        tree = workdir / "deployment"
        (tree / "real" / "deeper").mkdir(parents=True)
        (tree / "scripts").symlink_to(workdir)
        (tree / "real" / "link").symlink_to(tree / "real" / "deeper")
        (tree / "real" / "file").symlink_to(tree / "real" / "deeper")
        for relative in (HELPER, "real/link/helper.sh", "real/file"):
            with self.subTest(relative=relative), self.assertRaisesRegex(DeployRepoError, "passes through a link"):
                inside(tree, relative)
        for relative in ("../outside", "/etc/passwd", ""):
            with self.subTest(relative=relative), self.assertRaisesRegex(DeployRepoError, "not a path inside"):
                inside(tree, relative)
        self.assertEqual(inside(tree, "real/deeper/helper.sh"), tree / "real/deeper/helper.sh")

    def test_pins_json_must_be_a_regular_file(self):
        work = self.workdir() / "clone"
        git("clone", "--quiet", str(self.remote), str(work))
        (work / "real-pins.json").write_text((work / "pins.json").read_text())
        (work / "pins.json").unlink()
        (work / "pins.json").symlink_to("real-pins.json")
        git("add", "--all", cwd=work)
        git("commit", "--quiet", "-m", "chore: pins through a link", cwd=work)
        git("push", "--quiet", "origin", "HEAD:main", cwd=work)
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "no pins.json as a regular file"):
            deployment.prepare(base, self.move, self.workdir())

    def test_a_directory_in_the_way_keeps_the_template_file_for_review(self):
        self.fx.commit_files(self.remote, {f"{HELPER}/inside.txt": "a directory, not the helper\n"},
                             "chore: a directory named like the helper")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(prepared.kept, {HELPER: "a directory is where the template file goes"})

    def test_an_explicit_null_is_kept_and_unrelated_formatting_is_untouched(self):
        text = ('{\n    "irc": {\n        "auth": "password"\n    },\n'
                '    "stargate": {\n        "exampleTimeout": null\n    }\n}\n')
        self.fx.commit_files(self.remote, {"fleet/fleet.json": text}, "chore: four-space inputs with a null")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir(),
                                      settings={("stargate", "exampleTimeout"): 30,
                                                ("stargate", "exampleRetries"): None})
        written = self.shown(deployment, prepared.commit, "fleet/fleet.json") + "\n"
        self.assertEqual(json.loads(written), {"irc": {"auth": "password"},
                                               "stargate": {"exampleTimeout": None, "exampleRetries": None}})
        self.assertEqual(prepared.settings, ("stargate.exampleRetries",), "an explicit null is a setting, kept")
        self.assertTrue(written.startswith('{\n    "irc": {\n        "auth": "password"'), "its own indentation")

    def test_empty_release_tags_move_by_commit_and_publication_checks_its_branch(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, Move(self.candidate, self.fx.st2, {"subspace": "", "stargate": ""}),
                                      self.workdir())
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["subspace"]["release"], pins["stargate"]["release"]), ("", ""))
        git("update-ref", f"refs/heads/{prepared.branch}", base, cwd=deployment.store)
        forge = LocalForge(self.root / "forge", {REPO: self.remote})
        with self.assertRaisesRegex(DeployRepoError, "no longer names the prepared commit"):
            deployment.publish(LocalPublication(forge), prepared, "main")
        self.assertEqual(forge.pulls(), [])


class PreservedDefaultsTest(Fixture):
    """The update policy's preserved defaults, made explicit in the deployment's fleet inputs."""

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
        deployment, base = self.store(self.fx.fleet_deployment(inputs))
        move = Move(candidate, self.fx.st2, {"subspace": tag("1.1.0"), "stargate": "v0.2.0"})
        prepared = deployment.prepare(base, move, self.workdir(), settings=preserved)
        self.assertEqual(json.loads(self.shown(deployment, prepared.commit, "fleet/fleet.json")),
                         {"irc": {"auth": "password"}, "stargate": {"exampleTimeout": 30}})
        self.assertIn("Made explicit: stargate.exampleTimeout.", prepared.body)

    def test_an_incompatible_change_is_left_for_a_decision(self):
        self.assertIsNone(self.validate(self.fx.incompatible_release())({"irc": {"auth": "password"}}),
                          "the candidate refuses the installation's inputs as they are")


AGENT_KIT = '''import subprocess, sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
commit = __import__("json").loads((root / "pins.json").read_text())["subspace"]["commit"]
assert sys.argv[1:] == ["sync", "--source", "subspace"], sys.argv
subprocess.run(["git", "-C", sys.argv[3], "cat-file", "-e", commit + "^{commit}"], check=True)
(root / "agent-kit").mkdir(exist_ok=True)
(root / "agent-kit" / "synced.txt").write_text(commit)
'''
# Run the template's real update-pins.py after the planted lines.
UPDATE_PINS_TAIL = (Path(__file__).resolve().parents[2] / "deployment-repo/template/scripts/update-pins.py").read_text()


if __name__ == "__main__":
    unittest.main()
