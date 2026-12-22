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
import engineer_deploy_apply as apply  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
from engineer_deploy_executor import Absent, Outcome, Owned, Pause, Ports, Prior, Recovery, WriteSet  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from fleet_validate import Invalid  # noqa: E402

S = DeployState
WRITTEN = ("auth-proxy", "subspace", "token-service")
CONFIG = {"fleet": "fleet-a", "shared": {"irc": "fleet-b"}, "stateDir": "/var/lib/example/engineer",
          "fleetConfig": "/etc/example/fleet.json", "components": {name: {} for name in WRITTEN}}
SETTINGS = {"engineer.example": True}
FULL = WriteSet(WRITTEN, True, ("engineer.example",))
LONG_ID = "rs:" + "a1b2c3d4" * 23  # a recovery-store ID of 187 bytes
NOREPLY = object()


def selected(commit="a" * 40, deployment=True, settings=True, extra=()):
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

    def test_apply_handoff_uses_the_captured_local_revisions_and_live_pause(self):
        self.capture.shape = {"revisions": {**dict.fromkeys(WRITTEN, "b" * 40), "subspace": Prior.ABSENT}}
        deploy_id, _ = self.submit()
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploy, entry = self.get(deploy_id), self.entry(deploy_id)
        before = self.snapshot()
        handoff = apply.captured_handoff(self.db, deploy, self.ports, config=self.config, clock=self.clock)
        self.assertEqual(handoff.components, WRITTEN)
        self.assertNotIn("irc", handoff.previous)
        self.assertIs(handoff.previous["subspace"], apply.Prior.ABSENT)
        self.assertEqual(handoff.target, digest(deploy["target"]))
        self.assertEqual((handoff.entry, handoff.generation, handoff.recovery), (entry, "gen-0001", f"rp-{entry}"))
        with self.assertRaises(TypeError):
            handoff.previous["subspace"] = "c" * 40
        self.assertEqual(self.snapshot(), before)
        self.quiesce.interrupt(entry)
        self.assertIs(apply.captured_handoff(self.db, deploy, self.ports, config=self.config, clock=self.clock),
                      executor.Refusal.LOST)

    def through_apply(self):
        from engineer_deploy_apply_test import FakeApply, FakeGuard, Identities

        deploy_id, _ = self.submit(self.ready(selected(deployment=False, settings=False)))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        guard = FakeGuard()
        guard.handoff = lambda deploy, admit: apply.captured_handoff(self.db, deploy, self.ports, admit=admit,
                                                              config=self.config, clock=self.clock)
        effect = FakeApply(guard)
        effect.revisions = self.get(deploy_id)["previous"]
        return deploy_id, apply.Ports(guard, effect, Identities(guard))

    def test_interrupted_apply_distinguishes_confirmed_loss_from_outage(self):
        from engineer_deploy_apply_test import Crash

        for change in ("absent", "retaken", "withdrawn", "unverified", "malformed", "unreadable", "intact"):
            with self.subTest(change):
                self.setUp()
                deploy_id, ports = self.through_apply()
                ports.apply.crash = "after"
                with self.assertRaises(Crash):
                    apply.tick(self.db, deploy_id, ports, clock=self.clock)
                expected = apply.Outcome.RECOVERING
                if change == "absent":
                    self.quiesce.reply = Pause.NONE
                elif change == "retaken":
                    self.quiesce.interrupt(self.entry(deploy_id))
                elif change == "withdrawn":
                    expected = apply.Outcome.MIGRATING  # The effect already has its matching receipt.
                    plan = self.plans.get(self.get(deploy_id)["plan"])
                    self.plans.invalidate_ready(plan.scope, {"moved": True})
                elif change == "unverified":
                    self.quiesce.reply = None
                    self.capture.reply = replace(self.capture.points[self.entry(deploy_id)], verified=False)
                elif change == "malformed":
                    self.capture.reply = replace(self.capture.points[self.entry(deploy_id)], verified=False, artefacts=())
                    expected = apply.Outcome.BLOCKED
                elif change == "unreadable":
                    self.quiesce.reply = None
                    expected = apply.Outcome.BLOCKED
                else:
                    expected = apply.Outcome.MIGRATING
                self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), expected)
                self.assertEqual(len(ports.apply.applied), 1)

    def test_withdrawal_entering_the_guard_prevents_retirement_and_apply(self):
        deploy_id, ports = self.through_apply()
        ports.identities.required = True
        plan = self.plans.get(self.get(deploy_id)["plan"])
        ports.guard.before_write = lambda: self.plans.invalidate_ready(plan.scope, {"moved": True})
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertEqual((ports.identities.calls, ports.apply.applied), ([], []))

    def test_withdrawal_before_or_during_retirement_unwinds_without_replacing_components(self):
        for during in (True, False):
            with self.subTest(during=during):
                self.setUp()
                deploy_id, ports = self.through_apply()
                ports.identities.required = True
                plan = self.plans.get(self.get(deploy_id)["plan"])

                def withdraw():
                    self.plans.invalidate_ready(plan.scope, {"moved": True})

                if during:
                    ports.identities.after = withdraw
                else:
                    withdraw()
                self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
                self.assertEqual(len(ports.identities.calls), int(during))
                self.assertFalse(ports.apply.applied)

    def test_retention_rechecks_the_contents_under_a_reused_handle(self):
        deploy_id, ports = self.through_apply()
        ports.identities.required = True
        point = self.capture.points[self.entry(deploy_id)]

        def pin(handoff):
            self.capture.reply = replace(point, config_digest="9" * 64)
            return True

        ports.guard.retain = pin
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertFalse(ports.identities.calls or ports.apply.applied)

    def test_capture_lost_entering_guard_during_receipt_reconciliation(self):
        from engineer_deploy_apply_test import Crash

        deploy_id, ports = self.through_apply()
        ports.apply.crash = "after"
        with self.assertRaises(Crash):
            apply.tick(self.db, deploy_id, ports, clock=self.clock)
        ports.guard.before_write = lambda: setattr(self.capture, "reply", Absent.NONE)
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertEqual(self.get(deploy_id)["failure"], "apply")
        self.assertEqual(len(ports.apply.applied), 1)

    def test_withdrawal_during_identity_observation_prevents_disable(self):
        deploy_id, ports = self.through_apply()
        ports.identities.required = True
        plan = self.plans.get(self.get(deploy_id)["plan"])

        def withdrawing(_handoff):
            self.plans.invalidate_ready(plan.scope, {"moved": True})
            return ports.identities.state

        ports.identities.observe = withdrawing
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertEqual(self.get(deploy_id)["failure"], "outside")
        self.assertFalse(ports.identities.calls or ports.apply.applied)

    def test_an_outage_cannot_mask_a_withdrawn_plan_before_any_effect(self):
        deploy_id, ports = self.through_apply()
        plan = self.plans.get(self.get(deploy_id)["plan"])
        self.plans.invalidate_ready(plan.scope, {"moved": True})
        self.capture.reply = object()
        ports.apply.reply = None
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertEqual(self.get(deploy_id)["failure"], "outside")
        self.assertFalse(ports.identities.calls or ports.apply.applied)

    def test_identity_change_during_final_admission_prevents_replacement(self):
        deploy_id, ports = self.through_apply()
        ports.identities.required = True
        original = self.capture.observe

        def changed(entry):
            if ports.identities.calls:
                ports.identities.state = replace(ports.identities.state, enabled=True)
            return original(entry)

        self.capture.observe = changed
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertEqual(len(ports.identities.calls), 1)
        self.assertFalse(ports.apply.applied)

    def test_outage_after_retirement_leaves_no_apply_intent_and_retries_once(self):
        deploy_id, ports = self.through_apply()
        ports.identities.required = True
        ports.identities.after = lambda: setattr(self.capture, "reply", object())
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.BLOCKED)
        self.assertNotIn(f"apply:{self.entry(deploy_id)}", self.steps(deploy_id))
        self.assertFalse(ports.apply.applied)
        self.capture.reply = None
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.MIGRATING)
        self.assertEqual((len(ports.identities.calls), len(ports.apply.applied)), (1, 1))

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
                                                            "settings": ["engineer.example"]})
        self.assertEqual(self.capture.applied, [(entry, "gen-0001", FULL)], "irc is verify-only")
        self.assertEqual(deploy["previous"], dict.fromkeys(WRITTEN, "b" * 40))
        self.assertEqual(deploy["recovery"], {"handle": f"rp-{entry}", "deployment": "7" * 40, "artefacts": [LONG_ID],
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
                  {"footprint": WriteSet(WRITTEN, True, ())}, {"footprint": (WRITTEN, True, ("engineer.example",))}]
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
        for artefacts, expected in ((16, Outcome.FAILED), (15, Outcome.APPLYING)):
            with self.subTest(artefacts=artefacts):
                self.setUp()
                self.config = {**CONFIG, "components": {name: {} for name in (*WRITTEN, *extra)}}
                deploy_id, _ = self.submit(self.ready(selected(extra=extra)), config=self.config)
                self.capture.shape = {**shape, "artefacts": shape["artefacts"][:artefacts]}
                writes = WriteSet(tuple(sorted((*WRITTEN, *extra))), True, ("engineer.example",))
                record = {"handle": shape["handle"], "revisions": dict.fromkeys(writes.components, "b" * 40),
                          "deployment": "7" * 40, "artefacts": list(shape["artefacts"][:artefacts]),
                          "configDigest": "d" * 64, "dataPoint": shape["data_point"]}
                over = len(json.dumps(record).encode()) > deploys.EVIDENCE_LIMIT
                self.assertEqual(over, expected is Outcome.FAILED, "the combined proof, and only it, is too big")
                self.assertIs(self.advance(deploy_id), expected)
                if over:
                    entry = self.entry(deploy_id)
                    reason = self.db.execute("SELECT evidence FROM deploy_steps WHERE step=?",
                                             (f"unwind:{entry}",)).fetchone()[0]
                    self.assertEqual(json.loads(reason)["reason"], "capture-unproved")
                    self.assertFalse(self.quiesce.paused)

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


if __name__ == "__main__":
    unittest.main()
