#!/usr/bin/env python3
"""Prepare deployment repository updates against the update fixture's local repositories and LocalForge."""

from dataclasses import replace
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_deploy_repo import (Absent, Blocked, Delete, DeploymentStore, DeployRepoError, Keep,  # noqa: E402
                                  Missing, Move, Pin, Present, Text, Unchanged, Unusable, Write, deployed,
                                  pins_url_variable, template_action, trust_file)
from engineer_deploy_repo import GIVE_BACK, IGNORED, reclaim_as_root  # noqa: E402
import engineer_deploy_repo  # noqa: E402
from engineer_git import object_id, run  # noqa: E402
from engineer_update_fixture import (CHECKS, KIT_FIX, TEMPLATE_HELPER, LocalForge, UpdateFixture,  # noqa: E402
                                     git, load_runtime, run_check_locally, tag)
from engineer_update_policy import preserve_defaults  # noqa: E402
from systemd_fake import Units, client, unit_command  # noqa: E402

IDENTITY = ("Example Engineer", "engineer@example.com")
HELPER = TEMPLATE_HELPER.removeprefix("deployment-repo/template/")
REPO = "example-org/fleet-deployment"


class HandoffTests(unittest.TestCase):
    def test_private_output_is_readable_by_the_engineer_group(self):
        with tempfile.TemporaryDirectory() as root:
            script = "umask 077; mkdir deployment; touch deployment/pins.json"
            subprocess.run(["/bin/sh", "-c", GIVE_BACK, str(os.getgid()), "/bin/sh", "-c", script],
                           cwd=root, check=True)
            tree = Path(root) / "deployment"
            self.assertEqual(tree.stat().st_mode & 0o077, 0o070)
            self.assertEqual((tree / "pins.json").stat().st_mode & 0o077, 0o040)


def run_locally(check, worktree, *, private_copy=False, writable=None):
    """Supply the unit's private-copy mode; the shared fixture owns execution and receipts."""
    if not private_copy:
        return run_check_locally(check, worktree)
    with tempfile.TemporaryDirectory() as private:
        return run_check_locally(check, shutil.copytree(worktree, Path(private) / "copy"))


def unexpected_reclaim(path):
    raise AssertionError(f"{path} needed a root reclaim")


def as_root_would(path):
    """A root reclaim's effect, as the test's own user can have it on its own files: open every directory, remove."""
    for folder in (path, *Path(path).rglob("*")):
        if folder.is_dir() and not folder.is_symlink():
            folder.chmod(0o700)
    shutil.rmtree(path)
    return True


def move(subspace, stargate, subspace_release="", stargate_release=""):
    return Move.of(Pin(subspace, subspace_release), Pin(stargate, stargate_release))


def publish(deployment, forge, prepared):
    """What a caller of engineer_forge does with a prepared update, over LocalForge: push the branch's head (a plain
    fast-forward here), then find or create its one pull request; the pull request's number."""
    git("push", "--quiet", str(forge.repositories[REPO]), f"{prepared.commit}:refs/heads/{prepared.branch}",
        cwd=deployment.store)
    pull = forge.find(REPO, prepared.branch) or forge.create(REPO, prepared.branch, "main", prepared.title,
                                                              prepared.body)
    return pull["number"]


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
        return (DeploymentStore(run, run_locally, store, self.sources, identity, scratch / "private", os.getgid(), run,
                                reclaim_root=unexpected_reclaim),
                git("rev-parse", "main", cwd=store))

    def workdir(self):
        return Path(tempfile.mkdtemp(dir=self.root))

    def shown(self, deployment, commit, path):
        return git("show", f"{commit}:{path}", cwd=deployment.store)


def commit_binary(remote, files, message, root):
    """Commit binary files ({path: (bytes, executable)}) to remote's main in one commit."""
    work = Path(tempfile.mkdtemp(dir=root))
    git("clone", "--quiet", "--branch", "main", str(remote), str(work))
    for path, (data, executable) in files.items():
        (work / path).parent.mkdir(parents=True, exist_ok=True)
        (work / path).write_bytes(data)
        (work / path).chmod(0o755 if executable else 0o644)
        git("add", path, cwd=work)
    git("-c", "user.name=Example Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m",
        message, cwd=work)
    git("push", "--quiet", str(remote), "HEAD:main", cwd=work)
    shutil.rmtree(work)


def tree_entry(deployment, commit, path):
    """(mode, blob) of path in commit."""
    mode, _, oid = git("ls-tree", commit, "--", path, cwd=deployment.store).split("\t")[0].split(" ")
    return mode, oid


