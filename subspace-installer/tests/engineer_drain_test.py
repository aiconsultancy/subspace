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
from engineer_deploy_guard_test import GENERATION, GuardFixture, Outcome

ENTRY = "a" * 16
OTHER = "b" * 16


class Markers(unittest.TestCase):
    """Each participant's marker as Stargate's read, claim and write would leave it."""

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


class FleetDrainTests(Markers):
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


FOREIGN = ["foreign-run", 1, 2]


class OwnershipTests(Markers):
    """owns, hold, the typed reasons and the read helper's framing (engineer_drain's module docstring)."""

    def mix(self, gateway, officer):
        """Each participant's read: "ours", None (no active marker), "foreign", or "error" (unreadable)."""
        ours = self.markers["gateway"]
        answers = {"gateway": gateway, "officer": officer}
        original = self.request

        def reading(user, action, phase="draining"):
            if action != "read":
                return original(user, action, phase)
            answer = answers[user]
            if answer == "error":
                raise subprocess.CalledProcessError(1, "bun")  # Stargate's unknown marker throws.
            return {"ours": ours, None: None, "foreign": FOREIGN}[answer]
        self.port.pause.request.side_effect = reading

    def test_owns_answers_for_every_mix_of_markers(self):
        self.port.apply(ENTRY)
        generation = self.port.pause.record["runID"]
        unknown = drain.fleet_drain.UnreadableRoster
        for gateway, officer, expected in (
                ("ours", "ours", True), ("ours", None, False), (None, "ours", False), (None, None, False),
                ("ours", "foreign", False), ("foreign", "ours", False), ("error", None, False),
                ("foreign", "error", False), ("error", "ours", unknown), ("ours", "error", unknown),
                ("error", "error", unknown)):
            with self.subTest(gateway=gateway, officer=officer):
                self.mix(gateway, officer)
                if expected is unknown:
                    with self.assertRaises(unknown):
                        self.port.owns(generation)
                else:
                    self.assertIs(self.port.owns(generation), expected)
        self.port.pause.request.side_effect = self.request
        self.assertIs(self.port.owns(generation), True)
        self.assertIs(self.port.owns("another-generation"), False, "never another generation")
        with patch.object(drain.os, "getpid", return_value=-1), self.assertRaises(drain.fleet_drain.DrainUnknown):
            self.port.owns(generation)
        self.port.undo(ENTRY)
        self.assertIs(self.port.owns(generation), False, "released: no record of it")

    def test_hold_gives_true_only_for_a_clear_true_and_never_hides_an_error(self):
        self.port.apply(ENTRY)
        generation = self.port.pause.record["runID"]
        with self.port.hold(generation) as held:
            self.assertIs(held, True)
        reads = []
        self.port.pause.request.side_effect = lambda user, action, phase="draining": (
            reads.append(user), self.request(user, action, phase))[1]
        with self.assertRaisesRegex(RuntimeError, "the work failed"):
            with self.port.hold(generation) as held:
                count = len(reads)
                raise RuntimeError("the work failed")
        self.assertEqual(len(reads), count, "nothing read or written on exit")
        self.mix("ours", None)
        with self.port.hold(generation) as held:
            self.assertIs(held, False)
        self.mix("ours", "error")
        with self.assertRaises(drain.fleet_drain.UnreadableRoster):
            with self.port.hold(generation):
                self.fail("never entered")

    def test_typed_reasons_name_no_account_path_or_output(self):
        fd = drain.fleet_drain
        self.port.apply(ENTRY)
        del self.markers["officer"]  # The officer's account removed its own marker.
        with self.assertRaises(fd.IncompleteDrain) as caught:
            self.port.observe(ENTRY)
        self.assertEqual(caught.exception.held, 1)
        self.setUp()
        self.port.apply(ENTRY)
        self.idle.return_value = False
        deadline = patch.object(fd.time, "monotonic", return_value=self.port.pause.deadline)
        with deadline, self.assertRaises(fd.ExpiredDrain):
            self.port.observe(ENTRY)
        self.mix("ours", "error")
        with self.assertRaises(fd.UnreadableRoster) as unreadable:
            self.port.observe(ENTRY)
        self.port.pause.request.side_effect = self.request

        def refusing(user, action, phase="draining"):
            if action == "write":
                raise subprocess.TimeoutExpired("write", 15)
            return self.request(user, action, phase)
        self.port.pause.request.side_effect = refusing
        with self.assertRaises(fd.IncompleteDrain) as release:
            self.port.undo(ENTRY)
        self.assertEqual(release.exception.held, 2, "neither participant released")
        for error in (caught.exception, unreadable.exception, release.exception):
            self.assertFalse([word for word in ("gateway", "officer", "drain.ts", "bun") if word in str(error)])

    def test_the_read_helpers_output_is_framed_strictly(self):
        fd = drain.fleet_drain
        account = SimpleNamespace(pw_uid=42, pw_gid=43, pw_dir="/example")
        cases = [("null\n", None), ('["run-1",7,9]\n', ["run-1", 7, 9]), ('  ["run-1", 7, 9]  ', ["run-1", 7, 9])]
        refused = ['["run-1",7,9] null', "", "{}", '["run-1",0,9]', '["run-1",true,9]', '["run-1",7]', '[1,7,9]',
                   'warning\n["run-1",7,9]', '["' + "r" * 101 + '",7,9]', " " * 5000 + "null", "NaN"]
        with patch.object(fd.pwd, "getpwnam", return_value=account), \
                patch.object(fd.os, "getgrouplist", return_value=[43]):
            for stdout, expected in cases + [(text, fd.UnreadableRoster) for text in refused]:
                with self.subTest(stdout=stdout[:30]), patch.object(fd.subprocess, "run", return_value=
                                                                    subprocess.CompletedProcess([], 0, stdout=stdout)):
                    if expected is fd.UnreadableRoster:
                        with self.assertRaises(fd.UnreadableRoster):
                            fd.drain_request("/bin/bun", "source", "officer", "read", None)
                    else:
                        self.assertEqual(fd.drain_request("/bin/bun", "source", "officer", "read", None), expected)

    def test_a_malformed_marker_is_unknown(self):
        self.port.apply(ENTRY)
        generation = self.port.pause.record["runID"]
        self.mix("ours", "error")  # drainState gives "unknown", so the helper throws and exits non-zero.
        with self.assertRaises(drain.fleet_drain.UnreadableRoster):
            self.port.observe(ENTRY)
        with self.assertRaises(drain.fleet_drain.UnreadableRoster):
            self.port.owns(generation)
        self.assertIsNone(observe(self.port, ENTRY), "unknown: the executor moves nothing")

    def test_a_foreign_live_marker_after_a_repair(self):
        self.markers["officer"] = FOREIGN  # Someone else's live run, left by a repair.
        with self.assertRaisesRegex(drain.fleet_drain.Invalid, "already in progress"):
            self.port.apply(ENTRY)
        self.assertEqual(self.markers, {"officer": FOREIGN}, "nothing claimed, the other run untouched")
        del self.markers["officer"]  # It ends.
        self.port.apply(ENTRY)
        generation = self.port.pause.record["runID"]
        self.markers["officer"] = FOREIGN  # A repair replaced our marker with a live foreign one.
        self.assertIs(self.port.owns(generation), False, "lost, not unknown")
        with self.assertRaises(drain.fleet_drain.IncompleteDrain):
            self.port.observe(ENTRY)
        self.port.undo(ENTRY)  # Only ours is released, confirmed by reads; the foreign marker stays.
        self.assertEqual(self.markers, {"officer": FOREIGN})
        self.assertIsNone(self.port.pause.record)


