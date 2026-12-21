#!/usr/bin/env python3
"""Prove each update fixture shows the behaviour it claims, so the update tests can rely on it."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_update_fixture import (  # noqa: E402
    KIT_FIX, PORT, RESOLUTION, RUNTIME, TEMPLATE_HELPER, FakeDecisionsAPI, LocalForge, ResponseLost, ScriptedModel,
    UPDATE_PINS, UpdateFixture, load_runtime, passed, run_checks, tag)
from engineer_inventory_fixture import GIT_ENV, git, url  # noqa: E402


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


update_pins = load("update_pins", UPDATE_PINS)


class FixtureTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fx = UpdateFixture(self.temp.name)

    def tags(self, repository):
        """{tag: commit} at repository (oss/subspace or oss/stargate), as the template's update-pins.py reads them."""
        with patch.dict(os.environ, self.fx.update_pins_env()):
            return update_pins.remote_tags(repository)

    def pin(self, commit):
        """The (STARGATE_RELEASE, STARGATE_REF) pair the fixture runtime.py at commit recommends."""
        runtime = load_runtime(self.fx.subspace_oss, commit)
        return runtime["STARGATE_RELEASE"], runtime["STARGATE_REF"]

    def clone(self, remote, ref="main"):
        work = tempfile.mkdtemp(dir=self.fx.root)
        git("clone", "--quiet", str(remote), work)
        git("checkout", "--quiet", ref, cwd=work)
        return work

    def merge(self, work, commit):
        """Merge commit into work's checkout as the integration does: (exit, conflicted paths)."""
        git("fetch", "--quiet", url(self.fx.subspace_oss), commit, cwd=work)
        done = subprocess.run(["git", "merge", "--no-ff", "--no-edit", "FETCH_HEAD"], cwd=work, env=GIT_ENV,
                              capture_output=True, text=True)
        return done.returncode, git("diff", "--name-only", "--diff-filter=U", cwd=work).split()

    def write(self, work, files):
        for name, text in files.items():
            Path(work, name).write_text(text)


class ReleaseTests(FixtureTestCase):
    def test_release_tags_are_annotated_and_name_their_stargate(self):
        self.fx.clean_release()
        listed = git("ls-remote", "--tags", url(self.fx.subspace_oss))
        for version in ("1.0.0", "1.0.1", "1.1.0"):
            self.assertIn(f"refs/tags/{tag(version)}^{{}}", listed)  # annotated: ls-remote peels it
        self.assertEqual(self.tags("oss/subspace")[tag("1.0.0")], self.fx.base)
        self.assertEqual(self.pin(self.fx.base), ("v0.1.0", self.fx.st1))
        self.assertEqual(self.pin(self.tags("oss/subspace")[tag("1.1.0")]), ("v0.2.0", self.fx.st2))
        self.assertEqual({name: self.tags("oss/stargate")[name] for name in ("v0.1.0", "v0.2.0")}, self.fx.stargate)

    def test_skipped_release_is_inside_the_range_and_one_installer_file_changes(self):
        v110 = self.fx.clean_release()
        oss = self.fx.subspace_oss
        git("merge-base", "--is-ancestor", self.fx.releases["1.0.1"], v110, cwd=oss)  # raises unless an ancestor
        changed = git("diff", "--name-only", self.fx.base, v110, cwd=oss).split()
        self.assertEqual(sorted(changed), sorted(["README.md", RUNTIME, TEMPLATE_HELPER]))
        self.assertEqual([path for path in changed if path.startswith("subspace-installer/")], [RUNTIME])

    def test_moved_tag_names_a_new_commit_and_keeps_the_old_one(self):
        first = self.fx.clean_release()
        moved = self.fx.move_tag("1.1.0")
        self.assertNotEqual(first, moved)
        self.assertEqual(self.tags("oss/subspace")[tag("1.1.0")], moved)
        git("merge-base", "--is-ancestor", first, moved, cwd=self.fx.subspace_oss)


