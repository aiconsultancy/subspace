"""Initial deployment publication through the real planner and a lagging GitHub fixture."""

from email.message import Message
import unittest
from unittest.mock import patch

import engineer_update_deploy_test as fixture
from engineer_plan_model import StepState
from engineer_update_deploy import DELIVERY_POLLS, Checkpoint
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

    def test_422_with_a_stale_list_is_not_a_charged_failure(self):
        self.github.post_error = (422, Message())
        self.github.omit_list = True
        plan = self.plan()["plan"]
        self.assertEqual((self.deploy(plan).state, self.deploy(plan).failures), (StepState.WAITING, 0))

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
                                           "visibility_polls": 2, "redeliveries": 0})
        self.assertNotIn("create_pull", wire)
        self.assertNotIn("intended", wire)
        self.assertEqual(Checkpoint.resume(wire, "digest").wire(), wire)


if __name__ == "__main__":
    unittest.main()
