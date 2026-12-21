#!/usr/bin/env python3
"""Exercise the deploy executor's pre-apply driver (engineer_deploy_executor.py, SUB-DOC-10 revision 6 §2 and §5)
against the real deploy record on a synthetic SQLite journal, with fake local ports and no other side effects."""

from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploys as deploys  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
from engineer_deploy_executor import Observed, Outcome, Ports  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

S = DeployState
CONFIG = {"fleet": "fleet-a", "shared": {}}
PREVIOUS = {"subspace": "b" * 40, "stargate": None}
RECOVERY = {"artefacts": ["image/subspace-api@sha256:" + "c" * 64], "configDigest": "d" * 64,
            "dataPoint": "snapshot/example-1"}


class Crash(BaseException):
    """The executor's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeQuiesce:
    def __init__(self):
        self.paused, self.applied, self.undone = False, 0, 0
        self.during = self.crash = self.on_undo = None  # called during apply; Crash "before" or "after" the effect
        self.unknown = self.stuck = self.numeric = False  # observe: unknown, or 0/1; undo does not take

    def observe(self, deploy):
        done = None if self.unknown else int(self.paused) if self.numeric else self.paused
        return Observed(done, {"paused": self.paused})

    def apply(self, deploy):
        if self.crash == "before":
            raise Crash
        self.applied += 1
        self.paused = True
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash
        return Observed(True, {"paused": True, "active": 0}, "/var/lib/example/receipts/quiesce.json")

    def undo(self, deploy):
        self.undone += 1
        if not self.stuck:
            self.paused = False
        if self.on_undo:
            self.on_undo()


class FakeCapture:
    def __init__(self):
        self.captured, self.applied = False, 0
        self.during = self.crash = None
        self.unknown = False
        self.evidence = {"previous": PREVIOUS, "recovery": RECOVERY}

    def seen(self):
        return Observed(self.captured, self.evidence if self.captured else {},
                        "/var/lib/example/receipts/capture.json" if self.captured else None)

    def observe(self, deploy):
        return Observed(None) if self.unknown else self.seen()

    def apply(self, deploy):
        if self.crash == "before":
            raise Crash
        self.applied += 1
        self.captured = True
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash
        return self.seen()


class Driver(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = sqlite3.connect(Path(folder.name) / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        self.time = 1000
        self.plans = PlanStore(self.db, self.clock)
        self.quiesce, self.capture = FakeQuiesce(), FakeCapture()
        self.ports = Ports(self.quiesce, self.capture)

    def clock(self):
        return self.time

    def ready(self, commit="a" * 40):
        inputs = {"components": {"subspace": {"repository": "example-oss/subspace", "commit": commit}}}
        plan = self.plans.create(f"scope-{commit[:4]}", inputs, {})
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY, selected=inputs))
        return self.plans.get(plan.id)

    def submit(self, commit="a" * 40):
        plan = self.ready(commit)
        return deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock)[:2]

    def advance(self, deploy_id):
        return executor.advance(self.db, deploy_id, self.ports, clock=self.clock)

    def get(self, deploy_id):
        return deploys.get(self.db, id=deploy_id, clock=self.clock)

    def steps(self, deploy_id):
        return {name: (state, receipt) for name, state, receipt in self.db.execute(
            "SELECT step, state, receipt FROM deploy_steps WHERE deploy=? ORDER BY step", (deploy_id,))}

    def snapshot(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_steps", "deploy_controls", "runs", "reports")]

    def test_ended_held_and_backing_off_runs_take_no_side_effects(self):
        ended, _ = self.submit()
        deploys.transition(self.db, ended, S.FAILED, clock=self.clock, failure="config")
        before = self.snapshot()
        self.assertIs(self.advance(ended), Outcome.CLOSED)
        self.assertEqual(self.snapshot(), before)

        held, key = self.submit("e" * 40)
        self.assertTrue(deploys.hold(self.db, key, reason="fixture", clock=self.clock))
        before = self.snapshot()
        self.assertIs(self.advance(held), Outcome.HELD)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        deploys.transition(self.db, held, S.FAILED, clock=self.clock, failure="config")

        target = self.ready("f" * 40)
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        backing_off = deploys.submit(self.db, target.id, digest(target.selected), config=CONFIG, clock=self.clock)[0]
        self.assertEqual((self.get(backing_off)["state"], self.get(backing_off)["due"]),
                         (S.DEFERRED.value, 1000 + 3600))
        before = self.snapshot()
        self.assertIs(self.advance(backing_off), Outcome.WAITING)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.quiesce.applied, self.quiesce.undone, self.capture.applied), (0, 0, 0))

    def test_an_accepted_run_quiesces_captures_and_stops_at_the_durable_apply_boundary(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploy = self.get(deploy_id)
        self.assertEqual(deploy["state"], S.APPLYING.value)
        self.assertEqual((deploy["previous"], deploy["recovery"]), (PREVIOUS, RECOVERY))
        stamp = deploy["phase"][S.QUIESCING.value]
        self.assertEqual(self.steps(deploy_id), {
            f"capture@{stamp}": ("done", "/var/lib/example/receipts/capture.json"),
            f"quiesce@{stamp}": ("done", "/var/lib/example/receipts/quiesce.json")})
        self.assertEqual((self.quiesce.applied, self.quiesce.paused, self.capture.applied), (1, True, 1))
        # The boundary is durable: a later pass belongs to the next slice and repeats or writes nothing.
        before = self.snapshot()
        self.assertIs(self.advance(deploy_id), Outcome.LATER)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.quiesce.applied, self.quiesce.undone, self.capture.applied), (1, 0, 1))

    def test_a_deferred_run_past_its_due_starts_and_keeps_its_due(self):
        target = self.ready()
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        deploy_id = deploys.submit(self.db, target.id, digest(target.selected), config=CONFIG, clock=self.clock)[0]
        self.time = 1000 + 3600
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["due"], 1000 + 3600)

    def test_an_interrupted_step_resumes_from_observation_without_repeating_its_effect(self):
        deploy_id, _ = self.submit()
        self.quiesce.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.assertEqual(set(self.steps(deploy_id).values()), {("running", None)})
        self.capture.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.assertEqual((self.quiesce.applied, self.get(deploy_id)["state"]), (1, S.CAPTURING.value))
        self.capture.crash = None
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((self.quiesce.applied, self.capture.applied), (1, 1))

    def test_a_step_interrupted_before_its_effect_runs_once_more(self):
        deploy_id, _ = self.submit()
        self.capture.crash = "before"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.capture.crash = None
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((self.quiesce.applied, self.capture.applied), (1, 1))

    def test_a_hold_while_quiescing_undoes_quiesce_and_never_captures_or_applies(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, until=9000, reason="fixture", clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        deploy = self.get(deploy_id)
        self.assertEqual(deploy["state"], S.HELD.value)
        self.assertEqual(deploy["control"]["holds"], {"key": {"until": 9000, "reason": "fixture"}})
        self.assertEqual((self.quiesce.paused, self.quiesce.undone, self.capture.applied), (False, 1, 0))
        # Released, it starts a new entry with its own steps and quiesces again.
        self.quiesce.during = None
        self.time = 1001
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((self.quiesce.applied, self.capture.applied), (2, 1))
        self.assertEqual(sorted(self.steps(deploy_id)), ["capture@1001", "quiesce@1000", "quiesce@1001"])

    def test_a_supersede_or_hold_while_capturing_is_honoured_before_applying(self):
        deploy_id, _ = self.submit()
        plan = self.ready("9" * 40)

        def newer():
            with self.assertRaises(deploys.DeployWaiting):
                deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock)
        self.capture.during = newer
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual((self.get(deploy_id)["state"], self.get(deploy_id)["recovery"]), (S.SUPERSEDED.value, None))
        self.assertFalse(self.quiesce.paused)

        self.capture.captured, self.capture.during = False, None
        second, key = deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock)[:2]
        self.capture.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.assertIs(self.advance(second), Outcome.HONOURED)
        self.assertEqual((self.get(second)["state"], self.quiesce.paused), (S.HELD.value, False))

    def test_a_hold_withdrawn_after_its_undo_fails_closed_without_capturing(self):
        # Store follow-up: transition compares the state, not the request, so the withdrawal cannot be refused.
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.quiesce.on_undo = lambda: deploys.release(self.db, key, clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        deploy = self.get(deploy_id)
        self.assertEqual((deploy["state"], deploy["failure"]), (S.FAILED.value, "outside"))
        self.assertEqual((self.quiesce.paused, self.capture.applied), (False, 0))

    def test_a_supersede_rebound_from_a_withdrawn_hold_is_honoured_after_the_undo(self):
        deploy_id, key = self.submit()
        plan = self.ready("9" * 40)

        def newer_then_hold():
            with self.assertRaises(deploys.DeployWaiting):
                deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock)
            deploys.hold(self.db, key, clock=self.clock)  # replaces the supersede request
        self.capture.during = newer_then_hold
        self.quiesce.on_undo = lambda: deploys.release(self.db, key, clock=self.clock)  # the supersede comes back
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.paused), (S.SUPERSEDED.value, False))
        self.assertIsNone(self.get(deploy_id)["recovery"])

    def test_a_second_entry_in_the_same_second_fails_closed_without_capturing(self):
        # Store follow-up: the phase time is the only identity of an entry into quiescing.
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.quiesce.during = None
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.quiesce.applied, self.quiesce.paused, self.capture.applied), (1, False, 0))
        self.assertNotEqual(self.get(deploy_id)["state"], S.APPLYING.value)

    def test_a_reopened_attempt_observes_pending_steps_and_never_replays_an_effect_in_place(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: setattr(self.quiesce, "paused", False)
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.capture.during = None
        plan = self.get(deploy_id)["plan"]
        deploys.submit(self.db, plan, digest(self.plans.get(plan).selected), retry=True, config=CONFIG,
                       clock=self.clock)
        self.assertEqual({state for state, _ in self.steps(deploy_id).values()}, {"pending"})
        self.assertTrue(self.capture.captured)  # The recovery point is still in place, its step pending again.
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((self.quiesce.applied, self.capture.applied), (2, 1))
        self.assertEqual(self.get(deploy_id)["recovery"], RECOVERY)

    def test_an_effect_already_in_place_at_a_pending_step_is_recorded_without_running(self):
        deploy_id, _ = self.submit()
        self.quiesce.paused = self.capture.captured = True
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((self.quiesce.applied, self.capture.applied), (0, 0))
        self.assertEqual({state for state, _ in self.steps(deploy_id).values()}, {"done"})

    def test_an_unknown_or_non_bool_observation_at_a_pending_step_fails_closed_without_acting(self):
        for setting in ("unknown", "numeric"):
            with self.subTest(setting):
                self.setUp()
                deploy_id, _ = self.submit()
                setattr(self.quiesce, setting, True)
                self.quiesce.paused = setting == "numeric"  # observes 1, which is not True
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual((self.quiesce.applied, self.quiesce.undone, self.capture.applied), (0, 0, 0))
                self.assertEqual(self.get(deploy_id)["failure"], "outside")
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.unknown = True
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.quiesce.applied, self.quiesce.paused, self.capture.applied), (1, False, 0))

    def test_unknown_evidence_after_an_interruption_fails_closed(self):
        deploy_id, _ = self.submit()
        self.capture.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.capture.crash, self.capture.unknown = None, True
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        deploy = self.get(deploy_id)
        self.assertEqual((deploy["state"], deploy["failure"], deploy["recovery"]), (S.FAILED.value, "outside", None))
        self.assertEqual((self.quiesce.paused, self.capture.applied), (False, 1))
        self.assertIn(("failed", None), self.steps(deploy_id).values())

    def test_evidence_that_may_hold_a_secret_is_never_stored(self):
        deploy_id, _ = self.submit()
        self.capture.evidence = {**self.capture.evidence, "apiToken": "example-not-a-secret"}
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        stored = repr(self.db.execute("SELECT evidence, receipt FROM deploy_steps").fetchall())
        self.assertNotIn("example-not-a-secret", stored)
        self.assertNotIn("example-not-a-secret", repr(self.get(deploy_id)))
        self.assertFalse(self.quiesce.paused)

    def test_a_quiesce_lost_before_applying_fails_closed(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: setattr(self.quiesce, "paused", False)
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual(self.get(deploy_id)["state"], S.FAILED.value)

    def test_an_unconfirmed_undo_moves_nothing_until_it_is_confirmed(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.quiesce.stuck = True
        self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
        deploy = self.get(deploy_id)
        self.assertEqual((deploy["state"], deploy["control"]["request"]), (S.QUIESCING.value, "held"))
        self.assertEqual(self.capture.applied, 0)
        self.quiesce.stuck = False
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual(self.get(deploy_id)["state"], S.HELD.value)


if __name__ == "__main__":
    unittest.main()
