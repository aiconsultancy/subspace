"""Verification evidence, fresh diagnoses and ladder expiry in the same repair pass."""

import sqlite3
import subprocess
import unittest
from unittest.mock import patch

from engineer_fakes import Fixture, FleetVM, GATEWAY, OTHER, TIMER, fault, unit_of
import engineer
import engineer_journal as keys
import engineer_model as model
from engineer_model import Action
import engineer_probes
import engineer_reapplier as reapplier


class VerificationTests(Fixture):
    def test_timeout_after_pid_one_takes_restart_does_not_restore_an_activating_unit(self):
        vm = FleetVM(self.path)
        vm.config["units"] = [GATEWAY, TIMER]
        vm.gateway_properties = "LoadState=loaded\nActiveState=failed\nNeedDaemonReload=yes\n"
        vm.unit_properties[TIMER] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
        sleeps = []

        def run(*args, **kwargs):
            result = vm.run(*args, **kwargs)
            if "daemon-reload" in args:
                # The reload starts it, but the second sample sees it failed again.
                vm.unit_properties[GATEWAY] = ("LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                                               "StateChangeTimestampMonotonic=1000000\n")
                vm.restarts_after[GATEWAY] = (1, "LoadState=loaded\nActiveState=failed\n")
            if "restart" in args:
                self.assertEqual(args[-1], GATEWAY)
                vm.gateway_properties = ("LoadState=loaded\nActiveState=activating\nNRestarts=0\n"
                                         "StateChangeTimestampMonotonic=1000000\n")
                return subprocess.CompletedProcess(args, engineer.COMMAND_TIMEOUT)
            return result

        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{TIMER}\n"
        fleet = engineer.Fleet(self.job.config, run=run, irc_probe=lambda _: True, sleep=sleeps.append)
        self.job.fleet = self.job.reapplies.fleet = fleet
        self.passes(1000)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs ORDER BY id"),
                         [("reload", "unresolved"), ("start", "restored"), ("restart", "unresolved")])
        self.assertEqual(sleeps, [engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS] * 3)
        self.assertEqual(self.rows("SELECT action, outcome FROM retry WHERE target=? ORDER BY action", (GATEWAY,)),
                         [("reload", "unresolved"), ("restart", "unresolved")])
        self.assertFalse(self.job.journal.status(keys.LAST_PASS)["checks"][GATEWAY])

    def test_a_repair_that_could_not_launch_is_not_treated_as_possibly_applied(self):
        fleet = engineer.Fleet(self.job.config)
        with patch.object(subprocess, "run", side_effect=FileNotFoundError):
            repair = fleet.repair(fault())
        self.assertIs(repair.status, model.RepairStatus.FAILED)
        self.assertFalse(repair.needs_stability_check)

    def test_a_skipped_unit_with_carried_stability_failure_blocks_fleet_expiry(self):
        before = self.fleet.scan().with_stability_failures({GATEWAY: fault()})
        self.fleet.skipped.add(GATEWAY)
        scan = self.fleet.scan().carrying(before)
        self.db.execute("INSERT INTO retry VALUES (?, 'reload', 1, 900, 'unresolved')", (model.FLEET,))
        self.job.expire(scan)
        self.assertNotIn(GATEWAY, scan.units)
        self.assertEqual(self.rows("SELECT target FROM retry"), [(model.FLEET,)])

    def test_systemd_run_escapes_only_the_service_argv_and_keeps_the_receipt_path_literal(self):
        root = self.path / "${HOME}-%n"
        name = f"{model.REAPPLY}-1-1000.service"
        tree, config = root / "$USER", str(root / "%i.json")
        argv = reapplier.launch_argv(name, tree, config, root)
        self.assertIn("--unit=" + name, argv)
        self.assertEqual(argv[-3:], (f"{self.path}/$${{HOME}}-%%n/$$USER",
                                     f"{self.path}/$${{HOME}}-%%n/%%i.json",
                                     f"{self.path}/$${{HOME}}-%%n/reapply/{name}.json"))
        self.assertEqual(reapplier.receipt_path(root, name), root / "reapply" / f"{name}.json")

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
            self.assertEqual(fleet.sample_stability(scan, [GATEWAY, OTHER, absent]),
                             ({OTHER}, dict.fromkeys((GATEWAY, absent), "stability unverified")))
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
            if args[-2:] == ("/usr/bin/cat", str(model.ETC / "units")):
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
        self.assertEqual((scan.listed, scan.units), (frozenset({"subspace-test.socket"}), {}))
        self.assertNotIn(model.CONFIG, scan.faults)
        self.passes(1001)
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=?", (GATEWAY,)), [])

    def test_a_template_is_listed_but_never_a_target_and_the_fleet_ladder_still_expires(self):
        template = "subspace-fleet-repo-refresh@.service"  # As the installer lists it.
        inventory = self.path / "units"
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False

        def run(*args, **kwargs):
            if args[-2:] == ("/usr/bin/cat", str(model.ETC / "units")):
                return engineer.command("/usr/bin/cat", inventory, **kwargs)
            return vm.run(*args, **kwargs)

        self.job.fleet = engineer.Fleet(self.job.config, run=run, irc_probe=lambda _: True)
        self.job.reapplies.fleet = self.job.fleet
        instance = "example@.hidden.service"
        inventory.write_text(f"{GATEWAY}\n{template}\n{instance}\n")
        scan = self.job.fleet.scan()
        self.assertEqual((set(scan.units), scan.listed), ({GATEWAY, instance}, frozenset({GATEWAY, template, instance})))
        self.assertFalse(scan.gone(template), "listed, so never removed")
        self.assertEqual(engineer.targets([GATEWAY, template, instance]), (GATEWAY, instance), "the startup inventory too")
        self.db.execute("INSERT INTO retry VALUES (?, 'reapply', 1, 900, 'unresolved')", (model.FLEET,))
        self.db.commit()
        self.passes(1000)
        self.assertEqual(self.rows("SELECT * FROM retry WHERE target=?", (model.FLEET,)), [])
        self.assertFalse(any(template in " ".join(map(str, args)) for args in vm.commands
                             if "show" in args or "restart" in args), "never probed or repaired")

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
            self.job.accept_settlement(run, scan, scan)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.rows("SELECT target, after FROM retry ORDER BY target"), [(OTHER, 2000), (old_watch, 2000)])
        self.assertEqual(self.rows("SELECT run FROM reports"), [])
        self.assertEqual(self.novel, [])
        self.db.execute("DROP TRIGGER blocked_watch")
        self.assertIs(self.job.accept_settlement(run, scan, scan), model.Outcome.RESTORED)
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

    def test_a_later_repair_that_verifies_the_unit_supersedes_its_earlier_stability_failure(self):
        """A reload finds A unstable; after the timer's repair A is seen failed and restarted in the same pass, and
        passes both samples: each run settles from its own verification, so the reload is unresolved and the restart
        restored."""
        self.fleet.faults[GATEWAY] = fault(action=Action.RELOAD)
        self.fleet.faults[TIMER] = fault(TIMER, Action.START)
        self.fleet.crashes.add(GATEWAY)
        verify = self.fleet.verify

        def verify_then_restart(action, repair, units):
            scan = verify(action, repair, units)
            if action is Action.RELOAD:  # The crash shows the unit failed again, and it is then stable.
                self.fleet.crashes.discard(GATEWAY)
                self.fleet.faults[GATEWAY] = fault()
            return scan

        with patch.object(self.fleet, "verify", side_effect=verify_then_restart):
            self.passes(1000)
        self.assertEqual(self.fleet.repairs, [(Action.RELOAD, None), (Action.START, TIMER), (Action.RESTART, GATEWAY)])
        self.assertEqual(self.rows("SELECT action, outcome FROM runs ORDER BY id"),
                         [("reload", "unresolved"), ("start", "restored"), ("restart", "restored")])
        self.assertTrue(self.job.journal.status(keys.LAST_PASS)["checks"][GATEWAY], "superseded in the pass too")

    def test_reconcile_never_settles_the_pending_reapply(self):
        reapply = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY),
                                         [GATEWAY])
        crashed = self.job.journal.begin(fault(TIMER, Action.START), [TIMER])
        self.assertEqual([run.id for run in self.job.journal.started_runs()], [crashed.id])
        scan = self.fleet.scan()
        with self.job.accepting(scan) as novel:
            novel.extend(self.job.reconcile(scan))
        self.assertEqual(self.rows("SELECT id FROM runs WHERE outcome='started'"), [(reapply.id,)])


if __name__ == "__main__":
    unittest.main()
