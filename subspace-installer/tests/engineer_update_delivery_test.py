"""Initial deployment publication through the real planner and a lagging GitHub fixture."""

from email.message import Message
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import engineer_update_deploy_test as fixture
from engineer_forge import CREATE_POLLS, RECONCILIATION_SECONDS
from engineer_git import Result
from engineer_inventory_fixture import git
from engineer_plan_model import StepState
from engineer_plans import PlanStore, digest
from engineer_update_deploy import DELIVERY_POLLS, MAX_REDELIVERIES, REDELIVERY_POLLS, Checkpoint
from engineer_update_fixture import PagedPublicationLookup
from engineer_updates import HELD


class InitialDeliveryTests(fixture.DeployStepTestCase):
    def setUp(self):
        super().setUp()
        self.fx.clean_release()
        self.deployment_remote()

    def test_throttled_create_stops_requests_and_does_not_count_a_visibility_poll(self):
        headers = Message()
        headers["Retry-After"] = "900"
        self.github.post_error = (403, headers)
        plan = self.plan()["plan"]
        for poll in range(2):
            row = self.deploy(plan)
            self.assertEqual((row.state, row.due, row.failures), (StepState.WAITING, self.clock.now + 900, 0))
            self.assertEqual(row.external["pending"]["visibility_polls"], 0)
            self.assertEqual(self.github.requests[-1], ("POST", "/pulls"))
            if poll == 0:
                self.clock.now = row.due
                self.plan()
        self.assertEqual(self.github.posts, 2)

    def test_create_saves_the_number_before_a_404_and_reuses_the_confirmed_pull(self):
        self.github.pull_error = (404, Message(), b"{}")
        plan = self.plan()["plan"]
        row = self.deploy(plan)
        self.assertEqual((row.external["pull"], row.state, row.failures, self.github.posts), (1, StepState.WAITING, 0, 1))
        commit = row.external["pending"]["intended"]
        self.github.omit_list = True
        self.github.pull_error = None
        self.github.read_heads = [commit, "a" * 40]
        reads, listings = self.github.numbered_reads, self.github.list_reads
        self.clock.now = row.due
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.github.numbered_reads, self.github.list_reads, self.github.posts), (reads + 1, listings, 1))
        self.assertEqual(self.github.read_heads, ["a" * 40], "follow must not consume the next stale response")
        self.assertEqual((self.deploy(plan).external["head"], self.deploy(plan).failures), (commit, 0))

    def test_first_pull_recovers_review_text_in_full_from_the_intended_commit(self):
        title = "Fixture pull title"
        body = "".join(f"Left for review: fixture/{i}.example\n" for i in range(100))
        self.assertGreater(len(body), 2048)
        self.github.missing_ref = True
        with patch("engineer_deploy_repo.message", return_value=(title, body)):
            plan = self.plan()["plan"]
        row = self.deploy(plan)
        self.assertEqual(row.state, StepState.WAITING)
        self.assertNotIn(title, str(row.external))
        self.assertNotIn("Left for review", str(row.external))
        self.github.missing_ref = False
        self.clock.now = row.due
        self.assertEqual(self.plan()["state"], "waiting")
        pull, = self.forge.pulls(fixture.REPO)
        self.assertEqual((pull["title"], pull["body"]), (title, body))

    def test_duplicate_422_reconciles_read_only_with_a_bound(self):
        self.github.post_error = (422, Message(), b'{"errors":[{"message":"A pull request already exists for example"}]}')
        self.github.omit_list = True
        plan = self.plan()["plan"]
        self.assertEqual((self.deploy(plan).state, self.deploy(plan).failures), (StepState.WAITING, 0))
        for _ in range(CREATE_POLLS - 1):
            row = self.deploy(plan)
            self.clock.now = row.due
            self.plan()
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures, self.github.posts), (StepState.BLOCKED, 1, 1))
        self.assertIn("did not confirm creation", row.result["action"])
        reads = self.github.list_reads
        self.clock.now = row.due
        self.plan()
        self.assertEqual((self.github.list_reads, self.github.posts), (reads, 1))

    def test_deployment_adopts_lost_create_after_automatic_base_refresh(self):
        self.forge.lose_next_create = True
        plan = self.plan()["plan"]
        [pull] = self.forge.pulls(fixture.REPO)
        self.forge.update(fixture.REPO, pull["number"], state="closed")
        self.github.omit_list = True
        for _ in range(CREATE_POLLS):
            self.clock.now = self.deploy(plan).due
            self.plan()
        self.assertEqual((self.deploy(plan).state, self.deploy(plan).failures), (StepState.BLOCKED, 1))

        self.base["settingsDigest"] = "unrelated refresh with a stale listing"
        self.assertEqual(self.plan()["state"], "waiting")
        pending = self.deploy(plan).external["pending"]
        self.assertTrue(pending["create_attempted"])
        self.assertEqual(pending["create_polls"], 1)
        for _ in range(CREATE_POLLS - 1):
            self.clock.now = self.deploy(plan).due
            self.plan()
        self.assertEqual(self.deploy(plan).state, StepState.BLOCKED)

        self.base["settingsDigest"] = "unrelated refresh with a visible listing"
        self.github.omit_list = False
        before = len(self.github.requests)
        self.assertEqual(self.plan()["state"], "blocked")  # The found PR is closed, not a new create.
        self.assertEqual(self.github.requests[before], ("GET", "/pulls"))
        self.assertEqual(self.deploy(plan).external["pull"], pull["number"])
        self.assertEqual((self.push_count, self.github.posts, len(self.forge.pulls(fixture.REPO))), (1, 1, 1))

    def test_returning_to_earlier_deployment_inputs_keeps_the_create_reservation(self):
        self.forge.lose_next_create = True
        plan = self.plan()["plan"]
        first = self.deploy(plan).external
        [pull] = self.forge.pulls(fixture.REPO)
        self.forge.update(fixture.REPO, pull["number"], state="closed")
        remote = self.forge.repositories[fixture.REPO]
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=remote)
        self.github.omit_list = True

        # A true input change prepares a distinct deterministic branch. The
        # fixture withholds B's initial lookup so B cannot write anything.
        base_a = self.base["deployment"]["commit"]
        self.fx.commit_files(remote, {"fleet-note": "Refresh fixture B\n"}, "docs: refresh deployment inputs")
        self.base["deployment"]["commit"] = git("rev-parse", "main", cwd=remote)
        open_request = self.github.open

        def delay_b(request, *, timeout):
            if request.method == "GET" and request.full_url.split("?", 1)[0].endswith("/pulls"):
                raise URLError("fixture B's lookup was unavailable")
            return open_request(request, timeout=timeout)

        with patch.object(self.github, "open", side_effect=delay_b):
            self.assertEqual(self.plan(), {"plan": plan, "state": "waiting"})
        newer = self.deploy(plan).external
        self.assertNotEqual(newer["inputs"], first["inputs"])
        self.assertNotEqual(newer["branch"], first["branch"])
        self.assertEqual((self.push_count, self.github.posts), (1, 1))

        self.base["deployment"]["commit"] = base_a
        before = len(self.github.requests)
        self.assertEqual(self.plan(), {"plan": plan, "state": "waiting"})
        saved = self.deploy(plan).external
        self.assertEqual((saved["inputs"], saved["branch"]), (first["inputs"], first["branch"]))
        self.assertTrue(saved["pending"]["delivered"])
        self.assertTrue(saved["pending"]["create_attempted"])
        self.assertEqual(self.github.requests[before:], [("GET", "/pulls")])
        self.assertIsNone(self.forge.ref(fixture.REPO, pull["head"]))
        self.assertEqual((self.push_count, self.github.posts, len(self.forge.pulls(fixture.REPO))), (1, 1, 1))

    def test_paginated_final_deployment_lookup_refuses_before_creating(self):
        paginated = PagedPublicationLookup(self.github.open, self.forge, fixture.REPO, self.github.row,
                                           lambda: self.push_count == 1)
        with patch.object(self.github, "open", side_effect=paginated):
            result = self.plan()
        self.assertEqual(self.github.posts, 0)
        self.assertEqual(result["state"], "failed")
        self.assertIn("paginated pull request lookup", self.deploy(result["plan"]).result["error"])
        self.assertEqual(paginated.pages, ["1"])
        [pull] = self.forge.pulls(fixture.REPO)
        self.assertEqual((pull["number"], pull["state"]), (paginated.pull["number"], "closed"))

    def test_422_no_commits_refuses_without_a_second_lookup(self):
        self.github.post_error = (422, Message(), b'{"errors":[{"message":"No commits between base and head: fixture"}]}')
        plan = self.plan()["plan"]
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures, self.github.posts), (StepState.BLOCKED, 1, 1))
        self.assertIn("no commits between", row.result["action"])
        self.assertEqual(self.github.requests[-1], ("POST", "/pulls"))

    def test_definite_rejection_during_redelivery_preserves_the_action_and_stops_writes(self):
        self.drop_push = True
        plan = self.plan()["plan"]
        self.push_error = Result(1, "!\tfixture\t[remote rejected] (GH013: protected branch)", "")
        for _ in range(REDELIVERY_POLLS + 1):
            self.clock.now = self.deploy(plan).due
            self.plan()
        row = self.deploy(plan)
        action = row.result["action"]
        self.assertIn("GH013: protected branch", action)
        self.assertEqual((row.failures, self.push_count, row.external["pending"]["redeliveries"]), (1, 2, 1))
        for _ in range(2):
            self.clock.now = self.deploy(plan).due
            self.plan()
            self.assertEqual(self.deploy(plan).result["action"], action)
        self.assertEqual(self.push_count, 2)
        # A journal reset retains the tested intent but clears the refused-write disposition.
        PlanStore(self.db).evaluate(plan, {"deploy-repo": digest("fixture reset")})
        self.push_error = None
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts), (3, 1))

    def test_unconfirmed_git_writes_are_capped(self):
        self.push_error = Result(128, "", "unexpected disconnect")
        plan = self.plan()["plan"]
        for _ in range((REDELIVERY_POLLS + 1) * (MAX_REDELIVERIES + 1)):
            self.clock.now = self.deploy(plan).due
            self.plan()
        row = self.deploy(plan)
        self.assertEqual((row.state, self.push_count), (StepState.BLOCKED, MAX_REDELIVERIES + 1))
        self.assertIn("guarded retries", row.result["action"])
        self.assertEqual(row.external["pending"]["refused"], row.result["action"])
        requests = self.github.requests.copy()
        self.clock.now = row.due
        self.plan()
        self.assertEqual(self.deploy(plan).failures, 2)
        self.assertEqual((self.github.requests, self.push_count), (requests, MAX_REDELIVERIES + 1))

    def test_persistently_missing_acknowledged_first_branch_can_be_held(self):
        self.github.missing_ref = True
        plan = self.plan()["plan"]
        checked = list(self.checks_run)
        for _ in range(DELIVERY_POLLS + 1):
            self.clock.now = self.deploy(plan).due
            self.plan()
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures, row.due), (StepState.BLOCKED, 3, HELD))
        self.assertIn("Restore the tested branch", row.result["action"])
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 0, checked))

    def moved_first_ref(self):
        launch = self.transport
        remote = self.forge.repositories[fixture.REPO]
        base = self.base["deployment"]["commit"]

        def move(argv, env, **kwargs):
            result = launch(argv, env, **kwargs)
            if "--porcelain" in argv:
                self.assertTrue(result.ok)
                git("update-ref", argv[-1].split(":", 1)[1], base, cwd=remote)
            return result

        with patch.object(self, "transport", side_effect=move):
            plan = self.plan()["plan"]
        self.assertEqual(self.deploy(plan).external["pending"]["visibility_polls"], 1)
        return plan

    def test_persistently_moved_acknowledged_first_branch_can_be_held(self):
        plan = self.moved_first_ref()
        checked = list(self.checks_run)
        for _ in range(DELIVERY_POLLS + 1):
            self.clock.now = self.deploy(plan).due
            self.plan()
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures, row.due), (StepState.BLOCKED, 3, HELD))
        self.assertIn("Restore the tested branch", row.result["action"])
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 0, checked))

    def test_moved_deployment_ref_and_failed_reads_reach_reconciliation_deadline(self):
        started = self.clock.now
        plan = self.moved_first_ref()
        with patch.object(self.github, "open", side_effect=URLError("fixture timeout")) as opener:
            for now in (self.deploy(plan).due, started + RECONCILIATION_SECONDS - 1):
                self.clock.now = now
                self.assertEqual(self.plan()["state"], "waiting")
                self.assertEqual(self.deploy(plan).external["pending"]["visibility_polls"], 1)
            self.clock.now = self.deploy(plan).due
            self.assertEqual(self.clock.now, started + RECONCILIATION_SECONDS)
            opener.reset_mock()
            self.assertEqual(self.plan()["state"], "blocked")
            opener.assert_not_called()
        row = self.deploy(plan)
        self.assertEqual((row.result["reason"], row.failures), ("ReconciliationUnavailable", 1))
        self.assertEqual((self.push_count, self.github.posts), (1, 0))

    def test_deployment_ref_recovers_from_a_short_burst_of_failed_reads(self):
        plan = self.moved_first_ref()
        failures = iter(range(DELIVERY_POLLS))
        headers = Message()
        headers["Retry-After"] = "90"

        def temporarily_unavailable(request, *, timeout):
            if next(failures) % 2:
                raise HTTPError(request.full_url, 429, "fixture throttle", headers, None)
            raise URLError("fixture timeout")

        with patch.object(self.github, "open", side_effect=temporarily_unavailable):
            for _ in range(DELIVERY_POLLS):
                self.clock.now = self.deploy(plan).due
                self.assertEqual(self.plan()["state"], "waiting")
        row = self.deploy(plan)
        self.assertEqual((row.external["pending"]["visibility_polls"], row.failures), (1, 0))
        git("update-ref", f"refs/heads/{row.external['branch']}", row.external["pending"]["intended"],
            cwd=self.forge.repositories[fixture.REPO])
        self.clock.now = row.due
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.deploy(plan).external["pull"]), (1, 1, 1))


