#!/usr/bin/env python3
"""Prove each update fixture shows the behaviour it claims, so the update tests can rely on it."""

from functools import partial
import hashlib
from http.client import HTTPConnection
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_update_fixture import (  # noqa: E402
    AMBIENT_PROXY, CHECKS, KIT_FIX, PORT, RESOLUTION, RUNTIME, TEMPLATE_HELPER, FakeDecisionsAPI,
    LocalForge, ResponseLost, ScriptedModel, UPDATE_PINS, UpdateFixture, checks_file, load_runtime, passed, run_checks,
    run_check_locally, tag)
from engineer_checks import Check, TAIL_BYTES  # noqa: E402
from engineer_inventory_fixture import GIT_ENV, git, url  # noqa: E402
from engineer_deploy_repo import DeploymentStore, Move, Pin, ScratchCopy  # noqa: E402
from engineer_forge import Pull, merge_record  # noqa: E402
from engineer_git import git as engineer_git, run  # noqa: E402
from engineer_launcher import Completed, classify  # noqa: E402
from engineer_model import ModelStatus  # noqa: E402


INCOMPLETE_RESOLUTION = '''"""Who may make a request."""

BLOCKED_ROLES = {"banned"}


def authorise(request):
    if request.get("path", "").startswith("/admin"):
        return request.get("role") == "admin"
    return request.get("role") not in BLOCKED_ROLES and not request.get("suspended")
'''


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
        remote = self.fx.fleet_deployment()
        work = self.clone(remote)
        candidate = self.fx.clean_release()
        private = self.fx.root / "template-fixture-private"
        private.mkdir(mode=0o700)
        store = DeploymentStore(runner=run, run_check=self.fail, store=remote, sources={"subspace": self.fx.subspace_oss},
                                identity=("Fixture User", "fixture@example.com"), private=private, check_group=os.getgid(),
                                plain_runner=run, reclaim_root=self.fail)
        copy = ScratchCopy(workdir=self.fx.root, tree=Path(work), index=private / "index")
        store.refresh_templates(self.fx.base, Move(Pin(candidate), Pin(self.fx.st2)), copy)
        failed = run_checks(work)
        self.assertFalse(passed(failed))
        self.assertIn("new-helper.sh", failed[0]["tail"])
        self.write(work, KIT_FIX)
        self.assertTrue(passed(run_checks(work)))

    def test_an_empty_input_map_is_written_as_given(self):
        work = self.clone(self.fx.fleet_deployment(inputs={}))
        self.assertEqual(json.loads(Path(work, "fleet/fleet.json").read_text()), {})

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
        # Applying only the upstream's return-line change leaves the local /admin override too permissive.
        self.write(work, {"policy/rules.py": INCOMPLETE_RESOLUTION})
        self.assertEqual([(result["name"], result["exitCode"] != 0) for result in run_checks(work)],
                         [("local-rule", False), ("upstream", True)])
        self.write(work, RESOLUTION)
        git("commit", "--quiet", "-am", "resolve", cwd=work)
        self.assertEqual([(result["name"], result["exitCode"]) for result in run_checks(work)],
                         [("local-rule", 0), ("upstream", 0)])

    def test_breaking_release_merges_cleanly_but_fails_only_the_fork_test(self):
        candidate = self.fx.breaking_release()
        upstream = self.clone(self.fx.subspace_oss, candidate)
        subprocess.run([sys.executable, "-B", "tests/upstream_test.py"], cwd=upstream, check=True)
        work = self.clone(self.fx.fork)
        self.assertEqual(self.merge(work, candidate), (0, []))
        self.assertEqual([(result["name"], result["exitCode"] != 0) for result in run_checks(work)],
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
        branch = "engineer/upstream-subspace-example"
        work = self.branch({"notes.txt": "one\n"}, "one")
        first = git("rev-parse", "HEAD", cwd=work)
        git("commit", "--quiet", "--amend", "-m", "rewritten", cwd=work)
        with self.assertRaises(subprocess.CalledProcessError):
            self.forge.push(work, "example-org/subspace", branch)
        # The repository itself refuses a forced push or a deletion, made past LocalForge.push.
        for refspec in (f"+HEAD:refs/heads/{branch}", f":refs/heads/{branch}"):
            with self.subTest(refspec=refspec), self.assertRaises(subprocess.CalledProcessError):
                git("push", "--quiet", str(self.fx.fork), refspec, cwd=work)
        self.assertEqual(self.forge.ref("example-org/subspace", branch), first)
        # A plain push made past LocalForge.push is recorded all the same.
        git("checkout", "--quiet", "-b", "direct", first, cwd=work)
        git("commit", "--quiet", "--allow-empty", "-m", "direct", cwd=work)
        git("push", "--quiet", str(self.fx.fork), "HEAD:refs/heads/engineer/direct", cwd=work)
        self.assertEqual(self.forge.pushed_heads("example-org/subspace", branch), [first])
        self.assertEqual(self.forge.pushed_heads("example-org/subspace", "engineer/direct"),
                         [git("rev-parse", "HEAD", cwd=work)])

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

    def test_a_check_that_times_out_is_recorded_as_a_failed_run(self):
        self.branch({CHECKS: checks_file(("slow", ("python3", "-c", "import time; time.sleep(5)")), timeout=1)},
                    "a slow check")
        pull = self.forge.create("example-org/subspace", "engineer/upstream-subspace-example", "main", "Update", "")
        run = self.forge.run_ci("example-org/subspace", pull["number"])
        self.assertEqual((run["conclusion"], run["checks"][0]["exitCode"], run["checks"][0]["outcome"]),
                         ("failure", 1, "exited"))
        self.assertEqual(self.forge.find_number("example-org/subspace", 1)["ci"], [run])

    def test_a_timed_out_check_cannot_write_into_the_next_check(self):
        self.assert_no_background_writer(timed_out=True)

    def test_an_exited_check_cannot_write_into_the_next_check(self):
        self.assert_no_background_writer(timed_out=False)

    def assert_no_background_writer(self, *, timed_out):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        helper = '''from pathlib import Path
import time
Path("helper-started").touch()
for _ in range(800):
    if Path("next-check").exists():
        Path("late-write").touch()
        break
    time.sleep(0.01)
'''
        leader = f'''from pathlib import Path
import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", {helper!r}], stdin=subprocess.DEVNULL,
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
while not Path("helper-started").exists():
    time.sleep(0.01)
time.sleep({5 if timed_out else 0})
'''
        next_check = '''from pathlib import Path
import time
Path("next-check").touch()
time.sleep(0.5)
Path("seen-by-next-check").write_text(str(Path("late-write").exists()))
'''
        manifest = work / CHECKS
        manifest.parent.mkdir()
        manifest.write_text(checks_file(("leader", (sys.executable, "-c", leader)),
                                        ("next", (sys.executable, "-c", next_check)), timeout=1 if timed_out else 5))
        self.assertEqual([(row["outcome"], row["exitCode"]) for row in run_checks(work)],
                         [("exited", 1 if timed_out else 0), ("exited", 0)])
        self.assertTrue((work / "helper-started").exists())
        self.assertEqual((work / "seen-by-next-check").read_text(), "False")
        self.assertFalse((work / "late-write").exists())

    def test_an_escaped_output_pipe_aborts_after_the_bounded_drain(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.addCleanup((work / "release-helper").touch)
        helper = '''from pathlib import Path
import time
Path("helper-started").touch()
for _ in range(300):
    if Path("release-helper").exists():
        Path("helper-released").touch()
        break
    time.sleep(0.01)
'''
        leader = f'''from pathlib import Path
import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", {helper!r}], start_new_session=True)
while not Path("helper-started").exists():
    time.sleep(0.01)
'''
        manifest = work / CHECKS
        manifest.parent.mkdir()
        manifest.write_text(checks_file(("holder", (sys.executable, "-c", leader)),
                                        ("next", (sys.executable, "-c", 'open("next-check", "w").close()')), timeout=5))
        with patch("engineer_update_fixture.CHECK_DRAIN_SECONDS", 0.15), \
                self.assertRaisesRegex(RuntimeError, "Incomplete local check cleanup: holder left its output pipe open"):
            run_checks(work)
        self.assertTrue((work / "helper-started").exists())
        (work / "release-helper").touch()
        deadline = time.monotonic() + 2
        while not (work / "helper-released").exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue((work / "helper-released").exists())
        self.assertFalse((work / "next-check").exists(), "an open pipe aborts the fixture before its successor")

    def test_local_checks_share_the_production_output_tail_and_digest(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        program = f'''import os, sys
assert not sys.stdin.read()
assert os.environ["LANG"] == "C.UTF-8"
sys.stdout.buffer.write(b"prefix" + b"x" * {TAIL_BYTES})
'''
        receipt = run_check_locally(Check("log", (sys.executable, "-c", program), 5), work)
        self.assertEqual((receipt.outcome, receipt.exit_code, receipt.tail), ("exited", 0, "x" * TAIL_BYTES))
        self.assertEqual(receipt.sha256, hashlib.sha256(b"prefix" + b"x" * TAIL_BYTES).hexdigest())

    def test_local_checks_have_private_disposable_home_and_tmp(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        setup = '''import os
from pathlib import Path
home = Path(os.environ["HOME"])
assert home == Path(os.environ["TMPDIR"])
assert home.stat().st_mode & 0o777 == 0o700
assert not list(home.iterdir())
'''
        first = setup + '''import time
(home / "previous-check").touch()
print(home, flush=True)
time.sleep(10)
'''
        receipt = run_check_locally(Check("first", (sys.executable, "-c", first), 1), work)
        self.assertEqual((receipt.outcome, receipt.exit_code), ("exited", 1), receipt.tail)
        previous = Path(receipt.tail.strip())
        self.assertEqual(previous.parent, Path(tempfile.gettempdir()))
        self.assertFalse(previous.exists())
        second = setup + '''import sys
previous = Path(sys.argv[1])
assert home != previous
assert not (previous / "previous-check").exists()
print(home)
'''
        receipt = run_check_locally(Check("second", (sys.executable, "-c", second, str(previous)), 5), work)
        self.assertEqual((receipt.outcome, receipt.exit_code), ("exited", 0), receipt.tail)
        self.assertFalse(Path(receipt.tail.strip()).exists())

    def test_squash_does_not_promote_earlier_trailers_into_production_evidence(self):
        branch = "engineer/trailers"
        claims = f"Upstream-Commit: {self.fx.base}\nUpstream-Commit: {self.fx.base}\n continuation"
        work = self.branch({"one.txt": "1\n"}, f"feat: one\n\n{claims}", branch)
        Path(work, "two.txt").write_text("2\n")
        git("add", ".", cwd=work)
        git("commit", "--quiet", "-m", "fix: two\n\nReviewed-by: Example Reviewer <reviewer@example.com>", cwd=work)
        self.forge.push(work, "example-org/subspace", branch)
        self.forge.create("example-org/subspace", branch, "main", "Update", "")
        merged = self.forge.merge("example-org/subspace", 1, "squash")
        message = git("log", "-1", "--format=%B", merged, cwd=self.fx.fork)
        self.assertIn(f"* feat: one\n\n{claims}\n\n* fix: two", message)
        self.assertEqual(message.count("Upstream-Commit:"), 2)
        head = git("rev-parse", "HEAD", cwd=work)
        evidence = merge_record(Pull(1, head, "merged", merged), partial(engineer_git, run, self.fx.fork),
                                base_head=merged, tested_head=head, plan_upstream=self.fx.base)
        self.assertEqual(evidence["upstreamEvidence"], "plan")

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
    def setUp(self):
        # Loopback is exempt from the installer's ambient egress proxy, and the fixture is reached past it.
        self.enterContext(patch.dict(os.environ, AMBIENT_PROXY))

    def call(self, api, method, path, body=None, token=FakeDecisionsAPI.TOKEN):
        request = Request(api.base_url + path, method=method, data=json.dumps(body).encode() if body else None,
                          headers={"Content-Type": "application/json",
                                   **({"Authorization": f"Bearer {token}"} if token else {})})
        with build_opener().open(request, timeout=5) as response:
            return response.status, json.loads(response.read())

    def test_verifier_and_route_errors_record_refusals(self):
        unlocked = []

        def verify(_token):
            acquired = api.lock.acquire(blocking=False)
            unlocked.append(acquired)
            if acquired:
                api.lock.release()
            raise subprocess.TimeoutExpired("fixture verifier", 10)

        with FakeDecisionsAPI(token=verify) as api:
            with self.assertRaises(HTTPError) as refused:
                self.call(api, "POST", "/api/v1/decisions?fixture=refused", {"title": "Fixture request"})
            self.assertEqual(refused.exception.code, 401)
            self.assertEqual(unlocked, [True])
            self.assertEqual(api.requests[0], {"method": "POST", "path": "/api/v1/decisions", "query": "fixture=refused",
                                               "body": {"title": "Fixture request"}, "status": 401})
            api.accepts = lambda token: True
            with patch.object(api, "route", side_effect=ValueError("fixture failure")), self.assertRaises(HTTPError) as failed:
                self.call(api, "POST", "/api/v1/decisions", {})
            self.assertEqual(failed.exception.code, 500)
            self.assertEqual([request["status"] for request in api.requests], [401, 500])
            self.assertEqual(api.created(), [])

    def test_authentication_takes_precedence_over_malformed_json(self):
        with FakeDecisionsAPI() as api, patch.object(api, "route") as route:
            for token, status in ((FakeDecisionsAPI.TOKEN, 400), ("wrong-token", 401)):
                with self.subTest(status=status):
                    bad = Request(api.base_url + "/api/v1/decisions", method="POST", data=b"{invalid",
                                  headers={"Authorization": f"Bearer {token}"})
                    with self.assertRaises(HTTPError) as malformed:
                        build_opener().open(bad, timeout=5)
                    self.assertEqual(malformed.exception.code, status)
            self.assertEqual([(r["status"], r["body"]) for r in api.requests], [(400, None), (401, None)])
            route.assert_not_called()
            self.assertEqual(api.created(), [])

    def test_malformed_target_responds_and_records_the_raw_target(self):
        target = "http://[::1/api/v1/decisions?fixture=bad-target"
        with FakeDecisionsAPI() as api, patch.object(api, "route") as route:
            connection = HTTPConnection(*api.server.server_address, timeout=5)
            try:
                # Set Host explicitly so the client sends the raw target without parsing its authority.
                connection.putrequest("GET", target, skip_host=True)
                connection.putheader("Host", "example.com")
                connection.putheader("Authorization", f"Bearer {FakeDecisionsAPI.TOKEN}")
                connection.endheaders()
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 400)
                    self.assertEqual(json.loads(response.read()), {"status": 400, "detail": "Invalid request target."})
            finally:
                connection.close()
            self.assertEqual(api.requests, [{"method": "GET", "path": target, "query": "", "body": None, "status": 400}])
            route.assert_not_called()

    def test_create_search_by_tag_and_answer(self):
        question = {"projectId": "00000000-0000-4000-8000-0000000000aa", "title": "IRC authentication",
                    "decidedOn": "2026-12-20", "decision": "Choose how the fleet signs in to IRC.",
                    "tags": ["engineer-0123456789abcdef01234567"],
                    "choices": {"options": [{"id": "certificate", "label": "Certificate"},
                                            {"id": "keep-release", "label": "Keep the current release"}],
                                "recommendedOptionId": "certificate"}}
        with FakeDecisionsAPI() as api:
            with self.assertRaises(HTTPError) as refused:
                self.call(api, "GET", "/api/v1/decisions", token=None)
            self.assertEqual(refused.exception.code, 401)
            with self.assertRaises(HTTPError) as wrong:
                self.call(api, "POST", "/api/v1/decisions", question, token="another-agent-token")
            self.assertEqual(wrong.exception.code, 401)
            for invalid in ({"title": "incomplete"}, {**question, "tags": ["engineer:example-key"]},
                            {**question, "tags": ["Engineer-key"]}, {**question, "tags": ["x" * 41]}):
                with self.subTest(body=invalid), self.assertRaises(HTTPError) as refused_body:
                    self.call(api, "POST", "/api/v1/decisions", invalid)
                self.assertEqual(refused_body.exception.code, 400)
            status, created = self.call(api, "POST", "/api/v1/decisions", question)
            self.assertEqual((status, created["identifier"], created["status"]), (201, "D-1", "proposed"))
            _, found = self.call(api, "GET", "/api/v1/decisions?tag=engineer-0123456789abcdef01234567")
            self.assertEqual([item["id"] for item in found["items"]], [created["id"]])
            _, other = self.call(api, "GET", "/api/v1/decisions?tag=engineer%3Aother")
            self.assertEqual(other["items"], [])
            api.answer("D-1", "certificate")
            _, answered = self.call(api, "GET", f"/api/v1/decisions/{created['id']}")
            self.assertEqual((answered["status"], answered["selectedOptionId"], answered["version"]),
                             ("accepted", "certificate", 2))
            self.assertEqual([request["body"]["title"] for request in api.created()], [question["title"]])
            tags = [f"example-{index}" for index in range(20)]
            self.assertEqual(self.call(api, "POST", "/api/v1/decisions", {**question, "tags": tags})[0], 201)
            with self.assertRaises(HTTPError) as too_many:
                self.call(api, "POST", "/api/v1/decisions", {**question, "tags": [*tags, "extra"]})
            self.assertEqual(too_many.exception.code, 400)

    def test_a_token_predicate_accepts_only_the_tokens_it_names(self):
        with FakeDecisionsAPI(token=lambda value: value.startswith("signed.")) as api:
            self.assertEqual(self.call(api, "GET", "/api/v1/decisions", token="signed.example")[0], 200)
            with self.assertRaises(HTTPError) as refused:
                self.call(api, "GET", "/api/v1/decisions", token=FakeDecisionsAPI.TOKEN)
            self.assertEqual(refused.exception.code, 401)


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
            # The launcher's own parser reads a step as a completed run in the fixture's session, and the exhausted
            # run as the provider error it may retry.
            self.assertEqual(classify(outputs[0].stdout.encode(), outputs[0].returncode),
                             Completed(ScriptedModel.SESSION, "first"))
            self.assertIs(classify(outputs[2].stdout.encode(), outputs[2].returncode), ModelStatus.PROVIDER_UNAVAILABLE)
            self.assertEqual(sorted(path.name for path in work.iterdir()), ["new.txt"])
            self.assertEqual((work / "new.txt").read_text(), "two\n")
            exported = subprocess.run([str(model.path), "session", "export", ScriptedModel.SESSION], cwd=work,
                                      capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(exported.stdout)["info"]["model"]["id"], "scripted-model")
            self.assertEqual([call["cwd"] for call in model.calls()], [str(work)] * 4)


if __name__ == "__main__":
    unittest.main()
