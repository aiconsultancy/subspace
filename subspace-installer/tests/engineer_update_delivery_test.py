"""Initial deployment publication through the real planner and a lagging GitHub fixture."""

from email.message import Message
import unittest
from unittest.mock import patch

import engineer_update_deploy_test as fixture
from engineer_forge import CREATE_POLLS
from engineer_git import Result
from engineer_plan_model import StepState
from engineer_plans import PlanStore, digest
from engineer_update_deploy import DELIVERY_POLLS, MAX_REDELIVERIES, REDELIVERY_POLLS, Checkpoint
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


class PendingMigrationTest(unittest.TestCase):
    def test_flat_pending_is_read_and_written_nested_without_pr_text(self):
        old = {"inputs": "digest", "intended": "a" * 40, "delivered": True, "delivery_polls": 2,
               "create_pull": {"title": "legacy text", "body": "legacy body"}}
        wire = Checkpoint.resume(old, "digest").wire()
        self.assertEqual(wire["pending"], {"intended": "a" * 40, "delivered": True, "observations": 0,
                                           "visibility_polls": 2, "redeliveries": 0, "attempted": True,
                                           "create_attempted": False, "create_polls": 0, "refused": None})
        self.assertNotIn("create_pull", wire)
        self.assertNotIn("intended", wire)
        self.assertEqual(Checkpoint.resume(wire, "digest").wire(), wire)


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
