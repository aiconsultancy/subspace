#!/usr/bin/env python3
"""The Engineer's last-pass status record."""

from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))
from engineer_model import GATEWAY, LastPass  # noqa: E402


class LastPassTest(unittest.TestCase):
    def test_completed_and_deferred_status_round_trip(self):
        completed = LastPass(100, {GATEWAY: True}, ())
        deferred = LastPass(100, deferred="installer lock held", held_since=90)
        self.assertEqual(completed.to_status(), {"at": 100, "checks": {GATEWAY: True}, "faults": []})
        self.assertEqual(deferred.to_status(), {"at": 100, "deferred": "installer lock held", "heldSince": 90})
        for last in (completed, deferred):
            self.assertEqual(LastPass.from_status(last.to_status()), last)
        self.assertTrue(completed.healthy(GATEWAY, 100))
        self.assertFalse(completed.healthy(GATEWAY, 101))
        self.assertFalse(deferred.healthy(GATEWAY, 100))

    def test_malformed_status_does_not_prove_health(self):
        self.assertIsNone(LastPass.from_status(None))
        for status in ({}, {"at": True}, {"at": 100, "checks": {GATEWAY: 1}},
                       {"at": 100, "faults": {}}, {"at": 100, "deferred": None}, {"at": 100, "heldSince": "90"}):
            with self.subTest(status=status), self.assertRaises(ValueError):
                LastPass.from_status(status)


if __name__ == "__main__":
    unittest.main()