class DeploymentTests(FixtureTestCase):
    def test_two_pins_move_with_the_real_update_pins_script(self):
        work = self.clone(self.fx.fleet_deployment())
        self.fx.clean_release()
        pins = json.loads(Path(work, "pins.json").read_text())
        self.assertEqual({name: (pin["release"], pin["commit"]) for name, pin in pins.items()},
                         {"subspace": (tag("1.0.0"), self.fx.base), "stargate": ("v0.1.0", self.fx.st1)})
        self.assertTrue(passed(run_checks(work)))
        subprocess.run([sys.executable, "-B", "scripts/update-pins.py"], cwd=work, env=self.fx.update_pins_env(),
                       check=True, capture_output=True)
        pins = json.loads(Path(work, "pins.json").read_text())
        self.assertEqual({name: (pin["release"], pin["commit"]) for name, pin in pins.items()},
                         {"subspace": (tag("1.1.0"), self.fx.releases["1.1.0"]), "stargate": ("v0.2.0", self.fx.st2)})

    def test_synced_template_helper_fails_the_kit_check_until_fixed(self):
        work = self.clone(self.fx.fleet_deployment())
        helper = git("show", f"{self.fx.clean_release()}:{TEMPLATE_HELPER}", cwd=self.fx.subspace_oss)
        Path(work, "scripts/new-helper.sh").write_text(helper)  # as an agent-kit sync of v1.1.0 would
        failed = run_checks(work)
        self.assertFalse(passed(failed))
        self.assertIn("new-helper.sh", failed[0]["output"])
        self.write(work, KIT_FIX)
        self.assertTrue(passed(run_checks(work)))

    def test_private_stargate_commit_exists_only_in_the_fork(self):
        fork, private = self.fx.stargate_fork()
        git("cat-file", "-e", f"{private}^{{commit}}", cwd=fork)
        absent = subprocess.run(["git", "cat-file", "-e", f"{private}^{{commit}}"], cwd=self.fx.stargate_oss,
                                env=GIT_ENV, capture_output=True)
        self.assertNotEqual(absent.returncode, 0)
        self.assertEqual(git("config", "uploadpack.allowFilter", cwd=fork), "true")  # partial fetches, as upstream


class ForkTests(FixtureTestCase):
    def test_fork_head_passes_its_checks_and_carries_a_local_commit(self):
        work = self.clone(self.fx.fork)
        self.assertEqual(git("rev-parse", "HEAD", cwd=work), self.fx.private)
        self.assertEqual(git("rev-parse", "HEAD^", cwd=work), self.fx.base)
        self.assertTrue(passed(run_checks(work)))

    def test_conflicting_release_conflicts_and_the_scripted_resolution_passes(self):
        work = self.clone(self.fx.fork)
        code, conflicted = self.merge(work, self.fx.conflicting_release())
        self.assertNotEqual(code, 0)
        self.assertEqual(conflicted, ["policy/rules.py"])
        self.write(work, RESOLUTION)
        git("commit", "--quiet", "-am", "resolve", cwd=work)
        self.assertEqual([(result["name"], result["exit"]) for result in run_checks(work)],
                         [("local-rule", 0), ("upstream", 0)])

    def test_breaking_release_merges_cleanly_but_fails_only_the_fork_test(self):
        candidate = self.fx.breaking_release()
        upstream = self.clone(self.fx.subspace_oss, candidate)
        subprocess.run([sys.executable, "-B", "tests/upstream_test.py"], cwd=upstream, check=True)
        work = self.clone(self.fx.fork)
        self.assertEqual(self.merge(work, candidate), (0, []))
        self.assertEqual([(result["name"], result["exit"] != 0) for result in run_checks(work)],
                         [("local-rule", True), ("upstream", False)])
        self.write(work, PORT)
        self.assertTrue(passed(run_checks(work)))

    def test_newer_release_follows_the_integrated_one(self):
        v110 = self.fx.conflicting_release()
        v120 = self.fx.newer_release()
        self.assertEqual(git("rev-parse", f"{v120}^", cwd=self.fx.subspace_oss), v110)
        self.assertEqual(self.tags("oss/subspace")[tag("1.2.0")], v120)


