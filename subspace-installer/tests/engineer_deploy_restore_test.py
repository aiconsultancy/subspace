#!/usr/bin/env python3
"""Exercise the restore driver's intent (engineer_deploy_restore.py) on the SQLite journal.

Captured cases take their recovery point through the executor's real capture path (advance, then
engineer_deploy_apply.captured_handoff, with the executor test's fake local ports) before the deploy moves to
recovering. Synthetic cases then change that journal or handoff by hand, and each says so."""

from dataclasses import replace
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_apply as apply  # noqa: E402
import engineer_deploy_restore as restore  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
import engineer_retirement as retirement  # noqa: E402
from engineer_deploy_apply_test import FakeApply, FakeGuard, Identities  # noqa: E402
from engineer_deploy_executor import Outcome, Prior  # noqa: E402
from engineer_deploy_executor_test import CONFIG, WRITTEN, DeployFixture, selected  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import digest  # noqa: E402
from git_source import remote_key  # noqa: E402

S = DeployState
ORIGIN = remote_key(CONFIG["deploymentRepositoryUrl"])
ELSEWHERE = "https://github.com/example-oss/elsewhere"


class Unneeded:
    """A retirement port with positive evidence that no retirement is needed; it records what it was asked."""

    def __init__(self):
        self.asked = []

    def needed(self, handoff, revisions):
        self.asked.append((handoff, revisions))
        return False

    def observe(self, handoff):
        return retirement.IdentityState("e" * 64, True, 1, 1, None)

    def disable(self, retire):
        raise AssertionError("not needed")


