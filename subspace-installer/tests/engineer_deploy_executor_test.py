#!/usr/bin/env python3
"""Exercise the deploy executor's pre-apply driver (engineer_deploy_executor.py, SUB-DOC-10 revision 6 §2 and §5)
against the real deploy record on a synthetic SQLite journal, with fake local ports and no other side effects."""

from dataclasses import replace
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import MappingProxyType
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploys as deploys  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
from engineer_deploy_executor import Absent, Outcome, Owned, Pause, Ports, Prior, Recovery, WriteSet  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

S = DeployState
CONFIG = {"fleet": "fleet-a", "shared": {"irc": "fleet-b"}}  # irc is verify-only here
WRITTEN = ("auth-proxy", "subspace", "token-service")
LONG_ID = "rs:" + "a1b2c3d4" * 23  # a recovery-store ID of 187 bytes
NOREPLY = object()


def selected(commit="a" * 40, deployment=True, settings=True):
    inputs = {"components": {name: {"repository": f"example-oss/{name}", "commit": commit}
                             for name in (*WRITTEN, "irc")}}
    if deployment:
        inputs["deployment"] = {"repository": "example-oss/deployment", "commit": "f" * 40}
    if settings:
        inputs["settings"] = {"engineer": {"example": True}}
    return inputs


