#!/usr/bin/env python3
"""The Engineer's last-pass status record."""

from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))
from engineer_model import CompletedPass, GATEWAY, HeldPass, INSTALLER_HELD, LastPass, ScanResult  # noqa: E402


class LastPassTest(unittest.TestCase):
    def test_completed_and_deferred_status_round_trip(self):
        completed = LastPass.completed(100, ScanResult({GATEWAY: True}, {}, None, {}, sampled_at=None), 8)
        deferred = LastPass.held(100, 90)
        self.assertEqual(completed.to_status(), {"at": 100, "checks": {GATEWAY: True}, "faults": [], "lastRunID": 8})
        self.assertEqual(deferred.to_status(), {"at": 100, "deferred": INSTALLER_HELD, "heldSince": 90,
                                               "checks": {}, "faults": []})
        for last in (completed, deferred):
            self.assertEqual(LastPass.from_status(last.to_status()), last)
        self.assertTrue(completed.healthy(GATEWAY, 8))
        self.assertFalse(completed.healthy(GATEWAY, 9))
        self.assertIsInstance(deferred, HeldPass)
        self.assertFalse(CompletedPass(101, {GATEWAY: True}, (), 0).healthy(GATEWAY, 8))

    def test_malformed_status_does_not_prove_health(self):
        self.assertIsNone(LastPass.from_status(None))
        for status in ({}, {"at": True}, {"at": 100, "checks": {GATEWAY: 1}},
                       {"at": 100, "faults": {}}, {"at": 100, "deferred": None}, {"at": 100, "heldSince": "90"}):
            with self.subTest(status=status), self.assertRaises(ValueError):
                LastPass.from_status(status)


if __name__ == "__main__":
    unittest.main()
