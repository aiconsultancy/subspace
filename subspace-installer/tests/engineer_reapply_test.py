"""The Engineer's fleet-wide repairs, its locked installer reapply, timer jobs and refused IRC reports."""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_reapply as reapply  # noqa: E402
import irc_client  # noqa: E402
from engineer_test import GATEWAY, TIMER, FakeFleet, Inbox, fault  # noqa: E402
from irc_client import IrcSettings  # noqa: E402

Action, Outcome = engineer.Action, engineer.Outcome
INSTALLER = Path(__file__).resolve().parents[1]
OTHER = "example-other.service"


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.inbox = Inbox()
        self.fleet = FakeFleet(self.inbox)
        self.fleet.units.append(OTHER)
        self.now = 1000
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        irc = IrcSettings(host="irc.example.com", port=6697, tls=True, account="example-engineer",
                          password="fixture-password", channel="#example-fleet")
        config = engineer.EngineerConfig(self.path, str(self.path / "fleet.json"), 15, irc, None,
                                         tuple(self.fleet.units), ())
        self.job = engineer.Engineer(self.db, self.fleet, config, self.inbox.connect, lambda: self.now)
        self.novel = []
        self.job.novel_fault = self.novel.append

    def rows(self, query):
        return self.db.execute(query).fetchall()

    def passes(self, *times):
        for self.now in times:
            self.job.check()


class FleetWideTest(Fixture):
    def test_two_units_share_one_reapply_and_keep_their_own_ladders(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), OTHER: fault(OTHER, Action.REAPPLY)})
        self.fleet.after_reapply = lambda: self.fleet.faults.update({OTHER: fault(OTHER, Action.REAPPLY)})
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        (target, observed, outcome, verification), = self.rows(
            "SELECT target, observed, outcome, verification FROM runs WHERE action='reapply'")
        self.assertEqual((target, observed, outcome), ("fleet", f"{OTHER}, {GATEWAY}", "unresolved"))
        self.assertEqual(json.loads(verification)["units"], {OTHER: "unresolved", GATEWAY: "restored"})
        self.assertIn(f"not restored: {OTHER}", self.inbox.messages[0])
        # Only the unit the reapply did not restore escalates. The gateway was seen healthy, so its ladder is fresh.
        self.assertEqual([(item.key, item.action) for item in self.novel], [(OTHER, Action.ESCALATE)])
        self.assertEqual(self.rows(f"SELECT * FROM retry WHERE target='{GATEWAY}'"), [])
        self.assertEqual(self.rows("SELECT attempts, after FROM retry WHERE target='fleet'"), [(1, 1060)])
        # The fleet-wide cooldown holds the next reapply back, whichever unit needs it.
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1030)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.passes(1060)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)] * 2)

    def test_a_fleet_wide_daemon_reload_runs_once_for_every_unit_that_needs_it(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.RELOAD), OTHER: fault(OTHER, Action.RELOAD)})
        self.passes(1000)
        self.assertEqual(self.fleet.repairs, [(Action.RELOAD, None)])
        (target, action, outcome, verification), = self.rows("SELECT target, action, outcome, verification FROM runs")
        self.assertEqual((target, action, outcome), ("fleet", "reload", "restored"))
        self.assertEqual(json.loads(verification)["units"], {OTHER: "restored", GATEWAY: "restored"})

    def test_a_hung_reapply_leaves_later_passes_running_alerting_and_flushing(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung, self.inbox.up = True, False
        self.job.journal.queue_report(99, "Engineer #99: a report queued while IRC was down")
        self.db.commit()
        self.passes(1000)
        self.assertEqual(self.fleet.reapply, engineer.RUNNING)
        self.inbox.up = True
        self.passes(1060)
        self.assertEqual(self.inbox.messages, ["Engineer #99: a report queued while IRC was down"])
        self.passes(1000 + 31 * 60, 1000 + 40 * 60)
        self.assertEqual(self.job.journal.status("lastPass")["heldSince"], 1000)
        self.assertEqual(len(self.inbox.messages), 2)
        self.assertIn("installer reapply has not finished", self.inbox.messages[1])
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("started",)])
        self.fleet.reapply = 0
        self.passes(1000 + 41 * 60)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("unresolved",)])
        self.assertIsNone(self.job.journal.status(engineer.PENDING))

    def test_a_failed_timer_job_is_observed_once_and_never_repaired(self):
        job = "example-medical.service"
        props = {"LoadState": "loaded", "ActiveState": "failed", "Type": "oneshot", "TriggeredBy": TIMER}
        item = engineer.classify(job, props, now=1000)
        self.assertEqual((item.observed, item.action), ("failed", Action.OBSERVE))
        self.assertIsNone(engineer.classify(job, {**props, "ActiveState": "active"}, now=1000))
        self.assertEqual(engineer.classify(job, {**props, "TriggeredBy": ""}, now=1000).action, Action.RESTART)
        self.fleet.units.append(job)
        self.fleet.faults[job] = item
        self.passes(1000, 1060, 1200, 5000)
        self.assertEqual((self.fleet.repairs, self.novel), ([], [item]))
        self.assertEqual(len(self.inbox.messages), 1)
        self.assertEqual(self.rows("SELECT action FROM runs"), [("observe",)])


