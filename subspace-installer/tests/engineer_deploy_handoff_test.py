#!/usr/bin/env python3
"""Exercise the executor and apply driver together on the SQLite journal."""

from dataclasses import replace
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_apply as apply  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
from engineer_deploy_apply_test import Crash, FakeApply, FakeGuard, Identities  # noqa: E402
from engineer_deploy_executor import Absent, Outcome, Pause, Prior  # noqa: E402
from engineer_deploy_executor_test import CONFIG, WRITTEN, DeployFixture, selected  # noqa: E402
from engineer_plans import digest  # noqa: E402


class Handoff(DeployFixture):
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

    def through_apply(self, *, deployment=False):
        deploy_id, _ = self.submit(self.ready({**selected(deployment=deployment, settings=False), "upgrade": True}))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        guard = FakeGuard()
        guard.handoff = lambda deploy, admit: apply.captured_handoff(self.db, deploy, self.ports, admit=admit,
                                                              config=self.config, clock=self.clock)
        effect = FakeApply(guard)
        effect.revisions = self.get(deploy_id)["previous"]
        return deploy_id, apply.Ports(guard, effect, Identities(guard))

    def test_legacy_capture_without_origin_requires_recovery_even_when_observation_is_down(self):
        deploy_id, ports = self.through_apply(deployment=True)
        self.db.execute("UPDATE deploys SET recovery=json_remove(recovery, '$.deploymentOrigin') WHERE id=?",
                        (deploy_id,))
        self.db.commit()
        self.capture.reply = object()
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.RECOVERING)
        self.assertFalse(ports.identities.calls or ports.apply.applied)

    def test_private_receipt_survives_withdrawal_but_not_retargeting(self):
        for changed in (False, True):
            with self.subTest(changed):
                self.setUp()
                deploy_id, ports = self.through_apply(deployment=True)
                repo = CONFIG["deploymentRepositoryUrl"]
                ports.apply.deployment = apply.DeploymentRevision(repo, "7" * 40)
                ports.apply.crash = "after"
                with self.assertRaises(Crash):
                    apply.tick(self.db, deploy_id, ports, clock=self.clock)
                plan = self.plans.get(self.get(deploy_id)["plan"])
                self.plans.invalidate_ready(plan.scope, {"moved": True})
                if changed:
                    self.config = {**CONFIG, "deploymentRepositoryUrl": repo + "-other"}
                expected = apply.Outcome.RECOVERING if changed else apply.Outcome.MIGRATING
                self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), expected)
                self.assertEqual(len(ports.apply.applied), 1)

    def test_component_only_preserves_the_installed_deployment(self):
        deploy_id, ports = self.through_apply()
        installed = apply.DeploymentRevision(CONFIG["deploymentRepositoryUrl"], "7" * 40)
        ports.apply.deployment = installed
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.MIGRATING)
        self.assertEqual(ports.apply.deployment, installed)

    def test_compatibility_checks_the_selected_deployment(self):
        deploy_id, ports = self.through_apply(deployment=True)
        repo = CONFIG["deploymentRepositoryUrl"]
        ports.apply.deployment = apply.DeploymentRevision(repo, "7" * 40)
        target = apply.DeploymentRevision(repo, "f" * 40)
        ports.identities.needed = lambda handoff, pins: handoff.desired_deployment == target
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.MIGRATING)
        self.assertEqual(len(ports.identities.calls), 1)

    def test_private_deployment_requires_the_exact_installed_revision_and_receipt(self):
        for case in ("match", "alias", "missing", "drift", "wrong-origin", "partial", "crash", "retargeted"):
            with self.subTest(case):
                self.setUp()
                deploy_id, ports = self.through_apply(deployment=True)
                repo = CONFIG["deploymentRepositoryUrl"]
                previous = apply.DeploymentRevision(repo, "7" * 40)
                effect = ports.apply
                effect.deployment = previous
                expected, count = apply.Outcome.MIGRATING, 1
                if case == "missing":
                    effect.deployment = None
                    expected, count = apply.Outcome.BLOCKED, 0
                elif case == "drift":
                    effect.deployment = replace(previous, commit="1" * 40)
                    expected, count = apply.Outcome.RECOVERING, 0
                elif case == "wrong-origin":
                    effect.deployment = replace(previous, repository=repo + "-other")
                    expected, count = apply.Outcome.RECOVERING, 0
                elif case == "alias":
                    self.config = {**CONFIG, "deploymentRepositoryUrl": repo + ".git"}
                elif case == "retargeted":
                    effect.reply = None
                    self.config = {**CONFIG, "deploymentRepositoryUrl": repo + "-other"}
                    expected, count = apply.Outcome.RECOVERING, 0
                elif case == "partial":
                    effect.after = lambda: setattr(effect, "deployment", previous)
                    expected = apply.Outcome.RECOVERING
                elif case == "crash":
                    effect.crash = "after"
                    with self.assertRaises(Crash):
                        apply.tick(self.db, deploy_id, ports, clock=self.clock)
                self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), expected)
                self.assertEqual(len(effect.applied), count)
                if count:
                    intent = effect.applied[0]
                    self.assertEqual(intent.previous_deployment, previous)
                    self.assertEqual(intent.deployment, apply.DeploymentRevision(repo, "f" * 40))
                    self.assertNotIn("irc", intent.pins)

    def test_interrupted_apply_distinguishes_confirmed_loss_from_outage(self):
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


if __name__ == "__main__":
    unittest.main()