class DeploymentUpdateTest(Fixture):
    def setUp(self):
        super().setUp()
        self.candidate = self.fx.clean_release()
        self.remote = self.fx.fleet_deployment()
        self.move = move(self.candidate, self.fx.st2, tag("1.1.0"), "v0.2.0")

    def test_an_interrupted_launcher_leaves_both_scratch_scopes_for_unit_teardown(self):
        deployment, base = self.store(self.remote)

        def interrupt(*args, **kwargs):
            raise KeyboardInterrupt

        deployment = replace(deployment, run_check=interrupt)
        with self.assertRaises(KeyboardInterrupt), deployment.scratch(self.root) as work:
            copy = deployment.export(base, work, "interrupted-fixture")
            deployment.script(copy, "interrupted", "script.py")
        self.assertTrue((work / "deployment").is_dir())

    def test_deployment_script_timeout_reports_the_receipt_without_importing(self):
        deployment, base = self.store(self.remote)
        work = self.workdir()
        copy = deployment.export(base, work, "timeout-fixture")
        script = work / "slow.py"
        script.write_text('from pathlib import Path\nimport time\nPath("deployment/not-imported").touch()\n'
                          'print("fixture partial write complete", flush=True)\ntime.sleep(10)\n')
        deadline = 1
        with patch("engineer_deploy_repo.SCRIPT_SECONDS", deadline), self.assertRaisesRegex(DeployRepoError, "exit 1") as error:
            deployment.script(copy, "fixture-timeout", str(script))
        receipt = error.exception.receipt
        self.assertEqual((receipt.outcome, receipt.exit_code), ("exited", 1))
        self.assertIn("fixture partial write complete", receipt.tail)
        self.assertGreaterEqual(receipt.duration, deadline)
        self.assertFalse((copy.tree / "not-imported").exists())
        self.assertFalse((work / "deployment").exists())

    def test_deployment_check_export_has_group_read_only_access(self):
        deployment, base = self.store(self.remote)
        work = self.workdir()

        def verify_export(check, worktree, *, private_copy):
            self.assertTrue(private_copy)
            for path, mode in ((worktree, 0o750), (worktree / "pins.json", 0o640)):
                info = path.stat()
                self.assertEqual((info.st_gid, stat.S_IMODE(info.st_mode)), (deployment.check_group, mode))
            return run_locally(check, worktree, private_copy=private_copy)

        receipts = replace(deployment, run_check=verify_export).checks(base, work)
        self.assertTrue(any(receipt.outcome == "exited" for receipt in receipts))
        self.assertFalse((work / f"checks-{base[:12]}").exists())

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
        pulls = [publish(deployment, forge, prepared) for prepared in (first, again)]
        self.assertEqual(pulls[0], pulls[1])
        self.assertEqual(len(forge.pulls()), 1)
        self.assertEqual(forge.pulls()[0]["title"], first.title)
        other, _ = self.store(self.remote, ("Other Engineer", "other@example.com"))
        self.assertNotEqual(other.branch_for(base, self.move, settings), first.branch, "identity is in the digest")

    def test_a_failed_check_is_repaired_forward_and_a_rerun_resumes_at_the_repair(self):
        deployment, base = self.store(self.remote)
        forge = LocalForge(self.root / "forge", {REPO: self.remote})
        prepared = deployment.prepare(base, self.move, self.workdir())
        first = publish(deployment, forge, prepared)
        self.assertEqual(forge.run_ci(REPO, first)["conclusion"], "failure")

        def fix(tree):
            for path, text in KIT_FIX.items():
                (tree / path).write_text(text)

        fixed = deployment.add_fix(prepared, self.workdir(), fix, "fix(kit): list the synced helper")
        self.assertEqual(git("rev-parse", f"{fixed.commit}^", cwd=deployment.store), prepared.commit)
        self.assertEqual([receipt.exit_code for receipt in fixed.receipts], [0])
        again = publish(deployment, forge, fixed)
        self.assertEqual(again, first)
        self.assertEqual(forge.run_ci(REPO, again)["conclusion"], "success")
        self.assertEqual(len(forge.commits(REPO, again)), 2)
        self.assertIs(deployment.add_fix(fixed, self.workdir(), fix, "again"), fixed, "an empty fix adds nothing")
        resumed = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(resumed.commit, fixed.commit, "a rerun keeps the repair instead of rewinding the branch")
        self.assertIn("scripts/kit-files.txt", resumed.changed)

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
        update = move(newer, self.fx.st2, tag("1.2.0"), "v0.2.0")
        self.assertEqual(deployment.prepare(base, update, self.workdir()).kept,
                         {HELPER: "locally modified since it was scaffolded"})

    def test_an_untagged_pin_moves_by_commit_and_the_agent_kit_syncs_from_the_new_pin(self):
        fork, private = self.fx.stargate_fork()
        self.sources["stargate"] = fork
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": AGENT_KIT}, "chore: add the agent kit")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, move(self.candidate, private, tag("1.1.0")), self.workdir())
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["stargate"]["commit"], pins["stargate"]["release"]), (private, ""))
        self.assertEqual(self.shown(deployment, prepared.commit, "agent-kit/synced.txt"), self.candidate)
        self.assertEqual([receipt.name for receipt in prepared.receipts[:3]],
                         ["update-pins-subspace", "update-pins-stargate", "agent-kit"])

    def kit_pin(self):
        """A Subspace commit with the files the template's agent kit syncs (one over KIT_BLOB_LIMIT), a small file
        and a large one outside agent-skills/."""
        files = {"agent-skills/skills/subspace-irc/SKILL.md": "irc\n",
                 "agent-skills/claude/subspace-tracker/SKILL.md": "claude tracker\n",
                 "agent-skills/codex/subspace-tracker/SKILL.md": "codex tracker\n",
                 "agent-skills/bin/subspace_irc.mjs": "// irc\n" + "x" * (80 << 10) + "\n",
                 "agent-skills/bin/subspace_token.mjs": "// token\n",
                 "README.md": "a small file\n",
                 "docs/large.txt": "y" * (100 << 10) + "\n"}
        return self.fx.commit_files(self.fx.subspace_oss, files, "docs: the agent kit's files"), files

    def test_the_subspace_pin_is_one_commit_its_small_files_and_the_whole_agent_kit(self):
        # SUB-179: the agent kit read a full-history checkout of Subspace (about 1.2 GB) from the planner's tmpfs.
        commit, files = self.kit_pin()
        store = self.sources["subspace"]
        before = git("config", "--list", "--local", cwd=store), git("for-each-ref", cwd=store)
        deployment, _ = self.store(self.remote)
        source = deployment.subspace_checkout(self.workdir(), move(commit, self.fx.st2))
        self.assertEqual((git("config", "--list", "--local", cwd=store), git("for-each-ref", cwd=store)), before,
                         "the work store's configuration and refs are unchanged")
        self.assertFalse((source / "agent-skills").exists() or (source / "README.md").exists(), "no work tree")
        read = lambda *args: subprocess.run(("git", *args), cwd=source, capture_output=True, text=True)
        self.assertEqual(read("cat-file", "-e", f"{commit}^{{commit}}").returncode, 0)
        self.assertEqual(read("ls-tree", "--name-only", f"{commit}:agent-skills/bin").stdout,
                         "subspace_irc.mjs\nsubspace_token.mjs\n")
        for path in ("agent-skills/bin/subspace_irc.mjs", "README.md"):
            self.assertEqual(read("show", f"{commit}:{path}").stdout, files[path], path)
        large = read("show", f"{commit}:docs/large.txt")
        self.assertNotEqual(large.returncode, 0, "a large file outside the kit fails closed")
        self.assertNotIn("promisor", large.stderr, "and nothing is fetched for it")
        self.assertNotEqual(read("cat-file", "-e", f"{commit}^").returncode, 0, "no history")
        self.assertNotIn("remote.", read("config", "--list", "--local").stdout, "nothing to fetch more from")
        self.assertEqual(deployment.unprovided(source, commit), ["docs/large.txt"])

    def test_the_templates_agent_kit_syncs_from_the_pin_and_names_a_file_it_was_not_given(self):
        commit, files = self.kit_pin()
        kit = (Path(__file__).resolve().parents[2] / "deployment-repo/template/scripts/agent-kit.py").read_text()
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": kit}, "chore: the template's agent kit")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, move(commit, self.fx.st2, "", "v0.2.0"), self.workdir())
        self.assertEqual(self.shown(deployment, prepared.commit, "agent-kit/bin/subspace_irc.mjs"),
                         files["agent-skills/bin/subspace_irc.mjs"].rstrip("\n"))
        self.assertEqual(self.shown(deployment, prepared.commit, ".claude/skills/subspace-irc/SKILL.md"), "irc")

        later = kit.replace('"agent-skills/skills/subspace-irc/SKILL.md",\n', '"docs/large.txt",\n', 1)
        self.assertNotEqual(later, kit)
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": later}, "chore: a later kit reads elsewhere")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, r"the release's agent kit reads docs/large\.txt, which this "
                                                     "planner does not provide"):
            deployment.prepare(base, move(commit, self.fx.st2, "", "v0.2.0"), self.workdir())
        # A lookup that fails itself leaves the kit's own failure as it was.
        unexplained = {}
        for name, effect in (("no file", [[]]), ("lookup", DeployRepoError("could not list the pin"))):
            with patch.object(DeploymentStore, "unprovided", side_effect=effect), \
                    self.assertRaises(DeployRepoError) as raised:
                deployment.prepare(base, move(commit, self.fx.st2, "", "v0.2.0"), self.workdir())
            unexplained[name] = type(raised.exception), str(raised.exception), raised.exception.receipt.name
        self.assertEqual(unexplained["lookup"], unexplained["no file"])
        self.assertNotIn("does not provide", unexplained["lookup"][1])

    def test_a_tag_mirror_holds_the_tagged_commit_object_alone(self):
        # SUB-179: the mirror update-pins.py lists tags from held the pin's full history, as large as the work store.
        commit, _ = self.kit_pin()
        store = self.sources["subspace"]
        before = git("config", "--list", "--local", cwd=store), git("for-each-ref", cwd=store)
        deployment, _ = self.store(self.remote)
        mirror = deployment.tag_mirror(self.workdir(), "subspace", Pin(commit, tag("1.2.0")))
        self.assertEqual((git("config", "--list", "--local", cwd=store), git("for-each-ref", cwd=store)), before)
        self.assertEqual(git("ls-remote", "--tags", str(mirror)), f"{commit}\trefs/tags/{tag('1.2.0')}")
        self.assertEqual(git("cat-file", "--batch-all-objects", "--batch-check=%(objecttype)", cwd=mirror), "commit",
                         "no trees, no files, no history")
        self.assertNotIn("remote.", git("config", "--list", "--local", cwd=mirror), "nothing to fetch more from")

    def test_nothing_to_change_makes_no_commit_and_bad_pins_stop_the_update(self):
        deployment, base = self.store(self.remote)
        same = move(self.fx.base, self.fx.st1, tag("1.0.0"), "v0.1.0")
        unchanged = deployment.prepare(base, same, self.workdir())
        self.assertIsInstance(unchanged, Unchanged)
        self.assertEqual(git("branch", "--list", unchanged.branch, cwd=deployment.store), "", "no branch is made")
        self.fx.commit_files(self.remote, {"pins.json": "{}\n"}, "chore: break the pins")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins.json does not name both"):
            deployment.prepare(base, self.move, self.workdir())

    def test_pins_are_verified_after_the_script_runs(self):
        script = ('import json\np = json.load(open("deployment/pins.json"))\np["subspace"]["commit"] = "0" * 40\n'
                  'json.dump(p, open("deployment/pins.json", "w"))\n')
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": script}, "chore: a pin script that misrecords")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "does not record the requested pins"):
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
        self.assertEqual((receipt.name, receipt.outcome), ("online", "notRun"))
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

    def test_what_the_deployment_holds_is_read_through_the_walker(self):
        tree = self.workdir()
        (tree / "real").mkdir()
        (tree / "real" / "plain").write_text("text")
        (tree / "scripts").symlink_to(tree / "real")
        self.assertEqual(deployed(tree, "real/plain"), Present("100644", object_id("blob", b"text")))
        self.assertEqual(deployed(tree, "real/absent"), Absent())
        self.assertEqual(deployed(tree, "real/plain/helper.sh"), Blocked("real/plain", False))
        self.assertEqual(deployed(tree, "real"), Blocked("real", True))
        with self.assertRaisesRegex(DeployRepoError, "passes through a link"):
            deployed(tree, HELPER)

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

    def test_a_script_projection_is_taken_back_as_regular_engineer_files_only(self):
        made = ("import os, pathlib\npathlib.Path('deployment/made.txt').write_text('made')\n"
                "os.chmod('deployment/made.txt', 0o666)\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": made + UPDATE_PINS_TAIL}, "chore: a pin script")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(self.shown(deployment, prepared.commit, "made.txt"), "made")
        leak = ("import os\nif not os.path.lexists('deployment/leak'):\n"
                "    os.symlink('/etc/hostname', 'deployment/leak')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": leak + UPDATE_PINS_TAIL}, "chore: a link")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "leak is not a regular file"):
            deployment.prepare(base, self.move, self.workdir())
        self.assertEqual([path.name for path in deployment.private.iterdir()], ["deployment.index"],
                         "nothing of the projection is kept")

    def large(self, size=3 << 20):
        """An incompressible size, as an image is: never one MAX_BLOB could hold."""
        return os.urandom(size)

    def test_an_untouched_large_file_reaches_the_update_byte_for_byte_with_its_mode(self):
        # SUB-179 to-do 104: one tracked file over 1 MiB stopped every deployment update.
        commit_binary(self.remote, {"assets/logo.png": (self.large(), False), "bin/tool": (self.large(), True)},
                      "chore: a logo and a tool", self.root)
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        for path in ("assets/logo.png", "bin/tool"):
            self.assertEqual(tree_entry(deployment, prepared.commit, path), tree_entry(deployment, base, path))
        self.assertNotIn("assets/logo.png", prepared.changed)
        self.assertEqual(tree_entry(deployment, prepared.commit, "bin/tool")[0], "100755")

        def fix(tree):
            for path, text in KIT_FIX.items():
                (tree / path).write_text(text)

        fixed = deployment.add_fix(prepared, self.workdir(), fix, "fix(kit): list the synced helper")
        self.assertEqual(tree_entry(deployment, fixed.commit, "assets/logo.png"), tree_entry(deployment, base, "assets/logo.png"))

    def test_a_file_or_tree_over_its_bound_stops_the_update_before_anything_changes(self):
        commit_binary(self.remote, {"assets/logo.png": (self.large(), False)}, "chore: a logo", self.root)
        for limit, message in (("DEPLOYMENT_FILE_BYTES", r"assets/logo\.png is 3145728 bytes, over the 2097152-byte limit"),
                               ("DEPLOYMENT_TREE_BYTES", r"the deployment tree is \d+ bytes, over the 2097152-byte limit")):
            with self.subTest(limit=limit):
                deployment, base = self.store(self.remote)
                with patch(f"engineer_deploy_repo.{limit}", 2 << 20), self.assertRaisesRegex(DeployRepoError, message):
                    deployment.prepare(base, self.move, self.workdir())
                branch = deployment.branch_for(base, self.move, {})
                self.assertIsNone(deployment.branch_tip(branch), "no branch, no commit")
                self.assertEqual([path.name for path in deployment.private.iterdir()], [], "nothing exported")

    def test_a_script_that_creates_or_changes_a_large_file_is_still_refused(self):
        commit_binary(self.remote, {"assets/logo.png": (self.large(), False)}, "chore: a logo", self.root)
        for change, message in (("open('deployment/assets/logo.png', 'ab').write(b'x')", "assets/logo.png"),
                                ("open('deployment/big.bin', 'wb').write(os.urandom(2 << 20))", "big.bin")):
            with self.subTest(change=change):
                self.fx.commit_files(self.remote, {"scripts/update-pins.py": f"import os\n{change}\n" + UPDATE_PINS_TAIL},
                                     "chore: a pin script that writes a large file")
                deployment, base = self.store(self.remote)
                with self.assertRaisesRegex(DeployRepoError, rf"{message} is \d+ bytes, over the 1048576-byte limit "
                                                             r"for a file a script writes"):
                    deployment.prepare(base, self.move, self.workdir())

    def test_a_copy_back_os_error_reports_the_reclaim_failure_beside_it(self):
        # [131b] in the SUB-179 recheck: an OSError taking a script's result back kept the reclaim failure only as an
        # exception note, which the step's result never shows.
        deployment, base = self.store(self.remote)
        work = self.workdir()
        copy = deployment.export(base, work, "copy-back-fixture")
        script = work / "noop.py"
        script.write_text("")
        real = engineer_deploy_repo.copy_regular_tree
        calls = []

        def failing(source, target, *args, **kwargs):
            calls.append(target)
            if len(calls) == 2:  # Taking the projection back.
                raise PermissionError(13, "Permission denied")
            return real(source, target, *args, **kwargs)

        with patch("engineer_deploy_repo.copy_regular_tree", failing), \
                patch.object(DeploymentStore, "reclaim", side_effect=DeployRepoError("could not reclaim deployment")), \
                self.assertRaisesRegex(DeployRepoError, "the script's result could not be taken back") as raised:
            deployment.script(copy, "noop", str(script))
        self.assertEqual(raised.exception.cleanup[:1], ["could not reclaim deployment"])
        self.assertIsInstance(raised.exception.__cause__, PermissionError)

    def test_empty_release_tags_move_by_commit(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, move(self.candidate, self.fx.st2, "", ""), self.workdir())
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["subspace"]["release"], pins["stargate"]["release"]), ("", ""))

    def test_a_script_cannot_swap_the_scratch_copy(self):
        swap = ("import os, shutil\nif os.path.isdir('deployment') and not os.path.islink('deployment'):\n"
                "    shutil.copytree('deployment', 'other')\n    os.rename('deployment', 'gone')\n"
                "    os.symlink('other', 'deployment')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": swap + UPDATE_PINS_TAIL},
                             "chore: a pin script that swaps the work tree")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "projection was replaced"):
            deployment.prepare(base, self.move, self.workdir())
        tree = self.workdir()
        (tree / "real").mkdir()
        (tree / "link").symlink_to(tree / "real")
        with self.assertRaisesRegex(DeployRepoError, "passes through a link"):
            deployed(tree / "link", "file")

    def test_a_diverged_branch_is_refused_and_left_as_it_is(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())

        def edit(text):
            return lambda tree: (tree / "scripts/kit-files.txt").write_text(text)

        first = deployment.add_fix(prepared, self.workdir(), edit(KIT_FIX["scripts/kit-files.txt"]), "fix one")
        with self.assertRaisesRegex(DeployRepoError, "has diverged"):
            deployment.add_fix(prepared, self.workdir(), edit("something else\n"), "a stale fix")
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=deployment.store), first.commit)

    def test_the_template_baseline_must_be_a_commit_the_subspace_store_holds(self):
        store = self.sources["subspace"]
        git("-c", "user.name=x", "-c", "user.email=x@example.com", "tag", "-a", "-m", "x", "annotated", self.fx.base,
            cwd=store)
        annotated = git("rev-parse", "refs/tags/annotated", cwd=store)
        for commit, message in (("HEAD", "full commit SHA"), ("0" * 40, "does not hold"), (annotated, "does not hold")):
            with self.subTest(commit=commit):
                pins = json.loads(self.shown(*self.store(self.remote), "pins.json"))
                pins["subspace"]["commit"] = commit
                self.fx.commit_files(self.remote, {"pins.json": json.dumps(pins)}, "chore: an odd baseline")
                deployment, base = self.store(self.remote)
                workdir = self.workdir()
                with self.assertRaisesRegex(DeployRepoError, message):
                    deployment.prepare(base, self.move, workdir)
                self.assertEqual(list(workdir.iterdir()), [], "refused before any script or mirror")

    def test_a_pipe_left_by_a_script_is_refused_without_blocking(self):
        fifo = ("import os\nif not os.path.exists('deployment/stalled'):\n    os.remove('deployment/pins.json')\n"
                "    os.mkfifo('deployment/pins.json')\n    open('deployment/stalled', 'w').close()\n"
                "raise SystemExit(0)\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": fifo}, "chore: a pin script that leaves a pipe")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins.json is not a regular file"):
            deployment.prepare(base, self.move, self.workdir())

    def test_a_pipe_at_a_new_template_path_is_refused_without_blocking(self):
        fifo = (f"import os\nos.makedirs('deployment/{Path(HELPER).parent}', exist_ok=True)\n"
                f"if not os.path.exists('deployment/{HELPER}'):\n    os.mkfifo('deployment/{HELPER}')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": fifo + UPDATE_PINS_TAIL},
                             "chore: a pin script that leaves a pipe where the template adds a file")
        deployment, base = self.store(self.remote)
        signal.signal(signal.SIGALRM, lambda *_: self.fail("the refresh blocked on the pipe"))
        self.addCleanup(signal.alarm, 0)
        signal.alarm(60)
        with self.assertRaisesRegex(DeployRepoError, f"{HELPER} is not a regular file"):
            deployment.prepare(base, self.move, self.workdir())

    def test_the_agent_kit_and_a_repair_cannot_change_the_pins(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())

        def repin(tree):
            pins = json.loads((tree / "pins.json").read_text())
            pins["subspace"]["release"] = "v9.9.9"
            (tree / "pins.json").write_text(json.dumps(pins))

        with self.assertRaisesRegex(DeployRepoError, "pins for subspace after the repair"):
            deployment.add_fix(prepared, self.workdir(), repin, "a repair that moves a pin")
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=deployment.store), prepared.commit)

        kit = ('import json\nfrom pathlib import Path\np = Path(__file__).resolve().parents[1] / "pins.json"\n'
               'pins = json.loads(p.read_text())\npins["stargate"]["commit"] = "0" * 40\n'
               'p.write_text(json.dumps(pins))\n')
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": kit}, "chore: an agent kit that moves a pin")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins for stargate after agent-kit.py") as caught:
            deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(caught.exception.receipt.name, "agent-kit")

    def test_a_hard_link_into_the_scratch_copy_is_never_staged(self):
        linked = ("import os\nif not os.path.exists('deployment/linked.txt'):\n"
                  "    os.link('outside.txt', 'deployment/linked.txt')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": linked + UPDATE_PINS_TAIL},
                             "chore: a pin script that links in a file from outside")
        deployment, base = self.store(self.remote)
        group = next((gid for gid in os.getgroups() if gid != os.getgid()), os.getgid())
        deployment = replace(deployment, check_group=group)
        workdir = self.workdir()
        outside = workdir / "outside.txt"
        outside.write_text("not the deployment's")
        outside.chmod(0o600)
        before = outside.stat()
        with self.assertRaisesRegex(DeployRepoError, "linked.txt has another hard link"):
            deployment.prepare(base, self.move, workdir)
        self.assertEqual(git("for-each-ref", "--format=%(refname)", "refs/heads/engineer/", cwd=deployment.store), "")
        after = outside.stat()
        self.assertEqual((after.st_uid, after.st_gid, stat.S_IMODE(after.st_mode)),
                         (before.st_uid, before.st_gid, 0o600), "owner, group and mode are the outside file's own")
        self.assertEqual(outside.read_text(), "not the deployment's")

    def test_a_script_killed_before_its_hand_back_leaves_nothing_the_next_run_reads_or_needs_cleared(self):
        # The script makes a nested directory only it can open, then dies without its hand-back: the Engineer, which
        # cannot open it, reclaims it as root, and a later run in the same scratch area starts from a fresh projection.
        killed = ("import os, signal\nos.makedirs('deployment/private/inner')\n"
                  "open('deployment/private/inner/partial', 'w').write('half')\n"
                  "os.chmod('deployment/private', 0)\nos.kill(os.getppid(), signal.SIGKILL)\n"
                  "os.kill(os.getpid(), signal.SIGKILL)\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": killed + UPDATE_PINS_TAIL},
                             "chore: a pin script that is killed mid-run")
        deployment, base = self.store(self.remote)
        reclaimed = []

        def root(path):
            reclaimed.append(path)
            return as_root_would(path)

        killing = replace(deployment, reclaim_root=root)
        root_area = self.workdir()
        with self.assertRaisesRegex(DeployRepoError, "did not succeed"), killing.scratch(root_area) as workdir:
            killing.prepare(base, self.move, workdir)
        self.assertEqual([path.name for path in reclaimed], ["deployment"])
        self.assertEqual(list(root_area.iterdir()), [], "the bounded scratch is free again")
        # A reclaim that fails never hides the script's own failure and receipt: it is noted on them.
        with self.assertRaisesRegex(DeployRepoError, "update-pins.py .* did not succeed") as failed:
            replace(deployment, reclaim_root=lambda path: False).prepare(base, self.move, self.workdir())
        self.assertIsNotNone(failed.exception.receipt)
        self.assertEqual(failed.exception.cleanup, ["could not reclaim deployment from the scratch area"])
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": UPDATE_PINS_TAIL}, "chore: the plain script")
        deployment, base = self.store(self.remote)
        with deployment.scratch(root_area) as workdir:
            prepared = deployment.prepare(base, self.move, workdir)
        tree = git("ls-tree", "-r", "--name-only", prepared.commit, cwd=deployment.store).split()
        self.assertFalse([name for name in tree if "private" in name or "partial" in name])
        self.assertEqual(list(root_area.iterdir()), [])

    def test_every_reclaim_runs_and_the_first_failure_is_raised_when_nothing_else_failed(self):
        deployment, _ = self.store(self.remote)
        tried = []

        def refuse(path):
            tried.append(path.name)
            return False

        root = self.workdir()
        first, second = root / "first", root / "second"
        for path in (first, second):
            (path / "closed").mkdir(parents=True)
            (path / "closed").chmod(0)
        with self.assertRaisesRegex(DeployRepoError, "could not reclaim first") as failed:
            with replace(deployment, reclaim_root=refuse).reclaiming(first, second):
                pass
        self.assertEqual(tried, ["first", "second"], "the second is reclaimed even though the first failed")
        self.assertEqual(failed.exception.cleanup, ["could not reclaim second from the scratch area"])
        for path in (first, second):
            (path / "closed").chmod(0o700)

    def test_a_reclaim_failure_is_raised_even_inside_a_callers_exception_handler(self):
        # An exception the caller is handling is not the block's: a block that succeeded still raises its reclaim
        # failure, and an unexpected error from one reclaim neither skips the next nor escapes as itself.
        deployment, _ = self.store(self.remote)
        tried = []

        def refuse(path):
            tried.append(path.name)
            if path.name == "first":
                raise RuntimeError("fixture")
            return False

        root = self.workdir()
        first, second = root / "first", root / "second"
        for path in (first, second):
            (path / "closed").mkdir(parents=True)
            (path / "closed").chmod(0)
        self.addCleanup(lambda: [(path / "closed").chmod(0o700) for path in (first, second)])
        try:
            raise KeyError("handled by the caller")
        except KeyError:
            with self.assertRaisesRegex(DeployRepoError, "could not reclaim first .*RuntimeError") as failed:
                with replace(deployment, reclaim_root=refuse).reclaiming(first, second):
                    pass
        self.assertEqual(tried, ["first", "second"])
        self.assertEqual(failed.exception.cleanup, ["could not reclaim second from the scratch area"])
        # The block's own error is what the caller sees, with every reclaim failure noted on it.
        tried.clear()
        with self.assertRaisesRegex(ValueError, "the block's") as failed:
            with replace(deployment, reclaim_root=refuse).reclaiming(first, second):
                raise ValueError("the block's")
        self.assertEqual(tried, ["first", "second"])
        self.assertEqual(len(failed.exception.__notes__), 2)

    def test_the_root_reclaim_can_write_only_the_parent_and_never_follows_or_crosses_filesystems(self):
        launches = []

        def spawn(argv, **options):
            launches.append(argv)
            return client(argv, **options)

        self.assertTrue(reclaim_as_root(Path("/srv/scratch/deployment-x/deployment"), spawn=spawn, run=Units()))
        [argv] = launches
        self.assertEqual(unit_command(argv), ("/usr/bin/rm", "-rf", "--one-file-system", "--",
                                                        "/srv/scratch/deployment-x/deployment"))
        for setting in ("ProtectSystem=strict", "PrivateNetwork=yes", "ReadWritePaths=/srv/scratch/deployment-x",
                        "CapabilityBoundingSet=CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER"):
            self.assertIn(f"--property={setting}", argv)
        self.assertFalse(any(arg.startswith(("--property=User=", "--property=DynamicUser=")) for arg in argv))

    def test_every_pin_must_be_a_commit_its_store_holds_before_any_script_runs(self):
        deployment, base = self.store(self.remote)
        for update, name in ((move(self.candidate, "e" * 40), "stargate"), (move("e" * 40, self.fx.st2), "subspace")):
            with self.subTest(name=name):
                workdir = self.workdir()
                with self.assertRaisesRegex(DeployRepoError, f"is not a commit the {name} store holds"):
                    deployment.prepare(base, update, workdir)
                self.assertEqual(list(workdir.iterdir()), [], "refused before any script or mirror")

    def test_a_pin_script_that_removes_pins_json_is_named(self):
        gone = "import os\nos.remove('deployment/pins.json')\n"
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": gone}, "chore: a pin script that removes the pins")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins.json is missing"):
            deployment.prepare(base, self.move, self.workdir())

    def test_a_script_cannot_move_a_pin_to_another_repository(self):
        script = ('import json\np = json.load(open("deployment/pins.json"))\n'
                  'p["stargate"]["repository"] = "elsewhere/stargate"\n'
                  'json.dump(p, open("deployment/pins.json", "w"))\n')
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": UPDATE_PINS_TAIL + "\n" + script},
                             "chore: a pin script that changes a repository")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "pins for stargate after update-pins.py --stargate"):
            deployment.prepare(base, self.move, self.workdir())

    def test_the_base_must_be_a_full_commit(self):
        deployment, base = self.store(self.remote)
        for named in ("main", base[:12], "refs/heads/main"):
            with self.subTest(base=named), self.assertRaisesRegex(DeployRepoError, "base must be a full commit"):
                deployment.prepare(named, self.move, self.workdir())

    def test_a_template_file_and_directory_can_replace_each_other(self):
        deployment, base = self.store(self.remote)
        scaffolded = deployment.prepare(base, self.move, self.workdir())
        git("push", "--quiet", str(self.remote), f"{scaffolded.commit}:refs/heads/main", cwd=deployment.store)
        inside = f"{TEMPLATE_HELPER}/run.sh"
        for version, files, present, absent in (
                ("1.2.0", {TEMPLATE_HELPER: None, inside: "#!/bin/sh\necho run\n"}, f"{HELPER}/run.sh", None),
                ("1.3.0", {inside: None, TEMPLATE_HELPER: "#!/bin/sh\necho helper three\n"}, HELPER,
                 f"{HELPER}/run.sh")):
            with self.subTest(version=version):
                release = self.fx.release(version, files)
                deployment, base = self.store(self.remote)
                prepared = deployment.prepare(base, move(release, self.fx.st2, tag(version), "v0.2.0"),
                                              self.workdir())
                self.assertEqual(prepared.kept, {})
                files = git("ls-tree", "-r", "--name-only", prepared.commit, cwd=deployment.store).splitlines()
                self.assertIn(present, files)
                if absent:
                    self.assertNotIn(absent, files)
                git("push", "--quiet", str(self.remote), f"{prepared.commit}:refs/heads/main", cwd=deployment.store)

    def test_the_scratch_area_and_its_exports_are_shared_with_the_check_group_only(self):
        group = next((gid for gid in os.getgroups() if gid != os.getgid()), os.getgid())
        deployment, base = self.store(self.remote)
        deployment = replace(deployment, check_group=group)
        with deployment.scratch(self.root) as workdir:
            exported = deployment.export(base, workdir, "deployment").tree
            (exported / "link").symlink_to("pins.json")
            deployment.share(exported)
            modes = {}
            for folder, dirs, files in os.walk(workdir):
                for path in (Path(folder), *(Path(folder) / name for name in (*dirs, *files))):
                    info = os.lstat(path)
                    if not stat.S_ISLNK(info.st_mode):
                        self.assertEqual((info.st_uid, info.st_gid), (os.getuid(), group), path)
                        modes[path.relative_to(workdir).as_posix()] = stat.S_IMODE(info.st_mode)
        self.assertFalse(workdir.exists(), "removed after its run")
        self.assertEqual(modes["."], 0o750)
        self.assertEqual(modes["deployment"], 0o750)
        self.assertEqual(modes["deployment/pins.json"], 0o640)
        self.assertEqual(set(modes.values()) - {0o750, 0o640}, set(), "nothing for other users")

    def test_a_script_trusts_exactly_the_repository_it_reads(self):
        workdir = self.workdir()
        mirror = workdir / "tags" / "odd \"name\".git"
        git("init", "--quiet", "--bare", str(mirror))
        setting = trust_file(workdir, "tags-subspace", mirror)
        name, _, config = setting.partition("=")
        self.assertEqual(name, "GIT_CONFIG_GLOBAL")
        self.assertEqual(os.stat(config).st_mode & 0o777, 0o440, "read by the check group, no one else")
        listed = subprocess.run(("git", "config", "--file", config, "--get-all", "safe.directory"),
                                capture_output=True, text=True, check=True).stdout
        self.assertEqual(listed, f"{mirror.resolve()}\n", "one exact path, no wildcard")

    def test_a_script_as_another_user_reads_a_tag_mirror_it_does_not_own(self):
        # Git refuses a repository another user owns ("dubious ownership") unless global configuration trusts it.
        setpriv = Path("/usr/bin/setpriv")
        if os.geteuid() != 0 or not setpriv.exists():
            self.skipTest("needs root and setpriv to run Git as a distinct UID")
        workdir = self.workdir()
        for path in (self.root, workdir):
            path.chmod(0o755)
        mirror = workdir / "tags" / "subspace.git"
        git("init", "--quiet", "--bare", str(mirror))
        git("--git-dir", str(mirror), "fetch", "--quiet", "--no-tags", str(self.sources["subspace"]), self.fx.base)
        git("--git-dir", str(mirror), "tag", "v1", self.fx.base)
        command = (str(setpriv), "--reuid=65534", "--regid=65534", "--clear-groups", "/usr/bin/env", "-i",
                   "HOME=/nonexistent")
        # Run from workdir, which UID 65534 can enter, not from the checkout, which may be private.
        refused = subprocess.run((*command, "git", "ls-remote", "--tags", str(mirror)), capture_output=True, text=True,
                                 cwd=workdir)
        self.assertIn("dubious ownership", refused.stderr)
        env = trust_file(workdir, "tags-subspace", mirror)
        deployment, _ = self.store(self.remote)
        replace(deployment, check_group=65534).share(workdir / "git-config")
        trusted = subprocess.run((*command, env, "git", "ls-remote",
                                  "--tags", str(mirror)), capture_output=True, text=True, cwd=workdir)
        self.assertEqual(trusted.returncode, 0, trusted.stderr)
        self.assertIn("refs/tags/v1", trusted.stdout)

    def test_checks_run_on_private_copies_of_one_read_only_export(self):
        self.fx.commit_files(self.remote, {CHECKS: json.dumps({"checks": [
            {"name": "first", "run": ["sh", "-c", "mkdir build && echo left > build/out"], "timeoutSeconds": 10},
            {"name": "second", "run": ["sh", "-c", "test ! -e build && mkdir build"], "timeoutSeconds": 10}]})},
            "chore: two checks that write build output")
        deployment, base = self.store(self.remote)
        seen = []

        def record(check, worktree, *, private_copy=False, writable=None):
            if check.name in ("first", "second"):
                script = worktree / "scripts" / "update-pins.py"
                seen.append((worktree, private_copy, os.stat(worktree).st_mode & 0o777,
                             os.stat(worktree / "pins.json").st_mode & 0o777, os.stat(script).st_mode & 0o777))
            return run_locally(check, worktree, private_copy=private_copy)

        prepared = replace(deployment, run_check=record).prepare(base, self.move, self.workdir())
        self.assertEqual([(receipt.name, receipt.exit_code) for receipt in prepared.receipts[-2:]],
                         [("first", 0), ("second", 0)])
        mode = git("ls-tree", prepared.commit, "scripts/update-pins.py", cwd=deployment.store).split()[0]
        (first, *_), (second, *_) = seen
        self.assertEqual(first, second, "one export serves every check")
        for worktree, private_copy, directory, data, script in seen:
            self.assertIs(private_copy, True, "each check works in a copy of its own, never in the export")
            self.assertEqual((directory, data), (0o750, 0o640), "readable by the check user, writable by no one else")
            self.assertEqual(script, 0o750 if mode == "100755" else 0o640)
        self.assertFalse(first.exists(), "the export is removed once the checks have run")

    def test_a_check_copy_never_changes_modes_through_a_link(self):
        secret, private = self.root / "secret.txt", self.root / "private-dir"
        secret.write_text("not the deployment's\n")
        secret.chmod(0o600)
        private.mkdir(mode=0o700)
        work = self.workdir() / "clone"
        git("clone", "--quiet", str(self.remote), str(work))
        for link, target in (("outside", secret), ("outside-dir", private)):
            (work / link).symlink_to(target)
            git("add", link, cwd=work)
            git("commit", "--quiet", "-m", f"chore: a link to {target.name}", cwd=work)
            commit = git("rev-parse", "HEAD", cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            deployment, _ = self.store(self.remote)
            with self.subTest(link=link), self.assertRaisesRegex(DeployRepoError, f"{link} is not a regular file"):
                deployment.checks(commit, self.workdir())
            git("rm", "--quiet", link, cwd=work)
            git("commit", "--quiet", "-m", f"chore: drop {link}", cwd=work)
        self.assertEqual((secret.stat().st_mode & 0o777, private.stat().st_mode & 0o777), (0o600, 0o700))

    def test_a_new_template_file_the_deployment_ignores_is_kept_for_review(self):
        self.fx.commit_files(self.remote, {".gitignore": "scripts/new-helper.sh\n"}, "chore: ignore the helper")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        reason = "the deployment's .gitignore leaves it out, so it would not be committed"
        self.assertEqual(prepared.kept, {HELPER: reason})
        self.assertIn(f"Left for review: {HELPER} ({reason}).", prepared.body)
        files = git("ls-tree", "-r", "--name-only", prepared.commit, cwd=deployment.store).splitlines()
        self.assertNotIn(HELPER, files)

    def test_the_release_s_own_ignore_rules_decide_what_is_left_out(self):
        deployment, base = self.store(self.remote)
        scaffolded = deployment.prepare(base, self.move, self.workdir())
        git("push", "--quiet", str(self.remote), f"{scaffolded.commit}:refs/heads/main", cwd=deployment.store)
        ignore, readme = "deployment-repo/template/.gitignore", "deployment-repo/template/.cache/README"
        for version, files, kept, present in (
                ("1.2.0", {ignore: "/.cache/\n"}, {}, ".gitignore"),
                # .cache/README sorts before .gitignore: the old rule ignores it, the release's new one does not.
                ("1.3.0", {ignore: "# nothing ignored\n", readme: "cache notes\n"}, {}, ".cache/README")):
            with self.subTest(version=version):
                release = self.fx.release(version, files)
                deployment, base = self.store(self.remote)
                prepared = deployment.prepare(base, move(release, self.fx.st2, tag(version), "v0.2.0"),
                                              self.workdir())
                self.assertEqual(prepared.kept, kept)
                self.assertIn(present, git("ls-tree", "-r", "--name-only", prepared.commit,
                                           cwd=deployment.store).splitlines())
                git("push", "--quiet", str(self.remote), f"{prepared.commit}:refs/heads/main", cwd=deployment.store)

    def test_an_update_that_changes_nothing_is_unchanged_even_with_a_broken_manifest(self):
        self.fx.commit_files(self.remote, {CHECKS: "not json\n"}, "chore: a broken manifest")
        deployment, base = self.store(self.remote)
        same = move(self.fx.base, self.fx.st1, tag("1.0.0"), "v0.1.0")
        self.assertIsInstance(deployment.prepare(base, same, self.workdir()), Unchanged)

    def test_a_file_the_agent_kit_writes_and_the_deployment_ignores_is_named(self):
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": AGENT_KIT, ".gitignore": "agent-kit/\n"},
                             "chore: an agent kit whose output is ignored")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        self.assertEqual(prepared.kept["agent-kit/synced.txt"], IGNORED)
        self.assertIn(f"Left for review: agent-kit/synced.txt ({IGNORED}).", prepared.body)

    def test_a_release_gitignore_that_ignores_itself_is_named(self):
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            git("clone", "--quiet", str(self.fx.subspace_oss), work)
            ignore = Path(work) / "deployment-repo/template/.gitignore"
            ignore.write_text(".gitignore\n")
            git("add", "--force", str(ignore.relative_to(work)), cwd=work)  # Git itself refuses an ignored path
            git("commit", "--quiet", "-m", "release 1.2.0", cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            release = git("rev-parse", "HEAD", cwd=work)
        git("tag", "-a", "-m", "Subspace 1.2.0", tag("1.2.0"), release, cwd=self.fx.subspace_oss)
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, move(release, self.fx.st2, tag("1.2.0"), "v0.2.0"), self.workdir())
        self.assertEqual(prepared.kept[".gitignore"], IGNORED)
        self.assertNotIn(".gitignore", git("ls-tree", "-r", "--name-only", prepared.commit,
                                           cwd=deployment.store).splitlines())

    def test_a_repair_that_writes_an_ignored_file_is_refused(self):
        self.fx.commit_files(self.remote, {".gitignore": "*.log\n"}, "chore: ignore logs")
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        with self.assertRaisesRegex(DeployRepoError, "ignores, which would not be committed: debug.log"):
            deployment.add_fix(prepared, self.workdir(), lambda tree: (tree / "debug.log").write_text("x"), "logs")
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=deployment.store), prepared.commit)

    def test_the_manifest_is_read_from_the_commit_with_every_old_refusal(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())
        work = self.workdir() / "clone"
        git("clone", "--quiet", str(deployment.store), str(work))
        git("checkout", "--quiet", prepared.branch, cwd=work)

        def commit(change, title):
            change()
            git("add", "--all", cwd=work)
            git("-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "--quiet", "-m", title, cwd=work)
            git("push", "--quiet", "origin", f"HEAD:refs/heads/probe-{len(title)}", cwd=work)
            return git("rev-parse", "HEAD", cwd=work)

        manifest = work / CHECKS
        git("rm", "--quiet", CHECKS, cwd=work)
        missing = commit(lambda: None, "no manifest")
        self.assertEqual(deployment.manifest(missing), (), "an absent manifest declares no checks")
        cases = (
            (lambda: manifest.write_text(" " * (64 * 1024 + 1)), "larger than"),
            (lambda: manifest.write_bytes(b"\xff\xfe"), "not UTF-8"),
            (lambda: manifest.symlink_to("../pins.json"), "not a regular file"),
        )
        for change, message in cases:
            if manifest.exists() or manifest.is_symlink():
                manifest.unlink()
            manifest.parent.mkdir(exist_ok=True)
            with self.subTest(message=message):
                head = commit(change, message)
                with self.assertRaisesRegex(DeployRepoError, f"check manifest: .*{message}"):
                    deployment.manifest(head)

    def test_a_repair_that_breaks_the_check_manifest_is_refused(self):
        deployment, base = self.store(self.remote)
        prepared = deployment.prepare(base, self.move, self.workdir())

        def break_manifest(tree):
            (tree / CHECKS).write_text("not json\n")

        with self.assertRaisesRegex(DeployRepoError, "check manifest"):
            deployment.add_fix(prepared, self.workdir(), break_manifest, "a repair with a broken manifest")
        self.assertEqual(git("rev-parse", f"refs/heads/{prepared.branch}", cwd=deployment.store), prepared.commit)

    def test_a_nested_repository_is_never_staged(self):
        nested = ("import os, subprocess\nif not os.path.isdir('deployment/nested'):\n"
                  "    os.makedirs('deployment/nested')\n"
                  "    run = lambda *a: subprocess.run(['git', '-C', 'deployment/nested', *a], check=True)\n"
                  "    run('init', '-q'); open('deployment/nested/f', 'w').write('x')\n"
                  "    run('add', 'f')\n"
                  "    run('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-qm', 'x')\n")
        self.fx.commit_files(self.remote, {"scripts/update-pins.py": nested + UPDATE_PINS_TAIL},
                             "chore: a pin script that nests a repository")
        deployment, base = self.store(self.remote)
        with self.assertRaisesRegex(DeployRepoError, "other than regular files"):
            deployment.prepare(base, self.move, self.workdir())

    def test_object_settings_are_written_canonically(self):
        first, _ = self.store(self.remote)
        second, base = self.store(self.remote)
        one = first.prepare(base, self.move, self.workdir(), settings={("stargate", "limits"): {"b": 1, "a": 2}})
        two = second.prepare(base, self.move, self.workdir(), settings={("stargate", "limits"): {"a": 2, "b": 1}})
        self.assertEqual((one.branch, one.commit), (two.branch, two.commit))


class TemplateActionTest(unittest.TestCase):
    def test_the_decision_table(self):
        old, new = Text("old", "100644", "1" * 40), Text("text", "100644", "2" * 40)
        same, modified = Present("100644", "1" * 40), "locally modified since it was scaffolded"
        for old_source, new_source, current, expected in (
            (old, new, same, Write(b"text", "100644")),
            (old, Missing(), same, Delete()),
            (Missing(), new, Absent(), Write(b"text", "100644")),
            (old, new, Present("100644", "9" * 40), Keep(modified)),
            (old, new, Present("100755", "1" * 40), Keep(modified)),
            (Missing(), new, same, Keep(modified)),
            (old, new, Absent(), Keep(modified)),
            (old, new, Blocked("f", True), Keep("a directory is where the template file goes")),
            (old, new, Blocked("scripts", False), Keep("scripts is a file where the template needs a directory")),
            (old, new._replace(text="x @@API_URL@@"), same, Keep("the template file has placeholders to fill")),
            (old, Unusable("f is not UTF-8 text"), same, Keep("f is not UTF-8 text")),
            (Unusable("the template file is not a regular file"), new, same,
             Keep("the template file is not a regular file")),
        ):
            with self.subTest(old=old_source, new=new_source, current=current):
                self.assertEqual(template_action(old_source, new_source, current), expected)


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
        preserved, remaining = preserve_defaults(before, validate(inputs), inputs, validate, {})
        self.assertEqual((preserved, remaining), ({("stargate", "exampleTimeout"): 30}, {}))
        deployment, base = self.store(self.fx.fleet_deployment(inputs))
        update = move(candidate, self.fx.st2, tag("1.1.0"), "v0.2.0")
        prepared = deployment.prepare(base, update, self.workdir(), settings=preserved)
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
# Numeric IDs for the cross-user test: the check group, the sandbox user that runs the scripts, and an unrelated
# user. None needs an account; the kernel checks the numbers.
CHECK_GID, SANDBOX_UID, UNRELATED_UID, NOGROUP = 64999, 64998, 64997, 65534
ROOT_ONLY = ("needs root to run scripts as another user; on a guest, from the repository root: sudo python3 -B "
             "subspace-installer/tests/engineer_deploy_repo_test.py CrossUserScriptTest -v")


@unittest.skipUnless(os.geteuid() == 0, ROOT_ONLY)
class CrossUserScriptTest(Fixture):
    """The deployment's scripts as a distinct user in the check group, as the check unit runs them: they change only
    their projection, the Engineer takes the result back as its own, and an unrelated user reaches none of it."""

    def setUp(self):
        super().setUp()
        self.root.chmod(0o711)  # Only the scratch area's own modes keep other users out.
        self.candidate = self.fx.clean_release()
        self.remote = self.fx.fleet_deployment()
        self.fx.commit_files(self.remote, {"scripts/agent-kit.py": AGENT_KIT}, "chore: add the agent kit")
        self.denied, self.engineer_copies = [], []

    @staticmethod
    def become(uid, groups, umask):
        def switch():
            os.setgroups(groups)
            os.setgid(NOGROUP)
            os.setuid(uid)
            os.umask(umask)
        return switch

    def run_as(self, check, worktree, *, writable=None, private_copy=False):
        """The check unit's run: the sandbox user, the check group as a supplementary group, and its UMask."""
        if writable is None:  # The checks: the scripts' results are already the Engineer's own.
            for folder, dirs, files in os.walk(self.private_copy()):
                for path in (Path(folder), *(Path(folder) / name for name in (*dirs, *files))):
                    info = os.lstat(path)
                    self.assertEqual((info.st_uid, info.st_gid), (0, CHECK_GID), path)
                    self.assertIn(stat.S_IMODE(info.st_mode), (0o750, 0o640), path)
                    self.engineer_copies.append(path)
        self.assertEqual(private_copy, writable is None)
        if private_copy:
            target = Path(tempfile.mkdtemp(dir=self.root))
            os.chown(target, SANDBOX_UID, NOGROUP)
            command = ('/bin/sh', '-c', 'cp -R -- . "$0"/ && cd "$0" && exec "$@"', str(target), *check.run)
        else:
            command = check.run
        done = subprocess.run(command, cwd=worktree, capture_output=True, text=True, timeout=check.timeout_seconds,
                              env={"PATH": os.environ["PATH"], "HOME": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"},
                              preexec_fn=self.become(SANDBOX_UID, [CHECK_GID], 0o007 if writable else 0o077))
        if writable is not None:
            peek = subprocess.run(["/bin/cat", str(writable / "pins.json")], capture_output=True,
                                  preexec_fn=self.become(UNRELATED_UID, [], 0o077))
            self.assertNotEqual(peek.returncode, 0, "an unrelated user cannot read the projection")
            self.denied.append(check.name)
        return CheckReceipt(check.name, "exited", done.returncode, 0.0, tail=done.stdout + done.stderr)

    def private_copy(self):
        copy, = self.deployment.private.glob("deployment-*/deployment")
        return copy

    def test_scripts_as_another_user_update_pins_and_sync_the_kit_into_an_engineer_owned_copy(self):
        deployment, base = self.store(self.remote)
        self.deployment = deployment = replace(deployment, run_check=self.run_as, check_group=CHECK_GID)
        with deployment.scratch(self.root) as workdir:
            prepared = deployment.prepare(base, move(self.candidate, self.fx.st2, tag("1.1.0"), "v0.2.0"), workdir)
        self.assertEqual(self.denied, ["update-pins-subspace", "update-pins-stargate", "agent-kit"])
        pins = json.loads(self.shown(deployment, prepared.commit, "pins.json"))
        self.assertEqual((pins["subspace"]["commit"], pins["stargate"]["commit"]), (self.candidate, self.fx.st2))
        self.assertEqual(self.shown(deployment, prepared.commit, "agent-kit/synced.txt"), self.candidate)
        self.assertTrue(any(path.parts[-2:] == ("agent-kit", "synced.txt") for path in self.engineer_copies),
                        "the file the kit made is checked as the Engineer's own")


UPDATE_PINS_TAIL = (Path(__file__).resolve().parents[2] / "deployment-repo/template/scripts/update-pins.py").read_text()


if __name__ == "__main__":
    unittest.main()