class RejectedReportTest(Fixture):
    def test_a_refused_report_is_queued_again_with_backoff_and_shown_in_status(self):
        self.fleet.faults[GATEWAY] = fault()

        def refuse(channel, message):
            self.inbox.messages.append(message)
            raise irc_client.IrcRejected("IRC rejected the command.")

        with patch.object(self.inbox, "announce", refuse):
            self.passes(1000, 1030)
        self.assertEqual(len(self.inbox.messages), 1, "not retried within its backoff")
        self.assertEqual(self.rows("SELECT state FROM reports"), [("queued",)])
        self.assertEqual(engineer.Journal.summary_at(self.path / "engineer.sqlite3")["ircRejected"],
                         {"at": 1000, "failures": 1, "retryAfter": 1060})
        self.passes(1060)
        self.assertEqual(self.rows("SELECT state FROM reports"), [("sent",)])
        self.assertIsNone(self.job.journal.status(engineer.REJECTED))

    def test_a_server_error_rejects_and_a_closed_link_is_unconfirmed(self):
        client, server = socket.socketpair()
        with client, server:
            connection = irc_client.IRC(client)
            with connection.stream:
                server.sendall(b":localhost 404 bot #fleet :Cannot send to channel\r\nERROR :Closing link\r\n")
                with self.assertRaises(irc_client.IrcRejected):
                    connection.wait(lambda *_: False, ("404",))
                with self.assertRaises(irc_client.IrcError) as closed:
                    connection.wait(lambda *_: False, ("404",))
                self.assertNotIsInstance(closed.exception, irc_client.IrcRejected)