class Restore(DeployFixture):
    def captured(self, selects=True, **shape):
        """A deploy at applying whose recovery point the real capture path took, and the guard's handoff for it."""
        self.capture.shape = shape
        deploy_id, _ = self.submit(self.ready({**selected(deployment=selects, settings=False), "upgrade": True}))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        handoff = apply.captured_handoff(self.db, self.get(deploy_id), self.ports, config=self.config,
                                         clock=self.clock)
        self.assertIs(type(handoff), apply.Handoff)
        return deploy_id, handoff

    def recovering(self, selects=True, **shape):
        deploy_id, handoff = self.captured(selects, **shape)
        deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.APPLYING.value, clock=self.clock,
                           failure="apply")
        return deploy_id, handoff

    def intent(self, deploy_id, handoff, attempt=None, deploy=None):
        deploy = deploy or self.get(deploy_id)
        return restore.restore_intent(deploy, handoff, deploy_id=deploy_id,
                                      attempt=deploy["attempts"] if attempt is None else attempt)

    def edit(self, deploy_id, column, path, value):
        """Synthetic: change or remove one field of a JSON column in the journal."""
        if value is None:
            self.db.execute(f"UPDATE deploys SET {column}=json_remove({column}, '$.{path}') WHERE id=?",
                            (deploy_id,))
        else:
            self.db.execute(f"UPDATE deploys SET {column}=json_set({column}, '$.{path}', json(?)) WHERE id=?",
                            (json.dumps(value), deploy_id))
        self.db.commit()

    def test_a_present_deployment_binds_its_captured_origin_and_commit_and_nothing_secret(self):
        deploy_id, handoff = self.recovering()
        intent = self.intent(deploy_id, handoff)
        self.assertRegex(intent.id, r"^[0-9a-f]{32}$")
        self.assertEqual(intent.deployment, apply.DeploymentRevision(ORIGIN, "7" * 40), "captured, not desired")
        self.assertEqual(dict(intent.pins), dict.fromkeys(WRITTEN, "b" * 40), "the captured component revisions")
        self.assertEqual(intent.selected, handoff.restore_revisions(dict.fromkeys(WRITTEN, "b" * 40)),
                         "the one shared projection")
        record = json.dumps(intent.record())
        for leaked in ("https", "github.com", "example-oss", handoff.generation, "lease"):
            self.assertNotIn(leaked, record, "no URL, path, lease or pause generation")

    def test_none_selected_proved_absent_and_present_are_distinct(self):
        intents = []
        for selects, shape in ((False, {}), (True, {"deployment": Prior.ABSENT, "origin": None}), (True, {})):
            self.setUp()  # Each in its own journal.
            deploy_id, handoff = self.recovering(selects, **shape)
            intents.append(self.intent(deploy_id, handoff))
        self.assertEqual([intent.deployment for intent in intents],
                         [None, apply.DeploymentRevision(ORIGIN, Prior.ABSENT), apply.DeploymentRevision(ORIGIN,
                                                                                                          "7" * 40)])
        self.assertEqual(len({intent.selected for intent in intents}), 3)
        # Synthetic: an unmanaged handoff given a deployment.
        self.setUp()
        none_id, none = self.recovering(selects=False)
        self.assertIsNone(self.intent(none_id, replace(none, deployment=apply.DeploymentRevision(ORIGIN,
                                                                                                Prior.ABSENT))))
        # An absent checkout has no captured origin: the one bound is the selected repository's (the docstring).
        self.setUp()
        absent_id, absent = self.recovering(deployment=Prior.ABSENT, origin=None)
        self.assertNotIn("deploymentOrigin", self.get(absent_id)["recovery"])
        # Synthetic: an absence that claims a captured origin is refused.
        self.edit(absent_id, "recovery", "deploymentOrigin", digest(ORIGIN))
        self.assertIsNone(self.intent(absent_id, absent))

    def test_another_captured_commit_or_origin_changes_the_id_or_is_refused_with_the_same_pins(self):
        deploy_id, handoff = self.recovering()
        original = self.intent(deploy_id, handoff)
        # Synthetic: the same deploy, pins and desired target, another captured commit in record and handoff.
        self.edit(deploy_id, "recovery", "deployment", "8" * 40)
        moved = replace(handoff, deployment=replace(handoff.deployment, commit="8" * 40))
        other = self.intent(deploy_id, moved)
        self.assertEqual((dict(other.pins), other.handoff.desired_deployment),
                         (dict(original.pins), original.handoff.desired_deployment))
        self.assertNotEqual(other.id, original.id)
        self.assertIsNone(self.intent(deploy_id, handoff), "the old commit no longer matches the journal")
        self.edit(deploy_id, "recovery", "deployment", "7" * 40)
        # Synthetic: another origin with the same pins and commit, in the handoff alone or in the journal alone.
        elsewhere = apply.DeploymentRevision(remote_key(ELSEWHERE), "7" * 40)
        self.assertIsNone(self.intent(deploy_id, replace(handoff, deployment=elsewhere)))
        self.edit(deploy_id, "recovery", "deploymentOrigin", digest(elsewhere.repository))
        self.assertIsNone(self.intent(deploy_id, handoff))
        # Synthetic: a deploy that selected and captured that other origin throughout: same pins and commit, new ID.
        self.edit(deploy_id, "target", "deployment.repository", ELSEWHERE)
        target = self.get(deploy_id)["target"]
        rebound = replace(handoff, target=digest(target), deployment=elsewhere,
                          desired_deployment=apply.desired_revision(target))
        relocated = self.intent(deploy_id, rebound)
        self.assertEqual((dict(relocated.pins), relocated.deployment.commit), (dict(original.pins), "7" * 40))
        self.assertNotEqual(relocated.selected, original.selected)
        self.assertNotEqual(relocated.id, original.id)

    def test_a_mismatched_malformed_or_missing_capture_or_record_is_refused(self):
        deploy_id, handoff = self.recovering()
        deploy = self.get(deploy_id)
        self.assertIsNotNone(self.intent(deploy_id, handoff))
        attempt = deploy["attempts"]
        for name, given, kwargs in (
                ("another deploy", handoff, {"deploy_id": deploy_id + 1, "attempt": attempt}),
                ("a stale attempt", handoff, {"deploy_id": deploy_id, "attempt": attempt + 1}),
                ("a boolean attempt", handoff, {"deploy_id": deploy_id, "attempt": True}),
                ("no handoff", None, {"deploy_id": deploy_id, "attempt": attempt}),
                ("an untyped handoff", dict(handoff.__dict__), {"deploy_id": deploy_id, "attempt": attempt}),
                ("another entry", replace(handoff, entry="f" * 16), {"deploy_id": deploy_id, "attempt": attempt}),
                ("another scope", replace(handoff, scope="other"), {"deploy_id": deploy_id, "attempt": attempt}),
                ("another target", replace(handoff, target="0" * 64), {"deploy_id": deploy_id, "attempt": attempt}),
                ("other previous", replace(handoff, previous={**handoff.previous, "subspace": "c" * 40}),
                 {"deploy_id": deploy_id, "attempt": attempt}),
                ("another recovery handle", replace(handoff, recovery="rp-elsewhere-0001"),
                 {"deploy_id": deploy_id, "attempt": attempt}),
                ("fewer components", replace(handoff, components=WRITTEN[:-1]),
                 {"deploy_id": deploy_id, "attempt": attempt}),
                ("no captured deployment", replace(handoff, deployment=None),
                 {"deploy_id": deploy_id, "attempt": attempt}),
                ("a malformed deployment", replace(handoff, deployment=apply.DeploymentRevision(ORIGIN, "short")),
                 {"deploy_id": deploy_id, "attempt": attempt})):
            with self.subTest(name=name):
                self.assertIsNone(restore.restore_intent(deploy, given, **kwargs))
        for name, changed in (("not recovering", {"state": S.APPLYING.value}), ("a malformed key", {"key": "k"}),
                              ("no attempts", {"attempts": None}), ("no recovery", {"recovery": None})):
            with self.subTest(name=name):
                self.assertIsNone(self.intent(deploy_id, handoff, attempt=attempt, deploy={**deploy, **changed}))
        # Synthetic journal damage, each in a fresh journal.
        for column, path, value in (("recovery", "deploymentOrigin", None), ("recovery", "deployment", None),
                                    ("recovery", "handle", "rp-elsewhere-0001"), ("previous", "subspace", "c" * 40),
                                    ("previous", "subspace", None),
                                    ("phase_inputs", "writes.deployment", False),
                                    ("phase_inputs", "writes", None)):
            with self.subTest(column=column, path=path):
                self.setUp()
                deploy_id, handoff = self.recovering()
                self.edit(deploy_id, column, path, value)
                self.assertIsNone(self.intent(deploy_id, handoff))

    def test_pins_are_a_frozen_copy_and_the_id_is_stable_per_attempt_with_no_writes_or_effects(self):
        deploy_id, handoff = self.recovering()
        given = replace(handoff, previous=dict(handoff.previous))
        before, effects = self.snapshot(), (list(self.quiesce.applied), list(self.capture.applied))
        intent = self.intent(deploy_id, given)
        self.assertEqual((self.snapshot(), (self.quiesce.applied, self.capture.applied)), (before, effects),
                         "nothing written, nothing applied")
        given.previous["subspace"] = "c" * 40  # The caller's own object changes afterwards.
        self.assertEqual(intent.pins["subspace"], "b" * 40)
        with self.assertRaises(TypeError):
            intent.pins["subspace"] = "c" * 40
        with self.assertRaises(AttributeError):
            intent.id = "0" * 32
        retried = self.intent(deploy_id, replace(handoff, generation="gen-9999"))
        self.assertEqual(retried.id, intent.id, "the same attempt retried, even under another pause generation")
        self.db.execute("UPDATE deploys SET attempts=attempts+1 WHERE id=?", (deploy_id,))  # Synthetic: next attempt.
        self.db.commit()
        again = self.intent(deploy_id, handoff)
        self.assertNotEqual(again.id, intent.id, "a new attempt, a new intent")
        self.assertEqual({**again.record(), "intent": intent.id}, intent.record(), "with the same restore inputs")

    def test_the_id_is_never_the_apply_receipt(self):
        deploy_id, handoff = self.captured()
        guard = FakeGuard()
        guard.handoff = lambda deploy, admit: apply.captured_handoff(self.db, deploy, self.ports, admit=admit,
                                                                     config=self.config, clock=self.clock)
        effect = FakeApply(guard)
        effect.revisions = dict(handoff.previous)
        effect.deployment = handoff.deployment
        ports = apply.Ports(guard, effect, Identities(guard))
        self.assertIs(apply.tick(self.db, deploy_id, ports, clock=self.clock), apply.Outcome.MIGRATING)
        receipt = self.db.execute("SELECT receipt FROM deploy_steps WHERE deploy=? AND step LIKE 'apply:%'",
                                  (deploy_id,)).fetchone()[0]
        deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.MIGRATING.value, clock=self.clock,
                           failure="migration")
        intent = self.intent(deploy_id, handoff)
        self.assertEqual((receipt, effect.receipt), (effect.applied[0].id, effect.applied[0].id))
        self.assertNotEqual(intent.id, receipt)

    def test_the_intent_is_what_restore_retirement_accepts(self):
        for shape in ({}, {"deployment": Prior.ABSENT, "origin": None}):
            with self.subTest(shape=shape):
                self.setUp()
                deploy_id, handoff = self.recovering(**shape)
                intent = self.intent(deploy_id, handoff)
                port = Unneeded()
                result = retirement.retire_once(self.db, deploy_id, port, intent.handoff, intent.id, intent.pins,
                                                "lease-0001", self.clock, check=lambda: retirement.Result.READY,
                                                restore=True)
                self.assertIs(result, retirement.Result.READY)
                self.assertEqual(port.asked, [(intent.handoff, intent.revisions)])
                evidence = json.loads(self.db.execute(
                    "SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                    (deploy_id, f"service-identities-off:restore:{intent.entry}")).fetchone()[0])
                self.assertEqual((evidence["intent"], evidence["revisions"]), (intent.id, intent.selected),
                                 "the retirement receipt binds the same projection")


if __name__ == "__main__":
    unittest.main()
