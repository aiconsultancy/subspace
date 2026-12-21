"""Exercise the forge contract without real credentials, GitHub or a running unit."""

import base64
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_forge import (CREDENTIAL, Forge, ForgeError, HTTPFailure, Pull, StaleHead, Unconfirmed,  # noqa: E402
                            merge_record)
from engineer_git import ISOLATED, ORIGINAL_OBJECTS, Result, git as hardened_git, run  # noqa: E402
from engineer_inventory_fixture import GIT_ENV, git  # noqa: E402
from engineer_plans import PlanStore, StepState, digest  # noqa: E402

REPO = "example-org/project"
TOKEN = "fixture_secret_not_a_real_token"
BRANCH = "engineer/upstream-subspace-example"
BRANCH_REF = f"/git/ref/heads/{quote(BRANCH, safe='')}"
URL = f"https://github.com/{REPO}.git"
SHA = "a" * 40
MERGED = "b" * 40


def pull(**changes):
    return {"number": 17, "state": "open", "merged": False, "merge_commit_sha": None,
            "head": {"ref": BRANCH, "sha": SHA, "repo": {"full_name": REPO}},
            "base": {"ref": "main", "repo": {"full_name": REPO}}, **changes}


class FakeForge:
    def __init__(self):
        self.row = None
        self.calls = []
        self.lose_reply = False
        self.create_error = None
        self.fail_recovery_lookup = False
        self.commit_create = True
        self.replies = {}
        self.branch_commit = SHA
        self.default_branch = "main"

    def open(self, request, *, timeout):
        url = urlsplit(request.full_url)
        assert url.scheme == "https" and url.netloc == "api.github.com"
        assert request.get_header("Authorization") == f"Bearer {TOKEN}"
        endpoint = url.path.removeprefix(f"/repos/{REPO}")
        self.calls.append((request.method, endpoint))
        page = parse_qs(url.query).get("page", [None])[0]
        # A reply may be keyed by (endpoint, page) for one page of a listing, or by endpoint for every request.
        if (endpoint, page) in self.replies:
            value = self.replies[endpoint, page]
        elif endpoint in self.replies:
            value = self.replies[endpoint]
        elif endpoint == "":
            value = {"default_branch": self.default_branch}
        elif endpoint == BRANCH_REF:
            if self.branch_commit is None:
                raise HTTPError(request.full_url, 404, TOKEN, None, None)
            value = {"ref": f"refs/heads/{BRANCH}", "object": {"type": "commit", "sha": self.branch_commit}}
        elif endpoint == "/pulls" and request.method == "GET":
            if self.fail_recovery_lookup and ("POST", "/pulls") in self.calls:
                raise HTTPError(request.full_url, 502, TOKEN, None, None)
            assert parse_qs(url.query) == {"state": ["all"], "head": [f"example-org:{BRANCH}"], "per_page": ["100"]}
            value = [self.row] if self.row else []
        elif endpoint == "/pulls" and request.method == "POST":
            assert json.loads(request.data)["head"] == BRANCH
            if self.commit_create:
                self.row = pull()
            if self.create_error:
                raise HTTPError(request.full_url, self.create_error, TOKEN, None, None)
            if self.lose_reply:
                raise URLError(TOKEN)  # diagnostics must not echo the transport's text
            value = self.row
        elif endpoint == "/pulls/17":
            value = self.row
        else:
            raise AssertionError(endpoint)
        return BytesIO(json.dumps(value).encode())


class ForgeTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeForge()
        self.forge = Forge(REPO, TOKEN, opener=self.fake.open)

    def create(self):
        return self.forge.publication(BRANCH, "main").find_or_create(SHA, "Fixture update", "Engineer-Plan: 42")

    def test_create_recovers_lost_response_and_reuses_the_pr_even_after_merge(self):
        self.fake.lose_reply = True
        self.assertEqual(self.create(), Pull(17, SHA, "open", None))
        self.assertEqual(self.fake.calls, [("GET", "/pulls"), ("GET", ""),
                                           ("GET", BRANCH_REF),
                                           ("POST", "/pulls"), ("GET", "/pulls"), ("GET", "/pulls/17")])
        self.fake.row = pull(state="closed", merged=True, merge_commit_sha=MERGED)
        self.assertEqual(self.create().merged_commit, MERGED)
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_unconfirmed_absent_pr_is_not_created_twice_in_one_attempt(self):
        self.fake.lose_reply = True
        self.fake.commit_create = False
        with self.assertRaises(Unconfirmed) as caught:
            self.create()
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertEqual([call for call in self.fake.calls if call[1] == "/pulls"],
                         [("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

    def test_create_422_with_empty_lookup_is_a_definite_refusal(self):
        self.fake.commit_create = False
        self.fake.create_error = 422
        with self.assertRaises(HTTPFailure) as caught:
            self.create()
        self.assertEqual(caught.exception.code, 422)
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertEqual([call for call in self.fake.calls if call[1] == "/pulls"],
                         [("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

    def test_create_422_with_an_existing_pr_recovers_its_identity(self):
        self.fake.create_error = 422
        self.assertEqual(self.create(), Pull(17, SHA, "open", None))
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_failed_recovery_lookup_preserves_uncertainty(self):
        self.fake.lose_reply = True
        self.fake.fail_recovery_lookup = True
        with self.assertRaises(Unconfirmed) as caught:
            self.create()
        self.assertIsInstance(caught.exception.__cause__, HTTPFailure)
        self.assertEqual(caught.exception.__cause__.code, 502)
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)
        self.fake.fail_recovery_lookup = False
        self.assertEqual(self.create().number, 17)
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_unrelated_or_ambiguous_lookup_refuses_to_create(self):
        self.fake.replies["/pulls"] = [pull(), pull(number=23)]
        with self.assertRaisesRegex(ForgeError, "unique"):
            self.create()
        self.fake.replies["/pulls"] = [pull(head={"ref": BRANCH, "repo": {"full_name": "other/project"}})]
        with self.assertRaisesRegex(ForgeError, "identity"):
            self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_existing_pr_with_a_different_head_does_not_retarget_the_plan(self):
        self.fake.row = pull()
        self.fake.row["head"]["sha"] = MERGED
        with self.assertRaisesRegex(StaleHead, "pull request does not name the expected commit"):
            self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_existing_retargeted_pr_blocks_a_second_create_in_any_state(self):
        for state in ("open", "closed"):
            with self.subTest(state=state):
                self.fake.row = pull(state=state, base={"ref": "release", "repo": {"full_name": REPO}})
                with self.assertRaisesRegex(ForgeError, "identity"):
                    self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_malformed_pr_state_is_a_forge_error(self):
        self.fake.row = pull(state=["open"])
        with self.assertRaisesRegex(ForgeError, "unknown pull request state"):
            self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_post_refuses_a_moved_or_missing_branch_and_the_default_or_base(self):
        for head in (MERGED, None):
            with self.subTest(head=head):
                self.fake.branch_commit = head
                with self.assertRaises(ForgeError):
                    self.create()
        self.fake.branch_commit = SHA
        self.fake.default_branch = BRANCH
        with self.assertRaisesRegex(ForgeError, "default branch"):
            self.create()
        with self.assertRaisesRegex(ForgeError, "head and base must differ"):
            self.forge.publication(BRANCH, BRANCH)
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_exact_head_checks_and_default_branch(self):
        checks = f"/commits/{SHA}/check-runs"
        self.fake.replies.update({checks: {"total_count": 1, "check_runs": [
            {"id": 1, "head_sha": SHA, "name": "Project checks", "status": "completed", "conclusion": "success"}]},
            f"/commits/{SHA}/status": {"sha": SHA, "total_count": 1,
                                       "statuses": [{"id": 2, "context": "Legacy check", "state": "pending"}]},
            "": {"default_branch": "release/stable"},
            "/git/ref/heads/release%2Fstable": {
                "ref": "refs/heads/release/stable", "object": {"type": "commit", "sha": MERGED}}})
        self.assertEqual(self.forge.checks(SHA), {"commit": SHA, "runs": [
            {"name": "Project checks", "status": "completed", "conclusion": "success"}],
            "statuses": [{"context": "Legacy check", "state": "pending"}]})
        self.assertEqual(self.forge.default_head(), MERGED)
        del self.fake.replies[checks]["check_runs"][0]["conclusion"]  # GitHub may leave it out while queued.
        self.assertIsNone(self.forge.checks(SHA)["runs"][0]["conclusion"])
        for listing, holder, key in ((checks, "check_runs", "head_sha"), (f"/commits/{SHA}/status", None, "sha")):
            for value in (["unhashable"], {"sha": SHA}, None, MERGED):
                with self.subTest(listing=listing, value=value):
                    reply = self.fake.replies[listing]
                    target = reply[holder][0] if holder else reply
                    original, target[key] = target[key], value
                    with self.assertRaisesRegex(ForgeError, "different commit"):
                        self.forge.checks(SHA)
                    target[key] = original
        self.fake.replies[checks]["total_count"] = 101
        with self.assertRaisesRegex(ForgeError, "complete check listing"):
            self.forge.checks(SHA)

    def test_paginates_checks_and_statuses_and_refuses_incomplete_or_unbounded_results(self):
        checks, statuses = (f"/commits/{SHA}/{endpoint}" for endpoint in ("check-runs", "status"))
        for page, ids in (("1", range(1, 101)), ("2", range(101, 102))):
            self.fake.replies[(checks, page)] = {"total_count": 101, "check_runs": [
                {"id": number, "head_sha": SHA, "name": f"Run {number}", "status": "completed",
                 "conclusion": "success"} for number in ids]}
            self.fake.replies[(statuses, page)] = {"total_count": 101, "sha": SHA, "statuses": [
                {"id": number, "context": f"Context {number}", "state": "pending"} for number in ids]}
        result = self.forge.checks(SHA)
        self.assertEqual((len(result["runs"]), len(result["statuses"])), (101, 101))
        self.assertEqual(result["statuses"][-1]["context"], "Context 101")
        item = self.fake.replies[(statuses, "2")]["statuses"][0]
        item["state"] = {}
        with self.assertRaisesRegex(ForgeError, "invalid check state"):
            self.forge.checks(SHA)
        item.update(state="pending", id=100)
        with self.assertRaisesRegex(ForgeError, "complete check listing"):
            self.forge.checks(SHA)
        self.fake.replies[(checks, "1")]["total_count"] = 1001
        with self.assertRaisesRegex(ForgeError, "complete check listing"):
            self.forge.checks(SHA)

    def store(self, temp):
        repo = Path(temp) / "store.git"
        git("init", "--quiet", "--bare", str(repo))
        repo.chmod(0o700)
        return repo

    @staticmethod
    def answer(argv, local=SHA, ancestor=True):
        """A Git that has the local branch at local, previous as an ancestor (or not) and no remotes or URL rules."""
        if "rev-parse" in argv:
            return Result(0, f"{local}\n", "")
        if "config" in argv:
            return Result(1, "", "")
        if "merge-base" in argv:
            return Result(0 if ancestor else 1, "", "")
        raise AssertionError(argv)

    def no_push(self, argv, env, **kwargs):
        self.assertNotIn("push", argv)
        return self.answer(argv)

    def publication(self):
        return self.forge.publication(BRANCH, "main")

    def test_push_ref_is_pinned_and_token_is_passed_only_in_child_environment(self):
        self.fake.branch_commit = None
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            calls = []

            def runner(argv, env, **kwargs):
                calls.append(argv)
                self.assertNotIn(TOKEN, " ".join(argv))
                if "push" in argv:
                    credential = env["GIT_CONFIG_VALUE_0"].split()[-1]
                    self.assertEqual(base64.b64decode(credential).decode(), f"x-access-token:{TOKEN}")
                    self.assertNotIn(credential, " ".join(argv))
                    self.assertEqual(argv[-2:], [URL, f"{SHA}^{{commit}}:refs/heads/{BRANCH}"])
                    self.assertIn(f"--force-with-lease=refs/heads/{BRANCH}:", argv)
                    self.assertIn("core.hooksPath=/dev/null", argv)
                    self.assertEqual(env["GIT_NO_REPLACE_OBJECTS"], "1")
                    self.assertFalse(Path(env["GIT_GRAFT_FILE"]).exists())
                    self.assertNotIn("--force", argv)
                    return Result(1, TOKEN, TOKEN)
                self.assertNotIn("GIT_CONFIG_VALUE_0", env)
                return self.answer(argv)

            with self.assertRaisesRegex(ForgeError, "exit 1") as caught:
                self.publication().push(repo, runner, SHA)
            self.assertNotIn(TOKEN, str(caught.exception))
            self.assertEqual([next(word for word in ("rev-parse", "config", "push") if word in argv)
                              for argv in calls], ["rev-parse", "config", "push"])
            with self.assertRaisesRegex(StaleHead, "local Engineer branch"):
                self.publication().push(repo, runner, MERGED)

    def test_push_refuses_moved_and_default_heads_and_does_not_repeat_a_write(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            self.fake.branch_commit = MERGED
            with self.assertRaisesRegex(StaleHead, "remote Engineer branch does not name the expected commit"):
                self.publication().push(repo, self.no_push, SHA)
            self.fake.branch_commit = SHA
            self.publication().push(repo, self.no_push, SHA)
            self.fake.default_branch = BRANCH
            with self.assertRaisesRegex(ForgeError, "current default branch"):
                self.publication().push(repo, self.no_push, SHA)

    def test_push_refuses_shallow_or_grafted_stores(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            for name in ("commondir", "shallow", "info/grafts"):
                with self.subTest(name=name):
                    (repo / name).write_text(f"{SHA}\n")
                    with self.assertRaisesRegex(ForgeError, "self-contained work store"):
                        self.publication().push(repo, self.no_push, SHA)
                    (repo / name).unlink()

    def test_a_deleted_branch_name_bound_to_another_commit_is_not_recreated(self):
        self.fake.branch_commit = None  # GitHub deleted the merged branch.
        self.fake.row = pull(state="closed", merged=True, merge_commit_sha=MERGED)
        self.fake.row["head"]["sha"] = MERGED
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(ForgeError, "already bound to another commit"):
                self.publication().push(self.store(temp), self.no_push, SHA)

    def test_a_fast_forward_leases_the_published_tip_and_needs_a_descendant(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            pushes = []

            def runner(ancestor):
                def answer(argv, env, **kwargs):
                    if "push" in argv:
                        pushes.append(argv)
                        return Result(0, "", "")
                    if "merge-base" in argv:
                        self.assertEqual(argv[-2:], [MERGED, SHA])
                        self.assertIn("core.commitGraph=false", argv)
                        self.assertIn("protocol.allow=never", argv)
                        self.assertEqual(env["GIT_NO_REPLACE_OBJECTS"], "1")
                        self.assertFalse(Path(env["GIT_GRAFT_FILE"]).exists())
                    return self.answer(argv, ancestor=ancestor)
                return answer

            self.fake.branch_commit = MERGED
            self.publication().push(repo, runner(True), SHA, previous=MERGED)
            self.assertIn(f"--force-with-lease=refs/heads/{BRANCH}:{MERGED}", pushes[-1])
            with self.assertRaisesRegex(ForgeError, "does not descend"):
                self.publication().push(repo, runner(False), SHA, previous=MERGED)
            self.fake.branch_commit = "c" * 40
            with self.assertRaisesRegex(StaleHead, "remote Engineer branch"):
                self.publication().push(repo, runner(True), SHA, previous=MERGED)
            self.fake.branch_commit = None  # A published tip that vanished is not recreated by a fast-forward.
            with self.assertRaisesRegex(StaleHead, "remote Engineer branch"):
                self.publication().push(repo, runner(True), SHA, previous=MERGED)
            self.assertEqual(len(pushes), 1)

    def test_an_unusual_default_branch_name_does_not_block_publication(self):
        self.fake.default_branch = "_main"
        self.fake.branch_commit = SHA
        self.assertEqual(self.create().number, 17)
        for invalid in ("", None, ["main"], "x" * 256):
            with self.subTest(default=invalid):
                self.fake.row, self.fake.default_branch = None, invalid
                with self.assertRaisesRegex(ForgeError, "invalid default branch"):
                    self.create()

    def real_git(self, root):
        """A source with the tested commit on BRANCH and another commit after it, a private bare store cloned from it,
        and an empty bare repository standing in for GitHub."""
        repo, store, remote = (root / name for name in ("source", "store.git", "forge.git"))
        git("init", "--quiet", "-b", "main", str(repo))
        git("commit", "--allow-empty", "-qm", "Tested", cwd=repo)
        tested = git("rev-parse", "HEAD", cwd=repo)
        git("branch", BRANCH, tested, cwd=repo)
        git("commit", "--allow-empty", "-qm", "Other", cwd=repo)
        other = git("rev-parse", "HEAD", cwd=repo)
        git("clone", "--quiet", "--bare", str(repo), str(store))
        store.chmod(0o700)
        git("init", "--quiet", "--bare", str(remote))
        return repo, store, remote, tested, other

    @staticmethod
    def transport(remote, seen=None):
        """Run Git as asked, but send the push to remote over file:// in place of GitHub: the exact refspec and
        lease are kept. seen, if given, records the URL Git was asked to push to."""
        def local(argv, env, **kwargs):
            if "--porcelain" in argv:
                if seen is not None:
                    seen.append(argv[-2])
                index = argv.index("push")
                argv = [*argv[:index], "-c", "protocol.file.allow=always", *argv[index:-2], str(remote), argv[-1]]
                env = {key: value for key, value in env.items() if not key.startswith("GIT_CONFIG_")}
            return run(argv, env, **kwargs)
        return local

    def test_real_git_peels_the_source_and_the_creation_lease_cannot_replace_a_branch(self):
        with tempfile.TemporaryDirectory() as temp:
            repo, store, remote, tested, other = self.real_git(Path(temp))
            git("tag", tested, other, cwd=repo)
            git("push", "--quiet", str(store), f"refs/tags/{tested}", cwd=repo)
            ref = f"refs/heads/{BRANCH}"
            git("push", "--quiet", str(remote), f"{other}:{ref}", cwd=repo)
            self.fake.branch_commit = None  # The API's absent observation races with creation on the forge.
            with self.assertRaisesRegex(ForgeError, "did not confirm publication"):
                self.publication().push(store, self.transport(remote), tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), other)
            git("update-ref", "-d", ref, cwd=remote)
            self.publication().push(store, self.transport(remote), tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), tested)

    def test_real_git_fast_forwards_only_from_the_leased_tip(self):
        with tempfile.TemporaryDirectory() as temp:
            repo, store, remote, tested, other = self.real_git(Path(temp))
            ref = f"refs/heads/{BRANCH}"
            git("push", "--quiet", str(remote), f"{tested}:{ref}", cwd=repo)
            git("push", "--quiet", "--force", str(store), f"{other}:{ref}", cwd=repo)  # the checked new head
            self.fake.branch_commit = tested
            self.publication().push(store, self.transport(remote), other, previous=tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), other)
            git("push", "--quiet", "--force", str(remote), f"{tested}:{ref}", cwd=repo)  # another writer rewinds it
            self.fake.branch_commit = tested
            git("update-ref", ref, other, cwd=remote)  # ...and moves it again before our push arrives
            git("commit", "--allow-empty", "-qm", "Newer", cwd=repo)
            newer = git("rev-parse", "HEAD", cwd=repo)
            git("push", "--quiet", "--force", str(store), f"{newer}:{ref}", cwd=repo)
            with self.assertRaisesRegex(ForgeError, "did not confirm publication"):
                self.publication().push(store, self.transport(remote), newer, previous=tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), other, "the lease kept the other writer's head")

    def test_real_git_ancestry_ignores_a_replace_ref_that_fakes_a_fast_forward(self):
        with tempfile.TemporaryDirectory() as temp:
            repo, store, remote, tested, other = self.real_git(Path(temp))
            ref = f"refs/heads/{BRANCH}"
            git("push", "--quiet", str(remote), f"{tested}:{ref}", cwd=repo)
            git("checkout", "--quiet", "--orphan", "diverged", cwd=repo)
            git("commit", "--allow-empty", "-qm", "Diverged", cwd=repo)
            diverged = git("rev-parse", "HEAD", cwd=repo)
            git("push", "--quiet", "--force", str(store), f"{diverged}:{ref}", cwd=repo)
            git("replace", "--graft", diverged, tested, cwd=store)
            fooled = subprocess.run(["git", "merge-base", "--is-ancestor", tested, diverged], cwd=store, env=GIT_ENV)
            self.assertEqual(fooled.returncode, 0, "plain Git believes the replacement")
            self.fake.branch_commit = tested
            with self.assertRaisesRegex(ForgeError, "does not descend"):
                self.publication().push(store, self.transport(remote), diverged, previous=tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), tested)

    def test_real_git_refuses_a_store_whose_common_directory_grafts_a_fast_forward(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo, store, remote, tested, other = self.real_git(root)
            ref = f"refs/heads/{BRANCH}"
            git("push", "--quiet", str(remote), f"{tested}:{ref}", cwd=repo)
            git("checkout", "--quiet", "--orphan", "diverged", cwd=repo)
            git("commit", "--allow-empty", "-qm", "Diverged", cwd=repo)
            diverged = git("rev-parse", "HEAD", cwd=repo)
            git("push", "--quiet", "--force", str(store), f"{diverged}:{ref}", cwd=repo)
            common = root / "common.git"
            git("clone", "--quiet", "--bare", "--mirror", str(store), str(common))
            (common / "info").mkdir(exist_ok=True)
            (common / "info/grafts").write_text(f"{diverged} {tested}\n")
            (store / "commondir").write_text(f"{common}\n")
            self.assertFalse((store / "info/grafts").exists())
            fooled = subprocess.run(["git", f"--git-dir={store}", "-c", "advice.graftFileDeprecated=false",
                                     "merge-base", "--is-ancestor", tested, diverged], env=GIT_ENV)
            self.assertEqual(fooled.returncode, 0, "plain Git applies the common directory's graft")
            self.fake.branch_commit = tested
            with self.assertRaisesRegex(ForgeError, "self-contained work store"):
                self.publication().push(store, self.transport(remote), diverged, previous=tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), tested)

    def test_real_git_ancestry_ignores_a_graft_file_wherever_git_would_look(self):
        with tempfile.TemporaryDirectory() as temp:
            repo, store, remote, tested, other = self.real_git(Path(temp))
            git("checkout", "--quiet", "--orphan", "diverged", cwd=repo)
            git("commit", "--allow-empty", "-qm", "Diverged", cwd=repo)
            diverged = git("rev-parse", "HEAD", cwd=repo)
            git("push", "--quiet", str(store), f"{diverged}:refs/heads/diverged", cwd=repo)
            (store / "info").mkdir(exist_ok=True)
            (store / "info/grafts").write_text(f"{diverged} {tested}\n")
            proof = ("-c", "advice.graftFileDeprecated=false", "merge-base", "--is-ancestor", tested, diverged)
            self.assertEqual(hardened_git(run, store, *proof, config=ISOLATED).returncode, 0, "plain Git is fooled")
            self.assertEqual(hardened_git(run, store, *proof, config=ISOLATED, env=ORIGINAL_OBJECTS).returncode, 1)

    def test_real_git_refuses_store_http_routing_and_tls_overrides(self):
        with tempfile.TemporaryDirectory() as temp:
            repo, store, remote, tested, other = self.real_git(Path(temp))
            self.fake.branch_commit = None
            for key, value in (("http.proxy", "http://proxy.example:3128"),
                               (f"http.{URL}.proxy", "http://proxy.example:3128"),
                               ("http.https://github.com/.curloptResolve", "github.com:443:192.0.2.1"),
                               (f"http.{URL}.sslVerify", "false"), ("http.sslCAInfo", "/tmp/elsewhere.pem"),
                               ("http.https://github.com.followRedirects", "true")):
                with self.subTest(key=key):
                    git("config", key, value, cwd=store)
                    seen = []
                    with self.assertRaisesRegex(ForgeError, "HTTP proxy, host resolution, redirect or TLS"):
                        self.publication().push(store, self.transport(remote, seen), tested)
                    self.assertEqual(seen, [])
                    git("config", "--unset-all", key, cwd=store)
            git("config", f"http.{URL}.lowSpeedLimit", "1", cwd=store)  # Other HTTP settings stay allowed.
            self.publication().push(store, self.transport(remote), tested)

    def test_real_git_refuses_a_store_that_rewrites_the_publication_url(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo, store, remote, tested, other = self.real_git(root)
            decoy = root / "decoy.git"
            git("init", "--quiet", "--bare", str(decoy))
            self.fake.branch_commit = None
            for key, prefix in (("insteadOf", "https://github.com/"), ("pushInsteadOf", URL),
                                ("pushInsteadOf", "https://github.com/example-org/")):
                with self.subTest(key=key, prefix=prefix):
                    git("config", f"url.{decoy.as_uri()}.{key}", prefix, cwd=store)
                    seen = []
                    with self.assertRaisesRegex(ForgeError, "rewrites the publication URL"):
                        self.publication().push(store, self.transport(remote, seen), tested)
                    self.assertEqual(seen, [])
                    git("config", "--remove-section", f"url.{decoy.as_uri()}", cwd=store)
            spaced = "https://elsewhere.example/a b/"  # Each config record is read whole, spaces and all.
            git("config", f"url.{spaced}.pushInsteadOf", URL, cwd=store)
            with self.assertRaisesRegex(ForgeError, "rewrites the publication URL"):
                self.publication().push(store, self.transport(remote), tested)
            git("config", "--remove-section", f"url.{spaced}", cwd=store)
            # A remote with another name plays no part: publication names its URL directly.
            git("config", "remote.engineer-forge.url", URL, cwd=store)
            git("config", "remote.engineer-forge.pushurl", decoy.as_uri(), cwd=store)
            seen = []
            self.publication().push(store, self.transport(remote, seen), tested)
            self.assertEqual(seen, [URL])
            self.assertEqual(git("rev-parse", f"refs/heads/{BRANCH}", cwd=remote), tested)
            self.assertEqual(git("for-each-ref", cwd=decoy), "")

    def test_real_git_refuses_a_remote_named_after_the_publication_url(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo, store, remote, tested, other = self.real_git(root)
            decoy = root / "decoy.git"
            git("init", "--quiet", "--bare", str(decoy))
            ref = f"refs/heads/{BRANCH}"
            for key in ("pushurl", "url"):
                with self.subTest(key=key):
                    git("config", f"remote.{URL}.{key}", decoy.as_uri(), cwd=store)
                    # Git resolves the URL operand as that remote's name and pushes to the decoy, offline.
                    git("-c", "protocol.file.allow=always", "push", "--quiet", URL, f"{tested}:{ref}", cwd=store)
                    self.assertEqual(git("rev-parse", ref, cwd=decoy), tested)
                    git("update-ref", "-d", ref, cwd=decoy)
                    self.fake.branch_commit, seen = None, []
                    with self.assertRaisesRegex(ForgeError, "remote named after the publication URL"):
                        self.publication().push(store, self.transport(remote, seen), tested)
                    self.assertEqual(seen, [])
                    self.assertEqual(git("for-each-ref", cwd=decoy), "")
                    git("config", "--remove-section", f"remote.{URL}", cwd=store)

    def test_credential_wiring_only_loads_the_named_systemd_file(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(ForgeError, "cannot read"):
                Forge.from_systemd(REPO, temp)
            # Use a non-secret fixture in the systemd stand-in.
            path = Path(temp) / CREDENTIAL
            path.write_text("dummy\n")
            path.chmod(0o400)
            self.assertEqual(Forge.from_systemd(REPO, temp).repository, REPO)
        with self.assertRaisesRegex(ForgeError, "owner/repository"):
            Forge("https://example.test/other", TOKEN)

    def test_squash_record_uses_verified_default_ancestry_tree_and_trailer_or_plan(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            git("init", "--quiet", "-b", "main", cwd=repo)
            git("commit", "--allow-empty", "-qm", "Base", cwd=repo)
            base = git("rev-parse", "HEAD", cwd=repo)
            git("switch", "-qc", BRANCH, cwd=repo)
            (repo / "file").write_text("Tested change")
            git("add", ".", cwd=repo)
            git("commit", "-qm", "Tested", cwd=repo)
            tested = git("rev-parse", "HEAD", cwd=repo)
            git("switch", "-q", "main", cwd=repo)
            git("merge", "--squash", BRANCH, cwd=repo)
            git("commit", "-qm", "Squashed", "-m", f"Upstream-Commit: {SHA}", cwd=repo)
            merged = git("rev-parse", "HEAD", cwd=repo)

            def objects(*args):
                return hardened_git(run, repo / ".git", *args)

            row = Pull(17, tested, "merged", merged)
            record = merge_record(row, objects, default_head=merged, tested_head=tested, plan_upstream=SHA)
            self.assertEqual(record, {"pullRequest": 17, "testedHead": tested, "mergedCommit": merged,
                                      "intendedUpstream": SHA, "incorporatedUpstream": SHA, "upstreamEvidence": "trailer",
                                      "testedTreeMatches": True})
            with self.assertRaisesRegex(ForgeError, "default branch"):
                merge_record(row, objects, default_head=base, tested_head=tested, plan_upstream=SHA)
            with self.assertRaisesRegex(ForgeError, "trailer"):
                merge_record(row, objects, default_head=merged, tested_head=tested, plan_upstream=MERGED)
            git("switch", "-qc", "release", base, cwd=repo)
            git("merge", "--squash", BRANCH, cwd=repo)
            git("commit", "-qm", "Squash without a trailer", cwd=repo)
            release = git("rev-parse", "HEAD", cwd=repo)
            result = merge_record(Pull(18, tested, "merged", release), objects,
                                  default_head=release, tested_head=tested, plan_upstream=SHA)
            self.assertEqual(result["upstreamEvidence"], "plan")
            self.assertEqual(result["incorporatedUpstream"], SHA)

            git("switch", "-qc", "another-release", base, cwd=repo)
            git("merge", "--squash", BRANCH, cwd=repo)
            git("rm", "-f", "file", cwd=repo)
            (repo / "notes").write_text("Only the release notes were retained")
            git("add", "notes", cwd=repo)
            git("commit", "-qm", "Squash dropped tested change", "-m", f"Upstream-Commit: {SHA}", cwd=repo)
            edited = git("rev-parse", "HEAD", cwd=repo)
            result = merge_record(Pull(19, tested, "merged", edited), objects,
                                  default_head=edited, tested_head=tested, plan_upstream=SHA)
            self.assertEqual(result["intendedUpstream"], SHA)
            self.assertIsNone(result["incorporatedUpstream"])
            self.assertIsNone(result["upstreamEvidence"])
            self.assertFalse(result["testedTreeMatches"])

            db = sqlite3.connect(":memory:")
            self.addCleanup(db.close)
            plans = PlanStore(db)
            plan = plans.create("example", {"upstream": SHA}, {"fork": base})
            inputs = digest({"pull": row.number, "head": tested})
            plans.evaluate(plan.id, {"merged": inputs})
            claim = plans.start_step(plan.id, "merged", inputs)
            self.assertIsNotNone(claim)
            self.assertTrue(plans.finish_step(plan.id, "merged", inputs, StepState.DONE, result=record,
                                              claim=claim.token))
            self.assertEqual(plans.steps(plan.id)[0].result, record)


if __name__ == "__main__":
    unittest.main()
