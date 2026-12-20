"""Verification evidence, fresh diagnoses and ladder expiry in the same repair pass."""

import sqlite3
import subprocess
import unittest
from unittest.mock import patch

from engineer_fakes import Fixture, FleetVM, GATEWAY, OTHER, fault, unit_of
import engineer
import engineer_journal as keys
import engineer_model as model
import engineer_probes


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
                  f"Id={GATEWAY}\nActiveState=active\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\n".encode())
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8, output=output)) as run:
            self.assertEqual(fleet.unsteady(scan, [GATEWAY, OTHER, absent]),
                             dict.fromkeys((GATEWAY, absent), "stability unverified"))
        run.assert_called_once()

    def test_timeout_on_a_timer_job_line_ending_does_not_confirm_its_definition(self):
        output = b"Id=example.timer\nActiveState=active\n\nId=example.service\nLoadState=loaded\n"
        fleet = engineer.Fleet(self.job.config)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8, output=output)):
            blocks = fleet.show_all(["example.service", "example.timer"], engineer.PROPERTIES)
        self.assertEqual(set(blocks), {"example.timer"})
        fault = engineer_probes.classify("example.service", blocks.get("example.service", {}), 1000, True)
        self.assertIs(fault.action, engineer.Action.OBSERVE)

    def test_an_alias_uses_the_block_with_its_canonical_id(self):
        alias = "example-alias.service"
        output = f"Id={OTHER}\nActiveState=inactive\n\nId={GATEWAY}\nNames={GATEWAY} {alias}\nActiveState=active\n"
        fleet = engineer.Fleet(self.job.config, run=lambda *args, **_: subprocess.CompletedProcess(args, 1, output))
        blocks = fleet.show_all([alias, OTHER], "ActiveState")
        self.assertEqual(blocks[alias]["Id"], GATEWAY)
        self.assertEqual(blocks[alias]["ActiveState"], "active")
        self.assertEqual(blocks[OTHER]["ActiveState"], "inactive")

    def test_loaded_service_without_an_active_state_is_not_healthy(self):
        found = engineer_probes.classify(GATEWAY, {"LoadState": "loaded"}, 1000, False)
        self.assertEqual((found.key, found.action), (GATEWAY, engineer.Action.OBSERVE))

    def test_malformed_live_inventory_is_a_config_fault_not_removal_evidence(self):
        inventory = self.path / "units"
        vm = FleetVM(self.path)

        def run(*args, **kwargs):
            if args[-2:] == ("/usr/bin/cat", str(engineer.ETC / "units")):
                return engineer.command("/usr/bin/cat", inventory, **kwargs)
            return vm.run(*args, **kwargs)

        self.job.fleet = engineer.Fleet(self.job.config, run=run, irc_probe=lambda _: True)
        self.job.reapplies.fleet = self.job.fleet
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 2, 900, 'unresolved')", (GATEWAY,))
        for invalid in (b"truncated.service\xff\n", b"subspace-test\n", b"./invalid.service\n"):
            with self.subTest(invalid=invalid):
                inventory.write_bytes(b"subspace-test.socket\n" + invalid)
                scan = self.job.fleet.scan()
                self.assertIsNone(scan.listed)
                self.assertIn(model.CONFIG, scan.faults)
                self.passes(1000)
                self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=?", (GATEWAY,)), [(2,)])
        inventory.write_bytes(b"subspace-test.socket\n")  # Valid but outside the repair scope.
        scan = self.job.fleet.scan()
        self.assertEqual(scan.listed, frozenset())
        self.assertNotIn(model.CONFIG, scan.faults)
        self.passes(1001)
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=?", (GATEWAY,)), [])

    def test_removal_during_restart_backoff_survives_a_busy_repair_and_gives_a_reinstall_a_fresh_restart(self):
        self.fleet.works[engineer.Action.RESTART] = False
        self.fleet.faults[GATEWAY] = fault()
        self.passes(1000)
        self.assertEqual(self.rows("SELECT action, after FROM retry WHERE target=?", (GATEWAY,)), [("restart", 1060)])
        self.fleet.units.remove(GATEWAY)
        self.fleet.faults.pop(GATEWAY)
        self.fleet.faults[OTHER] = fault(OTHER)
        self.fleet.status = engineer.RepairStatus.BUSY
        self.passes(1001)
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], "installer lock held")
        self.assertEqual(self.rows("SELECT action FROM retry WHERE target=?", (GATEWAY,)), [])
        self.fleet.status = None
        self.fleet.faults.pop(OTHER)
        self.fleet.units.append(GATEWAY)
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.works[engineer.Action.RESTART] = True
        self.passes(1002)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs WHERE target=? ORDER BY id", (GATEWAY,)),
                         [("restart", "unresolved"), ("restart", "restored")])
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=?", (GATEWAY,)), [(1,)])

    def test_removal_clears_cooldown_in_the_same_transaction_as_settlement(self):
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 2, 2000, 'unresolved')", (OTHER,))
        old_watch, new_watch = model.runs(OTHER), model.runs(GATEWAY)
        self.db.execute("INSERT INTO retry VALUES (?, 'watch', 1, 2000, 'observed')", (old_watch,))
        self.fleet.faults[new_watch] = fault(new_watch, engineer.Action.WATCH)
        run = self.job.journal.begin(fault(), [GATEWAY])
        self.fleet.units.remove(OTHER)
        scan = self.fleet.scan()
        self.db.execute("""CREATE TRIGGER blocked_watch BEFORE INSERT ON runs WHEN new.action='watch'
                         BEGIN SELECT raise(ABORT, 'fixture'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.job.settle(run, scan)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.rows("SELECT target, after FROM retry ORDER BY target"), [(OTHER, 2000), (old_watch, 2000)])
        self.assertEqual(self.rows("SELECT run FROM reports"), [])
        self.assertEqual(self.novel, [])
        self.db.execute("DROP TRIGGER blocked_watch")
        self.assertIs(self.job.settle(run, scan), model.Outcome.RESTORED)
        self.assertEqual(self.rows("SELECT target FROM retry ORDER BY target"), [(GATEWAY,), (new_watch,)])

    def test_a_lease_lost_during_verification_leaves_the_reapply_pending(self):
        vm = FleetVM(self.path)
        vm.gateway_properties = "LoadState=bad-setting\nActiveState=inactive\n"

        def lose_lease(_):
            vm.leased = False  # The acknowledged helper exits before the verification can commit.

        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lose_lease, spawn=vm.spawn)
        self.job = engineer.Engineer(self.db, fleet, self.job.config, self.inbox.connect, lambda: self.now)
        self.passes(1000)
        name = unit_of(self.db, 1)
        self.passes(1001)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.rows("SELECT target FROM retry"), [])
        self.assertEqual(self.rows("SELECT run FROM reports"), [])
        self.assertIn(name, vm.reapplies, "do not unload a reapply whose settlement rolled back")
        fleet.sleep = lambda _: None
        self.passes(1002)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        self.assertNotIn(name, vm.reapplies)

if __name__ == "__main__":
    unittest.main()
