"""Adapter tests for the executor's per-entry maintenance pause."""

from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_drain as drain
from engineer_deploy_executor import Owned, Pause, observe, owned

ENTRY = "a" * 16
OTHER = "b" * 16


class FleetDrainTests(unittest.TestCase):
    def setUp(self):
        self.markers = {}
        self.fail_after_claim = None
        self.idle = self.enterContext(patch.object(drain.fleet_checkout, "local_work_idle", return_value=True))
        self.enterContext(patch.object(drain.fleet_drain, "drain_source", return_value="drain.ts"))
        self.port = drain.FleetDrain("bun", "source", "gateway", "database", {"officer": {}}, {"irc"})
        self.enterContext(patch.object(self.port.pause, "request", side_effect=self.request))

    def request(self, user, action, phase="draining"):
        if action == "read":
            return self.markers.get(user)
        if action == "claim":
            if user in self.markers:
                raise OSError("another owner")
            row = self.port.pause.record
            self.markers[user] = [row["runID"], row["pid"], row["startedAt"]]
            if self.fail_after_claim == user:
                raise subprocess.TimeoutExpired("claim", 15)
        else:
            del self.markers[user]

    def test_waits_for_work_and_only_releases_its_own_generation(self):
        self.assertIs(self.port.observe(ENTRY), Pause.NONE)
        self.port.apply(ENTRY)
        self.idle.return_value = False
        self.assertIs(self.port.observe(ENTRY), Pause.PARTIAL)
        self.idle.return_value = True
        first = self.port.observe(ENTRY)
        self.assertIsInstance(first, Owned)
        self.assertTrue(owned(first))
        self.port.apply(ENTRY)
        self.port.undo(OTHER)
        self.assertEqual(self.port.observe(ENTRY), first)
        self.port.undo(ENTRY)
        self.port.undo(ENTRY)
        self.assertFalse(self.markers)
        self.port.apply(ENTRY)
        self.assertNotEqual(self.port.observe(ENTRY), first)

    def test_missing_officer_does_not_strand_gateway(self):
        self.port.apply(ENTRY)
        fc = drain.fleet_drain

        def missing(user, action, phase="draining"):
            if user == "officer":
                return fc.drain_request("/bin/bun", "source", user, action, None)
            return self.request(user, action, phase)

        self.port.pause.request.side_effect = missing
        with patch.object(fc.pwd, "getpwnam", side_effect=KeyError), self.assertRaises(fc.Invalid):
            self.port.undo(ENTRY)
        self.assertEqual(list(self.markers), ["officer"])

    def test_lost_claim_reply_releases_every_confirmed_marker(self):
        self.fail_after_claim = "officer"
        with self.assertRaises(subprocess.TimeoutExpired):
            self.port.apply(ENTRY)
        self.assertFalse(self.markers)
        self.assertIs(self.port.observe(ENTRY), Pause.NONE)

    def test_another_owner_is_never_released_on_a_partial_claim(self):
        def race(user, action, phase="draining"):
            if action == "claim" and user == "officer":
                self.assertIn("gateway", self.markers)
                self.markers[user] = ["foreign", 1, 2]
            return self.request(user, action, phase)
        self.port.pause.request.side_effect = race
        with self.assertRaises(OSError):
            self.port.apply(ENTRY)
        self.assertEqual(self.markers, {"officer": ["foreign", 1, 2]})

    def test_partial_loss_during_drain_is_unknown_and_cannot_pass_verification(self):
        self.port.apply(ENTRY)
        self.idle.side_effect = lambda *_: bool(self.markers.pop("gateway"))
        self.assertIsNone(observe(self.port, ENTRY))
        self.port.undo(ENTRY)
        self.assertFalse(self.markers)

    def test_lost_release_reply_and_missing_markers_allow_new_entries(self):
        self.port.apply(ENTRY)
        def lost(user, action, phase="draining"):
            result = self.request(user, action)
            if action == "write":
                raise subprocess.TimeoutExpired("release", 15)
            return result
        self.port.pause.request.side_effect = lost
        self.port.undo(ENTRY)
        self.port.apply(OTHER)
        self.markers.clear()
        self.assertIs(self.port.observe(OTHER), Pause.NONE)
        self.port.apply(ENTRY)
        self.assertTrue(owned(self.port.observe(ENTRY)))

    def test_bun_is_the_direct_unprivileged_child_with_the_participants_home(self):
        account = SimpleNamespace(pw_uid=42, pw_gid=43, pw_dir="/example")
        fc = drain.fleet_drain
        with patch.object(fc.pwd, "getpwnam", return_value=account), patch.object(fc.os, "getgrouplist", return_value=[43]), \
                patch.object(fc.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="null")) as run:
            self.assertIsNone(fc.drain_request("/bin/bun", "source", "officer", "read", None))
        args, kwargs = run.call_args
        self.assertEqual(args[0][0], "/bin/bun")
        self.assertEqual((kwargs["user"], kwargs["group"], kwargs["env"]["HOME"]), (42, 43, "/example"))

    def test_timeout_and_process_loss_do_not_prove_a_pause(self):
        self.port.apply(ENTRY)
        self.idle.return_value = False
        with patch.object(drain.fleet_drain.time, "monotonic", return_value=self.port.pause.deadline):
            self.assertIsNone(observe(self.port, ENTRY))
            self.idle.return_value = True
            self.assertIsNone(observe(self.port, ENTRY))
        with patch.object(drain.fleet_drain.os, "getpid", return_value=-1):
            self.assertIsNone(observe(self.port, ENTRY))
            self.port.undo(ENTRY)
        self.assertEqual(len(self.markers), 2)


if __name__ == "__main__":
    unittest.main()