class SettingsTests(FixtureTestCase):
    inputs = {"irc": {"auth": "password"}}

    def validate(self, commit, config):
        return load_runtime(self.fx.subspace_oss, commit)["validate"](config, {}, check_files=False)

    def test_changed_default_can_be_kept_explicitly(self):
        candidate = self.fx.default_change_release()
        old, new = self.validate(self.fx.base, self.inputs), self.validate(candidate, self.inputs)
        self.assertEqual((old["stargate"]["exampleTimeout"], new["stargate"]["exampleTimeout"]), (30, 10))
        kept = self.validate(candidate, {**self.inputs, "stargate": {"exampleTimeout": 30}})
        self.assertEqual(kept, old)

    def test_incompatible_change_leaves_two_genuine_choices(self):
        candidate = self.fx.incompatible_release()
        runtime = load_runtime(self.fx.subspace_oss, candidate)
        with self.assertRaises(runtime["Invalid"]):
            runtime["validate"](self.inputs, {})
        with self.assertRaises(runtime["Invalid"]):
            runtime["validate"]({"irc": {"auth": "certificate"}}, {})  # certificate needs its bundle
        certificate = {"irc": {"auth": "certificate", "certificateBundle": "/etc/example/irc.pem"}}
        self.assertEqual(self.validate(candidate, certificate)["irc"]["auth"], "certificate")
        self.assertEqual(self.validate(self.fx.base, self.inputs)["irc"]["auth"], "password")  # keep the release


class ForgeTests(FixtureTestCase):
    def setUp(self):
        super().setUp()
        self.forge = LocalForge(self.fx.root / "forge", {"example-org/subspace": self.fx.fork})

    def branch(self, files, message, branch="engineer/upstream-subspace-example"):
        work = self.clone(self.fx.fork)
        git("checkout", "--quiet", "-b", branch, cwd=work)
        self.write(work, files)
        git("add", ".", cwd=work)
        git("commit", "--quiet", "-m", message, cwd=work)
        self.forge.push(work, "example-org/subspace", branch)
        return work

    def test_pushes_are_recorded_and_never_forced(self):
        work = self.branch({"notes.txt": "one\n"}, "one")
        git("commit", "--quiet", "--amend", "-m", "rewritten", cwd=work)
        with self.assertRaises(subprocess.CalledProcessError):
            self.forge.push(work, "example-org/subspace", "engineer/upstream-subspace-example")
        self.assertEqual(len(self.forge.load()["pushes"]), 1)

    def test_find_by_head_survives_a_lost_create_and_refuses_a_duplicate(self):
        self.branch({"notes.txt": "one\n"}, "one")
        self.forge.lose_next_create = True
        with self.assertRaises(ResponseLost):
            self.forge.create("example-org/subspace", "engineer/upstream-subspace-example", "main", "Update", "body")
        found = self.forge.find("example-org/subspace", "engineer/upstream-subspace-example")
        self.assertEqual(found["number"], 1)
        with self.assertRaises(ValueError):
            self.forge.create("example-org/subspace", "engineer/upstream-subspace-example", "main", "Update", "body")
        self.assertEqual(len(self.forge.pulls()), 1)

    def test_ci_runs_the_head_checks(self):
        self.branch({"tests/local_rule_test.py": "raise SystemExit(1)\n"}, "break the local test")
        pull = self.forge.create("example-org/subspace", "engineer/upstream-subspace-example", "main", "Update", "")
        run = self.forge.run_ci("example-org/subspace", pull["number"])
        self.assertEqual(run["conclusion"], "failure")
        self.assertEqual(self.forge.find_number("example-org/subspace", 1)["ci"], [run])

    def test_merge_commit_and_squash(self):
        trailer = "Upstream-Commit: " + self.fx.base
        for number, method in enumerate(("merge", "squash"), 1):
            with self.subTest(method=method):
                branch = f"engineer/{method}"
                self.branch({f"{method}.txt": "x\n"}, f"feat: {method}\n\n{trailer}", branch)
                self.forge.create("example-org/subspace", branch, "main", method, "")
                merged = self.forge.merge("example-org/subspace", number, method)
                parents = git("rev-list", "--parents", "-n1", merged, cwd=self.fx.fork).split()[1:]
                self.assertEqual(len(parents), 2 if method == "merge" else 1)
                self.assertIn(trailer, git("log", "-1", "--format=%B", merged, cwd=self.fx.fork) if method == "squash"
                              else git("log", "-1", "--format=%B", parents[1], cwd=self.fx.fork))
                self.assertEqual(self.forge.find_number("example-org/subspace", number)["merge_commit_sha"], merged)