class PendingMigrationTest(unittest.TestCase):
    def test_flat_pending_is_read_and_written_nested_without_pr_text(self):
        old = {"inputs": "digest", "intended": "a" * 40, "delivered": True, "delivery_polls": 2,
               "create_pull": {"title": "legacy text", "body": "legacy body"}}
        wire = Checkpoint.resume(old, "digest").wire()
        self.assertEqual(wire["pending"], {"intended": "a" * 40, "delivered": True, "observations": 0,
                                           "visibility_polls": 2, "redeliveries": 0, "attempted": True,
                                           "create_attempted": True, "create_polls": 0, "refused": None,
                                           "reconcile_started": None, "reconcile_passes": 0})
        self.assertNotIn("create_pull", wire)
        self.assertNotIn("intended", wire)
        self.assertEqual(Checkpoint.resume(wire, "digest").wire(), wire)
        # A flat intent did not record whether the POST was sent. Without a PR number, never send a second POST.
        numbered = Checkpoint.resume({**old, "pull": 2}, "digest").wire()
        self.assertFalse(numbered["pending"]["create_attempted"])


class RepairedDeliveryTests(fixture.DeployStepTestCase):
    def test_multiline_repair_cannot_replace_the_original_review_text(self):
        self.fx.clean_release()
        self.deployment_remote(fixed=False)
        self.repair = lambda *args: (fixture.fix_kit(*args)[0], "Repair title\n\nRepair explanation")
        title, body = "Deployment title", "Left for review: fixture/new-setting\n"
        with patch("engineer_deploy_repo.message", return_value=(title, body)):
            plan = self.plan()["plan"]
        pull, = self.forge.pulls(fixture.REPO)
        self.assertEqual(self.deploy(plan).external["repairs"], 1)
        tip = self.deploy(plan).external["head"]
        self.assertIn("Repair explanation",
                      fixture.git("show", "-s", "--format=%B", tip, cwd=self.forge.repositories[fixture.REPO]))
        self.assertEqual((pull["title"], pull["body"]), (title, body))

    def test_pull_closed_between_repair_push_and_binding_is_uncharged(self):
        self.fx.clean_release()
        self.deployment_remote()
        self.repair = fixture.add_notes
        plan = self.plan()["plan"]
        pull, = self.forge.pulls(fixture.REPO)
        number, first = pull["number"], self.deploy(plan).external["head"]
        self.forge.run_ci(fixture.REPO, number)
        self.github.verdicts[first] = "failure"
        transport = self.transport

        def closing_push(argv, env, **kwargs):
            result = transport(argv, env, **kwargs)
            if "--porcelain" in argv:
                self.forge.update(fixture.REPO, number, state="closed")
                self.github.lagging_head = first
            return result

        with patch.object(self, "transport", side_effect=closing_push):
            self.assertEqual(self.plan()["state"], "blocked")
        row = self.deploy(plan)
        intended = row.external["pending"]["intended"]
        self.assertNotEqual(intended, first)
        self.assertEqual((row.due, row.failures, row.external["head"]), (self.clock.now + 3600, 0, first))
        self.forge.update(fixture.REPO, number, state="open")
        self.github.lagging_head = None
        self.clock.now = row.due
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.deploy(plan).external["head"], self.github.posts), (intended, 1))


if __name__ == "__main__":
    unittest.main()