class Crash(BaseException):
    """The executor's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeQuiesce:
    """Pauses by entry, each a generation. Another actor's pause (other) is never this driver's to release."""

    def __init__(self):
        self.pauses, self.applied, self.undone, self.undo_calls, self.other = {}, [], [], 0, True
        self.during = self.crash = self.undo_crash = None
        self.present = self.stuck = self.drains = False
        self.reply, self.generations = NOREPLY, 0

    def take(self, entry):
        self.generations += 1
        self.pauses[entry] = Owned(f"gen-{self.generations:04d}")

    def interrupt(self, entry):
        """The pause is lost and taken again: owned once more, but another generation."""
        self.take(entry)

    def observe(self, entry):
        if self.present and entry not in self.pauses and entry not in self.undone:
            self.take(entry)  # An effect already in place at a pending step.
        if self.reply is not NOREPLY:
            return self.reply
        return self.pauses.get(entry, Pause.NONE)

    def apply(self, entry):
        if self.crash == "before":
            raise Crash
        self.applied.append(entry)
        if self.drains:
            self.pauses[entry] = Pause.PARTIAL
        else:
            self.take(entry)
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash

    def undo(self, entry):
        self.undo_calls += 1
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
    def __init__(self, quiesce):
        self.quiesce, self.points, self.applied = quiesce, {}, []
        self.during = self.crash = None
        self.reply, self.shape = None, {}

    def observe(self, entry):
        return self.reply if self.reply is not None else self.points.get(entry, Absent.NONE)

    def apply(self, entry, write_set):
        if self.crash == "before":
            raise Crash
        self.applied.append((entry, write_set))
        pause = self.quiesce.pauses.get(entry)
        self.points[entry] = replace(Recovery(
            entry=entry, pause=pause.generation if isinstance(pause, Owned) else "none-none", handle=f"rp-{entry}",
            revisions={**dict.fromkeys(write_set.components, "b" * 40), "irc": "9" * 40, "unrelated": "9" * 40},
            deployment="7" * 40 if write_set.deployment else None, artefacts=(LONG_ID,), config_digest="d" * 64,
            data_point=f"dp-{entry}", verified=True), **self.shape)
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
        self.time, self.config = 1000, CONFIG
        self.plans = PlanStore(self.db, self.clock)
        self.quiesce = FakeQuiesce()
        self.capture = FakeCapture(self.quiesce)
        self.ports = Ports(self.quiesce, self.capture)

    def clock(self):
        return self.time

    def ready(self, inputs=None):
        inputs = selected() if inputs is None else inputs
        plan = self.plans.create(f"scope-{digest(inputs)[:8]}", inputs, {})
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY, selected=inputs))
        return self.plans.get(plan.id)

    def submit(self, plan=None, **options):
        plan = plan or self.ready()
        return deploys.submit(self.db, plan.id, digest(plan.selected), config=CONFIG, clock=self.clock,
                              **options)[:2]

    def advance(self, deploy_id):
        return executor.advance(self.db, deploy_id, self.ports, config=self.config, clock=self.clock)

    def revalidate(self, deploy_id):
        return executor.revalidate(self.db, deploy_id, self.ports, config=self.config, clock=self.clock)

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
        return dict(self.db.execute("SELECT step, state FROM deploy_steps WHERE deploy=? ORDER BY step", (deploy_id,)))

    def journal(self):
        return repr([self.db.execute(f"SELECT * FROM {table}").fetchall()
                     for table in ("deploys", "deploy_steps", "runs", "reports")])

    def snapshot(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_steps", "deploy_controls", "runs", "reports")]

    def untouched(self):
        self.assertEqual((self.quiesce.applied, self.quiesce.undo_calls, self.capture.applied), ([], 0, []))

    def test_ended_held_backing_off_and_later_runs_take_no_side_effects(self):
        ended, _ = self.submit()
        deploys.transition(self.db, ended, S.FAILED, clock=self.clock, failure="config")
        before = self.snapshot()
        self.assertIs(self.advance(ended), Outcome.CLOSED)
        self.assertEqual(self.snapshot(), before)
        held, key = self.submit(self.ready(selected("e" * 40)))
        self.assertTrue(deploys.hold(self.db, key, reason="fixture", clock=self.clock))
        before = self.snapshot()
        self.assertIs(self.advance(held), Outcome.HELD)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        deploys.transition(self.db, held, S.FAILED, clock=self.clock, failure="config")
        target = self.ready(selected("c" * 40))
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        backing_off, _ = self.submit(target)
        before = self.snapshot()
        self.assertIs(self.advance(backing_off), Outcome.WAITING)
        self.assertEqual(self.snapshot(), before)
        self.untouched()

    def test_an_accepted_run_captures_exactly_its_write_set_and_hands_over_fenced(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploy, entry = self.get(deploy_id), self.entry(deploy_id)
        self.assertEqual(self.capture.applied, [(entry, WriteSet(WRITTEN, True, True))], "irc is verify-only")
        self.assertEqual(deploy["previous"], dict.fromkeys(WRITTEN, "b" * 40), "no unrelated revisions")
        self.assertEqual(deploy["recovery"], {"handle": f"rp-{entry}", "deployment": "7" * 40, "artefacts": [LONG_ID],
                                              "configDigest": "d" * 64, "dataPoint": f"dp-{entry}"})
        self.assertEqual(self.steps(deploy_id), {f"capture:{entry}": "done", f"quiesce:{entry}": "done",
                                                 f"unwind:{entry}": "pending"})
        self.assertTrue(self.revalidate(deploy_id))
        before = self.snapshot()
        self.assertIs(self.advance(deploy_id), Outcome.LATER)
        self.assertEqual(self.snapshot(), before)
        self.quiesce.interrupt(entry)  # Owned again, but not the pause the recovery point was taken under.
        self.assertFalse(self.revalidate(deploy_id))

    def test_a_deferred_run_past_its_due_starts_and_keeps_its_due(self):
        target = self.ready()
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        deploy_id, _ = self.submit(target)
        self.time = 1000 + 3600
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["due"], 1000 + 3600)

    def test_empty_malformed_or_foreign_targets_are_refused_before_any_effect(self):
        broken = selected()
        broken["components"]["subspace"]["commit"] = "not-a-commit"
        only_shared = {"components": {"irc": {"repository": "example-oss/irc", "commit": "a" * 40}}}
        for inputs in ({}, broken, only_shared, {**selected(), "settings": ["not", "an", "object"]}):
            with self.subTest(inputs=inputs):
                self.setUp()
                deploy_id, _ = self.submit(self.ready(inputs))
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual(self.get(deploy_id)["failure"], "config")
                self.untouched()
        self.setUp()
        deploy_id, _ = self.submit()
        self.config = {"fleet": "fleet-b", "shared": {}}  # Settings that no longer give this deploy's key.
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.untouched()

    def test_a_target_that_stops_matching_while_quiescing_unwinds_its_pause(self):
        deploy_id, _ = self.submit()
        self.quiesce.drains = True
        self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
        self.config = {"fleet": "fleet-b", "shared": {}}
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))

    def test_an_interrupted_step_resumes_within_its_entry_across_a_reopen(self):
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
        self.quiesce.take(self.entry(deploy_id))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)

    def test_a_continuity_break_never_accepts_a_stale_capture(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: self.quiesce.interrupt(self.entry(deploy_id))  # Lost, then owned again.
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        entry = self.entry(deploy_id)
        self.assertNotEqual(self.steps(deploy_id)[f"capture:{entry}"], "done")
        self.assertEqual((self.get(deploy_id)["recovery"], self.quiesce.paused), (None, False))
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.quiesce.interrupt(self.entry(deploy_id))  # Owned again after the interruption: a new generation.
        self.capture.crash = None
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual(len(self.capture.applied), 1, "the point from the earlier pause is not adopted")

    def test_a_hold_releases_only_the_owned_pause_and_a_same_second_release_enters_afresh(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, until=9000, reason="fixture", clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        first = self.entry(deploy_id)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.pauses, self.quiesce.other), ("held", {}, True))
        self.quiesce.during = None
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))  # The same second.
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertNotEqual(self.entry(deploy_id), first)
        self.assertEqual([entry for entry, _ in self.capture.applied], [self.entry(deploy_id)])

    def test_a_supersede_or_hold_while_capturing_never_applies(self):
        deploy_id, _ = self.submit()
        plan = self.ready(selected("9" * 40))

        def newer():
            with self.assertRaises(deploys.DeployWaiting):
                self.submit(plan)
        self.capture.during = newer
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.assertEqual((self.get(deploy_id)["state"], self.get(deploy_id)["recovery"]), ("superseded", None))
        self.capture.during = None
        second, key = self.submit(plan)
        self.capture.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.assertIs(self.advance(second), Outcome.HONOURED)
        self.assertEqual((self.get(second)["state"], self.quiesce.paused), ("held", False))

    def test_a_hold_withdrawn_during_its_undo_enters_afresh_instead_of_failing(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        undo = self.quiesce.undo

        def withdrawing(entry):
            undo(entry)
            self.quiesce.during = None
            deploys.release(self.db, key, clock=self.clock)
        self.quiesce.undo = withdrawing
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual((len(set(self.quiesce.applied)), len(self.capture.applied)), (2, 1))

    def test_a_retry_after_failure_takes_a_fresh_recovery_point(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: self.quiesce.pauses.clear()
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        failed_entry = self.entry(deploy_id)
        self.capture.during = None
        self.submit(self.plans.get(self.get(deploy_id)["plan"]), retry=True)
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertNotEqual(self.entry(deploy_id), failed_entry)
        self.assertEqual(len(self.capture.applied), 2, "the earlier point is never reused")

    def test_an_unprovable_pause_at_a_pending_step_blocks_until_its_release_is_observed(self):
        for reply in (1, "owned", None, Owned(7)):
            with self.subTest(reply=reply):
                self.setUp()
                deploy_id, _ = self.submit()
                self.quiesce.present, self.quiesce.reply = True, reply
                self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
                entry = self.entry(deploy_id)
                self.assertEqual((self.quiesce.applied, self.quiesce.undone), ([], [entry]))
                self.assertFalse(self.quiesce.paused, "the owned pause was actually released")
                self.assertEqual(self.steps(deploy_id)[f"unwind:{entry}"], "running")
                self.quiesce.reply = NOREPLY
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual((self.quiesce.undo_calls, self.capture.applied), (1, []), "undone once")

    def test_a_stuck_release_blocks_and_moves_nothing(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.quiesce.stuck = True
        self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.paused), ("quiescing", True))
        self.quiesce.stuck = False
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)

    def test_an_unwind_interrupted_around_its_undo_is_reconciled_once_after_reopening(self):
        for moment, calls in (("before", 2), ("after", 1)):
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
                self.assertEqual((self.quiesce.undo_calls, len(self.quiesce.undone)), (calls, 1), "no duplicate undo")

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
        self.assertEqual((refused, self.get(deploy_id)["state"], len(self.capture.applied)), ([S.FAILED], "failed", 1))

    def test_a_missing_or_unknown_unwind_instruction_fails_closed(self):
        for evidence in ({"reason": "fixture"}, {"then": "bogus"}, None):
            with self.subTest(evidence=evidence):
                self.setUp()
                deploy_id, key = self.submit()
                self.quiesce.drains = True
                self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
                entry = self.entry(deploy_id)
                deploys.hold(self.db, key, clock=self.clock)  # A request that a deferred fallback would honour.
                deploys.step(self.db, deploy_id, f"unwind:{entry}", clock=self.clock)
                deploys.mark_step(self.db, deploy_id, f"unwind:{entry}", "running", evidence=evidence,
                                  clock=self.clock)
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertFalse(self.quiesce.paused)

    def test_malformed_or_unconfirmed_unwind_steps_release_the_pause_before_failing(self):
        for evidence, state in ((["then", "deferred"], "running"), ("deferred", "running"), ({"then": "deferred"},
                                "failed"), ({"then": "deferred"}, "skipped"), (7, "skipped")):
            with self.subTest(evidence=evidence, state=state):
                self.setUp()
                deploy_id, key = self.submit()
                self.quiesce.drains = True
                self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
                entry = self.entry(deploy_id)
                deploys.hold(self.db, key, clock=self.clock)
                deploys.step(self.db, deploy_id, f"unwind:{entry}", clock=self.clock)
                deploys.mark_step(self.db, deploy_id, f"unwind:{entry}", state, evidence=evidence, clock=self.clock)
                self.quiesce.stuck = True
                self.assertIs(self.advance(deploy_id), Outcome.BLOCKED, "nothing settles before the release")
                self.assertEqual(self.get(deploy_id)["state"], "quiescing")
                self.quiesce.stuck = False
                expected = Outcome.HONOURED if isinstance(evidence, dict) else Outcome.FAILED
                self.assertIs(self.advance(deploy_id), expected)
                self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))

    def test_revalidate_fences_after_observing_and_matches_the_committed_handover(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertTrue(self.revalidate(deploy_id))
        before = self.snapshot()
        original = self.capture.observe

        def interrupting(entry):
            seen = original(entry)
            self.quiesce.interrupt(entry)  # Replaced while the recovery point is observed.
            return seen
        self.capture.observe = interrupting
        self.assertFalse(self.revalidate(deploy_id))
        self.assertEqual(self.snapshot(), before, "revalidate only reads the journal")
        self.setUp()
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.db.execute("UPDATE deploys SET recovery=json_set(recovery, '$.dataPoint', 'dp-elsewhere-01') WHERE id=?",
                        (deploy_id,))
        self.db.commit()
        self.assertFalse(self.revalidate(deploy_id), "the applying record no longer matches the proof")

    def test_a_capture_must_be_a_verified_typed_proof_of_the_write_set(self):
        for shape in ({"verified": False}, {"revisions": {"subspace": "b" * 40}}, {"data_point": None},
                      {"handle": "/var/lib/example/receipt-fixture"}, {"artefacts": ()},
                      {"artefacts": ("https://example.com/locator",)}, {"config_digest": "short"},
                      {"deployment": None}, {"pause": "gen-9999"}, {"entry": "0" * 16}):
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.shape = shape
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertNotIn("receipt-fixture", self.journal())
                self.assertNotIn("example.com", self.journal())
                self.assertFalse(self.quiesce.paused)
        self.setUp()
        deploy_id, _ = self.submit(self.ready(selected(deployment=False)))
        self.capture.shape = {"deployment": "7" * 40}  # A deployment revision this deploy does not write.
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)

    def test_a_confirmed_absence_differs_from_an_unknown_previous_revision(self):
        deploy_id, _ = self.submit()
        self.capture.shape = {"revisions": {**dict.fromkeys(WRITTEN, "b" * 40), "token-service": Prior.ABSENT},
                              "deployment": Prior.ABSENT}
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["previous"], {**dict.fromkeys(WRITTEN, "b" * 40), "token-service": None})
        self.assertIsNone(self.get(deploy_id)["recovery"]["deployment"])
        for shape in ({"revisions": {**dict.fromkeys(WRITTEN, "b" * 40), "token-service": None}},
                      {"deployment": "absent"}):
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.shape = shape
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.setUp()
        deploy_id, _ = self.submit(self.ready(selected(deployment=False)))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertNotIn("deployment", self.get(deploy_id)["recovery"])

    def test_recovery_fields_are_projected_from_any_mapping_and_unreadable_ones_unwind(self):
        deploy_id, _ = self.submit()
        self.capture.shape = {"revisions": MappingProxyType(dict.fromkeys(WRITTEN, "b" * 40))}
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["previous"], dict.fromkeys(WRITTEN, "b" * 40))

        class Unreadable(dict):
            def __getitem__(self, key):
                raise RuntimeError("fixture")
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.shape = {"revisions": Unreadable(dict.fromkeys(WRITTEN, "b" * 40))}
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertFalse(self.quiesce.paused, "no orphaned pause")

    def test_a_capture_that_changes_before_the_handover_fails_closed(self):
        deploy_id, _ = self.submit()
        original, calls = self.capture.observe, []

        def drifting(entry):
            seen = original(entry)
            calls.append(seen)
            return replace(seen, config_digest="0" * 64) if len(calls) > 2 and isinstance(seen, Recovery) else seen
        self.capture.observe = drifting
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertIsNone(self.get(deploy_id)["recovery"])


if __name__ == "__main__":
    unittest.main()
