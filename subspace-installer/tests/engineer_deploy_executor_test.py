#!/usr/bin/env python3
"""Exercise the deploy executor's pre-apply driver (engineer_deploy_executor.py, SUB-DOC-10 revision 6 §2 and §5)
against the real deploy record on a synthetic SQLite journal, with fake local ports and no other side effects."""

from dataclasses import replace
import json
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
from fleet_validate import Invalid  # noqa: E402

S = DeployState
WRITTEN = ("auth-proxy", "subspace", "token-service")
CONFIG = {"deploymentRepositoryUrl": "https://github.com/example-oss/deployment", "fleet": "fleet-a", "shared": {"irc": "fleet-b"}, "stateDir": "/var/lib/example/engineer",
          "fleetConfig": "/etc/example/fleet.json", "components": {name: {} for name in WRITTEN}}
SETTINGS = {"engineer.example": True}
FULL = WriteSet(WRITTEN, True, ())  # a supported target writes no settings (Driver.start refuses those)
LONG_ID = "rs:" + "a1b2c3d4" * 23  # a recovery-store ID of 187 bytes
NOREPLY = object()


def selected(commit="a" * 40, deployment=True, settings=False, extra=()):
    inputs = {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": commit}
                             for name in (*WRITTEN, "irc", *extra)}}
    if deployment:
        inputs["deployment"] = {"repository": "https://github.com/example-oss/deployment", "commit": "f" * 40}
    if settings:
        inputs["settings"] = dict(SETTINGS)
    return inputs


