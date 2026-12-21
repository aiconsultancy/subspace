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
RECOVERY_ID = "rp-fixture-0001"
NOREPLY = object()


class Crash(BaseException):
    """The driver's process stops here, as on a reboot: nothing in the driver catches it."""


class FakeGuard:
    def __init__(self):
        self.token, self.generation, self.handoffs, self.given = "lease-0001", "gen-0001", [], []
        self.shape, self.tokens = {}, []  # tokens: the answers of the next lease() calls, then token

    def lease(self):
        return self.tokens.pop(0) if self.tokens else self.token

    def handoff(self, deploy):
        self.handoffs.append(deploy["id"])
        given = replace(Handoff(ENTRY, "gen-0001", deploy["scope"], digest(deploy["target"]), RECOVERY_ID,
                                COMPONENTS, dict(PREVIOUS)), **self.shape)
        self.given.append(given)  # The port keeps its own objects, and may change them later.
        return given

    def fenced(self, handoff):
        return self.generation == handoff.generation


class FakeApply:
    def __init__(self, guard):
        self.guard, self.revisions, self.receipt = guard, dict(PREVIOUS), None
        self.applied, self.observed, self.crash, self.only, self.reply = [], 0, None, None, NOREPLY
        self.before = self.after = None

    def observe(self, components):
        self.observed += 1
        if self.reply is not NOREPLY:
            return self.reply
        return Installed({name: self.revisions[name] for name in components}, self.receipt)

    def apply(self, intent):
        if self.before:
            self.before()
        if self.crash == "before":
            raise Crash
        if (self.guard.token != intent.lease or self.guard.generation != intent.generation
                or self.revisions != dict(intent.baseline)):
            return  # Checked together, atomically with the first effect: something changed, so nothing is applied.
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

    def applying(self, inputs=None, reach=True, previous=None):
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
                               previous=previous or {"auth-proxy": None, "subspace": "b" * 40},
                               recovery={"handle": RECOVERY_ID, "dataPoint": "dp-fixture-0001"})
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
        self.assertEqual(json.loads(evidence), {"intent": intent.id, "scope": "fleet", "generation": "gen-0001",
                                                "recovery": RECOVERY_ID, "components": list(COMPONENTS),
                                                "target": digest(deploy["target"])})
        self.assertEqual((intent.lease, dict(intent.baseline)), ("lease-0001", PREVIOUS))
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
        for token in (None, True, "short"):
            with self.subTest(token=token):
                self.guard.token = token
                before = self.snapshot()
                self.assertIs(self.tick(deploy_id), Outcome.DENIED)
                self.assertEqual((self.snapshot(), self.port.observed, self.port.applied, self.guard.handoffs),
                                 (before, 0, [], []))

    def test_a_stale_handoff_or_a_lost_fence_has_no_effect(self):
        shapes = [{"entry": "fedcba9876543210"}, {"target": "0" * 64}, {"scope": "shared:irc"},
                  {"previous": {"auth-proxy": "b" * 40, "subspace": "b" * 40}},
                  {"previous": {"auth-proxy": None, "subspace": "b" * 40}},
                  {"components": ("subspace", "auth-proxy")}, {"components": ("auth-proxy", "irc", "subspace")},
                  {"generation": "short"}, {"generation": 7}, {"recovery": "rp-elsewhere-0001"},
                  {"recovery": "/var/lib/example/recovery"}, {"recovery": None}]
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
        self.db.execute("UPDATE deploys SET recovery=json_remove(recovery, '$.handle') WHERE id=?", (deploy_id,))
        self.db.commit()
        self.assertIs(self.tick(deploy_id), Outcome.STALE, "a record without its recovery handle")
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

    def test_the_handoff_is_frozen_once_checked(self):
        deploy_id = self.applying()

        def tamper():
            given = self.guard.given[-1]
            given.previous["subspace"] = "c" * 40  # The port changes its own object after handing it over.
        self.port.before = tamper
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(dict(self.port.applied[0].baseline), PREVIOUS)

    def test_a_matching_looking_receipt_without_its_durable_intent_is_not_adopted(self):
        deploy_id = self.applying()
        self.port.crash = "after"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.db.execute("DELETE FROM deploy_steps WHERE deploy=?", (deploy_id,))  # The record is missing.
        self.db.commit()
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.get(deploy_id)["failure"], len(self.port.applied)), ("outside", 1))
        for field, value in (("generation", "gen-0009"), ("recovery", "rp-elsewhere-0001"), ("scope", "shared:x")):
            with self.subTest(field=field):
                self.setUp()
                deploy_id = self.applying()
                self.port.crash = "after"
                with self.assertRaises(Crash):
                    self.tick(deploy_id)
                self.port.crash = None
                evidence = json.loads(self.step(deploy_id)[1])
                self.db.execute("UPDATE deploy_steps SET evidence=? WHERE deploy=?",
                                (json.dumps({**evidence, field: value}), deploy_id))
                self.db.commit()
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertNotEqual(self.get(deploy_id)["state"], "migrating")

    def test_the_effect_refuses_a_lease_or_baseline_lost_after_the_drivers_checks(self):
        for change in ("lease", "baseline", "generation"):
            with self.subTest(change):
                self.setUp()
                deploy_id = self.applying()
                self.port.before = {
                    "lease": lambda: setattr(self.guard, "token", "lease-0002"),
                    "baseline": lambda: self.port.revisions.__setitem__("subspace", "c" * 40),
                    "generation": lambda: setattr(self.guard, "generation", "gen-0002")}[change]
                if change == "lease":  # The former owner writes nothing more; the current owner recovers.
                    self.assertIs(self.tick(deploy_id), Outcome.DENIED)
                    self.assertEqual((self.get(deploy_id)["state"], self.step(deploy_id)[0]), ("applying", "running"))
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual((self.port.applied, self.get(deploy_id)["failure"]), ([], "apply"))
                self.port.before = None
                self.assertIs(self.tick(deploy_id), Outcome.NOT_APPLYING, "a rejected effect is never retried")
                self.assertEqual(self.port.applied, [])

    def test_this_intents_receipt_without_its_record_is_never_applied_even_at_the_baseline(self):
        same = dict.fromkeys(COMPONENTS, "a" * 40)  # The target pins equal the baseline.
        deploy_id = self.applying(previous=same)
        self.guard.shape = {"previous": dict(same)}
        self.port.revisions = dict(same)
        self.port.crash = "before"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        intent = json.loads(self.step(deploy_id)[1])["intent"]
        self.port.crash, self.port.receipt = None, intent
        self.db.execute("DELETE FROM deploy_steps WHERE deploy=?", (deploy_id,))
        self.db.commit()
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.get(deploy_id)["failure"], self.port.applied), ("outside", []))

    def test_only_the_current_lease_holder_settles_and_it_resumes_the_durable_intent(self):
        deploy_id = self.applying()
        self.port.after = lambda: setattr(self.guard, "token", "lease-0002")  # Lost once the effect completed.
        self.assertIs(self.tick(deploy_id), Outcome.DENIED)
        self.assertEqual((self.get(deploy_id)["state"], self.step(deploy_id)[0]), ("applying", "running"))
        self.port.after = None
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING, "the current owner reconciles the intent")
        self.assertEqual(len(self.port.applied), 1)
        self.setUp()
        deploy_id = self.applying()
        self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'running', ?)",
                        (deploy_id, f"apply:{ENTRY}", json.dumps({"intent": "0" * 32})))
        self.db.commit()
        self.guard.tokens = ["lease-0001"]  # Then lease-0001 is lost to another driver's lease-0002.
        self.guard.token = "lease-0002"
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.DENIED)
        self.assertEqual(self.snapshot(), before, "no recovery written by a former owner")
        self.setUp()
        deploy_id = self.applying()
        self.guard.tokens = ["lease-0001"]
        self.guard.token = "lease-0002"  # Lost before the intent is recorded.
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.DENIED)
        self.assertEqual((self.snapshot(), self.port.applied), (before, []))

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
