"""Initial deployment publication through the real planner and a lagging GitHub fixture."""

from email.message import Message
import inspect
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import subprocess
from types import SimpleNamespace
from urllib.parse import urlsplit

import engineer_update_deploy_test as fixture
from engineer_update_deploy_test import DeploymentStore, DeployStepTestCase, REPO, add_notes, run, updates
import engineer_update_deploy
from engineer_forge import CREATE_POLLS, RECONCILIATION_SECONDS, NoAnswer, VisibilityLag
from engineer_git import Result
from engineer_inventory_fixture import git
from engineer_plan_model import StepState
from engineer_plans import PlanStore, digest
from engineer_update_deploy import DELIVERY_POLLS, MAX_REDELIVERIES, REDELIVERY_POLLS, Checkpoint
from engineer_update_fixture import PagedPublicationLookup
from engineer_updates import HELD

DAY = 24 * 3600


class InitialDeliveryTests(fixture.DeployStepTestCase):
    def setUp(self):
        super().setUp()
        self.fx.clean_release()
        self.deployment_remote()

    def test_expired_push_after_delivery_renews_the_window_without_pushing_again(self):
        with patch("engineer_forge.Publication.bind", side_effect=SystemExit):
            with self.assertRaises(SystemExit):
                self.plan()
            for _ in range(3):
                self.clock.now += 7200
                with self.assertRaises(SystemExit):
                    self.plan()
                pending = self.deploy(1).external["pending"]
                self.assertEqual((pending["delivered"], pending["reconcile_started"]), (True, self.clock.now))
        self.clock.now += 7200
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.deploy(1).external["pull"]), (1, 1, 1))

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

    def assert_daily_recovery_after_ref_lags(self, lags):
        """One planner run a day: the final ref read before the first POST lags on lags runs, and every publish window
        has expired by the next run."""
        original, lagged = self.github.open, []

        def lag(request, *, timeout):
            if "/git/ref/heads/engineer" in request.full_url and len(lagged) < lags and any(
                    frame.function == "bind" and frame.filename.endswith("engineer_forge.py") for frame in inspect.stack()):
                lagged.append(request.full_url)
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            return original(request, timeout=timeout)

        with patch.object(self.github, "open", side_effect=lag):
            plan = self.plan()["plan"]
            for _ in range(lags):
                self.assertEqual(self.deploy(plan).failures, 0, self.deploy(plan).result)
                self.clock.now += 24 * 3600
                self.plan()
        row = self.deploy(plan)
        self.assertEqual(len(lagged), lags)
        self.assertEqual((row.failures, row.external["pull"]), (0, 1), row.result)
        self.assertEqual((self.push_count, self.github.posts, len(self.forge.pulls(REPO))), (1, 1, 1))

    def test_a_ref_lag_before_the_first_create_recovers_on_the_next_daily_run(self):
        self.assert_daily_recovery_after_ref_lags(1)

    def test_a_second_ref_lag_on_the_next_daily_run_still_recovers(self):
        self.assert_daily_recovery_after_ref_lags(2)

    def forge_script(self):
        """The GitHub fixture's answers, as each daily run sets them: the pushed branch missing from ref reads, an
        outage of every read, a timeout or 404 of the numbered pull request read, or an outage of the lookup."""
        original = self.github.open
        script = SimpleNamespace(ref=None, outage=False, numbered=None, lookup=None)

        def answer(request, *, timeout):
            path = urlsplit(request.full_url).path.removeprefix(f"/repos/{REPO}")
            if script.outage is True or (script.outage == "after-push" and self.push_count):
                raise URLError("fixture outage")
            if path.startswith("/git/ref/heads/engineer") and self.push_count and script.ref == "missing":
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            if path.startswith("/pulls/") and script.numbered == "timeout":
                raise URLError("fixture timeout")
            if path.startswith("/pulls/") and script.numbered == "missing":
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            if path == "/pulls" and request.method == "GET" and script.lookup == "outage":
                raise URLError("fixture lookup outage")
            return original(request, timeout=timeout)

        self.enterContext(patch.object(self.github, "open", side_effect=answer))
        return script

    def daily(self, plan=None):
        """One planner run a day later than the last: the deploy step's state and failures."""
        if plan is not None:
            self.clock.now += DAY
        plan = self.plan()["plan"] if plan is None else (self.plan(), plan)[1]
        row = self.deploy(plan)
        return plan, (row.state, row.failures)

    def test_a_stale_read_then_an_outage_at_the_recovery_gate_publish_on_a_later_daily_run(self):
        script = self.forge_script()
        script.ref = "missing"
        plan, first = self.daily()
        self.assertEqual(first, (StepState.WAITING, 0))
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        script.ref, script.outage = None, True
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        script.outage = False
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        self.assertEqual(self.deploy(plan).external["pull"], 1)
        self.assertEqual((self.push_count, self.github.posts, len(self.forge.pulls(REPO))), (1, 1, 1))

    def test_an_outage_through_the_minute_after_expiry_waits_uncharged_then_publishes(self):
        script = self.forge_script()
        script.outage = "after-push"
        started = self.clock.now
        plan = self.plan()["plan"]
        self.assertEqual(self.deploy(plan).external["pending"]["reconcile_started"], started)
        for now in (started + RECONCILIATION_SECONDS, started + RECONCILIATION_SECONDS + 30):
            self.clock.now = now
            self.plan()
            row = self.deploy(plan)
            self.assertEqual((row.state, row.failures), (StepState.WAITING, 0), (now, row.result))
            self.assertNotEqual(row.due, HELD)
        script.outage = False
        self.clock.now = started + RECONCILIATION_SECONDS + 90
        self.plan()
        self.assertEqual((self.deploy(plan).external["pull"], self.push_count, self.github.posts), (1, 1, 1))

    def test_a_numbered_pull_request_read_that_times_out_after_expiry_waits_then_follows(self):
        script = self.forge_script()
        script.numbered = "missing"
        plan, first = self.daily()
        self.assertEqual((first, self.deploy(plan).external["pull"]), ((StepState.WAITING, 0), 1))
        script.numbered = "timeout"
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        script.numbered = None
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        confirmed = self.deploy(plan).external
        self.assertEqual((confirmed["pull"], confirmed["pending"]), (1, None))
        self.assertEqual((self.push_count, self.github.posts), (1, 1))

    def test_a_numbered_pull_request_read_that_times_out_on_the_first_day_follows_the_next(self):
        script = self.forge_script()
        script.numbered = "timeout"
        plan, first = self.daily()
        self.assertEqual((first, self.deploy(plan).external["pull"]), ((StepState.WAITING, 0), 1))
        script.numbered = None
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        confirmed = self.deploy(plan).external
        self.assertEqual((confirmed["pull"], confirmed["pending"]), (1, None))
        self.assertEqual((self.push_count, self.github.posts), (1, 1))

    def test_a_branch_that_stays_missing_ends_at_the_visibility_limit_on_daily_runs(self):
        script = self.forge_script()
        script.ref = "missing"
        plan, state = self.daily()
        states = [state]
        for _ in range(DELIVERY_POLLS - 1):
            states.append(self.daily(plan)[1])
        self.assertEqual(states, [(StepState.WAITING, 0)] * (DELIVERY_POLLS - 1) + [(StepState.BLOCKED, 1)])
        self.assertIn("Restore the tested branch", self.deploy(plan).result["action"])
        self.assertEqual((self.push_count, self.github.posts), (1, 0))

    def test_a_reserved_create_with_a_lookup_outage_after_expiry_waits_and_never_posts_again(self):
        self.forge.lose_next_create = True
        plan, first = self.daily()
        pending = self.deploy(plan).external["pending"]
        self.assertEqual((first, pending["create_attempted"], self.deploy(plan).external["pull"]),
                         ((StepState.WAITING, 0), True, None))
        script = self.forge_script()
        script.lookup = "outage"
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        script.lookup = None
        self.assertEqual(self.daily(plan)[1], (StepState.WAITING, 0))
        self.assertEqual(self.deploy(plan).external["pull"], 1)
        self.assertEqual((self.push_count, self.github.posts), (1, 1))

    def reserved_create_at_expiry(self):
        """A create whose reply was lost, then the clock at exactly the end of its window."""
        self.forge.lose_next_create = True
        started = self.clock.now
        plan = self.plan()["plan"]
        pending = self.deploy(plan).external["pending"]
        self.assertEqual((pending["create_attempted"], pending["reconcile_started"], self.deploy(plan).external["pull"]),
                         (True, started, None))
        self.clock.now = started + RECONCILIATION_SECONDS
        return plan

    def test_a_reserved_create_with_an_outage_as_its_window_ends_waits_then_adopts(self):
        plan = self.reserved_create_at_expiry()
        script = self.forge_script()
        script.lookup = "outage"
        self.plan()
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures), (StepState.WAITING, 0), row.result)
        self.assertNotEqual(row.due, HELD)
        script.lookup = None
        self.clock.now = row.due
        self.plan()
        self.assertEqual((self.deploy(plan).external["pull"], self.push_count, self.github.posts), (1, 1, 1))

    def test_a_reserved_create_whose_lookup_finds_nothing_as_its_window_ends_is_held(self):
        plan = self.reserved_create_at_expiry()
        self.github.omit_list = True
        self.assertEqual(self.plan()["state"], "blocked")
        row = self.deploy(plan)
        self.assertEqual((row.state, row.due, row.result["reason"]), (StepState.BLOCKED, HELD, "ReconciliationUnavailable"))
        self.assertEqual(self.github.posts, 1)

    def test_an_expired_window_does_not_shorten_a_wait(self):
        waiting = updates.Outcome(StepState.WAITING, retry_after=60)
        self.assertEqual(updates.bound_reconciliation(waiting, 0, RECONCILIATION_SECONDS + 3600).retry_after, 60)
        self.assertEqual(updates.bound_reconciliation(waiting, 0, RECONCILIATION_SECONDS - 10).retry_after, 10)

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

    def test_moved_deployment_ref_waits_uncharged_through_failed_reads_then_ends_at_the_visibility_limit(self):
        # Until this change, failed reads with nothing posted were held at the deadline. They now wait, and only
        # completed reads of the moved ref count, so it still ends at DELIVERY_POLLS.
        started = self.clock.now
        plan = self.moved_first_ref()
        with patch.object(self.github, "open", side_effect=URLError("fixture timeout")):
            for now in (self.deploy(plan).due, started + RECONCILIATION_SECONDS - 1,
                        started + RECONCILIATION_SECONDS, started + RECONCILIATION_SECONDS + 30):
                self.clock.now = max(now, self.clock.now)
                self.assertEqual(self.plan()["state"], "waiting")
                row = self.deploy(plan)
                self.assertEqual((row.failures, row.external["pending"]["visibility_polls"]), (0, 1))
        for _ in range(DELIVERY_POLLS):
            self.clock.now = max(self.clock.now + 60, self.deploy(plan).due)
            if self.plan()["state"] == "blocked":
                break
        row = self.deploy(plan)
        self.assertEqual((row.state, row.external["pending"]["visibility_polls"]), (StepState.BLOCKED, DELIVERY_POLLS))
        self.assertIn("Restore the tested branch", row.result["action"])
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
    def test_nested_legacy_pending_with_retired_recovery_fields_still_loads(self):
        wire = {"inputs": "digest", "pending": {"intended": "a" * 40, "create_recovered": True, "recovery_windows": 1}}
        loaded = Checkpoint.load(wire)
        self.assertEqual(loaded.pending.intended, "a" * 40)
        self.assertNotIn("create_recovered", loaded.wire()["pending"])
        self.assertNotIn("recovery_windows", loaded.wire()["pending"])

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