class Crash(BaseException):
    """The executor's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeQuiesce:
    """Pauses by entry, each a generation that is never repeated, unless reuse says so."""

    def __init__(self):
        self.pauses, self.applied, self.undone, self.undo_calls = {}, [], [], 0
        self.during = self.crash = self.undo_crash = self.reuse = None
        self.present = self.stuck = self.drains = False
        self.reply, self.generations, self.replies = NOREPLY, 0, []  # replies: the next observations, then real

    def take(self, entry):
        self.generations += 1
        self.pauses[entry] = Owned(self.reuse or f"gen-{self.generations:04d}")

    interrupt = take  # Lost and taken again: owned once more, but another generation.

    def observe(self, entry):
        if self.replies:
            return self.replies.pop(0)
        if self.present and entry not in self.pauses and entry not in self.undone:
            self.take(entry)  # An effect already in place at a pending step.
        return self.reply if self.reply is not NOREPLY else self.pauses.get(entry, Pause.NONE)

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
        self.before = self.during = self.crash = None
        self.reply, self.shape = None, {}

    def observe(self, entry):
        return self.reply if self.reply is not None else self.points.get(entry, Absent.NONE)

    def apply(self, entry, generation, write_set):
        if self.before:
            self.before()
        if self.crash == "before":
            raise Crash
        self.applied.append((entry, generation, write_set))
        if self.quiesce.pauses.get(entry) != Owned(generation):
            return  # Checked atomically with taking the point: the expected pause is gone, so nothing is taken.
        self.points[entry] = replace(Recovery(
            entry=entry, pause=generation, footprint=write_set, handle=f"rp-{entry}",
            revisions=dict.fromkeys(write_set.components, "b" * 40),
            deployment="7" * 40 if write_set.deployment else None, artefacts=(LONG_ID,), config_digest="d" * 64,
            origin=CONFIG["deploymentRepositoryUrl"] if write_set.deployment else None,
            data_point=f"dp-{entry}", verified=True), **self.shape)
        if self.during:
            self.during()
        if self.crash == "after":
            raise Crash


class DeployFixture(unittest.TestCase):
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

    def submit(self, plan=None, config=CONFIG, **options):
        plan = plan or self.ready()
        return deploys.submit(self.db, plan.id, digest(plan.selected), config=config, clock=self.clock,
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

    def draining(self):
        """A deploy quiescing under its own owned, still draining pause, with a hold requested."""
        deploy_id, key = self.submit()
        self.quiesce.drains = True
        self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
        self.quiesce.drains = False
        return deploy_id, key, self.entry(deploy_id)


class Driver(DeployFixture):
    def test_ended_held_backing_off_later_and_unreadable_runs_take_no_side_effects(self):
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
        self.config, before = None, self.snapshot()
        with patch.object(executor, "read_inventory_config", side_effect=Invalid("fixture")):
            self.assertIs(self.advance(held), Outcome.BLOCKED, "unreadable settings refuse fresh work")
        self.assertEqual(self.snapshot(), before)
        self.config = CONFIG
        deploys.transition(self.db, held, S.FAILED, clock=self.clock, failure="config")
        target = self.ready(selected("c" * 40))
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        backing_off, _ = self.submit(target)
        before = self.snapshot()
        self.assertIs(self.advance(backing_off), Outcome.WAITING)
        self.assertEqual(self.snapshot(), before)
        self.untouched()

    def test_revalidate_rechecks_both_steps_and_the_capture_receipt_after_observation(self):
        for step, column, value in (("capture", "receipt", "rp-elsewhere-0001"),
                                    ("capture", "evidence", "{}"), ("quiesce", "evidence", "{}")):
            with self.subTest(step=step, column=column):
                self.setUp()
                deploy_id, _ = self.submit()
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
                original = self.quiesce.observe

                def changing(entry):
                    self.db.execute(f"UPDATE deploy_steps SET {column}=? WHERE deploy=? AND step=?",
                                    (value, deploy_id, f"{step}:{entry}"))
                    self.db.commit()
                    return original(entry)

                self.quiesce.observe = changing
                self.assertFalse(self.revalidate(deploy_id))

    def test_an_accepted_run_freezes_its_write_set_and_hands_over_fenced(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploy, entry = self.get(deploy_id), self.entry(deploy_id)
        self.assertEqual(deploy["phase_inputs"]["writes"], {"components": list(WRITTEN), "deployment": True,
                                                            "settings": []})
        self.assertEqual(self.capture.applied, [(entry, "gen-0001", FULL)], "irc is verify-only")
        self.assertEqual(deploy["previous"], dict.fromkeys(WRITTEN, "b" * 40))
        self.assertEqual(deploy["recovery"], {"handle": f"rp-{entry}", "deployment": "7" * 40, "deploymentOrigin": digest(CONFIG["deploymentRepositoryUrl"]), "artefacts": [LONG_ID],
                                              "configDigest": "d" * 64, "dataPoint": f"dp-{entry}"})
        self.assertTrue(self.revalidate(deploy_id))
        before = self.snapshot()
        self.assertIs(self.advance(deploy_id), Outcome.LATER)
        self.assertEqual(self.snapshot(), before)
        self.quiesce.interrupt(entry)
        self.assertFalse(self.revalidate(deploy_id))

    def test_a_deferred_run_past_its_due_starts_and_keeps_its_due(self):
        target = self.ready()
        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
        deploy_id, _ = self.submit(target)
        self.time = 1000 + 3600
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertEqual(self.get(deploy_id)["due"], 1000 + 3600)

    def test_unadmitted_selections_and_scopes_are_refused_before_any_effect(self):
        broken = selected()
        broken["components"]["subspace"]["commit"] = "not-a-commit"
        unknown_repository = selected()
        unknown_repository["components"]["subspace"]["repository"] = "example-oss/subspace"
        for invalid in ({}, {"components": {}}):
            for scope in (None, ["irc"]):
                with self.subTest(invalid=invalid, scope=scope):
                    self.setUp()
                    with self.assertRaises(deploys.DeployRefused):
                        self.submit(self.ready(invalid), components=scope)
                    self.assertIsNone(deploys.active(self.db))
                    self.untouched()
        cases = {"commit": broken, "repository": unknown_repository,
                 "only shared": {"components": {"irc": selected()["components"]["irc"]}},
                 "settings shape": {**selected(), "settings": ["not", "an", "object"]},
                 "generated root": {**selected(), "settings": {"members.extra": "x"}},
                 "redacted": {**selected(), "settings": {"engineer.token": "[redacted]"}},
                 "unclassified": selected(extra=("mystery",))}
        for name, inputs in cases.items():
            with self.subTest(name):
                self.setUp()
                active, _ = self.submit()
                with self.assertRaises(deploys.DeployRefused):
                    self.submit(self.ready(inputs))
                self.assertEqual(deploys.active(self.db)["id"], active)
                self.untouched()
        for name in ("withdrawn plan", "settings drift", "shared scope"):
            with self.subTest(name):
                self.setUp()
                if name == "shared scope":
                    owner = {**CONFIG, "shared": {"irc": "fleet-a"}}
                    self.config = owner
                    deploy_id, _ = self.submit(config=owner, components=["irc"])
                else:
                    plan = self.ready()
                    deploy_id, _ = self.submit(plan)
                    if name == "withdrawn plan":
                        self.plans.invalidate_ready(plan.scope, {"moved": True})
                    else:
                        self.config = {**CONFIG, "fleet": "fleet-b"}
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.untouched()

    def test_drift_of_the_plan_or_the_owners_while_quiescing_unwinds_without_going_forward(self):
        for drift in ("owner", "plan"):
            with self.subTest(drift):
                self.setUp()
                deploy_id, _, _ = self.draining()
                if drift == "owner":
                    self.config = {**CONFIG, "shared": {"irc": "fleet-b", "token-service": "fleet-b"}}
                else:
                    plan = self.plans.get(self.get(deploy_id)["plan"])
                    self.plans.invalidate_ready(plan.scope, {"moved": True})
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))

    def test_unreadable_settings_after_a_reopen_unwind_the_owned_pause(self):
        deploy_id, _ = self.submit()
        self.capture.crash = "before"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.reopen()
        self.config = None
        with patch.object(executor, "read_inventory_config", side_effect=Invalid("fixture")):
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
        deploy_id, _, entry = self.draining()
        self.quiesce.take(entry)
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)

    def test_a_continuity_break_never_accepts_a_stale_capture(self):
        deploy_id, _ = self.submit()
        self.capture.during = lambda: self.quiesce.interrupt(self.entry(deploy_id))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertNotEqual(self.steps(deploy_id)[f"capture:{self.entry(deploy_id)}"], "done")
        self.assertEqual((self.get(deploy_id)["recovery"], self.quiesce.paused), (None, False))
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.crash = "after"
        with self.assertRaises(Crash):
            self.advance(deploy_id)
        self.quiesce.interrupt(self.entry(deploy_id))
        self.capture.crash = None
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual(len(self.capture.applied), 1, "the point from the earlier pause is not adopted")

    def test_the_capture_port_refuses_atomically_once_the_expected_generation_is_lost(self):
        deploy_id, _ = self.submit()
        self.capture.before = lambda: self.quiesce.interrupt(self.entry(deploy_id))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.capture.points, self.capture.applied[0][1]), ({}, "gen-0001"))
        self.assertFalse(self.quiesce.paused)

    def test_a_repeated_pause_generation_is_refused(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        self.quiesce.during, self.quiesce.reuse = None, "gen-0001"  # The port hands out a generation again.
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.capture.applied, self.quiesce.paused), ([], False))

    def test_a_hold_releases_only_the_owned_pause_and_a_same_second_release_enters_afresh(self):
        deploy_id, key = self.submit()
        self.quiesce.during = lambda: deploys.hold(self.db, key, until=9000, reason="fixture", clock=self.clock)
        self.assertIs(self.advance(deploy_id), Outcome.HONOURED)
        first = self.entry(deploy_id)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.pauses), ("held", {}))
        self.quiesce.during = None
        self.assertTrue(deploys.release(self.db, key, clock=self.clock))  # The same second.
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        self.assertNotEqual(self.entry(deploy_id), first)
        self.assertEqual([entry for entry, _, _ in self.capture.applied], [self.entry(deploy_id)])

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
                self.capture.reply = 1
                self.quiesce.undo_crash = moment
                with self.assertRaises(Crash):
                    self.advance(deploy_id)
                self.assertEqual(self.steps(deploy_id)[f"unwind:{self.entry(deploy_id)}"], "running")
                self.quiesce.undo_crash, self.capture.reply = None, None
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
                self.capture.shape, self.capture.points = {}, {}
                raise deploys.DeployRefused("fixture")
            return transition(db, deploy, state, *args, **kwargs)
        with patch.object(executor.deploys, "transition", refuse_once):
            self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((refused, self.get(deploy_id)["state"], len(self.capture.applied)), ([S.FAILED], "failed", 1))

    def test_a_malformed_unwind_record_releases_the_pause_and_fails_without_honouring(self):
        request = {"reason": "request", "then": "deferred"}
        cases = [("running", json.dumps({"reason": "fixture-only", "then": "deferred"})),
                 ("running", json.dumps({"reason": "capture-unknown", "then": "deferred"})),
                 ("running", json.dumps({"reason": None, "then": "failed"})),
                 ("running", json.dumps({"reason": ["request"], "then": "deferred"})),
                 ("running", json.dumps({"reason": {"request": 1}, "then": "deferred"})),
                 ("running", json.dumps({"reason": "request", "then": ["deferred"]})),
                 ("done", json.dumps({"reason": {"request": 1}, "then": {"deferred": 1}})),
                 ("running", json.dumps({**request, "extra": 1})), ("running", json.dumps(["deferred"])),
                 ("running", "not json"), ("running", None), ("failed", json.dumps(request)),
                 ("skipped", json.dumps(request)), ("pending", json.dumps(request)), ("pending", "null"),
                 ("unheard-of", json.dumps(request))]
        for state, evidence in cases:
            with self.subTest(state=state, evidence=evidence):
                self.setUp()
                deploy_id, key, entry = self.draining()
                self.quiesce.take(entry)
                deploys.hold(self.db, key, clock=self.clock)  # A request a lenient decoder would honour.
                self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, ?, ?)",
                                (deploy_id, f"unwind:{entry}", state, evidence))
                self.db.commit()
                self.quiesce.stuck = True
                self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
                self.assertEqual((self.get(deploy_id)["state"], self.quiesce.paused), ("quiescing", True))
                self.quiesce.stuck = False
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))
                self.assertEqual((self.get(deploy_id)["failure"], self.quiesce.undone[-1]), ("outside", entry))

    def test_a_stale_done_unwind_with_its_pause_back_is_released_and_fails(self):
        for crash in (False, True):
            with self.subTest(crash=crash):
                self.setUp()
                deploy_id, key, entry = self.draining()
                self.quiesce.take(entry)
                deploys.hold(self.db, key, clock=self.clock)
                done = json.dumps({"reason": "request", "then": "deferred"})
                self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'done', ?)",
                                (deploy_id, f"unwind:{entry}", done))
                self.db.commit()
                undo, marked = self.quiesce.undo, []

                def releasing(released_entry):
                    marked.append(self.steps(deploy_id).get(f"cleanup:{entry}"))
                    undo(released_entry)
                    if crash:
                        self.quiesce.undo = undo
                        raise Crash  # After the release, before the deploy settles.
                self.quiesce.undo = releasing
                if crash:
                    with self.assertRaises(Crash):
                        self.advance(deploy_id)
                    self.reopen()
                self.assertIs(self.advance(deploy_id), Outcome.FAILED, "never the old defer")
                self.assertEqual((marked, self.quiesce.paused, self.capture.applied), (["running"], False, []))
                self.assertEqual(self.db.execute("SELECT state, evidence FROM deploy_steps WHERE step=?",
                                                 (f"unwind:{entry}",)).fetchone(), ("done", done), "kept as it was")

    def test_a_plan_withdrawn_during_capture_never_reaches_applying(self):
        for moment in ("effect", "final capture read", "final pause read"):
            with self.subTest(moment):
                self.setUp()
                deploy_id, _ = self.submit()

                def withdraw():
                    plan = self.plans.get(self.get(deploy_id)["plan"])
                    self.plans.invalidate_ready(plan.scope, {"moved": True})
                if moment == "effect":
                    self.capture.during = withdraw
                else:
                    port = self.capture if moment == "final capture read" else self.quiesce
                    original = port.observe

                    def late(entry, original=original):
                        if self.steps(deploy_id).get(f"capture:{entry}") == "done":
                            withdraw()  # After the capture is recorded: its last observations.
                        return original(entry)
                    port.observe = late
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                deploy = self.get(deploy_id)
                self.assertNotIn("applying", deploy["phase"], "the applying boundary was never entered")
                self.assertEqual((deploy["recovery"], self.quiesce.paused), (None, False), "actually unpaused")
                unwind = self.db.execute("SELECT evidence FROM deploy_steps WHERE step=?",
                                         (f"unwind:{self.entry(deploy_id)}",)).fetchone()[0]
                self.assertEqual(json.loads(unwind), {"reason": "admission", "then": "failed"})

    def test_revalidate_rejects_journal_changes_made_during_its_observations(self):
        for change in ("state", "recovery"):
            with self.subTest(change):
                self.setUp()
                deploy_id, _ = self.submit()
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
                original = self.quiesce.observe

                def changing(entry, original=original):
                    if change == "state":
                        deploys.transition(self.db, deploy_id, S.RECOVERING, clock=self.clock)
                    else:
                        self.db.execute("UPDATE deploys SET recovery=json_set(recovery, '$.handle', "
                                        "'rp-elsewhere-0001') WHERE id=?", (deploy_id,))
                        self.db.commit()
                    self.quiesce.observe = original
                    return original(entry)
                self.quiesce.observe = changing
                self.assertFalse(self.revalidate(deploy_id))

    def test_a_pause_back_between_the_looks_at_a_done_unwind_is_cleaned_up_and_fails(self):
        for crash in (False, True):
            with self.subTest(crash=crash):
                self.setUp()
                deploy_id, key, entry = self.draining()
                self.quiesce.take(entry)
                deploys.hold(self.db, key, clock=self.clock)
                self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'done', ?)",
                                (deploy_id, f"unwind:{entry}", json.dumps({"reason": "request", "then": "deferred"})))
                self.db.commit()
                self.quiesce.replies = [Pause.NONE]  # Released at the first look, back at the second.
                undo, marked = self.quiesce.undo, []

                def releasing(released_entry):
                    marked.append(self.steps(deploy_id).get(f"cleanup:{entry}"))
                    undo(released_entry)
                    if crash:
                        self.quiesce.undo = undo
                        raise Crash
                self.quiesce.undo = releasing
                if crash:
                    with self.assertRaises(Crash):
                        self.advance(deploy_id)
                    self.reopen()
                self.assertIs(self.advance(deploy_id), Outcome.FAILED, "never the old defer")
                self.assertEqual((marked, self.quiesce.paused, self.quiesce.undo_calls), (["running"], False, 1))

    def test_an_unwind_record_nested_too_deeply_to_decode_is_released_and_fails(self):
        deploy_id, key, entry = self.draining()
        self.quiesce.take(entry)
        deploys.hold(self.db, key, clock=self.clock)
        self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'running', ?)",
                        (deploy_id, f"unwind:{entry}", "[" * 100000 + "]" * 100000))
        self.db.commit()
        self.quiesce.stuck = True
        self.assertIs(self.advance(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.get(deploy_id)["state"], self.quiesce.paused), ("quiescing", True))
        self.quiesce.stuck = False
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))
        self.assertNotIn("Recursion", self.journal())

    def test_a_forward_step_skipped_by_another_hand_unwinds_its_pause(self):
        deploy_id, _, entry = self.draining()
        self.quiesce.take(entry)
        self.db.execute("UPDATE deploy_steps SET state='skipped' WHERE deploy=? AND step=?",
                        (deploy_id, f"quiesce:{entry}"))
        self.db.commit()
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertEqual((self.quiesce.paused, self.capture.applied), (False, []))

    def test_a_capture_must_be_a_typed_proof_of_the_frozen_footprint(self):
        class Text(str):
            pass
        shapes = [{"verified": False}, {"revisions": {"subspace": "b" * 40}}, {"data_point": None},
                  {"handle": "/var/lib/example/receipt-fixture"}, {"handle": Text("rp-fixture-0001")},
                  {"artefacts": ()}, {"artefacts": {LONG_ID}}, {"artefacts": ("https://example.com/locator",)},
                  {"config_digest": "short"}, {"deployment": None}, {"pause": "gen-9999"}, {"entry": "0" * 16},
                  {"footprint": WriteSet(WRITTEN, True, ("engineer.example",))}, {"footprint": (WRITTEN, True, ())}]
        for shape in shapes:
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.shape = shape
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertNotIn("receipt-fixture", self.journal())
                self.assertNotIn("example.com", self.journal())
                self.assertFalse(self.quiesce.paused)

    def test_an_aggregate_proof_over_the_byte_limit_is_refused_though_each_id_is_valid(self):
        extra = ("hub", "relay")
        shape = {"handle": "rp-" + "h" * 197, "data_point": "dp-" + "p" * 197,
                 "artefacts": tuple(f"rs:{index:02d}" + "x" * 195 for index in range(16))}
        self.assertTrue(all(executor.plain(value, executor.STORE_ID) and len(value) <= 200
                            for value in (shape["handle"], shape["data_point"], *shape["artefacts"])))
        # 16: the capture record itself is too big; 15: it fits, but its restore intent's record would not leave
        # RESTORE_MARGIN (capture-oversized); 13: both fit.
        for artefacts, expected, reason in ((16, Outcome.FAILED, "capture-unproved"),
                                            (15, Outcome.FAILED, "capture-oversized"), (13, Outcome.APPLYING, None)):
            with self.subTest(artefacts=artefacts):
                self.setUp()
                self.config = {**CONFIG, "components": {name: {} for name in (*WRITTEN, *extra)}}
                deploy_id, _ = self.submit(self.ready(selected(extra=extra)), config=self.config)
                self.capture.shape = {**shape, "artefacts": shape["artefacts"][:artefacts]}
                writes = WriteSet(tuple(sorted((*WRITTEN, *extra))), True, ())
                record = {"handle": shape["handle"], "revisions": dict.fromkeys(writes.components, "b" * 40),
                          "deployment": "7" * 40, "deploymentOrigin": digest(CONFIG["deploymentRepositoryUrl"]), "artefacts": list(shape["artefacts"][:artefacts]),
                          "configDigest": "d" * 64, "dataPoint": shape["data_point"]}
                over = len(json.dumps(record).encode()) > deploys.EVIDENCE_LIMIT
                self.assertEqual(over, artefacts == 16, "the combined proof, and only it, is too big")
                self.assertIs(self.advance(deploy_id), expected)
                if reason:
                    entry = self.entry(deploy_id)
                    unwound = self.db.execute("SELECT evidence FROM deploy_steps WHERE step=?",
                                              (f"unwind:{entry}",)).fetchone()[0]
                    self.assertEqual(json.loads(unwound)["reason"], reason)
                    self.assertFalse(self.quiesce.paused)

    def test_capture_requires_the_installed_origin_even_for_the_same_commit(self):
        for origin in (None, "https://github.com/example-oss/other"):
            with self.subTest(origin):
                self.setUp()
                deploy_id, _ = self.submit()
                self.capture.shape = {"origin": origin}
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.assertFalse(self.quiesce.paused)

    def test_a_confirmed_absence_differs_from_an_unknown_previous_revision(self):
        deploy_id, _ = self.submit()
        self.capture.shape = {"revisions": {**dict.fromkeys(WRITTEN, "b" * 40), "token-service": Prior.ABSENT},
                              "deployment": Prior.ABSENT, "origin": None}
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

        class Unreadable(dict):
            def __getitem__(self, key):
                raise RuntimeError("fixture")
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.shape = {"revisions": Unreadable(dict.fromkeys(WRITTEN, "b" * 40))}
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertFalse(self.quiesce.paused, "no orphaned pause")

    def test_a_contradictory_capture_receipt_never_reaches_apply(self):
        deploy_id, _ = self.submit()
        original = self.capture.observe

        def changing(entry):
            self.db.execute("UPDATE deploy_steps SET receipt=? WHERE deploy=? AND step=? AND state='done'",
                            ("rp-elsewhere-0001", deploy_id, f"capture:{entry}"))
            self.db.commit()
            return original(entry)

        self.capture.observe = changing
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.assertFalse(self.quiesce.paused)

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

    def test_revalidate_fences_after_observing_and_matches_the_committed_admitted_handover(self):
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        before, original = self.snapshot(), self.capture.observe

        def interrupting(entry):
            seen = original(entry)
            self.quiesce.interrupt(entry)
            return seen
        self.capture.observe = interrupting
        self.assertFalse(self.revalidate(deploy_id))
        self.assertEqual(self.snapshot(), before, "revalidate only reads the journal")
        for change in ("recovery", "plan"):
            with self.subTest(change):
                self.setUp()
                deploy_id, _ = self.submit()
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
                if change == "recovery":
                    self.db.execute("UPDATE deploys SET recovery=json_set(recovery, '$.dataPoint', 'dp-elsewhere-01') "
                                    "WHERE id=?", (deploy_id,))
                    self.db.commit()
                else:
                    plan = self.plans.get(self.get(deploy_id)["plan"])
                    self.plans.invalidate_ready(plan.scope, {"moved": True})
                self.assertFalse(self.revalidate(deploy_id))
        for port in ("capture", "quiesce"):
            with self.subTest(withdrawn_during=port):
                self.setUp()
                deploy_id, _ = self.submit()
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
                self.assertTrue(self.revalidate(deploy_id))
                target = getattr(self.ports, port)
                original = target.observe

                def withdrawing(entry, original=original):
                    plan = self.plans.get(self.get(deploy_id)["plan"])
                    self.plans.invalidate_ready(plan.scope, {"moved": True})  # Withdrawn during the observation.
                    return original(entry)
                target.observe = withdrawing
                self.assertFalse(self.revalidate(deploy_id), "no permission to apply")


def deployment_only():
    """A deployment with no local component to write: its one component, irc, is shared and verify-only here."""
    inputs = selected(deployment=True)
    inputs["components"] = {"irc": inputs["components"]["irc"]}
    return inputs


class Unsupported(DeployFixture):
    """A target this executor cannot apply fails at start, before any pause or capture, and says why."""

    KINDS = (("settings", lambda: selected(settings=True), "settings-unsupported"),
             ("deployment only", deployment_only, "deployment-only-unsupported"))

    def reports(self):
        return [message for message, in self.db.execute("SELECT message FROM reports ORDER BY run")]

    def failed_with(self, deploy_id, reason, failure="config"):
        deploy = self.get(deploy_id)
        self.assertEqual((deploy["state"], deploy["failure"]), ("failed", failure))
        self.assertTrue(self.reports()[-1].endswith(f"to failed ({reason})"), self.reports()[-1])

    def watched(self):
        """Count every call the pause and capture ports get."""
        calls = []
        for port in (self.quiesce, self.capture):
            for name in ("observe", "apply", "undo"):
                if hasattr(port, name):
                    real = getattr(port, name)
                    setattr(port, name, lambda *args, real=real, name=name: (calls.append(name), real(*args))[1])
        return calls

    def test_each_kind_fails_at_start_from_queued_and_from_deferred_once_due_and_touches_no_port(self):
        for kind, inputs, reason in self.KINDS:
            for start in ("queued", "deferred"):
                with self.subTest(kind=kind, start=start):
                    self.setUp()
                    target = self.ready(inputs())
                    if start == "deferred":
                        deploys.release_failure(self.db, digest(target.selected), clock=self.clock)
                    deploy_id, _ = self.submit(target)
                    self.assertEqual(self.get(deploy_id)["state"], start, "submit admits it as today")
                    calls = self.watched()
                    if start == "deferred":
                        self.assertIs(self.advance(deploy_id), Outcome.WAITING, "it still waits for its due")
                        self.time = 1000 + 3600
                    self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                    self.failed_with(deploy_id, reason)
                    self.assertEqual(calls, [], "never paused or captured")
                    self.assertNotIn("quiescing", self.get(deploy_id)["phase"])

    def test_submitting_it_again_returns_the_failed_run_and_a_retry_fails_the_same_way(self):
        for kind, inputs, reason in self.KINDS:
            with self.subTest(kind=kind):
                self.setUp()
                target = self.ready(inputs())
                deploy_id, _ = self.submit(target)
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                again = deploys.submit(self.db, target.id, digest(target.selected), config=CONFIG, clock=self.clock)
                self.assertEqual((again[0], again[2], self.get(deploy_id)["state"]), (deploy_id, True, "failed"))
                retried = deploys.submit(self.db, target.id, digest(target.selected), retry=True, config=CONFIG,
                                         clock=self.clock)
                self.assertEqual((retried[0], self.get(deploy_id)["attempts"]), (deploy_id, 2))
                self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                self.failed_with(deploy_id, reason)
                self.untouched()

    def test_one_admitted_before_this_check_unwinds_releases_its_pause_and_fails_at_quiescing_or_capturing(self):
        for kind, inputs, reason in self.KINDS:
            for state in ("quiescing", "capturing"):
                with self.subTest(kind=kind, state=state):
                    self.setUp()
                    deploy_id, _ = self.submit(self.ready(inputs()))
                    stop = patch.object(executor.Driver, "capture", lambda *_: Outcome.DRAINING)
                    self.quiesce.drains = state == "quiescing"
                    with patch.object(executor, "unsupported", lambda *_: None), stop:  # Synthetic: an older run.
                        self.assertIs(self.advance(deploy_id), Outcome.DRAINING)
                    self.quiesce.drains = False
                    self.assertEqual(self.get(deploy_id)["state"], state)
                    self.assertTrue(self.quiesce.applied, "it was paused")
                    self.assertIs(self.advance(deploy_id), Outcome.FAILED)
                    self.failed_with(deploy_id, reason, failure="outside")
                    self.assertFalse(self.quiesce.paused, "its pause is released")
                    self.assertEqual(self.capture.applied, [], "nothing captured")
                    self.assertNotIn("applying", self.get(deploy_id)["phase"])

    def test_a_deployment_with_a_local_component_and_components_alone_behave_as_before(self):
        for name, inputs in (("deployment and components", selected()),
                             ("components alone", selected(deployment=False))):
            with self.subTest(target=name):
                self.setUp()
                deploy_id, _ = self.submit(self.ready(inputs))
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)

    def test_a_run_no_longer_admitted_and_an_unwinds_failure_give_their_reasons(self):
        deploy_id, _ = self.submit()
        plan = self.plans.get(self.get(deploy_id)["plan"])
        self.plans.invalidate_ready(plan.scope, {"moved": True})
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.failed_with(deploy_id, executor.NOT_ADMITTED)
        self.setUp()
        deploy_id, _ = self.submit()
        self.capture.shape = {"verified": False}
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        self.failed_with(deploy_id, "capture-unproved", failure="outside")

    def test_every_reason_fits_a_report_and_no_setting_reaches_a_report_or_step(self):
        for reason in (*executor.REASONS, executor.NOT_ADMITTED):
            with self.subTest(reason=reason):
                self.assertRegex(reason, deploys.REASON_CODE)
                change = f"Engineer #9999999999: deploy fleet queued to failed ({reason})"
                self.assertLessEqual(len(change.encode()), deploys.REPORT_LIMIT)
        deploy_id, _ = self.submit(self.ready({**selected(settings=True), "settings": {"engineer.secret-name":
                                                                                       "secret-value"}}))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        stored = repr((self.reports(), self.db.execute("SELECT * FROM deploy_steps").fetchall()))
        for leaked in ("engineer.secret-name", "secret-value", "engineer.example"):
            self.assertNotIn(leaked, stored)
        with self.assertRaisesRegex(ValueError, "short fixed code"):  # Free text is never a reason.
            deploys.transition(self.db, deploy_id, "queued", clock=self.clock, reason="settings engineer.x changed")


if __name__ == "__main__":
    unittest.main()
