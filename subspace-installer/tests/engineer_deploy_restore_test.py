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
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_apply as apply  # noqa: E402
import engineer_deploy_restore as restore  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
import engineer_retirement as retirement  # noqa: E402
from engineer_deploy_apply_test import FakeApply, FakeGuard, Identities  # noqa: E402
from engineer_deploy_executor import Outcome, Owned, Pause, Ports, Prior, Refusal, WriteSet  # noqa: E402
from engineer_deploy_executor_test import CONFIG, WRITTEN, DeployFixture, selected  # noqa: E402
from engineer_deploy_model import DeployState, StepState  # noqa: E402
from engineer_plans import digest  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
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


class RestoreFixture(DeployFixture):
    """Helpers only: a deploy captured through the real path, moved to recovering, and changed by hand."""

    def captured(self, selects=True, settings=False, **shape):
        """A deploy at applying whose recovery point the real capture path took, and the guard's handoff for it."""
        self.capture.shape = shape
        deploy_id, _ = self.submit(self.ready({**selected(deployment=selects, settings=settings), "upgrade": True}))
        self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        handoff = apply.captured_handoff(self.db, self.get(deploy_id), self.ports, config=self.config,
                                         clock=self.clock)
        self.assertIs(type(handoff), apply.Handoff)
        return deploy_id, handoff

    def recovering(self, selects=True, settings=False, **shape):
        deploy_id, handoff = self.captured(selects, settings, **shape)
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


class Restore(RestoreFixture):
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


class Untouchable:
    """A quiesce port that must never be asked (restore needs no pause): it records every call, and observe answers
    with the pause it is given (raising when that is None), as a quiesce port in that state would."""

    def __init__(self, pause=Pause.NONE):
        self.calls, self.pause = [], pause

    def observe(self, entry):
        self.calls.append("observe")
        if self.pause is None:
            raise RuntimeError("the quiesce port is down")
        return self.pause

    def __getattr__(self, name):
        def call(*args):
            self.calls.append(name)
            raise AssertionError(f"quiesce.{name} was called")
        return call


ARTEFACTS = ("rs:artefact-0001", "rs:artefact-0002")


