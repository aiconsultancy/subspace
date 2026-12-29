"""Exercise the forge contract without real credentials, GitHub or a running unit."""

import base64
import copy
from email.message import Message
from io import BytesIO
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlsplit
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_forge import (CREDENTIAL, CreateLag, CreateRejected, Forge, ForgeError, HTTPFailure, NoAnswer, Publication, Pull, RateLimited, StaleHead, Unconfirmed,  # noqa: E402
                            HeadNotVisible, MergeNotMirrored, RetryableForgeError, PushUnavailable, PushUnconfirmed, ReconciliationUnavailable, merge_record, push_failure)
from engineer_git import ISOLATED, ORIGINAL_OBJECTS, Result, git as hardened_git, run  # noqa: E402
from engineer_inventory_fixture import GIT_ENV, git  # noqa: E402
from engineer_plans import CreateReservation, PlanStore, StepState, digest  # noqa: E402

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
        self.create_error_body = None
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
            value = {"default_branch": self.default_branch, "id": 81, "full_name": REPO}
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
                body = BytesIO(self.create_error_body) if self.create_error_body is not None else None
                raise HTTPError(request.full_url, self.create_error, TOKEN, None, body)
            if self.lose_reply:
                raise URLError(TOKEN)  # diagnostics must not echo the transport's text
            value = self.row
        elif endpoint == "/pulls/17":
            value = self.row
        else:
            raise AssertionError(endpoint)
        return BytesIO(json.dumps(value).encode())


def bind_fixture(publication, commit, *, delivered=False):
    db = sqlite3.connect(":memory:")
    try:
        creation = CreateReservation(PlanStore(db), False, lambda _: None)
        return publication.bind(commit, lambda: ("Fixture update", "Engineer-Plan: 42"),
                                delivered=delivered, creation=creation)
    finally:
        db.close()


def publish_fixture(publication, store, runner, commit):
    return publication.push(store, runner, commit) or bind_fixture(publication, commit, delivered=True)


