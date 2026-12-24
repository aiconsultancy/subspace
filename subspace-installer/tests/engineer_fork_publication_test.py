"""Production fork publication and disposable-cache retry regressions."""

from contextlib import ExitStack, closing
from dataclasses import replace
import errno
import inspect
from io import BytesIO
import os
from pathlib import Path
import signal
import sqlite3
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from engineer_update_runner_test import ProductionFixture, runner
from engineer_forge import CREATE_POLLS, RECONCILIATION_SECONDS, CredentialUnavailable, HeadNotVisible
from engineer_git import GroupUncertain, Terminated, run
from engineer_integrate import MAX_REF_OBSERVATIONS, Integrator
from engineer_inventory_fixture import git
from engineer_plan_model import StepState
import engineer_repository_lease as lease_module
from engineer_repository_lease import intent_path
from engineer_source_cache import SourceCache, Store, StoreUnavailable
from engineer_update_credentials import PublicationCredentials
from engineer_update_fixture import LocalForge, LocalTransport, PagedPublicationLookup, run_check_locally
from engineer_updates import BACKOFF, HELD
from git_source import remote_key

DAY = 24 * 3600


def final_ref_read():
    """Whether the caller is the last branch read before a pull request POST."""
    return any(frame.function == "bind" and frame.filename.endswith("engineer_forge.py") for frame in inspect.stack())