class RecoveryCapture(RestoreFixture):
    """engineer_deploy_apply.recovery_handoff (executor.recovered_capture) for a deploy already at recovering."""

    def setUp(self):
        super().setUp()
        self.quiet = Untouchable()

    def at_recovering(self, selects=True, **shape):
        """A deploy captured through the real path with two artefacts, moved to recovering, and its handoff then."""
        deploy_id, handoff = self.recovering(selects, artefacts=ARTEFACTS, **shape)
        return deploy_id, handoff, self.entry(deploy_id)

    def handoff(self, deploy_id):
        """recovery_handoff from a fresh Driver over a fresh read, the quiesce port unusable."""
        return apply.recovery_handoff(self.db, self.get(deploy_id), Ports(self.quiet, self.capture), clock=self.clock)

    def assertNothingWritten(self, call):
        before = self.snapshot()
        result = call()
        self.assertEqual(self.snapshot(), before, "nothing written")
        self.assertEqual(self.quiet.calls, [], "the quiesce port is never asked")
        return result

    def assertUnknown(self, call, reason, writes=()):
        """call raises Unknown with that fixed reason code, gives no handoff and writes nothing of its own: the
        journal afterwards is as before, or, with writes, as those statements (the test's own change) leave it."""
        expected = self.snapshot()
        if writes:
            self.db.execute("SAVEPOINT expected")
            for statement, parameters in writes:
                self.db.execute(statement, parameters)
            expected = self.snapshot()
            self.db.execute("ROLLBACK TO expected")
            self.db.execute("RELEASE expected")
        with self.assertRaises(executor.Unknown) as raised:
            call()
        self.assertEqual((str(raised.exception), self.snapshot(), self.quiet.calls), (reason, expected, []))

    def test_after_a_restart_it_gives_the_handoff_captured_at_applying_and_restore_intent_accepts_it(self):
        for selects, shape in ((True, {}), (True, {"deployment": Prior.ABSENT, "origin": None}), (False, {})):
            with self.subTest(selects=selects, shape=shape):
                self.setUp()
                deploy_id, captured, _ = self.at_recovering(selects, **shape)
                self.reopen()  # A restarted driver: a new connection and a new Driver.
                handoff = self.assertNothingWritten(lambda: self.handoff(deploy_id))
                self.assertEqual(handoff, captured)
                self.assertIsNotNone(self.intent(deploy_id, handoff))

    def test_it_needs_no_pause(self):
        deploy_id, captured, entry = self.at_recovering()
        for name, pause in (("gone", Pause.NONE), ("partial", Pause.PARTIAL), ("another generation",
                                                                              Owned("gen-9999")), ("raising", None)):
            with self.subTest(pause=name):
                self.quiet = Untouchable(pause)
                self.assertEqual(self.handoff(deploy_id), captured)
                self.assertEqual(self.quiet.calls, [], "never asked")

    def test_it_holds_after_a_partial_apply_and_after_the_plan_is_withdrawn(self):
        deploy_id, captured = self.captured(artefacts=ARTEFACTS)
        guard = FakeGuard()
        guard.handoff = lambda deploy, admit: apply.captured_handoff(self.db, deploy, self.ports, admit=admit,
                                                                     config=self.config, clock=self.clock)
        effect = FakeApply(guard)
        effect.revisions, effect.deployment = dict(captured.previous), captured.deployment
        effect.only = (WRITTEN[0],)  # Applies one component of three: partial.
        self.assertIs(apply.tick(self.db, deploy_id, apply.Ports(guard, effect, Identities(guard)), clock=self.clock),
                      apply.Outcome.RECOVERING)
        self.assertNotEqual(effect.revisions, dict(captured.previous), "the installed revisions have moved")
        self.assertEqual(self.handoff(deploy_id), captured)
        plan = self.plans.get(self.get(deploy_id)["plan"])
        self.plans.invalidate_ready(plan.scope, {"moved": True})
        self.assertIsNone(executor.ready_digest(self.db, self.get(deploy_id)))
        self.assertEqual(self.handoff(deploy_id), captured, "withdrawal never blocks a restore")

    def test_any_field_changed_on_the_live_side_only_is_refused(self):
        changes = {"entry": "f" * 16, "pause": "gen-9999", "handle": "rp-elsewhere-0001",
                   "revisions": {**dict.fromkeys(WRITTEN, "b" * 40), "subspace": "c" * 40},
                   "deployment": "8" * 40, "artefacts": ARTEFACTS[::-1], "config_digest": "e" * 64,
                   "data_point": "dp-elsewhere-0001", "origin": "https://github.com/example-oss/elsewhere",
                   "footprint": WriteSet(WRITTEN, True, ("engineer.example",)), "verified": False}
        for field, value in changes.items():
            with self.subTest(field=field):
                self.setUp()
                deploy_id, _, entry = self.at_recovering()
                self.capture.points[entry] = replace(self.capture.points[entry], **{field: value})
                self.assertIs(self.assertNothingWritten(lambda: self.handoff(deploy_id)), Refusal.LOST)

    def test_any_field_changed_on_the_journal_side_only_is_refused(self):
        def step(name, path, value):
            def change(deploy_id, entry):
                self.db.execute(f"UPDATE deploy_steps SET evidence=json_set(evidence, '$.{path}', json(?)) "
                                "WHERE deploy=? AND step=?", (json.dumps(value), deploy_id, f"{name}:{entry}"))
                self.db.commit()
            return change

        def record(column, path, value):
            return lambda deploy_id, entry: self.edit(deploy_id, column, path, value)
        changes = {"recovery handle": record("recovery", "handle", "rp-elsewhere-0001"),
                   "recovery data point": record("recovery", "dataPoint", "dp-elsewhere-0001"),
                   "recovery artefact order": record("recovery", "artefacts", list(ARTEFACTS[::-1])),
                   "recovery config digest": record("recovery", "configDigest", "e" * 64),
                   "recovery deployment": record("recovery", "deployment", "8" * 40),
                   "recovery origin": record("recovery", "deploymentOrigin", digest("example.com/elsewhere")),
                   "recovery origin missing": record("recovery", "deploymentOrigin", None),
                   "previous": record("previous", "subspace", "c" * 40),
                   "write set": record("phase_inputs", "writes.settings", ["engineer.example"]),
                   "capture step artefacts": step("capture", "artefacts", list(ARTEFACTS[::-1])),
                   "capture step data point": step("capture", "dataPoint", "dp-elsewhere-0001"),
                   "quiesce generation": step("quiesce", "generation", "gen-9999")}
        for name, change in changes.items():
            with self.subTest(change=name):
                self.setUp()
                deploy_id, _, entry = self.at_recovering()
                change(deploy_id, entry)
                self.assertIs(self.assertNothingWritten(lambda: self.handoff(deploy_id)), Refusal.LOST)

    def test_a_missing_or_corrupt_journal_step_is_lost_and_an_unreadable_answer_unknown(self):
        for name in ("quiesce", "capture"):
            for damage in ("missing", "corrupt"):
                with self.subTest(step=name, damage=damage):
                    self.setUp()
                    deploy_id, _, entry = self.at_recovering()
                    query = ("DELETE FROM deploy_steps WHERE deploy=? AND step=?" if damage == "missing"
                             else "UPDATE deploy_steps SET evidence='{' WHERE deploy=? AND step=?")
                    self.db.execute(query, (deploy_id, f"{name}:{entry}"))
                    self.db.commit()
                    self.assertIs(self.handoff(deploy_id), Refusal.LOST)
        self.setUp()  # Synthetic: a legacy deployment capture, recorded without its origin, live and journal alike.
        deploy_id, _, entry = self.at_recovering()
        self.edit(deploy_id, "recovery", "deploymentOrigin", None)
        self.capture.points[entry] = replace(self.capture.points[entry], origin=None)
        self.assertIs(self.handoff(deploy_id), Refusal.LOST, "a capture without its recorded origin stays lost")
        self.setUp()
        deploy_id, _, entry = self.at_recovering()
        self.capture.points.pop(entry)
        self.assertIs(self.assertNothingWritten(lambda: self.handoff(deploy_id)), Refusal.LOST, "no recovery point")
        self.setUp()
        deploy_id, _, entry = self.at_recovering()
        point = self.capture.points[entry]

        class Unreadable(dict):  # A Recovery whose revisions cannot be read.
            def __getitem__(self, name):
                raise OSError("the store went away")
        for name, answer, reason in (
                ("raising", None, "capture-unknown"), ("malformed", object(), "capture-unknown"),
                ("unreadable", replace(point, revisions=Unreadable(point.revisions)), "capture-unproved")):
            with self.subTest(answer=name):
                answered = []

                def observe(entry, answer=answer):
                    answered.append(name)
                    if answer is None:
                        raise RuntimeError("the capture port is down")
                    return answer
                with patch.object(self.capture, "observe", observe):  # This case's answer only.
                    self.assertUnknown(lambda: self.handoff(deploy_id), reason)
                self.assertEqual(answered, [name], "the answer under test is the one the check got")
        self.assertEqual(self.handoff(deploy_id), self.handoff(deploy_id), "the real port is back")
        self.assertIs(type(self.handoff(deploy_id)), apply.Handoff)

    def test_no_settings_are_read_so_broken_settings_never_block_a_restore(self):
        moved = {**CONFIG, "deploymentRepositoryUrl": "https://github.com/example-oss/elsewhere"}
        missing = {key: value for key, value in CONFIG.items() if key != "deploymentRepositoryUrl"}
        for shape in ({}, {"deployment": Prior.ABSENT, "origin": None}):
            for name, settings in (("changed URL", moved), ("missing URL", missing), ("invalid", {"fleet": 1}),
                                   ("unreadable file", None)):
                with self.subTest(deployment="absent" if shape else "present", settings=name):
                    self.setUp()
                    deploy_id, captured, _ = self.at_recovering(**shape)
                    self.config = settings  # What a reader would get now, if anything read the settings.
                    with patch.object(executor, "read_inventory_config", side_effect=Invalid("fixture")) as reader, \
                            patch.object(executor, "check_inventory", side_effect=Invalid("fixture")) as checker:
                        self.assertEqual(self.handoff(deploy_id), captured)
                    self.assertEqual((reader.call_count, checker.call_count), (0, 0), "never asked")

    def test_the_origin_is_proved_by_the_point_the_journal_and_the_frozen_target(self):
        elsewhere = "https://github.com/example-oss/elsewhere"
        for side in ("point", "journal", "target"):
            with self.subTest(differs=side):
                self.setUp()
                deploy_id, _, entry = self.at_recovering()
                if side == "point":
                    self.capture.points[entry] = replace(self.capture.points[entry], origin=elsewhere)
                elif side == "journal":
                    self.edit(deploy_id, "recovery", "deploymentOrigin", digest(remote_key(elsewhere)))
                else:  # Synthetic: the frozen target names another repository than the point and the journal.
                    self.edit(deploy_id, "target", "deployment.repository", elsewhere)
                self.assertIs(self.assertNothingWritten(lambda: self.handoff(deploy_id)), Refusal.LOST)

    def test_forward_apply_still_refuses_a_changed_url(self):
        deploy_id, captured = self.captured(artefacts=ARTEFACTS)
        self.config = {**CONFIG, "deploymentRepositoryUrl": "https://github.com/example-oss/elsewhere"}
        for admit, refusal in ((False, Refusal.LOST), (True, Refusal.REVOKED)):
            with self.subTest(admit=admit):
                self.assertIs(apply.captured_handoff(self.db, self.get(deploy_id), self.ports, admit=admit,
                                                     config=self.config, clock=self.clock), refusal)
        self.config = CONFIG
        self.assertEqual(apply.captured_handoff(self.db, self.get(deploy_id), self.ports, config=self.config,
                                                clock=self.clock), captured)
        guard = FakeGuard()  # A Refusal of either kind is never a handoff the apply driver can use.
        for refusal in Refusal:
            guard.handoff = lambda deploy, admit, refusal=refusal: refusal
            driver = apply.Driver(self.db, deploy_id, apply.Ports(guard, FakeApply(guard), Identities(guard)),
                                  self.clock)
            self.assertNotIsInstance(driver.assess(self.get(deploy_id), started=False), apply.Handoff)

    def changing(self, deploy_id, change):
        """The capture port's answer comes after change has moved the deploy record."""
        real = self.capture.observe

        def answering(entry):
            self.db.execute(change, (deploy_id,))
            self.db.commit()
            return real(entry)
        self.capture.observe = answering

    CHANGES = (("state", "UPDATE deploys SET state='failed', failure='apply' WHERE id=?"),
               ("attempts", "UPDATE deploys SET attempts=attempts+1 WHERE id=?"),
               ("recovery", "UPDATE deploys SET recovery=json_set(recovery, '$.dataPoint', 'dp-elsewhere-0001') "
                            "WHERE id=?"))

    def test_a_record_that_changes_while_the_port_answers_is_unknown_never_lost(self):
        for name, change in self.CHANGES:
            for live in ("good", "mismatched", "missing", "corrupt quiesce step", "corrupt capture step"):
                with self.subTest(change=name, live=live):
                    self.setUp()
                    deploy_id, _, entry = self.at_recovering()
                    if live == "mismatched":
                        self.capture.points[entry] = replace(self.capture.points[entry], handle="rp-elsewhere-0001")
                    elif live == "missing":
                        self.capture.points.pop(entry)
                    elif live.startswith("corrupt"):
                        self.db.execute("UPDATE deploy_steps SET evidence='{' WHERE deploy=? AND step=?",
                                        (deploy_id, f"{live.split()[1]}:{entry}"))
                        self.db.commit()
                    deploy = self.get(deploy_id)
                    if live == "corrupt quiesce step":  # No generation, so no port is asked: the record changed
                        # since the caller read it, as it can at any moment before the check reads it again.
                        self.db.execute(change, (deploy_id,))
                        self.db.commit()
                    else:
                        self.changing(deploy_id, change)
                    writes = [] if live == "corrupt quiesce step" else [(change, (deploy_id,))]
                    self.assertUnknown(lambda: apply.recovery_handoff(
                        self.db, deploy, Ports(self.quiet, self.capture), clock=self.clock), "record-changed",
                        writes=writes)

    def test_a_retry_after_the_record_comparison_but_before_the_journal_steps_are_read_is_unknown(self):
        for name, change in self.CHANGES:
            with self.subTest(change=name):
                self.setUp()
                deploy_id, _, entry = self.at_recovering()
                deploy, recorded = self.get(deploy_id), executor.Driver.recorded_capture

                def retried(driver, *args, change=change):  # Another writer moves the deploy just as the steps
                    self.db.execute(change, (deploy_id,))   # are read, after every earlier comparison.
                    self.db.commit()
                    return recorded(driver, *args)
                with patch.object(executor.Driver, "recorded_capture", retried):
                    self.assertUnknown(lambda: apply.recovery_handoff(
                        self.db, deploy, Ports(self.quiet, self.capture), clock=self.clock), "record-changed",
                        writes=[(change, (deploy_id,))])

    def undo(self, deploy_id, seen):
        """A change undone at once: recovering, verifying and recovering again, by the store's own transitions."""
        deploys.transition(self.db, deploy_id, S.VERIFYING, expected=S.RECOVERING.value, clock=self.clock)
        deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.VERIFYING.value, clock=self.clock,
                           failure="apply")
        seen.append(self.snapshot())

    def test_a_change_undone_during_the_check_is_unknown(self):
        for where in ("while the port answers", "as the steps are read"):
            with self.subTest(where=where):
                self.setUp()
                deploy_id, _, entry = self.at_recovering()
                deploy, seen = self.get(deploy_id), []
                if where == "while the port answers":
                    real = self.capture.observe
                    hook = patch.object(self.capture, "observe", lambda entry: (self.undo(deploy_id, seen),
                                                                                 real(entry))[1])
                else:
                    recorded = executor.Driver.recorded_capture
                    hook = patch.object(executor.Driver, "recorded_capture", lambda driver, *args: (
                        self.undo(deploy_id, seen), recorded(driver, *args))[1])
                with hook, self.assertRaises(executor.Unknown) as raised:
                    apply.recovery_handoff(self.db, deploy, Ports(self.quiet, self.capture), clock=self.clock)
                after = self.get(deploy_id)
                self.assertEqual(str(raised.exception), "record-changed")
                self.assertTrue(executor.unchanged(after, deploy), "every compared field is as it was")
                self.assertEqual((after["version"], self.snapshot()), (deploy["version"] + 2, seen[0]),
                                 "only the version moved, and the check wrote nothing")
                self.assertEqual(apply.recovery_handoff(self.db, after, Ports(self.quiet, self.capture),
                                                        clock=self.clock), self.handoff(deploy_id), "read again: ok")

    def test_at_applying_a_version_alone_does_not_change_the_answer(self):
        deploy_id, captured = self.captured(artefacts=ARTEFACTS)
        deploy = self.get(deploy_id)
        self.changing(deploy_id, "UPDATE deploys SET version=version+1 WHERE id=?")  # Synthetic: only the version.
        self.assertEqual(apply.captured_handoff(self.db, deploy, self.ports, config=self.config, clock=self.clock),
                         captured, "apply compares the record's fields, as before")

    def test_at_applying_a_record_that_changes_while_the_port_answers_is_still_lost(self):
        for name, change in self.CHANGES:
            with self.subTest(change=name):
                self.setUp()
                deploy_id, _ = self.captured(artefacts=ARTEFACTS)
                deploy = self.get(deploy_id)
                self.changing(deploy_id, change)
                self.assertIs(executor.verified_capture(self.db, deploy, self.ports, admit=False, config=self.config,
                                                        clock=self.clock), Refusal.LOST)

    def test_every_other_state_is_unknown_and_nothing_is_written(self):
        deploy_id, captured = self.captured(artefacts=ARTEFACTS)
        self.assertUnknown(lambda: self.handoff(deploy_id), "restore-state")
        self.assertEqual(apply.captured_handoff(self.db, self.get(deploy_id), self.ports, config=self.config,
                                                clock=self.clock), captured, "apply's own path is unchanged")
        deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.APPLYING.value, clock=self.clock,
                           failure="apply")
        self.assertIs(apply.captured_handoff(self.db, self.get(deploy_id), self.ports, config=self.config,
                                             clock=self.clock), Refusal.LOST, "nor does apply's accept recovering")
        deploy = self.get(deploy_id)
        for state in DeployState:
            if state is not S.RECOVERING:
                with self.subTest(state=state.value):  # Synthetic: the same record at every other state.
                    self.assertUnknown(lambda: executor.recovered_capture(
                        self.db, {**deploy, "state": state.value}, Ports(self.quiet, self.capture),
                        clock=self.clock), "restore-state")


