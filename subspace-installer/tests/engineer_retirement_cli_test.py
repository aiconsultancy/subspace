"""Contract between the installer and the pinned API's retirement CLI."""

from contextlib import contextmanager
from dataclasses import replace
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_apply import DeploymentRevision, Handoff  # noqa: E402
from engineer_retirement import Retire, Revisions  # noqa: E402
from engineer_retirement_cli import RetirementCLI, state  # noqa: E402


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
