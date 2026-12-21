"""Exercise the forge contract without real credentials, GitHub or a running unit."""

import base64
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_forge import CREDENTIAL, Forge, ForgeError, HTTPFailure, Pull, Unconfirmed, merge_record  # noqa: E402
from engineer_git import Result, git as hardened_git, run  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_plans import PlanStore, StepState, digest  # noqa: E402

REPO = "example-org/project"
TOKEN = "fixture_secret_not_a_real_token"
BRANCH = "engineer/upstream-subspace-example"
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

    def open(self, request, *, timeout):
        url = urlsplit(request.full_url)
        assert url.scheme == "https" and url.netloc == "api.github.com"
        assert request.get_header("Authorization") == f"Bearer {TOKEN}"
        endpoint = url.path.removeprefix(f"/repos/{REPO}")
        self.calls.append((request.method, endpoint))
        if endpoint in self.replies:
            value = self.replies[endpoint]
        elif endpoint == "/pulls" and request.method == "GET":
            if self.fail_recovery_lookup and ("POST", "/pulls") in self.calls:
                raise HTTPError(request.full_url, 502, TOKEN, None, None)
            assert parse_qs(url.query) == {"state": ["all"], "head": [f"example-org:{BRANCH}"],
                                           "base": ["main"], "per_page": ["100"]}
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
        self.assertEqual(self.fake.calls, [("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls"),
                                           ("GET", "/pulls/17")])
        self.fake.row = pull(state="closed", merged=True, merge_commit_sha=MERGED)
        self.assertEqual(self.create().merged_commit, MERGED)
        self.assertEqual(self.fake.calls.count(("POST", "/pulls")), 1)

    def test_unconfirmed_absent_pr_is_not_created_twice_in_one_attempt(self):
        self.fake.lose_reply = True
        self.fake.commit_create = False
        with self.assertRaises(Unconfirmed) as caught:
            self.create()
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertEqual(self.fake.calls, [("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

    def test_create_422_with_empty_lookup_is_a_definite_refusal(self):
        self.fake.commit_create = False
        self.fake.create_error = 422
        with self.assertRaises(HTTPFailure) as caught:
            self.create()
        self.assertEqual(caught.exception.code, 422)
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertEqual(self.fake.calls, [("GET", "/pulls"), ("POST", "/pulls"), ("GET", "/pulls")])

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
        with self.assertRaisesRegex(ForgeError, "no longer names the tested commit"):
            self.create()
        self.assertNotIn(("POST", "/pulls"), self.fake.calls)

    def test_exact_head_checks_and_default_branch(self):
        checks = f"/commits/{SHA}/check-runs"
        self.fake.replies.update({checks: {"total_count": 1, "check_runs": [
            {"head_sha": SHA, "name": "Project checks", "status": "completed", "conclusion": "success"}]},
            f"/commits/{SHA}/status": {"sha": SHA, "total_count": 1,
                                       "statuses": [{"context": "Legacy check", "state": "pending"}]},
            "": {"default_branch": "main"},
            "/git/ref/heads/main": {"ref": "refs/heads/main", "object": {"type": "commit", "sha": MERGED}}})
        self.assertEqual(self.forge.checks(SHA), {"commit": SHA, "runs": [
            {"name": "Project checks", "status": "completed", "conclusion": "success"}],
            "statuses": [{"context": "Legacy check", "state": "pending"}]})
        self.assertEqual(self.forge.default_head(), MERGED)
        self.fake.replies[checks]["total_count"] = 101
        with self.assertRaisesRegex(ForgeError, "complete check listing"):
            self.forge.checks(SHA)

    def test_push_ref_is_pinned_and_token_is_passed_only_in_child_environment(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp) / "store.git"
            git("init", "--quiet", "--bare", str(repo))
            repo.chmod(0o700)
            calls = []

            def runner(argv, env, **kwargs):
                calls.append(argv)
                self.assertNotIn(TOKEN, " ".join(argv))
                if "push" in argv:
                    credential = env["GIT_CONFIG_VALUE_0"].split()[-1]
                    self.assertEqual(base64.b64decode(credential).decode(), f"x-access-token:{TOKEN}")
                    self.assertNotIn(credential, " ".join(argv))
                    self.assertEqual(argv[-1], f"{SHA}:refs/heads/{BRANCH}")
                    self.assertNotIn("--force", argv)
                    return Result(1, TOKEN, TOKEN)
                self.assertNotIn("GIT_CONFIG_VALUE_0", env)
                return (Result(0, f"{SHA}\n", "") if "rev-parse" in argv
                        else Result(0, f"https://github.com/{REPO}.git\n", ""))

            with self.assertRaisesRegex(ForgeError, "exit 1") as caught:
                self.forge.push(repo, runner, BRANCH, SHA)
            self.assertNotIn(TOKEN, str(caught.exception))
            self.assertEqual(len(calls), 3)
            with self.assertRaisesRegex(ForgeError, "Engineer feature branch"):
                self.forge.push(repo, runner, "main", SHA)
            with self.assertRaisesRegex(ForgeError, "no longer names"):
                self.forge.push(repo, runner, BRANCH, MERGED)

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