class ForgeCheckTests(DeployStepTestCase):
    def published(self):
        """A plan waiting on its pull request, whose head the forge's checks fail; (plan, pull number, head)."""
        self.fx.clean_release()
        self.deployment_remote()
        self.repair = add_notes
        plan = self.plan()["plan"]
        pull, = self.forge.pulls(REPO)
        head = self.forge.ref(REPO, pull["head"])
        self.forge.run_ci(REPO, pull["number"])
        self.github.verdicts[head] = "failure"
        return plan, pull["number"], head

    def unconfirmed_repair_through_daily_outages(self):
        """A repair push that never reached the forge, then temporary read failures on three daily runs."""
        plan, number, first = self.published()
        self.drop_push = True
        self.assertEqual(self.plan()["state"], "waiting")
        pending = self.deploy(plan).external["pending"]
        self.assertEqual((pending["attempted"], pending["delivered"]), (True, False))
        pushes, posts = self.push_count, self.github.posts
        with patch.object(self.github, "open", side_effect=URLError("fixture outage")):
            for _ in range(3):
                self.clock.now += DAY
                self.assertEqual(self.plan()["state"], "waiting")
                row = self.deploy(plan)
                self.assertEqual((row.state, row.failures, self.push_count), (StepState.WAITING, 0, pushes))
                # Clearing the window never renews the write allowance.
                self.assertEqual((row.external["pending"]["observations"], row.external["pending"]["redeliveries"]),
                                 (pending["observations"], pending["redeliveries"]))
        return plan, number, first, pushes, posts

    def test_an_unconfirmed_repair_push_through_daily_outages_redelivers_within_its_limits(self):
        plan, number, first, pushes, posts = self.unconfirmed_repair_through_daily_outages()
        for _ in range(REDELIVERY_POLLS + MAX_REDELIVERIES + 2):
            self.clock.now += DAY
            self.plan()
        row = self.deploy(plan)
        self.assertNotEqual(row.state, StepState.BLOCKED, row.result)
        self.assertLessEqual(self.push_count - pushes, MAX_REDELIVERIES)
        self.assertEqual((self.github.posts, len(self.forge.pulls(REPO))), (posts, 1))
        self.assertIsNone(row.external["pending"])
        self.assertNotEqual(row.external["head"], first)
        self.assertEqual(row.external["pull"], number)

    def test_an_unconfirmed_repair_push_after_daily_outages_is_refused_if_a_person_moved_the_branch(self):
        plan, number, first, pushes, posts = self.unconfirmed_repair_through_daily_outages()
        branch = self.deploy(plan).external["branch"]
        git("update-ref", f"refs/heads/{branch}", self.base["deployment"]["commit"], cwd=self.forge.repositories[REPO])
        for _ in range(REDELIVERY_POLLS + 2):
            self.clock.now += DAY
            self.plan()
        row = self.deploy(plan)
        self.assertEqual(row.state, StepState.BLOCKED, row.result)
        self.assertEqual((self.push_count, self.github.posts), (pushes, posts))

    def test_a_waiting_failure_on_a_known_pull_request_spends_the_window_by_its_kind(self):
        plan, number, first, pushes, posts = self.unconfirmed_repair_through_daily_outages()
        before = self.deploy(plan).external["pending"]
        for error, polls in ((NoAnswer(), before["visibility_polls"]),
                             (VisibilityLag("fixture: the pull request lags"), before["visibility_polls"] + 1)):
            with self.subTest(error=type(error).__name__), \
                    patch("engineer_update_deploy.Run.advance", side_effect=error):
                self.clock.now += DAY
                self.plan()
                row = self.deploy(plan)
                pending = row.external["pending"]
                self.assertEqual((row.state, row.failures), (StepState.WAITING, 0))
                self.assertEqual((pending["visibility_polls"], pending["reconcile_started"]), (polls, None))
                self.assertEqual((pending["observations"], pending["redeliveries"]),
                                 (before["observations"], before["redeliveries"]))

    def test_an_empty_pull_list_does_not_make_a_known_pull_post_again(self):
        plan, number, first = self.published()
        self.github.omit_list = True
        listings = self.github.list_reads
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first)
        self.assertEqual({key: self.deploy(plan).external[key] for key in ("head", "pending", "repairs", "pull")},
                         {"head": repaired, "pending": None, "repairs": 1, "pull": number})
        self.assertEqual(self.plan()["state"], "waiting", "the repaired pull request is followed, not refused")
        self.assertEqual((self.github.list_reads, self.github.posts), (listings, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")
        self.assertEqual(self.deploy(plan).external["repairs"], 1)
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_repeated_stale_pull_reads_wait_without_spending_failures_or_republishing(self):
        plan, number, first = self.published()
        self.github.lagging_head = first
        self.github.lagging_ref = first
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first)
        pushes = self.push_count
        checks = list(self.checks_run)
        for _ in range(2):
            self.clock.now += 60
            reads = self.github.numbered_reads
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.github.numbered_reads, reads + 1)
            row = self.deploy(plan)
            self.assertEqual((row.external["head"], row.external["pending"]["intended"], row.failures), (first, repaired, 0))
            self.assertTrue(row.external["pending"]["delivered"])
        self.github.lagging_head = None
        self.github.lagging_ref = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        row = self.deploy(plan)
        self.assertEqual((row.external["head"], row.external["pending"], row.external["repairs"]), (repaired, None, 1))
        self.assertEqual(self.push_count, pushes)
        self.assertEqual(self.checks_run, checks)
        self.assertEqual(len(self.forge.pulls(REPO)), 1)
        self.assertEqual(self.github.posts, 1)

    def test_published_branches_are_logged_and_never_rewritten(self):
        _plan, number, first = self.published()
        self.assertEqual(self.plan()["state"], "waiting")
        branch = self.forge.find_number(REPO, number)["head"]
        repaired = self.forge.ref(REPO, branch)
        self.assertNotEqual(repaired, first)
        self.assertEqual(self.forge.pushed_heads(REPO, branch), [repaired, first])
        with self.forge.worktree(REPO, branch) as checkout:
            for refspec in (f"+{first}:refs/heads/{branch}", f":refs/heads/{branch}"):
                with self.subTest(refspec=refspec), self.assertRaises(subprocess.CalledProcessError):
                    git("push", "origin", refspec, cwd=checkout)
        self.assertEqual(self.forge.pushed_heads(REPO, branch), [repaired, first])
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.forge.pushed_heads(REPO, "main"), [merged])

    def test_a_lost_lookup_after_a_repair_push_keeps_the_repaired_head(self):
        plan, number, first = self.published()
        before, request = self.push_count, self.github.open

        def drop_numbered_after_write(req, *, timeout):
            if self.push_count > before and urlsplit(req.full_url).path.endswith(f"/pulls/{number}"):
                raise URLError("lost numbered read after repair")
            return request(req, timeout=timeout)

        with patch.object(self.github, "open", side_effect=drop_numbered_after_write):
            self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        checkpoint = self.deploy(plan)
        self.assertEqual((checkpoint.external["head"], checkpoint.external["pending"]["intended"],
                          checkpoint.external["repairs"], checkpoint.external["pull"], checkpoint.failures),
                         (first, repaired, 1, number, 0))
        self.clock.now = checkpoint.due
        self.assertEqual(self.plan()["state"], "waiting")
        recovered = self.deploy(plan).external
        self.assertEqual((recovered["head"], recovered["pending"], self.push_count), (repaired, None, before + 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")
        self.forge.run_ci(REPO, number)
        merged = self.forge.merge(REPO, number, "squash")
        self.assertEqual(self.plan()["state"], "ready")
        self.assertEqual(updates.show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_a_lost_push_acknowledgement_is_reconciled_without_a_second_repair(self):
        plan, number, first = self.published()
        self.lose_push = True
        self.assertEqual(self.plan()["state"], "waiting")
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first, "the push landed")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"]["intended"], checkpoint["repairs"]), (first, repaired, 1))
        self.github.lagging_head = first
        self.github.lagging_ref = first
        pushes, checked = self.push_count, list(self.checks_run)
        for _ in range(engineer_update_deploy.REDELIVERY_POLLS):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertFalse(self.deploy(plan).external["pending"]["delivered"], "both reads were stale after the lost reply")
            self.assertEqual((self.push_count, self.deploy(plan).failures), (pushes, 0))
        self.github.lagging_ref = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertTrue(self.deploy(plan).external["pending"]["delivered"], "a single positive branch read is durable delivery evidence")
        self.github.lagging_ref = first
        for _ in range(2):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.checks_run, self.deploy(plan).failures), (pushes, checked, 0))
        self.github.lagging_head = None
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"], checkpoint["repairs"]), (repaired, None, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_existing_pull_does_not_start_a_repair_write_window(self):
        from engineer_forge import NoAnswer, Publication

        plan, number, first = self.published()
        with patch.object(Publication, "push", side_effect=NoAnswer()):
            self.assertEqual(self.plan()["state"], "waiting")
        intended = self.deploy(plan).external["pending"]["intended"]
        self.assertNotEqual(first, intended)
        self.clock.now += RECONCILIATION_SECONDS + 100
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.deploy(plan).external["head"], intended)
        self.assertEqual((self.github.posts, len(self.forge.commits(REPO, number))), (1, 2))

    def test_a_push_that_never_landed_is_pushed_again_without_a_second_repair(self):
        plan, number, first = self.published()
        self.drop_push = True
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), first)
        intended = self.deploy(plan).external["pending"]["intended"]
        checked = list(self.checks_run)
        for _ in range(engineer_update_deploy.REDELIVERY_POLLS + 1):
            self.clock.now += 60
            self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), intended)
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "the recorded repair is pushed, not made again")
        self.assertEqual(self.deploy(plan).external["repairs"], 1)
        self.assertEqual(self.checks_run, checked, "redelivery uses the prepared ref without re-running checks")

    def test_a_run_that_dies_after_its_repair_push_is_reconciled_from_the_journal(self):
        plan, number, first = self.published()
        self.die_after_push = True
        with self.assertRaises(SystemExit):
            self.plan()
        repaired = self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"])
        self.assertNotEqual(repaired, first, "the push landed before the run died")
        stored = self.deploy(plan)
        self.assertEqual((stored.state, stored.external["pending"]["intended"], stored.external["repairs"]),
                         (StepState.RUNNING, repaired, 1), "the intent was saved before the push")
        self.assertEqual(self.plan()["state"], "waiting")
        checkpoint = self.deploy(plan).external
        self.assertEqual((checkpoint["head"], checkpoint["pending"], checkpoint["repairs"]), (repaired, None, 1))
        self.assertEqual(len(self.forge.commits(REPO, number)), 2, "never repaired again")

    def test_the_final_repair_is_delivered_again_without_another_round(self):
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            plan, number, first = self.published()
            self.drop_push = True
            self.assertEqual(self.plan()["state"], "waiting")
            intended = self.deploy(plan).external["pending"]["intended"]
            for _ in range(engineer_update_deploy.REDELIVERY_POLLS + 1):
                self.clock.now += 60
                self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), intended)
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_completed_final_local_repair_survives_death_before_push_intent(self):
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            plan, number, first = self.published()
            original = engineer_update_deploy.Run.record

            def interrupt(run, checkpoint):
                if checkpoint.pending is not None and checkpoint.pending.intended != checkpoint.head:
                    raise SystemExit("before recording intent")
                return original(run, checkpoint)

            for verdict in ("failure", "cancelled"):
                self.github.verdicts[first] = verdict
                with patch.object(engineer_update_deploy.Run, "record", interrupt), self.assertRaises(SystemExit):
                    self.plan()
                checkpoint = self.deploy(plan).external
                self.assertEqual((checkpoint["repairs"], checkpoint["repairing"], checkpoint["pending"]), (1, first, None))
                self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), first)
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.assertEqual(len(self.forge.commits(REPO, number)), 2)

    def test_a_cancelled_check_is_waited_on_and_never_repaired(self):
        plan, number, head = self.published()
        self.github.verdicts[head] = "cancelled"
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual(self.deploy(plan).result["checks"], "cancelled")
        self.assertEqual(len(self.forge.commits(REPO, number)), 1)
        self.assertEqual(self.deploy(plan).external["repairs"], 0)

    def test_declined_repair_clears_the_reservation(self):
        plan, number, head = self.published()
        self.repair = lambda *_: None
        self.assertEqual(self.plan()["state"], "failed")
        external = self.deploy(plan).external
        self.assertIsNone(external["repairing"])
        self.assertEqual(external["repairs"], 0)
        self.assertEqual(self.forge.ref(REPO, self.forge.find_number(REPO, number)["head"]), head)

    def test_final_local_repair_failure_does_not_override_a_later_green_remote(self):
        plan, number, first = self.published()

        def ruin_check(_prepared, _failures):
            def change(tree):
                (tree / "scripts/kit-files.txt").write_text("")
            return change, "fix: fixture repair fails its local check"

        self.repair = ruin_check
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            self.assertEqual(self.plan()["state"], "failed")
            self.assertIsNone(self.deploy(plan).external["repairing"])
            self.assertEqual(self.deploy(plan).external["repairs"], 1)
            self.github.verdicts[first] = "success"
            self.clock.now = self.deploy(plan).due
            checked = list(self.checks_run)
            self.assertEqual(self.plan()["state"], "waiting")
            self.assertEqual(self.checks_run, checked)

    def test_delivered_numbered_pull_blocks_after_bounded_lag_polls(self):
        plan, number, first = self.published()
        self.github.lagging_head = first
        for _ in range(engineer_update_deploy.DELIVERY_POLLS):
            result = self.plan()
            self.clock.now += 60
        self.assertEqual(result["state"], "blocked")
        row = self.deploy(plan)
        self.assertIn(f"#{number}", row.result["action"])
        self.assertEqual(row.failures, 0)
        self.assertTrue(row.external["pending"]["delivered"])

        self.github.lagging_head = None
        self.clock.now += 3600
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertIsNone(self.deploy(plan).external["pending"])
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_forge_retry_delay_is_persisted_without_a_failure(self):
        plan, _, _ = self.published()
        headers = Message()
        headers["Retry-After"] = "75"
        self.github.pull_error = (403, headers, b'{}')
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.deploy(plan).due, self.deploy(plan).failures), (self.clock.now + 75, 0))

    def test_closed_pull_is_recheckable_after_seven_hours(self):
        plan, number, _ = self.published()
        self.forge.update(REPO, number, state="closed")
        for elapsed in (0, 3600, 6 * 3600, 3600):
            self.clock.now += elapsed
            self.assertEqual(self.plan()["state"], "blocked")
            self.assertEqual(self.deploy(plan).failures, 0)
        self.forge.update(REPO, number, state="open")
        self.clock.now += 3600
        self.assertEqual(self.plan()["state"], "waiting")

    def test_recovery_preparation_failure_settles_reservation_except_when_transient(self):
        plan, number, first = self.published()
        with patch.object(engineer_update_deploy, "REPAIR_ROUNDS", 1):
            self.repair = lambda *_: (_ for _ in ()).throw(SystemExit("crash after reservation"))
            with self.assertRaises(SystemExit):
                self.plan()
            from engineer_deploy_repo import DeployRepoError
            from engineer_forge import NoAnswer

            with patch.object(DeploymentStore, "prepare", side_effect=NoAnswer("fixture outage")):
                self.assertEqual(self.plan()["state"], "waiting")
            row = self.deploy(plan)
            self.assertEqual((row.external["repairing"], row.failures), (first, 0))
            self.clock.now = row.due
            with patch.object(DeploymentStore, "prepare", side_effect=DeployRepoError("fixture script missing")):
                self.assertEqual(self.plan()["state"], "failed")
            row = self.deploy(plan)
            self.assertIsNone(row.external["repairing"])
            self.github.verdicts[first] = "success"
            self.clock.now = row.due
            with patch.object(DeploymentStore, "prepare", side_effect=self.fail):
                self.assertEqual(self.plan()["state"], "waiting")

    def test_pre_write_outage_does_not_consume_the_delivery_window(self):
        self.fx.clean_release()
        self.deployment_remote()
        with patch.object(self.github, "open", side_effect=URLError("fixture timeout")):
            plan = self.plan()["plan"]
        self.assertEqual(self.push_count, 0)
        self.clock.now += RECONCILIATION_SECONDS + 100
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.deploy(plan).external["pull"]), (1, 1, 1))

    def test_first_push_ref_404_does_not_repeat_preparation_or_charge_a_failure(self):
        self.fx.clean_release()
        self.deployment_remote()
        self.github.missing_ref = True
        plan = self.plan()["plan"]
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures), (StepState.WAITING, 0))
        self.assertTrue(row.external["pending"]["delivered"])
        self.assertIn("missing", row.result["error"])
        intended = row.external["pending"]["intended"]
        text = git("show", "-s", "--format=%s%x00%b", intended, cwd=self.root / "work" / "deployment.git")
        title, _, body = text.partition("\0")
        checked = list(self.checks_run)
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 0, checked))
        self.github.missing_ref = False
        self.clock.now += 60
        self.assertEqual(self.plan()["state"], "waiting")
        self.assertEqual((self.push_count, self.github.posts, self.checks_run), (1, 1, checked))
        pull, = self.forge.pulls(REPO)
        self.assertEqual((pull["title"], pull["body"]), (title, body.rstrip("\n") + "\n"))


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
