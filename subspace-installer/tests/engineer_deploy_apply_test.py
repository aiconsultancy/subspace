#!/usr/bin/env python3
"""Exercise the deploy executor's apply step (engineer_deploy_apply.py, SUB-DOC-10 revision 6 §2) against the real
deploy record on a synthetic SQLite journal, with fake guard and apply ports and no other side effects."""

from contextlib import contextmanager
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_retirement_cli as cli  # noqa: E402
import engineer_retirement as retirement  # noqa: E402
import engineer_deploy_apply as apply  # noqa: E402
from engineer_deploy_apply import Handoff, Installed, Outcome, Ports, Prior  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

COMPONENTS = ("auth-proxy", "subspace")
CONFIG = {"fleet": "fleet-a", "components": {name: {} for name in COMPONENTS}, "shared": {"irc": "fleet-b"}}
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
        self.fence, self.before_write, self.writes, self.lost = NOREPLY, None, 0, False
        self.held, self.attempts = False, []

    def lease(self):
        return self.tokens.pop(0) if self.tokens else self.token

    def handoff(self, deploy, admit=True):
        self.handoffs.append(deploy["id"])
        if self.lost:
            return None if self.lost is True else self.lost()
        given = replace(Handoff(ENTRY, "gen-0001", deploy["scope"], digest(deploy["target"]), RECOVERY_ID,
                                COMPONENTS, dict(PREVIOUS)), **self.shape)
        self.given.append(given)  # The port keeps its own objects, and may change them later.
        return given

    def retain(self, handoff):
        return self.held and bool(handoff.recovery)

    def fenced(self, handoff):
        if self.fence is not NOREPLY:
            return self.fence
        return self.generation == handoff.generation

    def guarded(self, lease, generation, write):
        """A synthetic guarded section: write() runs only while this exact lease (and generation) is held, and holds
        them until it returns, refusing any takeover (take) meanwhile."""
        if self.before_write:
            self.before_write()
        if self.token != lease or generation is not None and self.generation != generation:
            return False
        self.writes += 1
        self.held = True
        try:
            return write()
        finally:
            self.held = False

    def take(self, token):
        """Another driver takes the lease: refused while a guarded section holds it."""
        self.attempts.append(token)
        if self.held:
            return False
        self.token = token
        return True


class FakeApply:
    def __init__(self, guard):
        self.guard, self.revisions, self.receipt = guard, dict(PREVIOUS), None
        self.deployment = None
        self.applied, self.observed, self.crash, self.only, self.reply = [], 0, None, None, NOREPLY
        self.before = self.after = None

    def observe(self, components, include_deployment):
        self.observed += 1
        if self.reply is not NOREPLY:
            return self.reply
        return Installed({name: self.revisions[name] for name in components}, self.receipt,
                         self.deployment if include_deployment else None)

    def apply(self, intent):
        if self.before:
            self.before()
        if self.crash == "before":
            raise Crash
        if (self.guard.token != intent.lease or self.guard.generation != intent.generation
                or self.revisions != dict(intent.baseline)
                or intent.deployment is not None and self.deployment != intent.previous_deployment):
            return  # Checked together, atomically with the first effect: something changed, so nothing is applied.
        self.applied.append(intent)
        for name in self.only or intent.pins:
            self.revisions[name] = intent.pins[name]
        if self.crash == "partial":
            raise Crash
        if intent.deployment is not None:
            self.deployment = intent.deployment
        self.receipt = intent.id
        if self.after:
            self.after()
        if self.crash == "after":
            raise Crash