class ForgeTests(unittest.TestCase):
    def test_short_paginated_pull_lookup_cannot_authorise_create(self):
        for paginated_lookup in (1, 2):
            with self.subTest(paginated_lookup=paginated_lookup):
                fake = FakeForge()
                headers = Message()
                headers["Link"] = f'<https://api.github.com/repos/{REPO}/pulls?page=2>; rel="next"'

                def opener(request, *, timeout):
                    reply = fake.open(request, timeout=timeout)
                    if fake.calls[-1] == ("GET", "/pulls") and fake.calls.count(("GET", "/pulls")) == paginated_lookup:
                        return addinfourl(reply, headers, request.full_url, 200)
                    return reply

                publication = Forge(REPO, TOKEN, opener=opener).publication(BRANCH, "main")
                with self.assertRaisesRegex(ForgeError, "paginated pull request lookup"):
                    bind_fixture(publication, SHA)
                self.assertEqual(fake.calls.count(("GET", "/pulls")), paginated_lookup)
                self.assertNotIn(("POST", "/pulls"), fake.calls)
                self.assertIsNone(fake.row)

    def test_real_forge_reports_header_and_body_throttles_without_exposing_the_body(self):
        for headers, body, delay in (
                ({"Retry-After": "75"}, b"{}", 75),
                ({"X-RateLimit-Remaining": "42"}, b'{"message":"Secondary rate limit; fixture diagnostic"}', 60),
                ({"X-RateLimit-Remaining": "42"}, b'{"message":"Not allowed"}', None),
                ({}, b" " * 8192 + b'{"message":"Secondary rate limit"}', None)):
            reply = Message()
            for key, value in headers.items():
                reply[key] = value

            def open_fixture(request, *, timeout):
                raise HTTPError(request.full_url, 403, "fixture", reply, BytesIO(body))

            with self.subTest(headers=headers, delay=delay), self.assertRaises(NoAnswer if delay is not None else HTTPFailure) as error:
                Forge(REPO, TOKEN, opener=open_fixture).default_branch()
            self.assertEqual(getattr(error.exception, "retry_after", None), delay)
            self.assertNotIn("fixture diagnostic", str(error.exception))

    def setUp(self):
        self.fake = FakeForge()
        self.forge = Forge(REPO, TOKEN, opener=self.fake.open)

    def test_lazy_authenticated_requests_use_the_shared_throttle_classifier(self):
        minted = []

        def token():
            minted.append(True)
            return TOKEN

        def opener(request, *, timeout):
            self.assertEqual(request.get_header("Authorization"), f"Bearer {TOKEN}")
            raise HTTPError(request.full_url, 403, "fixture", {}, BytesIO(b'{"message":"secondary rate limit"}'))

        forge = Forge(REPO, token, opener=opener)
        self.assertEqual(minted, [])
        with self.assertRaises(RateLimited) as refused:
            forge.default_branch()
        self.assertEqual(refused.exception.code, 403)
        self.assertEqual(minted, [True])

    def create(self):
        return bind_fixture(self.forge.publication(BRANCH, "main"), SHA)

    def test_failed_connection_does_not_count_as_a_refusal(self):
        for message in ("Could not resolve host: example.com", "Failed to connect to example.com"):
            self.assertIsInstance(push_failure(Result(128, "", message), ""), PushUnavailable)

    def test_http_outage_is_reconciled_and_expired_last_read_does_not_post(self):
        for diagnostic in ("fatal: The requested URL returned error: 503", "RPC failed; HTTP 502"):
            self.assertIsInstance(push_failure(Result(128, "", diagnostic), ""), PushUnconfirmed)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        store = PlanStore(db)

        def expired():
            raise ReconciliationUnavailable()

        reservation = CreateReservation(store, False, lambda _: None, expired)
        with self.assertRaises(ReconciliationUnavailable):
            self.forge.publication(BRANCH, "main").bind(SHA, lambda: ("title", "body"), creation=reservation)
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM publication_creates").fetchone()[0], 0)

    def test_read_only_recovery_requires_a_matching_pull(self):
        publication = self.forge.publication(BRANCH, "main")
        with self.assertRaises(ReconciliationUnavailable):
            publication.recover(None, SHA)
        pull = self.create()
        self.assertEqual(publication.recover(None, SHA), pull)
        self.assertEqual(publication.recover(pull.number, SHA), pull)
        with self.assertRaises(ReconciliationUnavailable):
            publication.recover(pull.number, "b" * 40 if SHA != "b" * 40 else "a" * 40)
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_422_head_lag_is_retryable(self):
        self.fake.commit_create = False
        self.fake.create_error = 422
        self.fake.create_error_body = b'{"errors":[{"field":"head","code":"invalid"}]}'
        with self.assertRaises(HeadNotVisible):
            self.create()

    def test_adopted_pull_excludes_a_create_when_a_later_listing_is_empty(self):
        pull = self.create()
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        store = PlanStore(db)
        publication = self.forge.publication(BRANCH, "main", plans=store)
        self.assertEqual(publication.find(SHA), pull)
        self.fake.row = None
        with self.assertRaises(CreateLag):
            publication.bind(SHA, lambda: ("title", "body"), creation=CreateReservation(store, False, lambda _: None))
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_replacement_plan_cannot_create_again_even_after_repository_rename(self):
        for successor in (REPO, "example-org/renamed"):
            with self.subTest(repository=successor), tempfile.TemporaryDirectory() as root:
                fake = FakeForge()
                path = Path(root) / "plans.sqlite"
                db = sqlite3.connect(path)
                try:
                    store = PlanStore(db)
                    store.create("fixture", {"target": "first"}, {})
                    publication = Forge(REPO, TOKEN, opener=fake.open).publication(BRANCH, "main")
                    publication.bind(SHA, lambda: ("title", "body"), creation=CreateReservation(store, False, lambda _: None))
                finally:
                    db.close()
                # A closed PR is omitted from both of the successor's all-state lookups.
                fake.row = None
                db = sqlite3.connect(path)
                try:
                    store = PlanStore(db)
                    store.create("fixture", {"target": "replacement"}, {})
                    with patch.object(sys.modules[__name__], "REPO", successor):
                        publication = Forge(successor, TOKEN, opener=fake.open).publication(BRANCH, "main")
                        with self.assertRaisesRegex(CreateLag, "previous plan"):
                            publication.bind(SHA, lambda: ("title", "body"), creation=CreateReservation(store, False, lambda _: None))
                    self.assertEqual(fake.calls.count(("POST", "/pulls")), 1)
                    self.assertTrue(CreateReservation(store, False, lambda _: None).reserve(82, BRANCH))
                    self.assertTrue(CreateReservation(store, False, lambda _: None).reserve(81, BRANCH + "-other"))
                finally:
                    db.close()

    def test_invalid_repository_id_never_reaches_post(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        store = PlanStore(db)
        for identity in (None, True, 0, "81", 2**63):
            with self.subTest(identity=identity):
                self.fake.replies[""] = {"default_branch": "main", "id": identity, "full_name": REPO}
                with self.assertRaisesRegex(ForgeError, "repository identity"):
                    self.forge.publication(BRANCH, "main").bind(SHA, lambda: ("title", "body"), creation=CreateReservation(store, False, lambda _: None))
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_create_recovers_lost_response_and_reuses_the_pr_even_after_merge(self):
        self.fake.lose_reply = True
        self.assertEqual(self.create(), Pull(17, SHA, "open", None))
        self.assertEqual(self.fake.calls, [("GET", "/pulls"), ("GET", ""),
                                           ("GET", "/pulls"), ("GET", BRANCH_REF),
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
                         [("GET", "/pulls"), ("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

    def test_create_422_with_empty_lookup_waits_for_visibility(self):
        self.fake.commit_create = False
        self.fake.create_error = 422
        with self.assertRaisesRegex(Unconfirmed, "not yet visible") as caught:
            self.create()
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertEqual([call for call in self.fake.calls if call[1] == "/pulls"],
                         [("GET", "/pulls"), ("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

    def test_create_422_with_empty_lookup_is_a_definite_refusal(self):
        self.fake.commit_create = False
        self.fake.create_error = 422
        self.fake.create_error_body = b'{"errors":[{"message":"No commits between the refs"}]}'
        with self.assertRaisesRegex(CreateRejected, "no commits between"):
            self.create()
        self.assertEqual(self.fake.calls[-1], ("POST", "/pulls"), "definite validation needs no recovery lookup")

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
        self.fake.branch_commit = MERGED
        with self.assertRaisesRegex(StaleHead, "pull request does not name the expected commit"):
            self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_open_pr_head_lag_retries_read_only_after_the_branch_confirms_delivery(self):
        self.fake.row = pull()
        self.fake.row["head"]["sha"] = MERGED
        with self.assertRaises(Unconfirmed):
            self.create()
        self.fake.row = pull()
        self.assertEqual(self.create().commit, SHA)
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
        del self.fake.replies[checks]["check_runs"][0]["conclusion"]  # GitHub may leave it out while queued.
        self.assertIsNone(self.forge.checks(SHA)["runs"][0]["conclusion"])
        replies = copy.deepcopy(self.fake.replies)
        for listing, holder, key in ((checks, "check_runs", "head_sha"), (f"/commits/{SHA}/status", None, "sha")):
            for value in (["unhashable"], {"sha": SHA}, None, MERGED):
                with self.subTest(listing=listing, value=value):
                    self.fake.replies = copy.deepcopy(replies)  # A failed subtest leaves the next one intact.
                    reply = self.fake.replies[listing]
                    (reply[holder][0] if holder else reply)[key] = value
                    with self.assertRaisesRegex(ForgeError, "different commit"):
                        self.forge.checks(SHA)
        self.fake.replies = replies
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
        """A Git that makes its scratch directory, has the local branch at local and previous as an ancestor (or
        not)."""
        if "init" in argv:
            return Result(0, "", "")
        if "rev-parse" in argv:
            return Result(0, f"{local}\n", "")
        if "merge-base" in argv:
            return Result(0 if ancestor else 1, "", "")
        raise AssertionError(argv)

    def no_push(self, argv, env, **kwargs):
        self.assertNotIn("push", argv)
        return self.answer(argv)

    def publication(self):
        return self.forge.publication(BRANCH, "main")

    def publish(self, store, runner, commit):
        # Git transport tests below check the actual ref/lease, independently of GitHub's POST contract.
        def transport(argv, *args, **kwargs):
            result = runner(argv, *args, **kwargs)
            if "push" in argv and result.ok:
                self.fake.branch_commit = commit  # Expose the successful Git write to the fixture REST endpoint.
            return result

        return self.publication().push(store, transport, commit) or Pull(17, commit, "open", None)

    def test_peer_waits_without_push_or_creation_intent_then_adopts_the_writers_pull(self):
        peer = Forge(REPO, TOKEN, opener=self.fake.open, writer=False).publication(BRANCH, "main")
        self.fake.branch_commit = None
        with tempfile.TemporaryDirectory() as temp, self.assertRaises(RetryableForgeError):
            peer.push(self.store(temp), self.no_push, SHA, before_write=self.fail)
        self.fake.branch_commit = SHA
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        creation = CreateReservation(PlanStore(db), False, self.fail)
        with self.assertRaises(RetryableForgeError):
            peer.bind(SHA, self.fail, creation=creation)
        pull = self.create()
        self.assertEqual(peer.bind(SHA, self.fail, creation=creation), pull)
        with self.assertRaises(ForgeError):
            peer.find("b" * 40, remember=self.fail)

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
                    self.assertIn("credential.helper=", argv)
                    self.assertNotIn(f"--git-dir={repo}", argv)  # The scratch directory, over the store's objects.
                    self.assertEqual(env["GIT_OBJECT_DIRECTORY"], str(repo / "objects"))
                    self.assertEqual(env["GIT_NO_REPLACE_OBJECTS"], "1")
                    self.assertFalse(Path(env["GIT_GRAFT_FILE"]).exists())
                    self.assertNotIn("--force", argv)
                    return Result(1, TOKEN, TOKEN)
                self.assertNotIn("GIT_CONFIG_VALUE_0", env)
                return self.answer(argv)

            with self.assertRaisesRegex(ForgeError, "exit 1") as caught:
                self.publish(repo, runner, SHA)
            self.assertNotIn(TOKEN, str(caught.exception))
            self.assertEqual([next(word for word in ("init", "rev-parse", "push") if word in argv)
                              for argv in calls], ["init", "rev-parse", "rev-parse", "push"])
            self.assertIn(f"--git-dir={repo}", calls[1])  # Only the branch's ref is read in the store itself.
            with self.assertRaisesRegex(StaleHead, "local Engineer branch"):
                self.publish(repo, runner, MERGED)

    def test_push_refuses_moved_and_default_heads_and_does_not_repeat_a_write(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            self.fake.branch_commit = MERGED
            with self.assertRaisesRegex(StaleHead, "remote Engineer branch does not name the expected commit"):
                self.publish(repo, self.no_push, SHA)
            self.fake.branch_commit = SHA
            self.publish(repo, self.no_push, SHA)
            self.fake.default_branch = BRANCH
            with self.assertRaisesRegex(ForgeError, "current default branch"):
                self.publish(repo, self.no_push, SHA)

    def test_push_refuses_a_store_that_shares_or_borrows_objects(self):
        self.fake.branch_commit = None
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            for name in ("commondir", "objects/info/alternates"):
                with self.subTest(name=name):
                    (repo / name).write_text(f"{temp}\n")
                    with self.assertRaisesRegex(ForgeError, "work store"):
                        self.publish(repo, self.no_push, SHA)
                    (repo / name).unlink()

    def test_a_deleted_branch_name_bound_to_another_commit_is_not_recreated(self):
        self.fake.branch_commit = None  # GitHub deleted the merged branch.
        self.fake.row = pull(state="closed", merged=True, merge_commit_sha=MERGED)
        self.fake.row["head"]["sha"] = MERGED
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(StaleHead, "the pull request does not name"):
                self.publish(self.store(temp), self.no_push, SHA)

    def test_absent_head_rechecks_for_a_pr_created_merged_and_deleted_since_find(self):
        self.fake.branch_commit = None

        def changed(method, path, **kwargs):
            if path == "":  # The PR appeared during admission, after the absent ref observation.
                self.fake.row = pull(state="closed", merged=True, merge_commit_sha=MERGED)
            return request(method, path, **kwargs)

        request = self.forge._request
        with tempfile.TemporaryDirectory() as temp, patch.object(self.forge, "_request", side_effect=changed):
            adopted = publish_fixture(self.publication(), self.store(temp), self.no_push, SHA)
        self.assertEqual(adopted, Pull(17, SHA, "merged", MERGED))
        self.assertEqual(self.fake.calls[:4], [("GET", "/pulls"), ("GET", BRANCH_REF), ("GET", ""), ("GET", "/pulls")])
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_closed_pr_appearing_during_admission_is_adopted_before_post(self):
        def changed(method, path, **kwargs):
            if path == "":
                self.fake.row = pull(state="closed")
            return request(method, path, **kwargs)

        request = self.forge._request
        with tempfile.TemporaryDirectory() as temp, patch.object(self.forge, "_request", side_effect=changed):
            adopted = publish_fixture(self.publication(), self.store(temp), self.no_push, SHA)
        self.assertEqual(adopted, Pull(17, SHA, "closed", None))
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_new_head_promoted_to_default_after_push_does_not_post(self):
        self.fake.branch_commit = None

        def transport(argv, env, **kwargs):
            if "push" in argv:
                self.fake.branch_commit = SHA
                self.fake.default_branch = BRANCH
                return Result(0, "", "")
            return self.answer(argv)

        with tempfile.TemporaryDirectory() as temp, self.assertRaisesRegex(ForgeError, "current default branch"):
            publish_fixture(self.publication(), self.store(temp), transport, SHA)
        self.assertEqual(self.fake.branch_commit, SHA)
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_a_fast_forward_leases_the_published_tip_and_needs_a_descendant(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = self.store(temp)
            pushes = []

            def runner(ancestor):
                def answer(argv, env, **kwargs):
                    if "push" in argv:
                        pushes.append(argv)
                        return Result(0, "", "")
                    if "merge-base" in argv and type(ancestor) is int:
                        return Result(ancestor, "", "")
                    if "merge-base" in argv:
                        self.assertEqual(argv[-2:], [MERGED, SHA])
                        self.assertNotIn(f"--git-dir={repo}", argv)
                        self.assertEqual(env["GIT_OBJECT_DIRECTORY"], str(repo / "objects"))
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
            with self.assertRaisesRegex(ForgeError, "could not prove"):
                self.publication().push(repo, runner(128), SHA, previous=MERGED)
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
        """Run Git as asked, but send the push to remote over file:// in place of GitHub: the URL operand, refspec and
        lease are kept, and a command-line insteadOf maps GitHub's URL to remote as Git resolves it. seen, if given,
        records the URL Git was asked to push to."""
        def local(argv, env, **kwargs):
            if "--porcelain" in argv:
                if seen is not None:
                    seen.append(argv[-2])
                index = argv.index("push")
                argv = [*argv[:index], "-c", "protocol.file.allow=always", "-c",
                        f"url.{remote.as_uri()}.insteadOf={URL}", *argv[index:]]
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
            with self.assertRaisesRegex(ForgeError, "stale info"):
                self.publish(store, self.transport(remote), tested)
            self.assertEqual(git("rev-parse", ref, cwd=remote), other)
            git("update-ref", "-d", ref, cwd=remote)
            self.publish(store, self.transport(remote), tested)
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
            with self.assertRaisesRegex(ForgeError, "stale info"):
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

    def test_real_git_ignores_hostile_store_configuration_and_history_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo, store, remote, tested, other = self.real_git(root)
            decoy = root / "decoy.git"
            git("init", "--quiet", "--bare", str(decoy))
            ref = f"refs/heads/{BRANCH}"
            git("config", f"remote.{URL}.pushurl", decoy.as_uri(), cwd=store)
            # Plain Git takes the URL operand as that remote's name and pushes to the decoy, offline.
            git("-c", "protocol.file.allow=always", "push", "--quiet", URL, f"{tested}:{ref}", cwd=store)
            self.assertEqual(git("rev-parse", ref, cwd=decoy), tested)
            git("update-ref", "-d", ref, cwd=decoy)
            for key, value in ((f"url.{decoy.as_uri()}.insteadOf", "https://github.com/"),
                               (f"url.{decoy.as_uri()}.pushInsteadOf", URL), ("protocol.file.allow", "always"),
                               ("http.proxy", "http://proxy.example:3128"), (f"http.{URL}.sslVerify", "false"),
                               ("http.https://github.com/.curloptResolve", "github.com:443:192.0.2.1"),
                               ("http.followRedirects", "true"), ("credential.helper", f"!touch {root}/helper")):
                git("config", key, value, cwd=store)
            (store / "info").mkdir(exist_ok=True)
            (store / "info/grafts").write_text(f"{other} {tested}\n")
            self.fake.branch_commit, seen = None, []
            self.publish(store, self.transport(remote, seen), tested)
            self.assertEqual(seen, [URL])
            self.assertEqual(git("rev-parse", ref, cwd=remote), tested)
            self.assertEqual(git("for-each-ref", cwd=decoy), "")
            self.assertFalse((root / "helper").exists())

    def test_real_git_preflight_of_a_partial_clone_fetches_nothing_and_runs_no_helper(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo, store, remote, tested, other = self.real_git(root)  # other's parent is tested
            git("commit", "--allow-empty", "-qm", "Newest", cwd=repo)
            newest = git("rev-parse", "HEAD", cwd=repo)
            ref = f"refs/heads/{BRANCH}"
            git("push", "--quiet", str(remote), f"{tested}:{ref}", cwd=repo)
            partial = root / "partial.git"  # A partial clone whose promisor serves everything it lacks.
            git("init", "--quiet", "--bare", str(partial))

            def add(sha, kind):
                body = subprocess.run(["git", "cat-file", kind, sha], cwd=repo, env=GIT_ENV, check=True,
                                      capture_output=True, text=True).stdout
                git("hash-object", "-w", "-t", kind, "--stdin", cwd=partial, input=body)

            add(git("rev-parse", f"{tested}^{{tree}}", cwd=repo), "tree")
            add(tested, "commit")
            (partial / ref).parent.mkdir(parents=True, exist_ok=True)
            (partial / ref).write_text(f"{newest}\n")  # The branch names a commit the clone lacks.
            for key, value in (("core.repositoryformatversion", "1"), ("extensions.partialClone", "origin"),
                               ("remote.origin.url", repo.as_uri()), ("remote.origin.promisor", "true"),
                               ("protocol.file.allow", "always"), ("credential.helper", f"!touch {root}/helper")):
                git("config", key, value, cwd=partial)
            partial.chmod(0o700)
            packs = partial / "objects/pack"
            lazy = subprocess.run(["git", f"--git-dir={partial}", "rev-parse", "--verify", f"{ref}^{{commit}}"],
                                  env=GIT_ENV, capture_output=True, text=True)
            self.assertEqual((lazy.returncode, lazy.stdout.strip()), (0, newest), "plain Git fetches what it lacks")
            self.assertTrue(any(packs.iterdir()))
            shutil.rmtree(packs)  # Forget what that fetched.
            packs.mkdir()
            self.fake.branch_commit = tested
            with self.assertRaisesRegex(StaleHead, "local Engineer branch"):
                self.publication().push(partial, self.transport(remote), newest, previous=tested)
            add(newest, "commit")  # Now the head is present, but not other, the parent between it and tested.
            with self.assertRaisesRegex(ForgeError, "does not descend|could not prove"):
                self.publication().push(partial, self.transport(remote), newest, previous=tested)
            self.assertEqual(list(packs.iterdir()), [], "publication fetched nothing")
            self.assertFalse((partial / "objects" / other[:2] / other[2:]).exists())
            self.assertFalse((root / "helper").exists())
            self.assertEqual(git("rev-parse", ref, cwd=remote), tested)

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
            record = merge_record(row, objects, base_head=merged, tested_head=tested, plan_upstream=SHA)
            self.assertEqual(record, {"pullRequest": 17, "testedHead": tested, "mergedCommit": merged,
                                      "intendedUpstream": SHA, "incorporatedUpstream": SHA, "upstreamEvidence": "trailer",
                                      "testedTreeMatches": True})
            with self.assertRaisesRegex(ForgeError, "base branch") as refused:
                merge_record(row, objects, base_head=base, tested_head=tested, plan_upstream=SHA)
            self.assertNotIsInstance(refused.exception, RetryableForgeError)
            with self.assertRaises(MergeNotMirrored):
                merge_record(Pull(17, tested, "merged", "e" * 40), objects, base_head=merged, tested_head=tested,
                             plan_upstream=SHA)
            with self.assertRaises(MergeNotMirrored):
                merge_record(row, objects, base_head="e" * 40, tested_head=tested, plan_upstream=SHA)
            with self.assertRaisesRegex(ForgeError, "trailer"):
                merge_record(row, objects, base_head=merged, tested_head=tested, plan_upstream=MERGED)
            git("switch", "-qc", "release", base, cwd=repo)
            git("merge", "--squash", BRANCH, cwd=repo)
            git("commit", "-qm", "Squash without a trailer", cwd=repo)
            release = git("rev-parse", "HEAD", cwd=repo)
            result = merge_record(Pull(18, tested, "merged", release), objects,
                                  base_head=release, tested_head=tested, plan_upstream=SHA)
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
                                  base_head=edited, tested_head=tested, plan_upstream=SHA)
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
                                              claim=claim.token, charged=False))
            self.assertEqual(plans.steps(plan.id)[0].result, record)


if __name__ == "__main__":
    unittest.main()