class DecisionsAPITests(unittest.TestCase):
    def call(self, api, method, path, body=None, token="example-agent-token"):
        request = Request(api.base_url + path, method=method, data=json.dumps(body).encode() if body else None,
                          headers={"Content-Type": "application/json",
                                   **({"Authorization": f"Bearer {token}"} if token else {})})
        with urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read())

    def test_create_search_by_tag_and_answer(self):
        question = {"projectId": "00000000-0000-4000-8000-0000000000aa", "title": "IRC authentication",
                    "decidedOn": "2026-12-20", "decision": "Choose how the fleet signs in to IRC.",
                    "tags": ["engineer:example-key"],
                    "choices": {"options": [{"id": "certificate", "label": "Certificate"},
                                            {"id": "keep-release", "label": "Keep the current release"}],
                                "recommendedOptionId": "certificate"}}
        with FakeDecisionsAPI() as api:
            with self.assertRaises(HTTPError) as refused:
                self.call(api, "GET", "/api/v1/decisions", token=None)
            self.assertEqual(refused.exception.code, 401)
            with self.assertRaises(HTTPError) as invalid:
                self.call(api, "POST", "/api/v1/decisions", {"title": "incomplete"})
            self.assertEqual(invalid.exception.code, 400)
            status, created = self.call(api, "POST", "/api/v1/decisions", question)
            self.assertEqual((status, created["identifier"], created["status"]), (201, "D-1", "proposed"))
            _, found = self.call(api, "GET", "/api/v1/decisions?tag=engineer:example-key")
            self.assertEqual([item["id"] for item in found["items"]], [created["id"]])
            _, other = self.call(api, "GET", "/api/v1/decisions?tag=engineer:other")
            self.assertEqual(other["items"], [])
            api.answer("D-1", "certificate")
            _, answered = self.call(api, "GET", f"/api/v1/decisions/{created['id']}")
            self.assertEqual((answered["status"], answered["selectedOptionId"], answered["version"]),
                             ("accepted", "certificate", 2))
            self.assertEqual(len(api.created()), 2)  # the refused create and the real one


class ScriptedModelTests(unittest.TestCase):
    def test_runs_apply_steps_in_order_then_fail(self):
        with tempfile.TemporaryDirectory() as temp:
            model, work = ScriptedModel(Path(temp, "bin")), Path(temp, "work")
            work.mkdir()
            (work / "old.txt").write_text("old\n")
            model.script(({"new.txt": "one\n", "old.txt": None}, "first"), ({"new.txt": "two\n"}, "second"))
            outputs = [subprocess.run([str(model.path), "run", "--standalone"], cwd=work, capture_output=True,
                                      text=True, env={"PATH": os.environ["PATH"]}) for _ in range(3)]
            self.assertEqual([output.returncode for output in outputs], [0, 0, 1])
            self.assertIn('"text": "first"', outputs[0].stdout)
            self.assertIn("fixture.exhausted", outputs[2].stdout)
            self.assertEqual(sorted(path.name for path in work.iterdir()), ["new.txt"])
            self.assertEqual((work / "new.txt").read_text(), "two\n")
            exported = subprocess.run([str(model.path), "session", "export", "ses_scripted"], cwd=work,
                                      capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(exported.stdout)["info"]["model"]["id"], "scripted-model")
            self.assertEqual([call["cwd"] for call in model.calls()], [str(work)] * 4)


if __name__ == "__main__":
    unittest.main()