class Contents(RestoreFixture):
    """The recovery point's contents beside its handle, settings, and the write set, in the restore intent."""

    def recovered(self, **shape):
        """A deploy at recovering with two artefacts, its handoff from recovery_handoff, and the intent from that."""
        deploy_id, _ = self.recovering(artefacts=ARTEFACTS, **shape)
        handoff = apply.recovery_handoff(self.db, self.get(deploy_id), self.ports, clock=self.clock)
        self.assertIs(type(handoff), apply.Handoff)
        intent = self.intent(deploy_id, handoff)
        self.assertIsNotNone(intent)
        return deploy_id, handoff, intent

    def test_the_recovery_contents_are_bound_in_the_id_and_the_record(self):
        deploy_id, handoff, original = self.recovered()
        recovery = self.get(deploy_id)["recovery"]
        bound = {key: original.record()[key] for key in ("recovery", "dataPoint", "artefacts", "configDigest")}
        self.assertEqual(bound, {"recovery": recovery["handle"], "dataPoint": recovery["dataPoint"],
                                 "artefacts": list(ARTEFACTS), "configDigest": recovery["configDigest"]})
        for field, value in (("handle", "rp-elsewhere-0001"), ("dataPoint", "dp-elsewhere-0001"),
                             ("artefacts", ["rs:artefact-0003"]), ("artefacts", list(ARTEFACTS[::-1])),
                             ("configDigest", "e" * 64)):
            with self.subTest(field=field, value=value):  # Synthetic: the journal (and handoff) agree on another.
                self.edit(deploy_id, "recovery", field, value)
                agreeing = replace(handoff, recovery=value) if field == "handle" else handoff
                changed = self.intent(deploy_id, agreeing)
                self.assertNotEqual(changed.id, original.id)
                key = "recovery" if field == "handle" else field
                self.assertEqual(changed.record()[key], value)
                self.edit(deploy_id, "recovery", field, recovery[field])
                self.assertEqual(self.intent(deploy_id, handoff).id, original.id, "and back again")

    def test_missing_or_malformed_recovery_contents_are_refused(self):
        deploy_id, handoff, _ = self.recovered()
        for field, value in (("dataPoint", None), ("dataPoint", "dp"), ("dataPoint", "/var/lib/point"),
                             ("dataPoint", 7), ("configDigest", None), ("configDigest", "short"),
                             ("configDigest", "E" * 64), ("artefacts", None), ("artefacts", []),
                             ("artefacts", "rs:artefact-0001"), ("artefacts", ["rs:artefact-0001", "bad id"]),
                             ("artefacts", [f"rs:artefact-{n:04d}" for n in range(executor.ARTEFACTS + 1)])):
            with self.subTest(field=field, value=value):
                original = self.get(deploy_id)["recovery"][field]
                self.edit(deploy_id, "recovery", field, value)  # None removes it.
                self.assertIsNone(self.intent(deploy_id, handoff))
                self.edit(deploy_id, "recovery", field, original)

    def test_settings_are_refused(self):
        with patch.object(executor, "unsupported", lambda *_: None):  # Synthetic: admitted before start refused it.
            deploy_id, handoff = self.recovering(settings=True, artefacts=ARTEFACTS)
        given = apply.recovery_handoff(self.db, self.get(deploy_id), self.ports, clock=self.clock)
        self.assertEqual(given, handoff, "the point and the write set hold settings, and the capture check holds")
        self.assertIsNone(self.intent(deploy_id, given), "but the intent refuses them")
        self.setUp()
        deploy_id, handoff, _ = self.recovered()
        self.edit(deploy_id, "phase_inputs", "writes.settings", ["engineer.example"])  # Synthetic: write set alone.
        self.assertIsNone(self.intent(deploy_id, handoff))

    def test_an_absent_checkout_naming_another_repository_or_other_components_is_refused(self):
        deploy_id, handoff, _ = self.recovered(deployment=Prior.ABSENT, origin=None)
        elsewhere = apply.DeploymentRevision(remote_key("https://github.com/example-oss/elsewhere"), Prior.ABSENT)
        self.assertIsNone(self.intent(deploy_id, replace(handoff, deployment=elsewhere)))
        self.setUp()
        deploy_id, handoff, _ = self.recovered()
        self.edit(deploy_id, "phase_inputs", "writes.components", list(WRITTEN[:-1]))  # Synthetic.
        self.assertIsNone(self.intent(deploy_id, handoff))

    def test_the_intent_from_recovering_equals_the_one_from_applying(self):
        deploy_id, captured = self.recovering(artefacts=ARTEFACTS)
        self.reopen()
        recovered = apply.recovery_handoff(self.db, self.get(deploy_id), self.ports, clock=self.clock)
        self.assertEqual(self.intent(deploy_id, recovered), self.intent(deploy_id, captured))
        intent = self.intent(deploy_id, recovered)
        port = Unneeded()
        self.assertIs(retirement.retire_once(self.db, deploy_id, port, intent.handoff, intent.id, intent.pins,
                                             "lease-0001", self.clock, check=lambda: retirement.Result.READY,
                                             restore=True), retirement.Result.READY)
        evidence = json.loads(self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                              (deploy_id, f"service-identities-off:restore:{intent.entry}"))
                              .fetchone()[0])
        self.assertEqual((evidence["intent"], evidence["revisions"]), (intent.id, intent.selected))