class ForkPublicationTests(ProductionFixture):
    def test_peer_integrates_the_same_fork_with_a_different_plan_id_and_follows_the_writer(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        state = self.root / "peer-state"
        cache = self.root / "peer-cache"
        for directory in (state, cache):
            directory.mkdir(mode=0o700)
        with closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
            runner.PlanStore(db).create("different-scope", {"unrelated": True}, {})
            def peer(now):
                with patch.object(self, "state", state):
                    return fx.run(now, db=db, cache=cache, writer=False)
            first = peer(100)
            self.assertEqual(peer(101)["state"], "waiting")
            self.assertEqual(fx.pushes, [])
            plan = self.prepare_publication(fx)
            self.assertNotEqual(first["plan"], plan)
            self.assertEqual(fx.run(101)["state"], "waiting")
            pull, = fx.local.pulls()
            self.assertEqual(peer(500)["state"], "waiting")
            merged = fx.local.merge(fx.remote, pull["number"], method="squash")
            self.assertEqual(peer(600), {"plan": first["plan"], "state": "ready"})
            self.assertEqual(runner.read_plan(state / "engineer.sqlite3", first["plan"])["selected"]["components"]
                             ["subspace"]["commit"], merged)
            self.assertEqual(len(fx.pushes), 1)
            self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)

    def test_ac1_real_fork_step_resolves_token_only_on_publication_and_resumes(self):
        candidate = self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        self.assertEqual((fx.mint, fx.transport.requests), ([], []))
        prepared = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((prepared.state, prepared.failures), (StepState.WAITING, 0))
        self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertEqual(fx.mint, [True])
        [pull] = fx.local.pulls()
        self.assertEqual(fx.read(plan)["external"]["integration"]["number"], pull["number"])
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        # The new default lacks the merge; only the recorded main branch proves the landing.
        git("update-ref", "refs/heads/another-default", self.fixture.private, cwd=self.fixture.fork)
        fx.transport.default_name = "another-default"
        self.assertEqual(fx.run(162), {"plan": plan, "state": "ready"})
        self.assertEqual(fx.mint, [True, True], "one mint per invocation that contacts the forge")
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"],
                         {"repository": fx.remote, "commit": merged})
        self.assertIn(("effective", merged), self.calls)
        self.assertNotIn(("effective", candidate), self.calls)

    def test_restart_after_unconfirmed_fork_publication_adopts_existing_pr(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "waiting")
        checkpoint = fx.read(plan)["external"]["integration"]
        self.assertEqual((checkpoint["phase"], checkpoint["number"]), ("publish", None))
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.due, step.failures), (161, 0))
        self.assertIn("did not return a readable response", step.result["error"])
        [pull] = fx.local.pulls()
        head = fx.local.ref(fx.remote, pull["head"])
        [store] = self.state.glob("fork-*.git")
        lock = store / f"refs/heads/{pull['head']}.lock"
        lock.touch(mode=0o600)
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=self.fixture.fork)
        fresh = self.root / "restarted-sources"
        fresh.mkdir(mode=0o700)
        with closing(sqlite3.connect(self.db_path)) as db:
            due = runner.PlanStore.reader(db).step(plan, "integrate:subspace").due
            self.assertEqual(fx.run(due, db=db, cache=fresh), {"plan": plan, "state": "waiting"})
            saved = fx.read(plan)["external"]["integration"]
            self.assertEqual((saved["phase"], saved["number"], saved["tested_head"]), ("follow", pull["number"], head))
            self.assertFalse(lock.exists())
            self.assertEqual(git("rev-parse", f"refs/heads/{pull['head']}", cwd=store), head)
            self.assertEqual(fx.run(due + 61, db=db, cache=fresh), {"plan": plan, "state": "ready"})
        self.assertIsNone(fx.local.ref(fx.remote, pull["head"]))
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], merged)

    def follow_open_pull(self, fx):
        plan = self.prepare_publication(fx)
        self.assertEqual(fx.run(101)["state"], "waiting")
        [pull] = fx.local.pulls()
        self.assertEqual(fx.read(plan)["external"]["integration"]["phase"], "follow")
        return plan, pull

    def merge_during_status_read(self, fx, pull):
        """Land the squash after this run refreshed its mirror and before it reads the pull request's status."""
        original_reply, landed = fx.transport.reply, []

        def merge_first(method, path, **kwargs):
            if path == f"/pulls/{pull['number']}" and not landed:
                landed.append(fx.local.merge(fx.remote, pull["number"], method="squash"))
            return original_reply(method, path, **kwargs)

        return patch.object(fx.transport, "reply", side_effect=merge_first), landed

    def test_squash_landing_after_the_mirror_refresh_waits_uncharged_for_a_fresh_mirror(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan, pull = self.follow_open_pull(fx)
        racing, landed = self.merge_during_status_read(fx, pull)
        with racing:
            self.assertEqual(fx.run(162)["state"], "waiting", fx.read(plan)["result"])
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
        self.assertIn("not in the refreshed mirror", step.result["error"])
        self.assertEqual(fx.read(plan)["external"]["integration"]["merge_polls"], 1)
        self.assertEqual(fx.run(step.due), {"plan": plan, "state": "ready"})
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], landed[0])
        self.assertEqual(len(fx.pushes), 1)

    def test_a_base_commit_landing_after_the_mirror_refresh_waits_uncharged_for_a_fresh_mirror(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan, pull = self.follow_open_pull(fx)
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        original_reply, landed = fx.transport.reply, []

        def land_on_base(method, path, **kwargs):
            # The merge is mirrored; another commit lands on the base before this run reads the base head.
            if path == f"/pulls/{pull['number']}" and not landed:
                tree = git("rev-parse", f"{merged}^{{tree}}", cwd=self.fixture.fork)
                later = git("commit-tree", tree, "-p", merged, "-m", "Later base commit", cwd=self.fixture.fork)
                git("update-ref", "refs/heads/main", later, merged, cwd=self.fixture.fork)
                landed.append(later)
            return original_reply(method, path, **kwargs)

        with patch.object(fx.transport, "reply", side_effect=land_on_base):
            self.assertEqual(fx.run(162)["state"], "waiting", fx.read(plan)["result"])
        self.assertEqual(len(landed), 1)
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
        self.assertIn("not in the refreshed mirror", step.result["error"])
        self.assertEqual(fx.read(plan)["external"]["integration"]["merge_polls"], 1)
        self.assertEqual(fx.run(step.due), {"plan": plan, "state": "ready"})
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], merged)

    def test_a_merged_commit_that_never_reaches_the_mirror_fails_after_bounded_polls(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan, pull = self.follow_open_pull(fx)
        base = git("rev-parse", "refs/heads/main", cwd=self.fixture.fork)
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        # The forge reports the merge, but its commit is on no branch any mirror refresh can fetch.
        git("update-ref", "refs/heads/main", base, merged, cwd=self.fixture.fork)
        now = 162
        for polls in range(1, MAX_REF_OBSERVATIONS):
            self.assertEqual(fx.run(now)["state"], "waiting")
            step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
            self.assertEqual((step.failures, fx.read(plan)["external"]["integration"]["merge_polls"]), (0, polls))
            now = step.due
        self.assertEqual(fx.run(now)["state"], "failed")
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual(step.failures, 1, "the last observation is charged as a failure, not another wait")
        self.assertEqual(step.result["reason"], "ForgeError")
        self.assertIn("not in the refreshed mirror", step.result["error"])
        # A retry after the backoff is charged straight away, and the stored count stays valid.
        self.assertEqual(fx.run(step.due)["state"], "failed")
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.failures, fx.read(plan)["external"]["integration"]["merge_polls"]),
                         (2, MAX_REF_OBSERVATIONS))

    def test_missing_fork_base_blocks_before_push(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        original_reply = fx.transport.reply

        def missing_base(method, path, **kwargs):
            if path == "/git/ref/heads/main":
                raise FileNotFoundError("main")
            return original_reply(method, path, **kwargs)

        with patch.object(fx.transport, "reply", side_effect=missing_base):
            self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("Restore the configured", fx.read(plan)["result"]["action"])
        self.assertEqual((fx.pushes, fx.local.pulls()), ([], []))

    def test_lost_create_is_adopted_before_checking_a_changed_default_or_live_head(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertIn("did not return a readable response", fx.read(plan)["result"]["error"])
        [pull] = fx.local.pulls()
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        unchanged = fx.local.ref(fx.remote, pull["head"])
        fx.transport.default_name = pull["head"]  # Both live-head and new-base admission would refuse.
        before = len(fx.transport.requests)
        fresh = self.root / "restarted-sources"
        fresh.mkdir(mode=0o700)
        with closing(sqlite3.connect(self.db_path)) as db:
            due = runner.PlanStore.reader(db).step(plan, "integrate:subspace").due
            self.assertEqual(fx.run(due, db=db, cache=fresh), {"plan": plan, "state": "waiting"})
            self.assertEqual(fx.read(plan)["external"]["integration"]["number"], pull["number"])
            self.assertEqual(fx.run(due + 61, db=db, cache=fresh), {"plan": plan, "state": "ready"})
        self.assertNotIn(("GET", ""), fx.transport.requests[before:])
        self.assertEqual(fx.transport.requests[before], ("GET", "/pulls"))
        self.assertEqual(fx.local.ref(fx.remote, pull["head"]), unchanged)
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(len(fx.local.pulls()), 1)
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], merged)

    def test_outage_before_any_write_does_not_exhaust_the_delivery_budget(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        with patch.object(fx.transport, "reply", side_effect=URLError("fixture timeout")):
            self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertFalse(fx.pushes)
        self.assertEqual(fx.run(201 + RECONCILIATION_SECONDS), {"plan": plan, "state": "waiting"})
        self.assertEqual((len(fx.pushes), len(fx.local.pulls())), (1, 1))

    def test_legacy_handoff_can_adopt_an_operator_pull_on_the_same_plan(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        with self.db:
            self.db.execute("UPDATE plan_steps SET external=json_remove(external, '$.integration.create_attempted') "
                            "WHERE plan=? AND step='integrate:subspace'", (plan,))
        self.assertEqual(fx.run(101)["state"], "waiting")
        row = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        branch = row.external["integration"]["branch"]
        fx.local.create(fx.remote, branch, "main", "Recover integration", "Already tested")
        self.assertEqual(fx.run(row.due), {"plan": plan, "state": "waiting"})
        self.assertEqual(fx.read(plan)["external"]["integration"]["number"], 1)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)

    def test_lost_create_reservation_survives_automatic_settings_refresh(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "waiting")
        [pull] = fx.local.pulls()
        fx.local.update(fx.remote, pull["number"], state="closed")
        reply = fx.transport.reply

        def stale_list(method, path, **kwargs):
            return [] if (method, path) == ("GET", "/pulls") else reply(method, path, **kwargs)

        def step():
            return runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")

        with patch.object(fx.transport, "reply", side_effect=stale_list):
            for _ in range(CREATE_POLLS):
                fx.run(step().due)
            self.assertEqual((step().state, step().failures), (StepState.BLOCKED, 1))
            self.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "fixtureRevision": 1})
            self.assertEqual(fx.run(700)["state"], "waiting")
            self.assertTrue(step().external["integration"]["create_attempted"])
            self.assertEqual(step().external["integration"]["create_polls"], 1)
            for _ in range(CREATE_POLLS - 1):
                fx.run(step().due)
            self.assertEqual(step().state, StepState.BLOCKED)

        self.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "fixtureRevision": 2})
        before = len(fx.transport.requests)
        self.assertEqual(fx.run(1000)["state"], "waiting")
        self.assertEqual(fx.transport.requests[before], ("GET", "/pulls"))
        self.assertEqual(step().external["integration"]["number"], pull["number"])
        self.assertEqual((len(fx.pushes), len(fx.local.pulls()), fx.transport.requests.count(("POST", "/pulls"))),
                         (1, 1, 1))

    def test_returning_to_earlier_fork_pins_keeps_the_create_reservation(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "waiting")
        first = fx.read(plan)["external"]["integration"]
        [pull] = fx.local.pulls()
        fx.local.update(fx.remote, pull["number"], state="closed")
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=self.fixture.fork)
        git("update-ref", "refs/heads/release/alternate", self.fixture.private, cwd=self.fixture.fork)
        self.inputs = replace(self.inputs, fork_branches={"subspace": "release/alternate"})
        self.assertEqual(fx.run(102), {"plan": plan, "state": "waiting"})
        self.assertNotEqual(fx.read(plan)["external"]["integration"]["branch"], first["branch"])

        reply = fx.transport.reply

        def stale_list(method, path, **kwargs):
            return [] if (method, path) == ("GET", "/pulls") else reply(method, path, **kwargs)

        self.inputs = replace(self.inputs, fork_branches={"subspace": "main"})
        before = len(fx.transport.requests)
        with patch.object(fx.transport, "reply", side_effect=stale_list):
            self.assertEqual(fx.run(103), {"plan": plan, "state": "waiting"})
        saved = fx.read(plan)["external"]["integration"]
        self.assertEqual((saved["pins"], saved["branch"]), (first["pins"], first["branch"]))
        self.assertTrue(saved["create_attempted"])
        self.assertEqual(fx.transport.requests[before:], [("GET", "/pulls")])
        self.assertIsNone(fx.local.ref(fx.remote, pull["head"]))
        self.assertEqual((len(fx.pushes), len(fx.local.pulls()), fx.transport.requests.count(("POST", "/pulls"))),
                         (1, 1, 1))

    def test_paginated_final_fork_lookup_refuses_before_creating(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        paginated = PagedPublicationLookup(fx.transport.open, fx.local, fx.remote, fx.transport._pull,
                                           lambda: len(fx.pushes) == 1)
        with patch.object(fx.transport, "open", side_effect=paginated):
            result = fx.run(101)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)
        self.assertEqual(result["state"], "failed")
        self.assertIn("paginated pull request lookup", fx.read(plan)["result"]["error"])
        self.assertEqual(paginated.pages, ["1"])
        [pull] = fx.local.pulls()
        self.assertEqual((pull["number"], pull["state"]), (paginated.pull["number"], "closed"))

    def test_non_default_fork_base_blocks_before_push(self):
        self.fixture.clean_release()
        git("update-ref", "refs/heads/release/stable", self.fixture.private, cwd=self.fixture.fork)
        fx = self.fork_publication(branch="release/stable")
        plan = self.prepare_publication(fx)
        self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("current default branch", fx.read(plan)["result"]["action"])
        self.assertEqual((fx.pushes, fx.local.pulls()), ([], []))

    def test_conflicting_fork_blocks_without_forge_or_token(self):
        self.fixture.conflicting_release()
        fx = self.fork_publication()
        result = fx.run(100)
        self.assertEqual(result["state"], "blocked", fx.read(result["plan"]))
        self.assertIn("Provide a reviewed fork repair", fx.read(result["plan"])["result"]["reason"])
        self.assertEqual((fx.mint, fx.transport.requests, fx.pushes), ([], [], []))

    def test_change_in_fork_default_between_push_and_create_blocks_without_post(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        launch = fx.transport.runner

        def switch_default(argv, *args, **kwargs):
            result = launch(argv, *args, **kwargs)
            if "push" in argv:
                self.assertTrue(result.ok)
                fx.transport.default_name = "alternate"
            return result

        with patch.object(fx.transport, "runner", side_effect=switch_default):
            self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("current default branch", fx.read(plan)["result"]["action"])
        self.assertEqual(len(fx.pushes), 1)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)

    def test_uncertain_fork_checkout_goes_to_quarantine_before_worktree_cleanup(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        invoke = fx.transport.runner
        uncertain = False

        def stuck(args, *rest, **kwargs):
            nonlocal uncertain
            self.assertFalse(uncertain, "no more Git may run after an uncertain checkout writer")
            if "merge-recursive" in args:
                uncertain = True
                raise GroupUncertain(123456)
            return invoke(args, *rest, **kwargs)

        with patch.object(fx.transport, "runner", side_effect=stuck):
            result = fx.run(100)
        self.assertEqual(result["state"], "waiting")
        self.assertIn("quarantined", fx.read(result["plan"])["result"]["error"])
        [stamp] = self.state.glob("fork-*.git.lock")
        self.assertEqual(stamp.read_text(), "123456 \n")

    def test_uncertain_fork_mirror_fetch_with_a_successful_stamp_waits(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        invoke = fx.transport.runner
        mirror = self.cache.store_path(fx.remote, Store.INTEGRATION)

        def stuck(argv, *args, **kwargs):
            if f"--git-dir={mirror}" in argv and "fetch" in argv:
                raise GroupUncertain(123456)
            return invoke(argv, *args, **kwargs)

        with patch.object(fx.transport, "runner", side_effect=stuck):
            self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertEqual(Path(f"{mirror}.lock").read_text(), "123456 \n")
        self.assertFalse(intent_path(mirror).exists())
        self.assertIn("fresh cache", fx.read(plan)["result"]["error"])
        self.assertEqual(fx.pushes, [])
        with patch("engineer_repository_lease.group_exists", return_value=True):
            self.assertEqual(fx.run(161)["state"], "waiting")
        self.assertIn("fresh cache", fx.read(plan)["result"]["error"])

    def stamp_then_fail_intent_cleanup(self, fx, mirror, *, pending=None):
        """Make the disposable mirror's fetch uncertain, let its stamp become durable, then fail the directory sync
        that follows unlinking its intent, as an EIO would."""
        invoke, stamped, failed = fx.transport.runner, [], []
        record, sync = lease_module.record_quarantine, lease_module.sync_directory

        def stuck(argv, *args, **kwargs):
            if f"--git-dir={mirror}" in argv and "fetch" in argv:
                error = GroupUncertain(123456)
                error.pending_signal = pending
                raise error
            return invoke(argv, *args, **kwargs)

        def durable(*args):
            record(*args)
            stamped.append(True)

        def eio(path):
            if stamped and not failed:
                failed.append(path)
                raise OSError(errno.EIO, "fixture directory sync failed")
            sync(path)

        patches = ExitStack()
        for target in (patch.object(fx.transport, "runner", side_effect=stuck),
                       patch.object(lease_module, "record_quarantine", side_effect=durable),
                       patch.object(lease_module, "sync_directory", side_effect=eio)):
            patches.enter_context(target)
        return patches, failed

    def test_failed_intent_cleanup_after_a_durable_disposable_stamp_still_waits_for_a_fresh_cache(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        mirror = self.cache.store_path(fx.remote, Store.INTEGRATION)
        failing, failed = self.stamp_then_fail_intent_cleanup(fx, mirror)
        with failing:
            self.assertEqual(fx.run(101)["state"], "waiting", fx.read(plan)["result"])
        self.assertEqual(len(failed), 1, "the clean-up failed after the stamp was durable")
        self.assertIn("fresh cache", fx.read(plan)["result"]["error"])
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
        self.assertEqual(Path(f"{mirror}.lock").read_text(), "123456 \n")
        self.assertEqual(fx.pushes, [])

    def test_failed_intent_cleanup_after_a_durable_disposable_stamp_keeps_a_pending_stop(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        self.prepare_publication(fx)
        mirror = self.cache.store_path(fx.remote, Store.INTEGRATION)
        failing, failed = self.stamp_then_fail_intent_cleanup(fx, mirror, pending=signal.SIGTERM)
        with failing, self.assertRaises(Terminated) as stopped:
            fx.run(101)
        self.assertEqual((stopped.exception.code, len(failed)), (128 + signal.SIGTERM, 1))
        self.assertEqual(Path(f"{mirror}.lock").read_text(), "123456 \n")

    def test_uncertain_fork_mirror_format_probes_wait_without_stamping(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        invoke = fx.transport.runner
        mirror = self.cache.store_path(fx.remote, Store.INTEGRATION)
        for now, probe in ((101, "--is-shallow-repository"), (161, "--is-bare-repository")):
            with self.subTest(probe=probe):
                seen = []

                def stuck(argv, *args, **kwargs):
                    if f"--git-dir={mirror}" in argv and argv[-1] == probe:
                        seen.append(probe)
                        raise GroupUncertain(123456)
                    return invoke(argv, *args, **kwargs)

                with patch.object(fx.transport, "runner", side_effect=stuck):
                    self.assertEqual(fx.run(now)["state"], "waiting")
                self.assertEqual(seen, [probe])
                self.assertIn("fresh cache", fx.read(plan)["result"]["error"])
                self.assertEqual(Path(f"{mirror}.lock").read_bytes(), b"")
                self.assertFalse(intent_path(mirror).exists())
        self.assertEqual(fx.pushes, [])

    def test_expired_fork_push_after_delivery_proves_the_ref_before_first_create(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        with patch("engineer_forge.Publication.bind", side_effect=SystemExit), self.assertRaises(SystemExit):
            fx.run(101)
        self.assertTrue(fx.read(plan)["external"]["integration"]["delivered"])
        self.assertFalse(fx.local.pulls())
        self.assertEqual(fx.run(7500)["state"], "waiting")
        self.assertEqual(len(fx.local.pulls()), 1)
        self.assertEqual(len(fx.pushes), 1)

    def test_throttled_fork_create_retries_without_pushing_again(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        request = fx.transport.open
        refused = []

        def throttle(req, *, timeout):
            if req.method == "POST":
                refused.append(req.full_url)
                raise HTTPError(req.full_url, 429, "fixture", {}, BytesIO(b"{}"))
            return request(req, timeout=timeout)

        with patch.object(fx.transport, "open", side_effect=throttle):
            self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertEqual(len(refused), 1)
        self.assertEqual(fx.local.pulls(), [])
        self.assertEqual(fx.read(plan)["external"]["integration"]["phase"], "publish")
        self.assertEqual(fx.run(162)["state"], "waiting")
        [pull] = fx.local.pulls()
        self.assertEqual(fx.read(plan)["external"]["integration"]["number"], pull["number"])
        self.assertEqual(len(fx.pushes), 1)

    def lag_final_ref_reads(self, fx, lags):
        """On the first lags runs that reach it, the final ref read before the POST (in Publication.bind) does not yet
        see the pushed Engineer branch, as GitHub's replication lag can show."""
        original, lagged = fx.transport.reply, []

        def lag(method, path, **kwargs):
            if path.startswith("/git/ref/heads/engineer") and len(lagged) < lags and final_ref_read():
                lagged.append(path)
                raise FileNotFoundError(path)
            return original(method, path, **kwargs)

        return patch.object(fx.transport, "reply", side_effect=lag), lagged

    def assert_daily_recovery_after_ref_lags(self, lags):
        """One planner run a day, so every publish window has expired by the next run."""
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        lagging, lagged = self.lag_final_ref_reads(fx, lags)
        now, states = 101, []
        with lagging:
            for _ in range(lags + 1):
                states.append(fx.run(now)["state"])
                step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
                self.assertEqual(step.failures, 0, (states, step.result))
                now += DAY
        self.assertEqual(len(lagged), lags)
        self.assertEqual(states, ["waiting"] * (lags + 1), "each lag waits, and the next day's run publishes")
        self.assertEqual(fx.read(plan)["external"]["integration"]["phase"], "follow")
        self.assertEqual((len(fx.local.pulls()), len(fx.pushes), fx.transport.requests.count(("POST", "/pulls"))),
                         (1, 1, 1))

    def test_a_ref_lag_before_the_first_create_recovers_on_the_next_daily_run(self):
        self.assert_daily_recovery_after_ref_lags(1)

    def test_a_second_ref_lag_on_the_next_daily_run_still_recovers(self):
        self.assert_daily_recovery_after_ref_lags(2)

    def forge_script(self, fx):
        """A transport whose answers each daily run sets: the pushed branch missing from ref reads, an outage of every
        read, a timeout or 404 of the numbered pull request read, or an outage of the pull request lookup."""
        original = fx.transport.reply
        script = SimpleNamespace(ref=None, outage=False, numbered=None, lookup=None)

        def reply(method, path, **kwargs):
            if script.outage is True or (script.outage == "after-push" and fx.pushes):
                raise URLError("fixture outage")
            if path.startswith("/git/ref/heads/engineer") and fx.pushes and script.ref == "missing":
                raise FileNotFoundError(path)
            if path.startswith("/pulls/") and script.numbered == "timeout":
                raise URLError("fixture timeout")
            if path.startswith("/pulls/") and script.numbered == "missing":
                raise FileNotFoundError(path)
            if path == "/pulls" and method == "GET" and script.lookup == "outage":
                raise URLError("fixture lookup outage")
            if path == "/pulls" and method == "GET" and script.lookup == "empty":
                return []
            return original(method, path, **kwargs)

        self.enterContext(patch.object(fx.transport, "reply", side_effect=reply))
        return script

    def daily(self, fx, plan, now):
        """One planner run a day: the step's state and failures after a run at now."""
        out = fx.run(now)
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        return out["state"], step.failures, step.result

    def assert_published_once(self, fx, plan):
        self.assertEqual(fx.read(plan)["external"]["integration"]["phase"], "follow")
        self.assertEqual((len(fx.local.pulls()), len(fx.pushes), fx.transport.requests.count(("POST", "/pulls"))),
                         (1, 1, 1))

    def test_a_stale_read_then_an_outage_at_the_recovery_gate_publish_on_a_later_daily_run(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        script = self.forge_script(fx)
        script.ref = "missing"
        self.assertEqual(self.daily(fx, plan, 101)[:2], ("waiting", 0))
        # The next day, the window has expired and the pushed branch still reads as missing once more.
        self.assertEqual(self.daily(fx, plan, 101 + DAY)[:2], ("waiting", 0))
        script.ref, script.outage = None, True
        self.assertEqual(self.daily(fx, plan, 101 + 2 * DAY)[:2], ("waiting", 0))
        script.outage = False
        self.assertEqual(self.daily(fx, plan, 101 + 3 * DAY)[:2], ("waiting", 0))
        self.assert_published_once(fx, plan)

    def test_an_outage_through_the_minute_after_expiry_waits_uncharged_then_publishes(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        script = self.forge_script(fx)
        script.outage = "after-push"
        self.assertEqual(self.daily(fx, plan, 101)[:2], ("waiting", 0))
        self.assertEqual(fx.read(plan)["external"]["integration"]["reconcile_started"], 101)
        for now in (101 + RECONCILIATION_SECONDS, 101 + RECONCILIATION_SECONDS + 30):
            self.assertEqual(self.daily(fx, plan, now)[:2], ("waiting", 0), now)
        script.outage = False
        self.assertEqual(self.daily(fx, plan, 101 + RECONCILIATION_SECONDS + 90)[:2], ("waiting", 0))
        self.assert_published_once(fx, plan)

    def test_a_numbered_pull_request_read_that_times_out_after_expiry_waits_then_follows(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        script = self.forge_script(fx)
        script.numbered = "missing"
        self.assertEqual(self.daily(fx, plan, 101)[:2], ("waiting", 0))
        self.assertIsNotNone(fx.read(plan)["external"]["integration"]["number"])
        script.numbered = "timeout"
        self.assertEqual(self.daily(fx, plan, 101 + DAY)[:2], ("waiting", 0))
        script.numbered = None
        self.assertEqual(self.daily(fx, plan, 101 + 2 * DAY)[:2], ("waiting", 0))
        self.assert_published_once(fx, plan)

    def test_a_branch_that_stays_missing_ends_at_the_ref_observation_limit_on_daily_runs(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        script = self.forge_script(fx)
        script.ref = "missing"
        now, states = 101, []
        for _ in range(MAX_REF_OBSERVATIONS):
            states.append(self.daily(fx, plan, now)[:2])
            now += DAY
        self.assertEqual(states, [("waiting", 0)] * (MAX_REF_OBSERVATIONS - 1) + [("blocked", 1)])
        action = fx.read(plan)["result"]["action"]
        self.assertIn("Restore the tested Engineer branch", action)
        self.assertEqual(fx.read(plan)["external"]["integration"]["ref_polls"], MAX_REF_OBSERVATIONS)
        self.assertEqual((len(fx.pushes), fx.transport.requests.count(("POST", "/pulls"))), (1, 0))

    def test_a_reserved_create_with_a_lookup_outage_after_expiry_waits_and_never_posts_again(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(self.daily(fx, plan, 101)[:2], ("waiting", 0))
        saved = fx.read(plan)["external"]["integration"]
        self.assertEqual((saved["create_attempted"], saved["number"]), (True, None))
        script = self.forge_script(fx)
        script.lookup = "outage"
        self.assertEqual(self.daily(fx, plan, 101 + DAY)[:2], ("waiting", 0))
        script.lookup = None
        self.assertEqual(self.daily(fx, plan, 101 + 2 * DAY)[:2], ("waiting", 0))
        self.assert_published_once(fx, plan)

    def test_a_checkpoint_with_retired_recovery_fields_still_loads(self):
        from engineer_integrate import Checkpoint
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        external = fx.read(plan)["external"]
        external["integration"].update(create_recovered=True, recovery_windows=1)
        loaded = Checkpoint.load(external)
        self.assertNotIn("create_recovered", loaded.external()["integration"])
        self.assertNotIn("recovery_windows", loaded.external()["integration"])

    def reserved_create_at_expiry(self, lookup):
        """A create whose reply was lost, then a run at exactly the end of its window with the lookup set to lookup."""
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(self.daily(fx, plan, 101)[:2], ("waiting", 0))
        saved = fx.read(plan)["external"]["integration"]
        self.assertEqual((saved["create_attempted"], saved["number"], saved["reconcile_started"]), (True, None, 101))
        script = self.forge_script(fx)
        script.lookup = lookup
        return fx, plan, script, self.daily(fx, plan, 101 + RECONCILIATION_SECONDS)

    def test_a_reserved_create_with_an_outage_as_its_window_ends_waits_then_adopts(self):
        fx, plan, script, (state, failures, _) = self.reserved_create_at_expiry("outage")
        self.assertEqual((state, failures), ("waiting", 0))
        script.lookup = None
        self.assertEqual(self.daily(fx, plan, 101 + RECONCILIATION_SECONDS + 61)[:2], ("waiting", 0))
        self.assert_published_once(fx, plan)

    def test_a_reserved_create_whose_lookup_finds_nothing_as_its_window_ends_is_unavailable(self):
        fx, plan, script, (state, failures, result) = self.reserved_create_at_expiry("empty")
        self.assertEqual((state, failures, result["reason"]), ("blocked", 1, "ReconciliationUnavailable"))
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)

    def test_a_head_github_cannot_see_yet_counts_as_a_ref_observation(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        refused = HeadNotVisible("GitHub cannot yet resolve the pushed pull request head")
        self.enterContext(patch("engineer_forge.Publication._create", side_effect=refused))
        now, states = 101, []
        for _ in range(MAX_REF_OBSERVATIONS):
            states.append(self.daily(fx, plan, now)[:2])
            now += DAY
        self.assertEqual(states, [("waiting", 0)] * (MAX_REF_OBSERVATIONS - 1) + [("blocked", 1)])
        self.assertEqual(fx.read(plan)["external"]["integration"]["ref_polls"], MAX_REF_OBSERVATIONS)
        self.assertEqual((len(fx.pushes), len(fx.local.pulls())), (1, 0))

    def test_throttled_confirmation_of_an_accepted_create_waits_uncharged_and_adopts_the_pull_request(self):
        self.throttled_confirmation(lost_reply=False)

    def test_throttled_lookup_after_a_lost_create_reply_waits_uncharged_and_adopts_the_pull_request(self):
        self.throttled_confirmation(lost_reply=True)

    def throttled_confirmation(self, lost_reply):
        """GitHub accepts the POST, then throttles the read that confirms it: the numbered status read, or with the
        POST's reply lost, the reconciliation lookup."""
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = lost_reply
        request = fx.transport.open
        accepted, throttled = [], []

        def throttle_after_create(req, *, timeout):
            path = req.full_url.split("?", 1)[0]
            if accepted and req.method == "GET" and "/pulls" in path:
                throttled.append(path)  # The confirming read and the reconciliation lookup.
                fx.transport.lose_lookup = False  # This throttle replaces the fixture's own lost lookup.
                raise HTTPError(req.full_url, 429, "fixture", {}, BytesIO(b"{}"))
            if req.method == "POST":
                accepted.append(req.full_url)  # The local forge creates the pull request, even if its reply is lost.
            return request(req, timeout=timeout)

        with patch.object(fx.transport, "open", side_effect=throttle_after_create):
            self.assertEqual(fx.run(101)["state"], "waiting", fx.read(plan)["result"])
        [pull] = fx.local.pulls()
        self.assertEqual(len(accepted), 1)
        confirming = "/pulls" if lost_reply else f"/pulls/{pull['number']}"
        self.assertEqual([path.rsplit("/repos/", 1)[-1].split("/", 2)[-1] for path in throttled],
                         [confirming.lstrip("/")], "the forge throttled exactly the read that confirms the create")
        step = runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")
        self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
        self.assertIn("rate limited", step.result["error"])
        self.assertEqual(fx.run(step.due)["state"], "waiting")
        saved = fx.read(plan)["external"]["integration"]
        self.assertEqual((saved["phase"], saved["number"]), ("follow", pull["number"]))
        self.assertEqual(runner.PlanStore.reader(self.db).step(plan, "integrate:subspace").failures, 0)
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)
        self.assertEqual(len(fx.local.pulls()), 1)
        self.assertEqual(len(fx.pushes), 1)

    def test_uncertain_fetch_waits_in_compare_effective_and_pair_steps(self):
        self.fixture.clean_release()
        for seam, stage in (("compare", "compare"), ("effective", "effective"), ("pair_test", "pair-test")):
            with self.subTest(stage=stage), closing(sqlite3.connect(":memory:")) as db:
                cache = self.root / seam
                cache.mkdir(mode=0o700)
                active, stamps = False, []

                def stuck(argv, *args, **kwargs):
                    if active and "fetch" in argv:
                        path = Path(next(arg.removeprefix("--git-dir=") for arg in argv if arg.startswith("--git-dir=")))
                        stamps.append(path)
                        raise GroupUncertain(123456)
                    return run(argv, *args, **kwargs)

                self.cache = SourceCache(cache, stuck, schemes=("file",), temporary=True)
                production = self.production()
                steps = production.steps()
                original = getattr(steps, seam)

                def target(*args):
                    nonlocal active
                    active = True
                    try:
                        return original(*args)
                    finally:
                        active = False

                with patch.object(production, "steps", return_value=replace(steps, **{seam: target})):
                    result = production.run(db, clock=lambda: 100)
                self.assertEqual(result["state"], "waiting")
                [stamp] = stamps
                self.assertEqual(Path(f"{stamp}.lock").read_text(), "123456 \n")
                self.assertFalse(intent_path(stamp).exists())
                step = next(row for row in runner.show(db, result["plan"])["steps"] if row["name"] == stage)
                self.assertIn("fresh cache", step["result"]["error"])

    def test_head_moved_during_final_pr_lookup_does_not_post(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        reply = fx.transport.reply
        moved = []

        def move(method, path, *, query, data):
            if (method, path) == ("GET", "/pulls") and fx.pushes and not moved:
                branch = query["head"].split(":", 1)[1]
                git("update-ref", f"refs/heads/{branch}", self.fixture.private, cwd=self.fixture.fork)
                moved.append(branch)
            return reply(method, path, query=query, data=data)

        with patch.object(fx.transport, "reply", side_effect=move):
            self.assertEqual(fx.run(101)["state"], "waiting")

        def step():
            return runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")

        for observation in range(1, 5):
            waiting = step()
            self.assertEqual((waiting.state, waiting.failures), (StepState.WAITING, 0))
            self.assertEqual(waiting.external["integration"]["ref_polls"], observation)
            self.assertIn("does not yet report the tested commit", waiting.result["error"])
            fx.run(waiting.due)

        refused = step()
        self.assertEqual((refused.state, refused.failures), (StepState.BLOCKED, 1))
        self.assertEqual(refused.external["integration"]["ref_polls"], 5)
        self.assertIn("Restore the tested Engineer branch", refused.result["action"])
        # A recorded refusal is local, even on the generic charged backoff.
        # Once the planner holds it, advancing the clock cannot retry it.
        requests = fx.transport.requests.copy()
        for _ in BACKOFF:
            fx.run(step().due)
        self.assertEqual((step().state, step().failures, step().due), (StepState.BLOCKED, 3, HELD))
        fx.run(refused.due + sum(BACKOFF) + 60)
        self.assertEqual(fx.transport.requests, requests)
        self.assertEqual(len(moved), 1)
        self.assertEqual(len(fx.pushes), 1)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)

    def moved_ref(self, start=100):
        self.fixture.clean_release()
        fx = self.fork_publication()
        prepared = fx.run(start)
        self.assertEqual(prepared["state"], "waiting", fx.read(prepared["plan"]))
        plan = prepared["plan"]
        reply = fx.transport.reply

        def move(method, path, **kwargs):
            if (method, path) == ("GET", "/pulls") and fx.pushes:
                branch = kwargs["query"]["head"].split(":", 1)[1]
                git("update-ref", f"refs/heads/{branch}", self.fixture.private, cwd=self.fixture.fork)
            return reply(method, path, **kwargs)

        with patch.object(fx.transport, "reply", side_effect=move):
            self.assertEqual(fx.run(start + 1)["state"], "waiting")
        return fx, lambda: runner.PlanStore.reader(self.db).step(plan, "integrate:subspace")

    def test_permanently_moved_fork_ref_waits_uncharged_through_failed_reads_then_ends_at_the_ref_limit(self):
        # Until this change, failed reads with nothing posted were charged at the deadline. They now wait, and only
        # completed reads of the moved ref count, so it still ends at MAX_REF_OBSERVATIONS.
        fx, step = self.moved_ref()
        deadline = 101 + RECONCILIATION_SECONDS
        self.assertEqual(step().external["integration"]["ref_polls"], 1)
        with patch.object(fx.transport, "reply", side_effect=URLError("fixture timeout")), \
                closing(sqlite3.connect(self.db_path)) as resumed:
            self.assertEqual(fx.run(step().due)["state"], "waiting")
            fresh_cache = self.root / "deadline-restarted-sources"
            fresh_cache.mkdir(mode=0o700)
            self.assertEqual(fx.run(deadline - 1, db=resumed, cache=fresh_cache)["state"], "waiting")
            self.assertEqual(step().external["integration"]["reconcile_started"], 101)
            self.assertEqual(step().due, deadline)
            for now in (deadline, deadline + 30):
                self.assertEqual(fx.run(now, db=resumed, cache=fresh_cache)["state"], "waiting")
                self.assertEqual((step().failures, step().external["integration"]["ref_polls"]), (0, 1))
        now = deadline + 60
        for _ in range(MAX_REF_OBSERVATIONS):
            if fx.run(now)["state"] == "blocked":
                break
            now = max(now + 60, step().due)
        self.assertEqual((step().failures, step().external["integration"]["ref_polls"]), (1, MAX_REF_OBSERVATIONS))
        self.assertIn("Restore the tested Engineer branch", step().result["action"])
        self.assertEqual((len(fx.pushes), len(fx.local.pulls())), (1, 0))

    def test_backward_clock_cannot_extend_fork_reconciliation_beyond_pass_cap(self):
        fx, step = self.moved_ref(start=1000)
        self.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "fixtureRevision": 1})
        with patch("engineer_updates.MAX_RECONCILIATION_PASSES", 3), \
                patch.object(fx.transport, "reply", side_effect=URLError("fixture timeout")):
            self.assertEqual(fx.run(100)["state"], "waiting")  # The refresh makes it due despite the clock rollback.
            self.assertEqual(fx.run(step().due)["state"], "waiting")
            saved = step().external["integration"]
            self.assertEqual((saved["reconcile_started"], saved["reconcile_passes"], saved["ref_polls"]), (1001, 3, 1))
            self.assertLess(step().due, saved["reconcile_started"])
            requests = list(fx.transport.requests)
            self.assertEqual(fx.run(step().due)["state"], "blocked")
            self.assertEqual((step().result["reason"], step().failures), ("ReconciliationUnavailable", 1))
            self.assertEqual(fx.transport.requests, requests)

    def test_fork_ref_recovers_from_a_short_burst_of_failed_reads(self):
        fx, step = self.moved_ref()
        with patch.object(fx.transport, "reply", side_effect=URLError("fixture timeout")):
            for _ in range(5):
                self.assertEqual(fx.run(step().due)["state"], "waiting")
            self.assertEqual((step().external["integration"]["ref_polls"], step().failures), (1, 0))
        saved = step().external["integration"]
        git("update-ref", f"refs/heads/{saved['branch']}", saved["tested_head"], cwd=self.fixture.fork)
        self.assertEqual(fx.run(step().due)["state"], "waiting")
        self.assertEqual(step().external["integration"]["phase"], "follow")
        self.assertEqual((len(fx.pushes), len(fx.local.pulls())), (1, 1))

    def prepare_publication(self, fixture):
        first = fixture.run(100)
        self.assertEqual(first["state"], "waiting", fixture.read(first["plan"]))
        self.assertEqual(fixture.read(first["plan"])["external"]["integration"]["phase"], "publish")
        return first["plan"]

    def fork_publication(self, *, branch="main"):
        fork_repo = self.fixture.fork.as_uri()
        snapshot = self.snapshot()
        snapshot.components["subspace"] = self.report(fork_repo, self.fixture.private, "",
            oss=self.fixture.subspace_oss.as_uri())._replace(incorporated=self.fixture.base)
        self.inputs = replace(self.inputs, fork_branches={"subspace": branch})
        local = LocalForge(self.root / "forge", {fork_repo: self.fixture.fork})
        pushes, mint = [], []

        def token(*args, **kwargs):
            mint.append(True)
            return "fixture"

        transport = LocalTransport(local, fork_repo)

        def launch(argv, *args, **kwargs):
            if "push" in argv:
                pushes.append(argv[-1])
            return transport.runner(argv, *args, **kwargs)

        def integration_key(url):
            return remote_key(fork_repo if url == transport.push_url else url)

        def publication_key(url):
            return f"https://github.com/{transport.repository}" if url == fork_repo else remote_key(url)

        def checks(spec, worktree, *, private_copy):
            self.assertTrue(private_copy)
            return run_check_locally(spec, worktree)

        def step(*args, **kwargs):
            return Integrator(*args, **kwargs, verify_scratch=lambda path, _: self.scratch)

        def production(cache, writer=True):
            self.cache = SourceCache(cache, launch, schemes=("file",), temporary=True)
            publication = PublicationCredentials("app", [transport.repository], "/fixture", mint=token,
                                                 opener=transport.open, writer=writer)
            return self.production(snapshot=snapshot, integrate_step=step, publication=publication,
                                   check_group=os.getgid(), check_runner=checks)

        def read(id):
            return next(step for step in runner.read_plan(self.db_path, id)["steps"] if step["name"] == "integrate:subspace")

        self.enterContext(patch("engineer_integrate.remote_key", side_effect=integration_key))
        self.enterContext(patch.object(runner, "remote_key", side_effect=publication_key))
        self.enterContext(patch("engineer_integrate.installer_checks", return_value=()))

        def advance(now, *, db=self.db, cache=self.root / "sources", writer=True):
            return production(cache, writer).run(db, clock=lambda: now)

        return SimpleNamespace(run=advance, read=read, local=local, transport=transport, remote=fork_repo,
                               mint=mint, pushes=pushes)

    def test_persistent_fork_intent_requires_operator_action(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        [store] = self.state.glob("fork-*.git")
        marker = intent_path(store)
        marker.write_bytes(b"not a complete owner")
        self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn(str(marker), fx.read(plan)["result"]["action"])
        self.assertEqual(fx.transport.requests, [])

    def test_temporary_source_intent_waits_for_a_fresh_cache(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        marker = intent_path(self.cache.store_path(fx.remote, Store.INTEGRATION))
        marker.write_bytes(b"not a complete owner")
        self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertIn("fresh cache", fx.read(plan)["result"]["error"])
        self.assertEqual(fx.transport.requests, [])

    def test_fork_step_reports_missing_branch_group_or_credentials_without_preparing(self):
        fork = self.fixture.fork.as_uri()
        base = {"forks": {"subspace": fork}, "components": {"subspace": {"commit": self.fixture.private,
                "incorporatedUpstream": self.fixture.base, "branch": None}}}
        plan = SimpleNamespace(base=base, target={"subspace": {"repository": self.fixture.subspace_oss.as_uri(),
                               "commit": self.fixture.clean_release()}})
        self.assertIn("forkBranches", self.production().integrate(plan, "subspace", None).result["action"])
        base["components"]["subspace"]["branch"] = "main"
        self.assertIn("check group", self.production().integrate(plan, "subspace", None).result["action"])
        def unscoped(_):
            raise CredentialUnavailable("fixture scope refused")

        for resolver in (None, unscoped):
            blocked = self.production(check_group=os.getgid(), forge_resolver=resolver).integrate(plan, "subspace", None)
            self.assertEqual(blocked.state, StepState.BLOCKED)
            self.assertIn("publication credential", blocked.result["action"])
        self.assertFalse(list(self.state.glob("fork-*.git")))

        production = self.production(check_group=os.getgid(), forge_resolver=lambda _: SimpleNamespace(repository=fork))
        for field, invalid, diagnostic in (("commit", "not-a-sha", "a full commit SHA is required"),
                                           ("branch", "bad branch", "invalid branch name")):
            component = base["components"]["subspace"]
            with patch.dict(component, {field: invalid}):
                outcome = production.integrate(plan, "subspace", None)
            self.assertEqual((outcome.state, outcome.result),
                             (StepState.FAILED, {"reason": "ForgeError", "error": diagnostic}))
        with patch.object(production, "fork_store", side_effect=StoreUnavailable("fixture: untrusted state")):
            blocked = production.integrate(plan, "subspace", None)
        self.assertEqual(blocked.state, StepState.BLOCKED)
        self.assertIn("protected writable fork store", blocked.result["action"])

        for fail_init in (True, False):
            def destination_git(argv, *args, **kwargs):
                path = Path(argv[2].removeprefix("--git-dir="))
                if path.parent == self.state and ("init" if fail_init else "fetch") in argv:
                    return SimpleNamespace(ok=False, returncode=1)
                return run(argv, *args, **kwargs)

            with patch.object(self.cache, "runner", side_effect=destination_git):
                blocked = production.integrate(plan, "subspace", None)
            self.assertEqual(blocked.state, StepState.BLOCKED)
            self.assertIn("protected writable fork store", blocked.result["action"])


if __name__ == "__main__":
    unittest.main()