class Identities:
    def __init__(self, guard):
        self.guard = guard
        self.required = False
        self.state = retirement.IdentityState("e" * 64, True, 1, 2, None)
        self.calls = []
        self.after = None

    def needed(self, handoff, revisions):
        return self.required

    def observe(self, handoff):
        return self.state

    def disable(self, retire):
        if (not self.guard.held or self.guard.token != retire.lease or self.state.binding != retire.binding
                or self.state.receipt != retire.previous
                or retire.generation is not None and retire.generation != self.guard.generation):
            raise RuntimeError("stale")
        self.calls.append(retire)
        self.state = replace(self.state, enabled=False, active=0, active_keys=0, receipt=retire.id)
        if self.after:
            self.after()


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
        self.identities = Identities(self.guard)
        self.ports = Ports(self.guard, self.port, self.identities)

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

    def test_crash_after_disable_reconciles_the_receipt_before_apply(self):
        deploy_id = self.applying()
        self.identities.required = True

        def stop():
            raise Crash

        self.identities.after = stop
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.assertEqual(self.port.applied, [])
        self.reopen()
        self.guard.token = "new-lease"
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(len(self.identities.calls), 1)
        self.assertEqual(len(self.port.applied), 1)
        self.assertTrue(self.identities.state.off)
        record = deploys.step(self.db, deploy_id, f"service-identities-off:{ENTRY}")
        self.assertEqual(record["receipt"], self.identities.calls[0].id)
        self.assertEqual(record["state"], "done")

    def test_incomplete_retirement_evidence_cannot_bypass_recovery_on_pause_loss(self):
        deploy_id = self.applying()
        self.db.execute("INSERT INTO deploy_steps (deploy, step, state, evidence) VALUES (?, ?, 'done', ?)",
                        (deploy_id, f"service-identities-off:{ENTRY}", json.dumps({"retire": None})))
        self.db.commit()
        self.guard.generation = None
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(self.port.applied, [])

    def test_unavailable_retention_never_starts_an_effect(self):
        for required in (False, True):
            with self.subTest(required):
                self.setUp()
                deploy_id = self.applying()
                self.identities.required = required
                self.guard.retain = lambda handoff: None
                self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
                self.guard.retain = lambda handoff: False
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertFalse(self.identities.calls or self.port.applied)

    def test_changed_installation_during_admission_prevents_disable(self):
        deploy_id = self.applying()
        self.identities.required = True
        read = self.guard.handoff

        def drift(deploy, admit):
            if admit:
                self.port.revisions["subspace"] = "d" * 40
            return read(deploy, admit)

        self.guard.handoff = drift
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual((self.identities.calls, self.port.applied), ([], []))
        self.assertFalse(retirement.began(self.db, deploy_id, ENTRY))

    def test_a_lost_pause_after_retirement_requires_recovery_before_apply(self):
        deploy_id = self.applying()
        self.identities.required = True

        def stop():
            raise Crash

        self.identities.after = stop
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.reopen()
        self.guard.generation = None
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(self.port.applied, [])

    def test_a_prior_receipt_survives_interruption_before_the_first_write(self):
        deploy_id = self.applying()
        self.identities.required = True
        self.identities.state = replace(self.identities.state, receipt="b" * 32)
        disable = self.identities.disable

        def stop(retire):
            raise Crash

        self.identities.disable = stop
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.reopen()
        self.identities.disable = disable
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(self.identities.calls[0].previous, "b" * 32)

    def test_a_lost_receipt_is_not_proof_even_when_off(self):
        deploy_id = self.applying()
        self.identities.required = True

        def lose():
            self.identities.state = replace(self.identities.state, receipt=None)

        self.identities.after = lose
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertEqual(self.identities.calls[0], self.identities.calls[1])
        self.assertEqual(self.port.applied, [])
        self.identities.state = replace(self.identities.state, receipt="b" * 32)
        original = self.guard.handoff

        def unavailable(deploy, admit):
            if admit:
                raise OSError("inventory unavailable")
            return original(deploy, admit)

        self.guard.handoff = unavailable
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(len(self.identities.calls), 2)

    def test_unknown_compatibility_and_malformed_counts_never_allow_apply(self):
        deploy_id = self.applying()
        self.identities.required = 0
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.identities.required = True
        self.identities.state = replace(self.identities.state, enabled=False, active_keys=False)
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.identities.calls, self.port.applied), ([], []))

    def test_replay_needs_the_original_identity_proof(self):
        deploy_id = self.applying()
        self.port.crash = "after"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.db.execute("DELETE FROM deploy_steps WHERE step LIKE 'service-identities-off:%'")
        self.db.commit()
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(len(self.port.applied), 1)

    def test_no_disable_until_retirement_intent_is_durable(self):
        deploy_id = self.applying()
        self.identities.required = True
        self.addCleanup(setattr, deploys, "mark_step", deploys.mark_step)
        deploys.mark_step = lambda *args, **kwargs: False
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.identities.calls, self.port.applied), ([], []))

    def test_restore_selects_the_captured_deployment_even_when_component_pins_match(self):
        deploy_id = self.applying()
        new = apply.DeploymentRevision("https://example.com/site", "a" * 40)
        old = replace(new, commit="b" * 40)
        pins = dict.fromkeys(COMPONENTS, "a" * 40)
        handoff = replace(self.guard.handoff(self.get(deploy_id)), deployment=old, desired_deployment=new,
                          previous=pins)
        calls = []
        data = dict(available=True, identities=1, enabled=True, active=1, activeKeys=1, receipt=None)

        @contextmanager
        def bind(current, retire):
            self.assertEqual(current, handoff)

            def run(*args):
                calls.append(args[0])
                if retire:
                    self.assertIsNone(retire.generation)
                    self.assertEqual(args, ("retire", retire.id, "-"))
                    data.update(enabled=False, active=0, activeKeys=0, receipt=retire.id)
                return json.dumps(data).encode()

            yield "1" * 64, "2" * 64, run

        port = cli.RetirementCLI(bind, lambda deployment, _: deployment == new)
        for restore in (False, True):
            calls.clear()
            result = retirement.retire_once(self.db, deploy_id, port, handoff, "d" * 32, pins,
                                            self.guard.token, self.clock, restore=restore,
                                            check=lambda: retirement.Result.READY)
            self.assertIs(result, retirement.Result.READY)
            expected = ["retirement-status", "retire", "retirement-status"] if restore else ["retirement-status"]
            self.assertEqual(calls, expected)
            self.assertEqual(data["enabled"], not restore)

    def test_active_restore_receipt_binds_the_deployment(self):
        self.check_restore_binding(True)

    def test_passive_restore_receipt_binds_the_deployment(self):
        self.check_restore_binding(False)

    def check_restore_binding(self, required):
        old = apply.DeploymentRevision("https://example.com/site", "a" * 40)
        other = replace(old, repository="https://example.com/other")
        absent = replace(old, commit=Prior.ABSENT)
        self.guard.held = True
        self.guard.generation = None
        deploy_id = self.applying()
        captured = self.guard.handoff(self.get(deploy_id))
        port = Identities(self.guard)
        port.required = required
        def restore(pin):
            return retirement.retire_once(self.db, deploy_id, port, replace(captured, deployment=pin),
                                          "d" * 32, PREVIOUS, self.guard.token, self.clock, restore=True,
                                          check=lambda: retirement.Result.READY)
        self.assertIs(restore(replace(old, commit="bad")), retirement.Result.UNKNOWN)
        self.assertIs(restore(old), retirement.Result.READY)
        for changed in (other, replace(old, commit="b" * 40), absent, None):
            self.assertIs(restore(changed), retirement.Result.CONTRADICTION)
        self.assertIs(restore(old), retirement.Result.READY)
        self.assertEqual(len(port.calls), int(required))
    def test_restore_cannot_reuse_apply_evidence_and_checks_the_lease_without_a_pause(self):
        deploy_id = self.applying()
        handoff = self.guard.handoff(self.get(deploy_id))
        self.identities.required = True
        self.guard.held = True
        self.guard.generation = None

        def restore(previous):
            return retirement.retire_once(self.db, deploy_id, self.identities, handoff, "d" * 32,
                                          previous, self.guard.token, self.clock, restore=True, check=lambda: retirement.Result.READY)

        self.assertIs(restore(PREVIOUS), retirement.Result.READY)
        self.assertIsNone(self.identities.calls[0].generation)
        self.assertIs(restore(PREVIOUS), retirement.Result.READY)
        self.assertIs(restore({**PREVIOUS, "subspace": "c" * 40}), retirement.Result.CONTRADICTION)
        self.assertEqual(len(self.identities.calls), 1)
        self.assertEqual(deploys.step(self.db, deploy_id, f"service-identities-off:restore:{ENTRY}")["state"], "done")
        self.assertIsNone(self.step(deploy_id))

    def test_passive_retirement_drift_before_apply_is_external_only_with_intact_evidence(self):
        for required, change, reason in ((False, "binding", "outside"), (True, "binding", "outside"),
                                         (True, "enabled", "outside"), (True, "flag", "apply"),
                                         (True, "invalid", "apply"), (True, "compatibility", "outside"),
                                         (True, "missing", "apply")):
            with self.subTest(required=required, change=change):
                self.setUp()
                deploy_id = self.applying()
                self.identities.required = required
                first = replace(self.identities.state, enabled=False, active=0, active_keys=0)
                key = f"service-identities-off:{ENTRY}"

                def observe(_handoff):
                    row = self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                          (deploy_id, key)).fetchone()
                    if not row:
                        return first
                    if change == "missing":
                        self.db.execute("DELETE FROM deploy_steps WHERE deploy=? AND step=?", (deploy_id, key))
                    if change in ("invalid", "flag"):
                        proof = json.loads(row[0])
                        if change == "invalid":
                            proof["binding"] = "bad"
                        else:
                            proof["needed"] = 1
                        self.db.execute("UPDATE deploy_steps SET evidence=? WHERE deploy=? AND step=?",
                                        (json.dumps(proof), deploy_id, key))
                    self.db.commit()
                    if change == "compatibility":
                        return first
                    return replace(first, enabled=True) if change == "enabled" else replace(first, binding="f" * 64)

                if change == "compatibility":
                    answers = iter([True, False])
                    self.identities.needed = lambda *_: next(answers)
                self.identities.observe = observe
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual(self.get(deploy_id)["failure"], reason)
                self.assertFalse(self.port.applied or self.identities.calls)

    def test_passive_retirement_drift_on_restart_depends_on_apply_intent(self):
        for applied, reason in ((False, "outside"), (True, "apply")):
            with self.subTest(applied=applied):
                self.setUp()
                deploy_id = self.applying()
                self.identities.required = True
                off = replace(self.identities.state, enabled=False, active=0, active_keys=0)
                if applied:
                    self.port.crash = "after"
                    self.identities.state = off
                else:
                    def observe(_handoff):
                        if self.db.execute("SELECT 1 FROM deploy_steps WHERE deploy=? AND step=?",
                                           (deploy_id, f"service-identities-off:{ENTRY}")).fetchone():
                            raise Crash
                        return off

                    self.identities.observe = observe
                with self.assertRaises(Crash):
                    self.tick(deploy_id)
                self.identities.observe = lambda _: replace(off, enabled=True)
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual(self.get(deploy_id)["failure"], reason)
                self.assertEqual(len(self.port.applied), int(applied))
                self.assertFalse(self.identities.calls)

    def test_already_off_requires_no_write_to_the_service_database(self):
        deploy_id = self.applying()
        self.identities.required = True
        self.identities.state = replace(self.identities.state, enabled=False, active=0, active_keys=0)
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(self.identities.calls, [])
        self.assertIsNone(deploys.step(self.db, deploy_id, f"service-identities-off:{ENTRY}")["receipt"])

    def test_an_unproved_guarded_handoff_does_not_start_recovery_before_an_effect(self):
        for value in (None, object()):
            with self.subTest(reply=value):
                self.setUp()
                deploy_id = self.applying()
                self.guard.before_write = lambda: setattr(self.guard, "lost", lambda: value)
                self.assertIs(self.tick(deploy_id), Outcome.STALE)
                self.assertFalse(self.identities.calls or self.port.applied)
                self.assertEqual(self.get(deploy_id)["state"], "applying")
                self.assertFalse(retirement.began(self.db, deploy_id, ENTRY))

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
        self.port.observe = lambda *args: None if self.port.applied else observe(*args)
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

    def test_the_effect_refuses_a_baseline_or_pause_lost_after_the_drivers_checks(self):
        for change in ("baseline", "generation"):
            with self.subTest(change):
                self.setUp()
                deploy_id = self.applying()
                self.port.before = {
                    "baseline": lambda: self.port.revisions.__setitem__("subspace", "c" * 40),
                    "generation": lambda: setattr(self.guard, "generation", "gen-0002")}[change]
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

    def test_a_takeover_during_the_effect_or_before_the_receipt_is_refused(self):
        for moment in ("effect", "receipt"):
            with self.subTest(moment):
                self.setUp()
                deploy_id = self.applying()
                taken = []
                if moment == "effect":
                    self.port.before = lambda: taken.append(self.guard.take("lease-0002"))
                else:
                    mark = deploys.mark_step

                    def before_receipt(*args, **kwargs):
                        if kwargs.get("receipt"):
                            taken.append(self.guard.take("lease-0002"))
                        return mark(*args, **kwargs)
                    deploys.mark_step = before_receipt
                    self.addCleanup(setattr, deploys, "mark_step", mark)
                self.assertIs(self.tick(deploy_id), Outcome.MIGRATING, "the fence held through the receipt")
                self.assertEqual((taken, self.guard.token, len(self.port.applied)), ([False], "lease-0001", 1))
                self.assertEqual(self.step(deploy_id)[0], "done")
                self.port.before = None
                self.assertTrue(self.guard.take("lease-0002"), "once the section ended")
                self.assertIs(self.tick(deploy_id), Outcome.NOT_APPLYING, "the new owner has nothing to repeat")
                self.assertEqual(len(self.port.applied), 1)

    def test_resume_observes_drift_at_the_guard_boundary_before_settlement(self):
        deploy_id = self.applying()
        self.port.crash = "after"
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.guard.before_write = lambda: setattr(self.port, "receipt", None)
        self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
        self.assertEqual(len(self.port.applied), 1)

    def test_only_the_current_lease_holder_settles_and_it_resumes_the_durable_intent(self):
        deploy_id = self.applying()
        self.port.crash = "after"  # The process stops after the effect, before the receipt is durable.
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.reopen()
        self.assertTrue(self.guard.take("lease-0002"))  # A new owner, after the old section ended with the process.
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING, "the current owner reconciles the intent once")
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

    def partial(self):
        """A deploy whose recorded intent was interrupted after a partial effect, the journal reopened."""
        deploy_id = self.applying()
        self.port.crash, self.port.only = "partial", ("subspace",)
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.port.crash = None
        self.reopen()
        return deploy_id

    def test_a_recorded_intent_whose_pause_or_handoff_is_gone_goes_to_recovery_without_replay(self):
        for loss in ("pause", "handoff", "mismatch"):
            with self.subTest(loss):
                self.setUp()
                deploy_id = self.partial()
                if loss == "pause":
                    self.guard.generation = "gen-0002"  # Confirmed lost, and taken again by someone else.
                elif loss == "handoff":
                    self.guard.lost = True
                else:
                    self.guard.shape = {"recovery": "rp-elsewhere-0001"}
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual((self.get(deploy_id)["failure"], len(self.port.applied)), ("apply", 1))
        self.setUp()
        deploy_id = self.applying()
        self.guard.generation = "gen-0002"
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.STALE, "without an intent, nothing began")
        self.assertEqual(self.snapshot(), before)

    def test_an_unknown_pause_or_handoff_with_a_recorded_intent_blocks(self):
        for unknown in ("fence", "handoff"):
            with self.subTest(unknown):
                self.setUp()
                deploy_id = self.partial()
                if unknown == "fence":
                    self.guard.fence = "maybe"
                else:
                    def raising():
                        raise OSError("fixture")
                    self.guard.lost = raising
                before = self.snapshot()
                self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
                self.assertEqual((self.snapshot(), len(self.port.applied)), (before, 1))

    def test_a_pending_step_without_evidence_is_not_an_intent(self):
        deploy_id = self.applying()
        deploys.step(self.db, deploy_id, f"apply:{ENTRY}", clock=self.clock)
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(len(self.port.applied), 1)

    def test_reopening_before_the_intent_or_after_done_never_repeats_the_effect(self):
        deploy_id = self.applying()

        def crash():
            self.guard.before_write = None
            raise Crash
        self.guard.before_write = crash  # Stops before the intent is committed.
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        self.assertIsNone(self.step(deploy_id))
        self.reopen()
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(len(self.port.applied), 1)
        self.setUp()
        deploy_id = self.applying()
        self.stopping_at_migrating()
        with self.assertRaises(Crash):
            self.tick(deploy_id)
        state, _, receipt = self.step(deploy_id)
        self.assertEqual((state, receipt, self.get(deploy_id)["state"]),
                         ("done", self.port.applied[0].id, "applying"))
        self.reopen()
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING)
        self.assertEqual(len(self.port.applied), 1)

    def test_a_done_intent_needs_its_own_saved_receipt(self):
        for receipt in ("f" * 32, None):
            with self.subTest(receipt=receipt):
                self.setUp()
                deploy_id = self.applying()
                self.stopping_at_migrating()
                with self.assertRaises(Crash):
                    self.tick(deploy_id)
                self.db.execute("UPDATE deploy_steps SET receipt=? WHERE deploy=?", (receipt, deploy_id))
                self.db.commit()
                self.reopen()
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual((self.get(deploy_id)["failure"], len(self.port.applied)), ("apply", 1))

    def stopping_at_migrating(self):
        """Stop the process once, inside the settlement, after done is recorded and before the deploy moves."""
        transition = deploys.transition

        def stop(db, deploy, state, *args, **kwargs):
            if state == "migrating":
                deploys.transition = transition
                raise Crash
            return transition(db, deploy, state, *args, **kwargs)
        deploys.transition = stop
        self.addCleanup(setattr, deploys, "transition", transition)

    def test_no_effect_unless_the_running_intent_is_committed(self):
        deploy_id = self.applying()
        mark = deploys.mark_step
        deploys.mark_step = lambda *args, **kwargs: (False if args[2].startswith("apply:")
                                                     else mark(*args, **kwargs))
        self.addCleanup(setattr, deploys, "mark_step", mark)
        self.assertIs(self.tick(deploy_id), Outcome.BLOCKED)
        self.assertEqual((self.port.applied, self.step(deploy_id)[0], self.get(deploy_id)["state"]),
                         ([], "pending", "applying"))

    def test_ownership_changing_before_a_write_refuses_it_and_the_owner_resumes(self):
        deploy_id = self.applying()
        self.guard.before_write = lambda: setattr(self.guard, "token", "lease-0002")
        before = self.snapshot()
        self.assertIs(self.tick(deploy_id), Outcome.DENIED, "before the intent is written")
        self.assertEqual((self.snapshot(), self.port.applied), (before, []))
        self.setUp()
        deploy_id = self.partial()  # A recorded intent; the settlement section is refused as ownership changes.
        self.port.revisions, self.port.receipt = dict.fromkeys(COMPONENTS, "a" * 40), self.port.applied[0].id
        self.guard.before_write = lambda: self.guard.take("lease-0002")
        self.assertIs(self.tick(deploy_id), Outcome.DENIED, "before the settlement is written")
        self.assertEqual((self.get(deploy_id)["state"], self.step(deploy_id)[0]), ("applying", "running"))
        self.guard.before_write = None
        self.assertIs(self.tick(deploy_id), Outcome.MIGRATING, "the new owner settles it once")
        self.assertEqual(len(self.port.applied), 1)

    def test_contradictory_saved_receipts_and_states_go_to_recovery_without_any_effect(self):
        for state, receipt in (("pending", "a" * 32), ("running", "b" * 32), ("done", None), ("done", "bad")):
            with self.subTest(state=state, receipt=receipt):
                self.setUp()
                deploy_id = self.applying()
                self.port.crash = "before"
                with self.assertRaises(Crash):
                    self.tick(deploy_id)
                self.port.crash = None
                self.db.execute("UPDATE deploy_steps SET state=?, receipt=?, evidence=CASE WHEN ?='pending' THEN NULL "
                                "ELSE evidence END WHERE deploy=?", (state, receipt, state, deploy_id))
                self.db.commit()
                self.assertIs(self.tick(deploy_id), Outcome.RECOVERING)
                self.assertEqual((self.port.applied, self.get(deploy_id)["failure"]), ([], "apply"))
                self.assertNotEqual(self.get(deploy_id)["state"], "migrating")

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