class Room(RestoreFixture):
    """A point is taken only if its restore can always save its intent's record (executor.restore_record_size)."""

    # The settings must configure subspace; beside it, three names as long as COMPONENT_NAME allows.
    LONGEST = tuple(sorted((*WRITTEN, *(letter * 63 + "0" for letter in "abc"))))

    def deploy_with(self, names):
        """A submitted deploy selecting names and the deployment, with the settings configuring them."""
        if names == WRITTEN:
            return self.submit(self.ready(selected(settings=False)))[0]
        inputs = {"components": {name: {"repository": f"https://github.com/example-oss/{name[:8]}", "commit": "a" * 40}
                                 for name in (*names, "irc")},
                  "deployment": {"repository": CONFIG["deploymentRepositoryUrl"], "commit": "f" * 40}}
        self.config = {**CONFIG, "components": {name: {} for name in names}}
        return self.submit(self.ready(inputs), config=self.config)[0]

    def shaped(self, names, spare):
        """A capture shape whose restore record leaves exactly RESTORE_MARGIN + spare bytes of a step's evidence."""
        writes = executor.WriteSet(names, True, ())
        room = deploys.EVIDENCE_LIMIT - executor.RESTORE_MARGIN - spare

        def size(handle, point, artefacts):
            return executor.restore_record_size("fleet", writes, {
                "handle": handle, "dataPoint": point, "artefacts": list(artefacts), "configDigest": "d" * 64,
                "revisions": dict.fromkeys(names, "b" * 40)})
        for count in range(executor.ARTEFACTS, 0, -1):  # Grow the handle, then the data point, to fill it exactly.
            artefacts = tuple(f"rs:{index:02d}" + "x" * 195 for index in range(count))
            extra = room - size("rp-hhhhh", "dp-ppppp", artefacts)
            if 0 <= extra <= 2 * 192:
                handle, point = "rp-" + "h" * (5 + min(extra, 192)), "dp-" + "p" * (5 + max(extra - 192, 0))
                self.assertEqual(size(handle, point, artefacts), room)
                return {"handle": handle, "data_point": point, "artefacts": artefacts}
        self.fail("no shape fits exactly")

    def compact(self, value):
        return len(json.dumps(value, sort_keys=True, separators=(",", ":")).encode())

    def test_the_largest_accepted_point_gives_a_record_mark_step_saves_and_one_byte_more_is_refused(self):
        for names in (WRITTEN, self.LONGEST):
            for spare, expected in ((0, Outcome.APPLYING), (-1, Outcome.FAILED)):
                with self.subTest(longest=max(map(len, names)), spare=spare):
                    self.setUp()
                    deploy_id = self.deploy_with(names)
                    self.capture.shape = self.shaped(names, spare)
                    self.assertIs(self.advance(deploy_id), expected)
                    entry = self.entry(deploy_id)
                    if expected is Outcome.FAILED:
                        unwound = self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                                  (deploy_id, f"unwind:{entry}")).fetchone()[0]
                        self.assertEqual(json.loads(unwound)["reason"], "capture-oversized")
                        self.assertNotIn("applying", self.get(deploy_id)["phase"], "never applied")
                        self.assertEqual(self.get(deploy_id)["previous"], None)
                        self.assertFalse(self.quiesce.paused)
                        continue
                    deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.APPLYING.value,
                                       clock=self.clock, failure="apply")
                    handoff = apply.recovery_handoff(self.db, self.get(deploy_id), self.ports, clock=self.clock)
                    intent = self.intent(deploy_id, handoff)
                    record = intent.record()
                    self.assertEqual(self.compact(record), deploys.EVIDENCE_LIMIT - executor.RESTORE_MARGIN)
                    padding = executor.RESTORE_MARGIN - len(',"driver":""')  # All the driver may add, and no more.
                    deploys.step(self.db, deploy_id, f"restore:{entry}", clock=self.clock)
                    self.assertTrue(deploys.mark_step(self.db, deploy_id, f"restore:{entry}", StepState.RUNNING,
                                                      evidence={**record, "driver": "x" * padding},
                                                      clock=self.clock))

    def test_the_size_worked_out_at_capture_is_the_intents_record(self):
        for names, shape in ((WRITTEN, {}), (WRITTEN, {"deployment": Prior.ABSENT, "origin": None}),
                             (self.LONGEST, {})):
            with self.subTest(longest=max(map(len, names)), shape=shape):
                self.setUp()
                deploy_id = self.deploy_with(names)
                self.capture.shape = {**shape, "artefacts": ARTEFACTS}
                self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
                deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.APPLYING.value, clock=self.clock,
                                   failure="apply")
                deploy = self.get(deploy_id)
                intent = self.intent(deploy_id, apply.recovery_handoff(self.db, deploy, self.ports,
                                                                       clock=self.clock))
                step = json.loads(self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                                  (deploy_id, f"capture:{self.entry(deploy_id)}")).fetchone()[0])
                _, writes = executor.frozen(deploy["phase_inputs"])
                self.assertEqual(executor.restore_record_size(deploy["scope"], writes, step),
                                 self.compact(intent.record()), "the two stay in step")
        self.setUp()  # Unmanaged: the same shape without a deployment.
        deploy_id, handoff = self.recovering(selects=False, artefacts=ARTEFACTS)
        deploy, intent = self.get(deploy_id), self.intent(deploy_id, handoff)
        step = json.loads(self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                          (deploy_id, f"capture:{self.entry(deploy_id)}")).fetchone()[0])
        self.assertEqual(executor.restore_record_size(deploy["scope"], executor.frozen(deploy["phase_inputs"])[1],
                                                      step), self.compact(intent.record()))

    def test_a_point_already_journalled_is_refused_when_the_deploy_resumes_at_capturing(self):
        deploy_id = self.deploy_with(WRITTEN)
        self.capture.shape = self.shaped(WRITTEN, -1)
        move = executor.Driver.move

        def refusing(driver, deploy, state, **fields):  # The first move to applying is refused (another writer).
            return False if state is S.APPLYING else move(driver, deploy, state, **fields)
        with patch.object(executor.Driver, "roomy", lambda *_: None), patch.object(executor.Driver, "move", refusing):
            self.advance(deploy_id)  # Synthetic: taken and journalled as a point before this check existed.
        entry = self.entry(deploy_id)
        self.assertEqual((self.get(deploy_id)["state"], self.steps(deploy_id)[f"capture:{entry}"]),
                         ("capturing", "done"))
        self.assertIs(self.advance(deploy_id), Outcome.FAILED)
        unwound = self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                  (deploy_id, f"unwind:{entry}")).fetchone()[0]
        self.assertEqual(json.loads(unwound)["reason"], "capture-oversized")
        self.assertNotIn("applying", self.get(deploy_id)["phase"])

    def test_an_oversized_point_at_recovering_still_gives_its_handoff(self):
        deploy_id = self.deploy_with(WRITTEN)
        self.capture.shape = self.shaped(WRITTEN, -40)
        with patch.object(executor.Driver, "roomy", lambda *_: None):  # Synthetic: applied before this check.
            self.assertIs(self.advance(deploy_id), Outcome.APPLYING)
        deploys.transition(self.db, deploy_id, S.RECOVERING, expected=S.APPLYING.value, clock=self.clock,
                           failure="apply")
        self.assertIs(type(apply.recovery_handoff(self.db, self.get(deploy_id), self.ports, clock=self.clock)),
                      apply.Handoff)


if __name__ == "__main__":
    unittest.main()
