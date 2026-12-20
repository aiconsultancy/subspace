"""Verification evidence, fresh diagnoses and ladder expiry in the same repair pass."""

from contextlib import redirect_stderr
from io import StringIO
import sqlite3
import subprocess
import unittest
from unittest.mock import patch

from engineer_fakes import Fixture, GATEWAY, OTHER, fault
import engineer
import engineer_journal as keys
import engineer_model as model


class VerificationTests(Fixture):
    def test_reload_evidence_does_not_hide_the_stop_a_later_repair_observes(self):
        self.fleet.faults.update({GATEWAY: fault(action=engineer.Action.RELOAD), OTHER: fault(OTHER)})
        self.fleet.crashes.add(GATEWAY)
        repair = self.fleet.repair

        def repairs(item):
            result = repair(item)
            if item.key == OTHER:
                self.fleet.faults[GATEWAY] = fault(observed="stopped in the next scan")
            return result

        with patch.object(self.fleet, "repair", side_effect=repairs):
            self.passes(1000)
        self.assertEqual(self.fleet.repairs, [(engineer.Action.RELOAD, None), (engineer.Action.RESTART, OTHER),
                                               (engineer.Action.RESTART, GATEWAY)])
        self.assertEqual(self.rows("SELECT observed, outcome FROM runs WHERE target=? AND action='restart'", (GATEWAY,)),
                         [("stopped in the next scan", "unresolved")])
        last_pass = self.job.journal.status(keys.LAST_PASS)
        self.assertIn(GATEWAY, last_pass["faults"])
        self.assertFalse(last_pass["checks"][GATEWAY])

    def test_timeout_stdout_verifies_complete_blocks_but_not_truncated_or_missing_units(self):
        fleet = engineer.Fleet(self.job.config, sleep=lambda _: None)
        absent = "example-absent.service"
        before = {"ActiveState": "active", "NRestarts": "0", "StateChangeTimestampMonotonic": "1000000"}
        scan = model.ScanResult({}, {}, True, {}, properties=dict.fromkeys((GATEWAY, OTHER, absent), before))
        output = (f"Id={OTHER}\nActiveState=active\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\n\n"
                  f"Id={GATEWAY}\nActiveState=active\nNRestarts=0\nStateChangeTimestampMonotonic=100".encode())
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8, output=output)) as run:
            self.assertEqual(fleet.unsteady(scan, [GATEWAY, OTHER, absent]),
                             dict.fromkeys((GATEWAY, absent), "stability unverified"))
        run.assert_called_once()

    def test_removal_during_restart_backoff_gives_a_reinstall_a_fresh_restart(self):
        self.fleet.works[engineer.Action.RESTART] = False
        self.fleet.faults[GATEWAY] = fault()
        self.passes(1000)
        self.assertEqual(self.rows("SELECT action, after FROM retry WHERE target=?", (GATEWAY,)), [("restart", 1060)])
        self.fleet.units.remove(GATEWAY)
        self.fleet.faults.pop(GATEWAY)
        self.passes(1001)
        self.assertEqual(self.rows("SELECT action FROM retry WHERE target=?", (GATEWAY,)), [])
        self.fleet.units.append(GATEWAY)
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.works[engineer.Action.RESTART] = True
        self.passes(1002)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs WHERE target=? ORDER BY id", (GATEWAY,)),
                         [("restart", "unresolved"), ("restart", "restored")])
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=?", (GATEWAY,)), [(1,)])

    def test_removal_clears_cooldown_in_the_same_transaction_as_settlement(self):
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 2, 2000, 'unresolved')", (GATEWAY,))
        run = self.job.journal.begin(fault(), [GATEWAY])
        self.fleet.units.remove(GATEWAY)
        scan = self.fleet.scan()
        self.db.execute("CREATE TRIGGER blocked_delete BEFORE DELETE ON retry BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.job.settle(run, scan)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.rows("SELECT after FROM retry"), [(2000,)])
        self.db.execute("DROP TRIGGER blocked_delete")
        self.assertIs(self.job.settle(run, scan), model.Outcome.REMOVED)
        self.assertEqual(self.rows("SELECT target FROM retry"), [])

    def test_an_unexpected_failure_logs_a_traceback_and_is_not_invalid_input(self):
        with patch.object(self.fleet, "scan", side_effect=TypeError("fixture bug")), redirect_stderr(StringIO()) as errors:
            self.passes(1000)
        self.assertIn("Traceback", errors.getvalue())
        self.assertIn("TypeError: fixture bug", errors.getvalue())
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"), [(model.PASS_CHECK, "observed")])
        self.assertNotIn("fixture bug", self.inbox.messages[0])


if __name__ == "__main__":
    unittest.main()
