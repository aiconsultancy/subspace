#!/usr/bin/env python3
"""Exercise the deploy executor's pre-apply driver (engineer_deploy_executor.py, SUB-DOC-10 revision 6 §2 and §5)
against the real deploy record on a synthetic SQLite journal, with fake local ports and no other side effects."""

from dataclasses import replace
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploys as deploys  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
from engineer_deploy_executor import Absent, Outcome, Pause, Ports, Recovery  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

S = DeployState
CONFIG = {"fleet": "fleet-a", "shared": {}}
COMPONENTS = ("subspace", "auth-proxy", "token-service")
LONG_REFERENCE = "image/example-registry/subspace-api@sha256:" + "c" * 64 + "/layers/" + "e" * 80  # 141-200 bytes


NOREPLY = object()


class Crash(BaseException):
    """The executor's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeQuiesce:
    """Pauses by entry. Another actor's pause (other) is never this driver's to release."""

    def __init__(self):
        self.pauses, self.applied, self.undone, self.other = {}, [], [], True
        self.during = self.crash = self.undo_crash = None
        self.present = self.stuck = self.drains = False
        self.reply = NOREPLY  # what observe answers instead, such as None or 1

    def observe(self, entry):
        if self.present and entry not in self.pauses and entry not in self.undone:
            self.pauses[entry] = Pause.OWNED  # An effect already in place at a pending step.
        if self.reply is not NOREPLY:
            return self.reply
        return self.pauses.get(entry, Pause.NONE)

    def apply(self, entry):
        if self.crash == "before":
            raise Crash
        self.applied.append(entry)
        self.pauses[entry] = Pause.PARTIAL if self.drains else Pause.OWNED
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash

    def undo(self, entry):
        if self.undo_crash == "before":
            raise Crash
        self.undone.append(entry)
        if not self.stuck:
            self.pauses.pop(entry, None)
        if self.undo_crash == "after":
            raise Crash

    @property
    def paused(self):
        return bool(self.pauses)


class FakeCapture:
    def __init__(self):
        self.points, self.applied = {}, []
        self.during = self.crash = None
        self.reply = None
        self.shape = {}  # Recovery fields to give instead

    def observe(self, entry):
        if self.reply is not None:
            return self.reply
        return self.points.get(entry, Absent.NONE)

    def apply(self, entry, components):
        if self.crash == "before":
            raise Crash
        self.applied.append((entry, components))
        self.points[entry] = replace(Recovery(
            entry=entry, handle=f"rp-{entry}", revisions={name: "b" * 40 for name in components},
            artefacts=(LONG_REFERENCE,), config_digest="d" * 64, data_point="snapshot/example-1", stateless=False,
            verified=True), **self.shape)
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash


class Driver(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(lambda: self.db.close())
        self.time = 1000
        self.plans = PlanStore(self.db, self.clock)
        self.quiesce, self.capture = FakeQuiesce(), FakeCapture()
        self.ports = Ports(self.quiesce, self.capture)

    def clock(self):
        return self.time

    def ready(self, commit="a" * 40):
        inputs = {"components": {name: {"repository": f"example-oss/{name}", "commit": commit} for name in COMPONENTS}}
        plan = self.plans.create(f"scope-{commit[:4]}", inputs, {})
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY, selected=inputs))
        return self.plans.get(plan.id)

    def submit(self, plan=None, **options):
        plan = plan or self.ready()
        return deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock,
                              **options)[:2]

    def advance(self, deploy_id):
        return executor.advance(self.db, deploy_id, self.ports, clock=self.clock)

    def reopen(self):
        """Close the journal and open it again, as a restarted executor does."""
        self.db.close()
        self.db = sqlite3.connect(self.path)
        self.plans = PlanStore(self.db, self.clock)

    def get(self, deploy_id):
        return deploys.get(self.db, id=deploy_id, clock=self.clock)

    def entry(self, deploy_id):
        return self.get(deploy_id)["phase_inputs"]["entry"]

    def steps(self, deploy_id):
        return {name: state for name, state in self.db.execute(
            "SELECT step, state FROM deploy_steps WHERE deploy=? ORDER BY step", (deploy_id,))}

    def journal(self):
        return repr([self.db.execute(f"SELECT * FROM {table}").fetchall()
                     for table in ("deploys", "deploy_steps", "runs", "reports")])

    def snapshot(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_steps", "deploy_controls", "runs", "reports")]

    def test_ended_held_backing_off_and_later_runs_take_no_side_effects(self):
        ended, _ = self.submit()
        deploys.transition(self.db, ended, S.FAILED, clock=self.clock, failure="config")
        before = self.snapshot()
        self.assertIs(self.advance(ended), Outcome.CLOSED)
        self.assertEqual(self.snapshot(), before)
        held, key = self.submit(self.ready("e" * 40))
        self.assertTrue(deploys.hold(self.db, key, reason="fixture", clock=self.clock))
        before = self.snapshot()
        self.assertIs(self.advance(held), Outcome.HELD)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        deploys.transition(self.db, held, S.FAILED, clock=self.clock, failure="config")
        target = self.ready("f" * 40)
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        backing_off, _ = self.submit(target)
        self.assertEqual((self.get(backing_off)["state"], self.get(backing_off)["due"]), ("deferred", 1000 + 3600))
        before = self.snapshot()
        self.assertIs(self.advance(backing_off), Outcome.WAITING)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual((self.quiesce.applied, self.quiesce.undone, self.capture.applied), ([], [], []))

    def test_an_accepted_run_reaches_the_apply_boundary_with_a_typed_recovery_point(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploy, entry = self.get(deploy_id), self.entry(deploy_id)
        self.assertEqual(deploy["state"], "applying")
        self.assertTrue(140 < len(LONG_REFERENCE) <= 200)
        self.assertEqual(deploy["previous"], dict.fromkeys(COMPONENTS, "b" * 40))
        self.assertEqual(deploy["recovery"], {"handle": f"rp-{entry}", "artefacts": [LONG_REFERENCE],
                                              "config_digest": "d" * 64, "data_point": "snapshot/example-1",
                                              "stateless": False})
        self.assertEqual(self.steps(deploy_id), {f"capture:{entry}": "done", f"quiesce:{entry}": "done",
                                                 f"unwind:{entry}": "pending"})
        self.assertEqual((self.quiesce.applied, self.capture.applied), ([entry], [(entry, tuple(sorted(COMPONENTS)))]))
        before = self.snapshot()
        self.assertIs(self.advance(deploy_id), Outcome.LATER)
        self.assertEqual(self.snapshot(), before)

    def test_a_deferred_run_past_its_due_starts_and_keeps_its_due(self):
        target = self.ready()
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        deploy_id, _ = self.submit(target)
        self.time = 1000 + 3600
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["due"], 1000 + 3600)

    def test_an_interrupted_step_resumes_within_its_entry_without_repeating_its_effect(self):
        deploy_id, _ = self.submit()
        self.quiesce.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.quiesce.crash, self.capture.crash = None, "after"
        self.reopen()
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.capture.crash = None
        self.reopen()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((len(self.quiesce.applied), len(self.capture.applied)), (1, 1), "the same entry's point")

    def test_a_capture_interrupted_before_its_effect_runs_once(self):
        deploy_id, _ = self.submit()
        self.capture.crash = "before"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.capture.crash = None
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((len(self.quiesce.applied), len(self.capture.applied)), (1, 1))

    def test_a_pause_still_draining_waits(self):
        deploy_id, _ = self.submit()
        self.quiesce.drains = True
        self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
        self.assertEqual(self.capture.applied, [])
        self.quiesce.pauses[self.entry(deploy_id)] = Pause.OWNED
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(len(self.quiesce.applied), 1)

    def test_a_hold_releases_only_the_owned_pause_and_a_same_second_release_enters_afresh(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, until=9000, reason="fixture", clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        first = self.entry(deploy_id)
        self.assertEqual(self.get(deploy_id)["state"], "held")
        self.assertEqual((self.quiesce.pauses, self.quiesce.other, self.capture.applied), ({}, True, []))
        self.quiesce.during = None
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))  # The same second.
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        second = self.entry(deploy_id)
        self.assertNotEqual(first, second)
        self.assertEqual(self.quiesce.applied, [first, second])
        self.assertEqual([entry for entry, _ in self.capture.applied], [second])

    def test_a_supersede_or_hold_while_capturing_never_applies(self):
        deploy_id, _ = self.submit()
        plan = self.ready("9" * 40)

        def newer():
            with self.assertRaises(deploys.DeployWaiting):
                self.submit(plan)
        self.capture.during = newer
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual((self.get(deploy_id)["state"], self.get(deploy_id)["recovery"]), ("superseded", None))
        self.assertFalse(self.quiesce.paused)
        self.capture.during = None
        second, key = self.submit(plan)
        self.capture.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.assertIs(self.advance(second), Outcome.HONOURED)
        self.assertEqual((self.get(second)["state"], self.quiesce.paused), ("held", False))

    def test_a_hold_withdrawn_during_its_undo_enters_afresh_instead_of_failing(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.quiesce.undo = self.withdrawing(key, self.quiesce.undo)
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(len(set(self.quiesce.applied)), 2)
        self.assertEqual(len(self.capture.applied), 1)

    def withdrawing(self, key, undo):
        def once(entry):
            undo(entry)
            self.quiesce.during = None
            deploys.release(self.db, key, clock=self.clock)
        return once

    def test_a_retry_after_failure_takes_a_fresh_recovery_point(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: self.quiesce.pauses.clear()  # The pause is lost while capturing.
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        failed_entry = self.entry(deploy_id)
        self.capture.during = None
        plan = self.plans.get(self.get(deploy_id)["plan"])
        self.submit(plan, retry=True)
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertNotEqual(self.entry(deploy_id), failed_entry)
        self.assertEqual(len(self.capture.applied), 2, "the earlier point is never reused")

    def test_an_unprovable_pause_at_a_pending_step_blocks_until_its_release_is_observed(self):
        for reply in (1, "owned", None):
            with self.subTest(reply=reply):
                self.setUp()
                deploy_id, _ = self.submit()
                self.quiesce.present, self.quiesce.reply = True, reply
                self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
                entry = self.entry(deploy_id)
                self.assertEqual((self.quiesce.applied, self.quiesce.undone), ([], [entry]))
                self.assertFalse(self.quiesce.paused, "the owned pause was actually released")
                self.assertEqual((self.get(deploy_id)["state"], self.steps(deploy_id)[f"unwind:{entry}"]),
                                 ("quiescing", "running"))
                self.quiesce.reply = NOREPLY
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual(self.capture.applied, [])

    def test_a_stuck_release_blocks_and_moves_nothing(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.quiesce.stuck = True
        self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.paused), ("quiescing", True))
        self.quiesce.stuck = False
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual(self.get(deploy_id)["state"], "held")

    def test_an_unwind_interrupted_around_its_undo_is_reconciled_after_reopening(self):
        for moment in ("before", "after"):
            with self.subTest(moment=moment):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.reply = 1  # A capture that cannot be shown: the driver decides to fail.
                self.quiesce.undo_crash = moment
                with self.assertRaises(Crash):
                    self.advance(deploy_id)
                entry = self.entry(deploy_id)
                self.assertEqual(self.steps(deploy_id)[f"unwind:{entry}"], "running", "intent recorded first")
                self.quiesce.undo_crash, self.capture.reply = None, None  # The capture would now succeed.
                self.reopen()
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual((self.capture.applied, self.quiesce.paused), ([], False), "no forward work")
                self.assertEqual(self.get(deploy_id)["failure"], "outside")

    def test_a_refused_settlement_is_reconciled_before_forward_work(self):
        deploy_id, _ = self.submit()
        self.capture.shape = {"verified": False}
        transition, refused = deploys.transition, []

        def refuse_once(db, deploy, state, *args, **kwargs):
            if state is S.FAILED and not refused:
                refused.append(state)
                self.capture.shape, self.capture.points = {}, {}  # The forward path would succeed now.
                raise deploys.DeployRefused("fixture")
            return transition(db, deploy, state, *args, **kwargs)
        with patch.object(executor.deploys, "transition", refuse_once):
            self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual(refused, [S.FAILED])
        self.assertEqual((self.get(deploy_id)["state"], len(self.capture.applied)), ("failed", 1))

    def test_a_capture_must_be_a_verified_typed_proof_for_every_affected_component(self):
        for shape in ({"verified": False}, {"revisions": {"subspace": "b" * 40}},
                      {"stateless": True}, {"data_point": None}, {"handle": "/var/lib/example/receipt-fixture"},
                      {"artefacts": ()}, {"artefacts": ("https://example.com/x",)}, {"config_digest": "short"}):
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.shape = shape
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertNotIn("receipt-fixture", self.journal())
                self.assertNotIn("example.com", self.journal())
                self.assertFalse(self.quiesce.paused)
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.shape = {"stateless": True, "data_point": None}
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertIsNone(self.get(deploy_id)["recovery"]["data_point"])

    def test_a_capture_that_changes_before_the_handover_fails_closed(self):
        deploy_id, _ = self.submit()
        original = self.capture.observe
        calls = []

        def drifting(entry):
            seen = original(entry)
            calls.append(seen)
            return replace(seen, config_digest="0" * 64) if len(calls) > 2 and isinstance(seen, Recovery) else seen
        self.capture.observe = drifting
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual(self.get(deploy_id)["recovery"], None)


if __name__ == "__main__":
    unittest.main()
