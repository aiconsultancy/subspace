"""Contract between the installer and the pinned API's retirement CLI."""

from contextlib import contextmanager
from dataclasses import replace
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_apply import DeploymentRevision, Handoff, Outcome, Ports, tick  # noqa: E402
from engineer_retirement import Retire, Revisions  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_deploy_guard_test import Crash, GENERATION, GuardFixture  # noqa: E402
from engineer_retirement_cli import Pinned, RetirementCLI, guarded_binding, state  # noqa: E402


class GuardedCommands(GuardFixture):
    def test_retirement_pin_lasts_through_the_committed_transition(self):
        events = []
        reply = dict(available=True, enabled=True, identities=1, active=1, activeKeys=1, receipt=None)

        def command(verb, *args):
            events.append(verb)
            if verb == "retire":
                reply.update(enabled=False, active=0, activeKeys=0, receipt=args[0])
            return json.dumps(reply).encode()

        @contextmanager
        def pin(handoff):
            events.append("enter")
            try:
                yield Pinned("d" * 64, "e" * 64, command)
            finally:
                events.append((self.state(), self.db.in_transaction, self.pause.holding,
                               self.contend(0), self.contend(1)))

        with self.held() as guard:
            identities = RetirementCLI(guarded_binding(guard, pin), lambda *_: False)
            self.installation.during = lambda: events.append("apply")
            self.assertIs(tick(self.db, self.deploy, Ports(guard, self.installation, identities), clock=self.clock),
                          Outcome.MIGRATING)
        self.assertEqual(events, ["enter", "retirement-status", "retire", "retirement-status", "retirement-status",
                                  "apply", ("migrating", False, True, False, False)])

    def test_retirement_refuses_wrong_owner_pause_or_handoff_and_releases_on_failure(self):
        h = self.handoff(deploys.get(self.db, id=self.deploy, clock=self.clock), True)
        events = []

        @contextmanager
        def pin(handoff):
            events.append("enter")
            try:
                yield Pinned("a" * 64, "b" * 64, MagicMock())
            finally:
                events.append("exit")

        with self.held() as guard:
            lease = guard.lease()
            bind = guarded_binding(guard, pin)
            intent = Retire("a" * 32, lease, GENERATION, "e" * 64, None, h)

            def work():
                for wrong in (replace(intent, lease="other"), replace(intent, generation=None)):
                    with self.assertRaises(ValueError):
                        with bind(h, wrong):
                            self.fail()
                self.assertEqual(events, [])
                with bind(h, intent) as value:
                    self.assertIsInstance(value, Pinned)
                with self.assertRaises(RuntimeError):
                    value.run("retirement-status")
                with self.assertRaises(ValueError), bind(replace(h, recovery="other"), None):
                    self.fail()
                delayed.append(bind(h, intent))
                raise Crash()

            delayed = []
            with self.assertRaises(Crash):
                guard.guarded(lease, GENERATION, work)
            with self.assertRaises(RuntimeError), delayed[0]:
                self.fail()
            self.pause.generation = "lost"
            restore = replace(intent, generation=None)
            def recover():
                with bind(h, restore) as pinned:
                    self.assertIsInstance(pinned, Pinned)
                return True
            self.assertTrue(guard.guarded(lease, None, recover))
        self.assertEqual(events, ["enter", "exit", "enter", "exit"])


class Commands(unittest.TestCase):
    def setUp(self):
        self.pins = {"subspace": "a" * 40}
        self.handoff = Handoff("entry", "pause", "fleet", "b" * 64, "point", ("subspace",), self.pins)
        self.generation = "c" * 64
        self.recovery = "1" * 64
        self.calls = []
        self.reply = dict(available=True, identities=2, enabled=True, active=1, activeKeys=2, receipt=None)
        self.port = RetirementCLI(self.bind, lambda _, pins: pins == self.pins)
        self.intent = Retire("d" * 32, "lease", "pause", self.port.observe(self.handoff).binding, None, self.handoff)

    @contextmanager
    def bind(self, handoff, intent):
        self.assertEqual(self.handoff.entry, handoff.entry)
        if intent and intent.lease != "lease":
            raise ValueError("Lost lease")

        def command(*args):
            self.calls.append(args)
            if args[0] == "retire":
                self.assertEqual(intent.id, args[1])
            else:
                self.assertIsNone(intent)
            return json.dumps(self.reply).encode()

        yield self.generation, self.recovery, command

    def test_apply_and_restore_use_exact_pins_and_receipts(self):
        self.assertFalse(self.port.needed(self.handoff, Revisions(self.pins, None)))
        self.assertTrue(self.port.needed(self.handoff, Revisions({"subspace": "f" * 40}, None)))
        self.assertTrue(replace(self.port, compatible=lambda *_: 1).needed(self.handoff, Revisions(self.pins, None)))
        self.reply.update(enabled=False, active=0, activeKeys=0, receipt=self.intent.id)
        self.port.disable(self.intent)
        self.reply.update(receipt="e" * 32)
        self.port.disable(replace(self.intent, generation=None, previous=self.intent.id, id="e" * 32))
        self.assertEqual(self.calls, [("retirement-status",), ("retire", "d" * 32, "-"),
                                      ("retire", "e" * 32, "d" * 32)])

    def test_same_pins_do_not_prove_compatibility_of_the_restored_deployment(self):
        old = DeploymentRevision("example.com/site", "a" * 40)
        new = replace(old, commit="b" * 40)
        handoff = replace(self.handoff, deployment=old, desired_deployment=new)
        port = replace(self.port, compatible=lambda deployment, pins: deployment == new)
        self.assertNotEqual(Revisions(self.pins, old), Revisions(self.pins, new))
        self.assertFalse(port.needed(handoff, Revisions(self.pins, new)))
        self.assertTrue(port.needed(handoff, Revisions(self.pins, old)))

    def test_fence_change_never_issues_retire(self):
        for fields in (dict(generation="other"), dict(lease="expired"),
                       dict(previous="invalid"), dict(id="bad")):
            with self.assertRaises(ValueError):
                self.port.disable(replace(self.intent, **fields))
        with self.assertRaises(ValueError):
            self.port.disable(replace(self.intent, handoff=replace(self.handoff, recovery="other")))
        self.recovery = "2" * 64
        with self.assertRaises(ValueError):
            self.port.disable(self.intent)
        self.recovery = "1" * 64
        self.generation = "f" * 64
        with self.assertRaises(ValueError):
            self.port.disable(self.intent)
        self.assertEqual(self.calls, [("retirement-status",)])

    def test_unconfirmed_writes_and_malformed_observations(self):
        with self.assertRaises(ValueError):
            self.port.disable(self.intent)
        self.reply.update(enabled=False, active=0, activeKeys=0, receipt="b" * 32)
        with self.assertRaises(ValueError):
            self.port.disable(self.intent)
        for fields in (dict(enabled=0), dict(activeKeys=False), dict(active=3), dict(active=-1),
                       dict(available=False), dict(receipt="invalid"), dict(extra="unexpected")):
            with self.assertRaises(ValueError):
                state("a" * 64, json.dumps({**self.reply, **fields}).encode())
        for data in (b"{}", b"null", b" " * 1025, b'{"active":1,"active":0}', b"not-json"):
            with self.assertRaises(ValueError):
                state("a" * 64, data)


if __name__ == "__main__":
    unittest.main()