class ReapplyUnitTest(unittest.TestCase):
    """engineer_reapply.py in a temporary tree, with its locks and the installed manifest there too."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.tree = self.path / "checkout"
        self.installer = self.tree / "subspace-installer"
        (self.installer / "lib").mkdir(parents=True)
        shutil.copy(INSTALLER / "lib/payload.py", self.installer / "lib/payload.py")
        (self.installer / "lib/payload.list").write_text(
            "install.sh - -\nlib/payload.list - -\nlib/payload.py - -\nlib/extra.js lib/extra.js 0644 optional\n")
        (self.installer / "install.sh").write_text("#!/bin/sh\n")
        manifest = self.path / "installer-payload.sha256"
        manifest.write_text("".join(f"{hashlib.sha256((self.installer / name).read_bytes()).hexdigest()}  {name}\n"
                                    for name in ("install.sh", "lib/payload.list", "lib/payload.py")))
        for name, value in (("MANIFEST", manifest), ("SETUP_LOCK", str(self.path / "setup.lock")),
                            ("INSTALL_LOCK", str(self.path / "install.lock")), ("ROOT", os.getuid())):
            patcher = patch.object(reapply, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def lstat_as_root_above(self, overrides=None):
        """os.lstat with everything above the tree root's and safe, as on a VM, and overrides (path: (uid, mode))."""
        real = os.lstat

        def fake(path):
            info = real(path)
            if Path(path) in (overrides or {}):
                uid, mode = overrides[Path(path)]
                return SimpleNamespace(st_uid=uid, st_mode=mode)
            if not Path(path).is_relative_to(self.tree):
                return SimpleNamespace(st_uid=os.getuid(), st_mode=stat.S_IFDIR | 0o755)
            return info
        return patch.object(reapply.os, "lstat", fake)

    def test_only_a_tree_root_alone_can_change_is_protected(self):
        unsafe = {self.tree: (os.getuid() + 1, stat.S_IFDIR | 0o755)}, {self.tree: (os.getuid(), stat.S_IFDIR | 0o775)}
        with self.lstat_as_root_above():
            self.assertTrue(reapply.protected(self.tree))
        for overrides in (*unsafe, {self.installer / "install.sh": (os.getuid(), stat.S_IFLNK | 0o777)},
                          {self.installer / "lib/payload.py": (os.getuid(), stat.S_IFREG | 0o666)}):
            with self.subTest(overrides=overrides), self.lstat_as_root_above(overrides):
                self.assertFalse(reapply.protected(self.tree))

    def test_the_payload_must_match_file_for_file_including_optional_files(self):
        self.assertTrue(reapply.matches(self.installer))
        (self.installer / "lib/extra.js").write_text("present here, not installed")
        self.assertFalse(reapply.matches(self.installer))
        (self.installer / "lib/extra.js").unlink()
        (self.installer / "install.sh").write_text("#!/bin/sh\necho changed\n")
        self.assertFalse(reapply.matches(self.installer))

    def main(self):
        """reapply.main, closing the lock descriptors it leaves open when it returns instead of running install.sh."""
        opened, lock = [], reapply.lock

        def tracked(path):
            opened.append(lock(path))
            return opened[-1]
        try:
            with patch.object(reapply, "lock", tracked):
                return reapply.main(str(self.tree), "/etc/example/fleet.json")
        finally:
            for descriptor in opened:
                os.close(descriptor)

    @contextmanager
    def held(self, path):
        with open(path, "w") as other:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def test_a_held_lock_refuses_before_checking(self):
        for lock in (reapply.SETUP_LOCK, reapply.INSTALL_LOCK):
            with self.subTest(lock=lock), self.held(lock), patch.object(reapply, "protected") as checked, \
                    self.assertRaises(SystemExit) as exit_:
                self.main()
            self.assertEqual(exit_.exception.code, 75)
            checked.assert_not_called()

    def test_an_upgrade_racing_the_check_waits_and_the_checked_tree_runs_with_the_lock(self):
        raced = []

        def upgrade_during_check(installer):
            # An operator's install.sh upgrade arriving now cannot take the installer lock or change the payload.
            raced.append(subprocess.run(["flock", "-n", "-E", "75", reapply.INSTALL_LOCK, "true"]).returncode)
            return True

        def run(path, argv, environment):
            still_held = subprocess.run(["flock", "-n", "-E", "75", reapply.INSTALL_LOCK, "true"]).returncode
            raced.append((path, argv[1:], environment["SUBSPACE_INSTALL_LOCK_FD"], still_held))
            os.close(9)

        with self.lstat_as_root_above(), patch.object(reapply, "matches", upgrade_during_check), \
                patch.object(reapply.os, "execve", run):
            self.main()
        self.assertEqual(raced, [75, (self.installer / "install.sh", ["upgrade", "--no-wait", "--config",
                                                                      "/etc/example/fleet.json"], "9", 75)])
        for code, check in ((reapply.UNPROTECTED, "protected"), (reapply.MISMATCH, "matches")):
            with self.subTest(code=code), self.lstat_as_root_above(), patch.object(reapply, check, return_value=False):
                self.assertEqual(self.main(), code)

    def test_install_sh_keeps_a_lock_it_is_handed(self):
        script = (INSTALLER / "install.sh").read_text()
        function = re.search(r"^acquire_install_lock\(\) \{\n.*?^\}\n", script, re.S | re.M).group(0)
        lock = self.path / "install.lock"
        def shell(descriptor, call):
            # Descriptor 7 shares the lock, as the reapply's own descriptor does, so reopening 9 would not release it.
            body = (f"wait_for_install_lock=false\n{function}exec {descriptor}>{lock}; flock {descriptor}; "
                    f"exec 7>&{descriptor}\n{call}")
            return subprocess.run(["bash", "-c", body], capture_output=True, text=True)
        handed = shell(9, f"SUBSPACE_INSTALL_LOCK_FD=9 acquire_install_lock {lock} && echo kept")
        self.assertEqual((handed.returncode, handed.stdout), (0, "kept\n"))
        # Without the handover, the lock this shell holds on another descriptor refuses it, as any held lock would.
        taken = shell(8, f"acquire_install_lock {lock}")
        self.assertEqual(taken.returncode, 75)


if __name__ == "__main__":
    unittest.main()
