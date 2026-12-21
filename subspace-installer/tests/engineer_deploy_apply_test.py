#!/usr/bin/env python3
"""Exercise the deploy executor's apply step (engineer_deploy_apply.py, SUB-DOC-10 revision 6 §2) against the real
deploy record on a synthetic SQLite journal, with fake guard and apply ports and no other side effects."""

from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_apply as apply  # noqa: E402
from engineer_deploy_apply import Handoff, Installed, Outcome, Ports, Prior  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

CONFIG = {"fleet": "fleet-a", "shared": {}}
COMPONENTS = ("auth-proxy", "subspace")
PREVIOUS = {"auth-proxy": Prior.ABSENT, "subspace": "b" * 40}
ENTRY = "0123456789abcdef"
NOREPLY = object()


class Crash(BaseException):
    """The driver's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeGuard:
    def __init__(self):
        self.leased, self.generation, self.handoffs = True, "gen-0001", []
        self.shape = {}

    def lease(self):
        return self.leased

    def handoff(self, deploy):
        self.handoffs.append(deploy["id"])
        return replace(Handoff(ENTRY, "gen-0001", deploy["scope"], digest(deploy["target"]), COMPONENTS,
                               dict(PREVIOUS)), **self.shape)

    def fenced(self, handoff):
        return self.generation == handoff.generation


class FakeApply:
    def __init__(self, guard):
        self.guard, self.revisions, self.receipt = guard, dict(PREVIOUS), None
        self.applied, self.observed, self.crash, self.only, self.reply = [], 0, None, None, NOREPLY
        self.after = None

    def observe(self, components):
        self.observed += 1
        if self.reply is not NOREPLY:
            return self.reply
        return Installed({name: self.revisions[name] for name in components}, self.receipt)

    def apply(self, intent):
        if self.crash == "before":
            raise Crash
        if self.guard.generation != intent.generation:
            return  # Checked atomically with the effect: the pause is no longer this generation's.
        self.applied.append(intent)
        for name in self.only or intent.pins:
            self.revisions[name] = intent.pins[name]
        if self.crash == "partial":
            raise Crash
        self.receipt = intent.id
        if self.after:
            self.after()
        if self.crash == "after":
            raise Crash


class Tick(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(lambda: self.db.close())
        self.time = 1000
        self.guard = FakeGuard()
        self.port = FakeApply(self.guard)
        self.ports = Ports(self.guard, self.port)

    def clock(self):
        return self.time

    def applying(self, inputs=None, reach=True):
        """A deploy at applying, as the pre-apply step leaves one: entry, previous and recovery recorded."""
        plans = PlanStore(self.db, self.clock)
        inputs = inputs or {"components": {name: {"repository": f"https://github.com/example-oss/{name}",
                                                  "commit": "a" * 40} for name in (*COMPONENTS, "irc")}}
        plan = plans.create("scope-apply", inputs, {})
        self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=inputs))
        deploy_id = deploys.submit(self.db, plan.id, digest(inputs), config=CONFIG, clock=self.clock)[0]
        if reach:
            deploys.transition(self.db, deploy_id, "quiescing", clock=self.clock, phase_inputs={"entry": ENTRY})
            deploys.transition(self.db, deploy_id, "capturing", clock=self.clock)
            deploys.transition(self.db, deploy_id, "applying", clock=self.clock,
                               previous={"auth-proxy": None, "subspace": "b" * 40},
                               recovery={"handle": "rp-fixture-0001", "dataPoint": "dp-fixture-0001"})
        return deploy_id

    def tick(self, deploy_id):
        return apply.tick(self.db, deploy_id, self.ports, clock=self.clock)

    def reopen(self):
        self.db.close()
        self.db = sqlite3.connect(self.path)

    def get(self, deploy_id):
        return deploys.get(self.db, id=deploy_id, clock=self.clock)

    def snapshot(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_steps", "deploy_controls", "runs", "reports")]

    def step(self, deploy_id):
        return self.db.execute("SELECT state, evidence, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                               (deploy_id, f"apply:{ENTRY}")).fetchone()

    def test_a_fenced_handoff_applies_once_and_moves_to_migrating(self):
        deploy_id = self.applying()
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        intent = self.port.applied[0]
        self.assertEqual(dict(intent.pins), dict.fromkeys(COMPONENTS, "a" * 40))
        deploy = self.get(deploy_id)
        self.assertEqual((deploy["state"], deploy["observed"]), ("migrating", dict.fromkeys(COMPONENTS, "a" * 40)))
        state, evidence, receipt = self.step(deploy_id)
        self.assertEqual((state, receipt), ("done", intent.id))
        self.assertEqual(json.loads(evidence), {"intent": intent.id, "generation": "gen-0001",
                                                "components": list(COMPONENTS), "target": digest(deploy["target"])})
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.NOT_APPLYING)
        self.assertEqual((self.snapshot(), len(self.port.applied)), (before, 1))

    def test_a_deploy_not_at_applying_or_without_the_lease_has_no_effect(self):
        queued = self.applying(reach=False)
        before = self.snapshot()
        self.assertIs(self.tick(queued), Outcome.NOT_APPLYING)
        self.assertEqual((self.snapshot(), self.port.observed, self.guard.handoffs), (before, 0, []))
        self.setUp()
        deploy_id = self.applying()
        self.guard.leased = False
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.DENIED)
        self.assertEqual((self.snapshot(), self.port.observed, self.port.applied, self.guard.handoffs),
                         (before, 0, [], []))

    def test_a_stale_handoff_or_a_lost_fence_has_no_effect(self):
        shapes = [{"entry": "fedcba9876543210"}, {"target": "0" * 64}, {"scope": "shared:irc"},
                  {"previous": {"auth-proxy": "b" * 40, "subspace": "b" * 40}},
                  {"previous": {"auth-proxy": None, "subspace": "b" * 40}},
                  {"components": ("subspace", "auth-proxy")}, {"components": ("auth-proxy", "irc", "subspace")},
                  {"generation": "short"}, {"generation": 7}]
        for shape in shapes:
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id = self.applying()
                self.guard.shape = shape
                before = self.snapshot()
                self.assertIs(self.tick(deploy_id), Outcome.STALE)
                self.assertEqual((self.snapshot(), self.port.observed, self.port.applied), (before, 0, []))
        self.setUp()
        deploy_id = self.applying()
        self.guard.generation = "gen-0002"  # The pause was lost and taken again.
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.STALE)
        self.assertEqual((self.snapshot(), self.port.applied), (before, []))

    def test_a_target_with_deployment_or_settings_is_not_applied_here(self):
        inputs = {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": "a" * 40}
                                 for name in COMPONENTS},
                  "settings": {"engineer.example": True}}
        deploy_id = self.applying(inputs)
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.UNSUPPORTED)
        self.assertEqual((self.snapshot(), self.port.applied), (before, []))

    def test_a_completed_effect_interrupted_before_its_record_is_recognised_after_a_reopen(self):
        deploy_id = self.applying()
        self.port.crash = "after"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.assertEqual(self.step(deploy_id)[0], "running", "the intent was recorded first")
        self.port.crash = None
        self.reopen()
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(len(self.port.applied), 1, "never applied twice")

    def test_a_partial_effect_is_never_repeated_and_goes_to_recovery(self):
        deploy_id = self.applying()
        self.port.crash, self.port.only = "partial", ("subspace",)
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.reopen()
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.get(deploy_id)["failure"], len(self.port.applied)), ("apply", 1))

    def test_an_intent_interrupted_before_its_effect_is_not_applied_again(self):
        deploy_id = self.applying()
        self.port.crash = "before"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.reopen()
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.port.applied, self.port.revisions), ([], dict(PREVIOUS)))

    def test_a_fence_lost_at_or_after_the_effect_goes_to_recovery(self):
        deploy_id = self.applying()
        self.port.apply = self.losing(self.port.apply)  # Lost just before the effect: the port refuses it.
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.port.applied, self.port.revisions), ([], dict(PREVIOUS)))
        self.setUp()
        deploy_id = self.applying()
        self.port.after = lambda: setattr(self.guard, "generation", "gen-0002")  # Lost once it completed.
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(self.get(deploy_id)["failure"], "apply")

    def losing(self, effect):
        def lost(intent):
            self.guard.generation = "gen-0002"
            return effect(intent)
        return lost

    def test_an_effect_without_its_own_receipt_is_not_proved_complete(self):
        for receipt in (None, "f" * 32):
            with self.subTest(receipt=receipt):
                self.setUp()
                deploy_id = self.applying()
                self.port.after = lambda: setattr(self.port, "receipt", receipt)
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertNotEqual(self.get(deploy_id)["state"], "migrating")

    def test_a_state_that_left_its_baseline_before_the_effect_goes_to_recovery(self):
        deploy_id = self.applying()
        self.port.revisions["subspace"] = "c" * 40
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.get(deploy_id)["failure"], self.port.applied, self.step(deploy_id)),
                         ("outside", [], None))

    def test_an_unknown_observation_moves_nothing_further(self):
        for reply in (None, "installed", Installed({"subspace": "b" * 40}, None),
                      Installed(dict(PREVIOUS), "/var/lib/example/receipt"),
                      Installed({"auth-proxy": None, "subspace": "b" * 40}, None)):
            with self.subTest(reply=reply):
                self.setUp()
                deploy_id = self.applying()
                self.port.reply = reply
                before = self.snapshot()
                self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
                self.assertEqual((self.snapshot(), self.port.applied), (before, []))
        self.setUp()
        deploy_id = self.applying()
        observe = self.port.observe
        self.port.observe = lambda components: None if self.port.applied else observe(components)
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED, "blocked ticks repeat nothing")
        self.assertEqual(len(self.port.applied), 1)
        self.port.observe = observe
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)

    def test_a_foreign_or_unreadable_intent_record_is_never_applied(self):
        for evidence in (json.dumps({"intent": "0" * 32}), "not json"):
            with self.subTest(evidence=evidence):
                self.setUp()
                deploy_id = self.applying()
                self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'running', ?)",
                                (deploy_id, f"apply:{ENTRY}", evidence))
                self.db.commit()
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual(self.port.applied, [])


if __name__ == "__main__":
    unittest.main()