class LostPauseTests(GuardFixture):
    """The real adapter under the deployment guard and apply driver: an account's edit of its own marker during the
    effect is not prevented, but apply asks guard.fenced again in assess before it settles, so it goes to recovery."""

    def setUp(self):
        super().setUp()
        self.markers = {}
        self.enterContext(patch.object(drain.fleet_checkout, "local_work_idle", return_value=True))
        self.enterContext(patch.object(drain.fleet_drain, "drain_source", return_value="drain.ts"))
        self.port = drain.FleetDrain("bun", "source", "gateway", "database", {"officer": {}}, {"irc"})
        self.enterContext(patch.object(self.port.pause, "request", side_effect=self.request))
        self.port.pause.claim(GENERATION, "0123456789abcdef")  # Under the guard tests' generation.
        self.port.generation = GENERATION  # What the fixture installation compares with the intent.
        self.pause = self.installation.pause = self.port

    def request(self, user, action, phase="draining"):
        if action == "read":
            return self.markers.get(user)
        record = self.port.pause.record
        if action == "claim":
            self.markers[user] = [record["runID"], record["pid"], record["startedAt"]]
        else:
            self.markers.pop(user, None)

    def test_the_pause_held_through_the_effect_settles(self):
        self.assertIs(self.tick(), Outcome.MIGRATING)
        self.assertEqual(self.state(), "migrating")

    def test_an_account_deleting_its_own_marker_during_the_effect_goes_to_recovery(self):
        self.installation.during = lambda: self.markers.pop("officer")
        self.assertIs(self.tick(), Outcome.RECOVERING)
        self.assertEqual((self.state(), len(self.installation.applied)), ("recovering", 1))

    def test_an_unreadable_marker_after_the_effect_blocks_and_settles_nothing(self):
        def unreadable():
            self.port.pause.request.side_effect = lambda user, action, phase="draining": (_ for _ in ()).throw(
                subprocess.CalledProcessError(1, "bun")) if action == "read" else self.request(user, action, phase)
        self.installation.during = unreadable
        self.assertIs(self.tick(), Outcome.BLOCKED)
        self.assertEqual(self.state(), "applying", "unknown moves nothing")


if __name__ == "__main__":
    unittest.main()
