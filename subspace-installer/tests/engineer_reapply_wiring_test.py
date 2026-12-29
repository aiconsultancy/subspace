"""How an Engineer pass's steps fit together around its reapply: the stored run, the lease, the recorded pass,
expiry and the sweep."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal as keys  # noqa: E402
import engineer_model as model  # noqa: E402
import engineer_reapplier as reapplier  # noqa: E402
from engineer_fakes import GATEWAY, OTHER, Fixture, FleetVM, fault, reapply_props, reapply_unit, unit_of  # noqa: E402
from engineer_reapply_test import kind  # noqa: E402

Action, Outcome, RepairStatus = engineer.Action, engineer.Outcome, engineer.RepairStatus


class PassWiringTest(Fixture):
    """How a pass's steps fit together: the stored run, the lease, the recorded pass, expiry and the sweep."""

    def test_the_launched_unit_is_named_from_the_run_as_stored_however_the_clock_moves(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        ticks = iter(range(1000, 2000))
        self.job.journal.clock = lambda: next(ticks)  # A second passes with every reading.
        self.job.check()
        self.assertEqual(list(self.fleet.reapplies), [unit_of(self.db, 1)])

    def test_a_finished_reapply_is_verified_and_committed_under_one_lease_and_released_before_reports(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        committed, sent, settle, announce = [], [], self.job.journal.write_settlement, self.inbox.announce
        with patch.object(self.job.journal, "write_settlement",
                          lambda *a, **k: (committed.append(self.fleet.leased), settle(*a, **k))), \
                patch.object(self.inbox, "announce", lambda *a: (sent.append(self.fleet.leased), announce(*a))):
            self.passes(1000)
        self.assertEqual((self.fleet.verified_leased, committed, sent), ([True], [True], [False]))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_a_free_lock_ends_a_held_episode_and_contention_later_in_the_pass_starts_a_fresh_one(self):
        self.db.execute("INSERT INTO status VALUES (?, '0'), (?, '0')", (keys.HELD_SINCE, keys.HELD_ALERTED))
        self.db.commit()  # An earlier episode, already reported.
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.status = engineer.RepairStatus.BUSY  # Free when checked, then held by the repair's time.
        self.passes(1000)
        self.assertEqual(self.job.journal.status(keys.HELD_SINCE), 1000)
        self.fleet.status, self.fleet.busy = None, True
        self.passes(1000 + 31 * 60, 1000 + 32 * 60)
        self.assertEqual(len(self.inbox.messages), 1, "the fresh episode is reported, once")
        self.assertIn("held for 31 min", self.inbox.messages[0])

    def test_a_free_lease_between_two_installers_gives_the_second_its_own_episode(self):
        self.fleet.busy = True  # Installer A.
        self.passes(1000, 1000 + 31 * 60)
        self.assertIn("held for 31 min", self.inbox.messages[-1])
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        name = unit_of(self.db, run.id)
        self.fleet.reapplies[name] = engineer.Repair(engineer.RepairStatus.APPLIED)
        self.fleet.receipts[name] = {"started": True}
        self.fleet.busy, self.fleet.faults[OTHER] = False, fault(OTHER)
        self.fleet.units.append(OTHER)
        self.fleet.status = engineer.RepairStatus.BUSY  # Installer B, after the settlement's lease found it free.
        with patch.object(self.fleet, "installer_lock", return_value=engineer.LockState.HELD):
            self.passes(3000)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=?", (run.id,)), [("restored",)])
        self.assertEqual(self.job.journal.status(keys.HELD_SINCE), 3000, "B's own episode")
        self.fleet.status, self.fleet.busy = None, True
        self.passes(3000 + 31 * 60)
        self.assertEqual(sum("held for 31 min" in message for message in self.inbox.messages), 2)

    def test_an_unavailable_lease_holds_the_pending_reapply_visibly_without_counting_as_held(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        self.fleet.lease_unavailable = True
        for now in (1060, 1000 + 31 * 60, 1000 + 32 * 60):
            self.passes(now)
            last = self.job.journal.status(keys.LAST_PASS)
            self.assertEqual((last["deferred"], last["installerLock"], last["reapplyRun"]),
                             (f"{reapplier.LEASE_UNAVAILABLE}: fixture", "free", 1))
            self.assertIsNone(self.job.journal.status(keys.HELD_SINCE), "an unavailable lease is no contention")
        # The once-per-run overdue alert, with the lease's reason.
        alerts = [message for message in self.inbox.messages if "reapply #1 pending for" in message]
        self.assertEqual(len(alerts), 1, self.inbox.messages)
        self.assertIn(reapplier.LEASE_UNAVAILABLE, alerts[0])
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=1"), [("started",)])
        self.fleet.lease_unavailable = False
        self.passes(1000 + 33 * 60)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=1"), [("restored",)])

    def test_a_lock_taken_before_the_lease_defers_the_settlement(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        self.fleet.lease_refused = True  # Free when checked, taken before the lease.
        self.passes(1060)
        self.assertEqual((self.rows("SELECT outcome FROM runs"), self.fleet.verified_leased), ([("started",)], []))
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], "installer lock held")
        self.fleet.lease_refused = False
        self.passes(1120)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_each_held_episode_is_reported_once_and_the_held_time_ends_when_the_lock_is_seen_free(self):
        self.fleet.busy = True
        self.passes(1000, 1000 + 31 * 60, 1000 + 32 * 60)
        self.fleet.busy = False
        self.passes(3000)
        self.assertIsNone(self.job.journal.status(keys.HELD_SINCE))
        self.fleet.busy = True
        self.passes(4000, 4000 + 31 * 60)
        self.assertEqual(len(self.inbox.messages), 2)
        self.assertTrue(all("impact: not checked" in message for message in self.inbox.messages))

    def test_a_held_reapply_seen_with_a_free_lock_ends_a_held_episode(self):
        self.db.execute("INSERT INTO status VALUES (?, '500')", (keys.HELD_SINCE,))
        self.db.commit()
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        self.fleet.reapplies[unit_of(self.db, run.id)] = reapplier.WAITING
        self.passes(1000)
        self.assertIsNone(self.job.journal.status(keys.HELD_SINCE))
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], "installer reapply running")

    def test_the_fleet_backoff_expires_once_no_unit_is_faulty_whatever_else_is(self):
        self.db.execute("INSERT INTO retry VALUES ('fleet', 'reapply', 3, 999, 'restored', 0)")
        self.db.commit()
        job = "example-medical.service"
        self.fleet.units.append(job)
        self.fleet.faults.update({engineer.IRC_CHECK: engineer.Fault(engineer.IRC_CHECK, "unreachable", "fixture"),
                                  model.runs(job): engineer.Fault(model.runs(job), "failed", "fixture", Action.WATCH)})
        self.fleet.faults[OTHER] = fault(OTHER, Action.OBSERVE, "unit unavailable")
        self.passes(1000)
        self.assertEqual(self.fleet_backoff(), [("reapply", 3, 999)], "a unit is still faulty")
        del self.fleet.faults[OTHER]
        self.passes(1060)
        self.assertEqual(self.fleet_backoff(), [], "only IRC and a timer job's run are")

    def test_the_sweep_unloads_finished_units_but_never_the_pending_runs(self):
        earlier = reapply_unit(1, 500)  # The same run ID from an earlier journal, with another start.
        self.fleet.reapplies = {earlier: engineer.Repair(engineer.RepairStatus.APPLIED),
                                reapply_unit(9, 900): reapplier.WAITING}
        self.passes(1000)
        self.assertEqual(list(self.fleet.reapplies), [reapply_unit(9, 900)])
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        self.fleet.reapplies[unit_of(self.db, run.id)] = engineer.Repair(engineer.RepairStatus.APPLIED)
        self.fleet.reapplies[earlier] = engineer.Repair(engineer.RepairStatus.APPLIED)
        self.job.reapplies.sweep()
        self.assertEqual(sorted(self.fleet.reapplies), sorted([reapply_unit(9, 900), unit_of(self.db, run.id)]))

    def test_sweep_stays_due_after_failed_discovery_or_unload_until_the_unit_is_gone(self):
        vm = FleetVM(self.path)
        orphan = reapply_unit(1, 500)
        vm.reapplies[orphan] = reapply_props(0)
        self.job.reapplies.fleet = engineer.Fleet(self.job.config, run=vm.run)
        vm.list_units_rc = model.COMMAND_TIMEOUT
        self.job.sweep_reapplies()
        self.assertIn(orphan, vm.reapplies, "a partial timed-out listing is not discovery")
        self.assertTrue(self.job.sweep_due)

        vm.list_units_rc, vm.unload_rc = 0, 1
        self.job.sweep_reapplies()
        self.assertIn(orphan, vm.reapplies)
        self.assertTrue(self.job.sweep_due)
        self.assertEqual(len(self.rows("SELECT id FROM runs WHERE target=?", (model.SWEEP_CHECK,))), 1)

        vm.unloads_on_error = True
        self.job.sweep_reapplies()
        self.assertNotIn(orphan, vm.reapplies)
        self.assertFalse(self.job.sweep_due, "a failed stop followed by confirmed absence completed the sweep")

    def test_a_finished_unit_is_unloaded_even_when_the_sweep_cannot_take_the_locks(self):
        finished, running = reapply_unit(1, 500), reapply_unit(9, 900)
        self.fleet.reapplies = {finished: engineer.Repair(engineer.RepairStatus.APPLIED), running: reapplier.WAITING}
        self.fleet.sweep_rc = model.BUSY  # An installer holds a lock: a later sweep can still find the staging.
        self.job.reapplies.sweep()
        self.assertEqual((self.fleet.swept, list(self.fleet.reapplies)), ([{running}], [running]))
        self.fleet.sweep_rc = 0
        self.job.reapplies.sweep()
        self.assertEqual((self.fleet.swept, list(self.fleet.reapplies)), ([{running}, {running}], [running]))

    def test_sweep_runs_until_one_completes_then_after_each_settlement_and_reports_a_failure_once(self):
        sweeps = lambda: len(self.fleet.swept)  # noqa: E731
        for rc in (model.UNSTAGED, model.SWEEP_INCOMPLETE, model.BUSY):
            self.fleet.sweep_rc = rc
            self.passes(self.now + 1)
        self.assertEqual(sweeps(), 3, "each free pass retries until a sweep completes")
        self.assertEqual(self.rows(f"SELECT observed, outcome FROM runs WHERE target='{model.SWEEP_CHECK}'"),
                         [(f"exit {model.UNSTAGED}", "observed")], "reported once; BUSY silently")
        self.assertEqual(self.job.journal.status(engineer.SWEEP_ERROR), engineer.SWEEP_UNFINISHED)
        self.fleet.sweep_rc = 0
        self.passes(1010, 1011)
        self.assertEqual(sweeps(), 4, "no sweep once one has completed")
        self.assertIsNone(self.job.journal.status(engineer.SWEEP_ERROR))
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.sweep_rc = model.UNSTAGED  # The sweep after this settlement fails, though an earlier one succeeded.
        self.passes(1020, 1030)
        self.assertEqual(sweeps(), 5, "one sweep for the settling pass, never two")
        self.assertEqual(self.job.journal.status(engineer.SWEEP_ERROR), engineer.SWEEP_UNFINISHED)
        self.passes(1040)
        self.assertEqual(sweeps(), 6, "still due: the earlier success does not clear it")
        self.fleet.sweep_rc = 0
        self.passes(1050, 1060)
        self.assertEqual(sweeps(), 7)
        self.assertIsNone(self.job.journal.status(engineer.SWEEP_ERROR))

    def test_a_timer_jobs_missing_or_invalid_definition_is_repaired_and_its_failed_run_watched(self):
        job = "example-medical.service"
        # An unloaded job's definition takes the same ladder as any unit's: a reload first, when systemd asks.
        for props, expected in (({"LoadState": "not-found", "ActiveState": "inactive"}, ("not-found", Action.REAPPLY)),
                                ({"LoadState": "bad-setting", "ActiveState": "inactive", "Type": "oneshot"},
                                 ("bad-setting", Action.REAPPLY)),
                                ({"LoadState": "bad-setting", "ActiveState": "failed", "NeedDaemonReload": "yes"},
                                 ("failed", Action.RELOAD))):
            with self.subTest(props=props):
                item = kind(job, props, True)
                self.assertEqual((item.observed, item.action), expected)
        failed = {"LoadState": "loaded", "ActiveState": "failed", "Type": "oneshot"}
        self.assertIs(kind(job, failed, True).action, Action.WATCH)
        self.assertIsNone(kind(job, {**failed, "ActiveState": "active"}, True))


    def test_settlement_commits_what_is_true_under_the_lease(self):
        # The poll sees the unit gone with a start-only receipt (INTERRUPTED); before the lease, the receipt completes.
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung = True
        self.passes(1000)
        unit = unit_of(self.db, 1)
        del self.fleet.reapplies[unit]
        self.assertEqual(self.job.reapplies.poll(), reapplier.Settle(self.job.journal.pending(Action.REAPPLY),
                                                                     reapplier.INTERRUPTED))
        lease = self.fleet.lease

        def completed_in_between():
            self.fleet.receipts[unit] = {"started": True, "exit": 0}
            self.fleet.faults.pop(GATEWAY)
            return lease()

        with patch.object(self.fleet, "lease", side_effect=completed_in_between):
            self.passes(1100)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE action='reapply'")
        verification = json.loads(verification)
        self.assertEqual((outcome, verification["actionSucceeded"]), ("restored", True))
        self.assertNotIn("repairError", verification, "settled as completed, never as interrupted")

    def test_only_the_resolution_under_the_lease_settles_a_launch_the_poll_saw_unconfirmed(self):
        # The poll sees no unit and no receipt past the launch grace (NEVER_SHOWN); before the lease, the unit or a
        # completed receipt appears. Only what the lease sees commits: never an unconfirmed launch.
        for appeared in ("unit", "receipt"):
            with self.subTest(appeared=appeared):
                if appeared == "receipt":
                    self.setUp()  # A fresh journal and fleet.
                self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
                self.fleet.lost = True
                self.passes(1000)
                self.fleet.lost = False
                unit, run = unit_of(self.db, 1), self.job.journal.pending(Action.REAPPLY)
                self.now = 1000 + reapplier.LAUNCH_GRACE + 40
                self.assertEqual(self.job.reapplies.poll(), reapplier.Settle(run, reapplier.NEVER_SHOWN))
                lease = self.fleet.lease

                def appeared_in_between(appeared=appeared, unit=unit):
                    if appeared == "unit":
                        self.fleet.reapplies[unit] = reapplier.WAITING
                    else:
                        self.fleet.receipts[unit] = {"started": True, "exit": 0}
                        self.fleet.faults.pop(GATEWAY)
                    return lease()

                with patch.object(self.fleet, "lease", side_effect=appeared_in_between):
                    self.passes(self.now)
                self.assertIsNone(self.job.journal.status(keys.UNCONFIRMED_COUNT))
                self.assertEqual(self.rows("SELECT COUNT(*) FROM retry WHERE target='fleet'"),
                                 [(int(appeared == "receipt"),)], "no unconfirmed launch's cooldown")
                (outcome,), = self.rows("SELECT outcome FROM runs WHERE action='reapply'")
                if appeared == "unit":
                    self.assertEqual(outcome, "started")
                    self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], "installer reapply running")
                else:
                    self.assertEqual(outcome, "restored")

    def test_a_lease_unavailable_hold_is_timed_on_the_boot_clock_it_launched_from(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung, self.inbox.up = True, False
        self.elapsed = 5000
        self.passes(1000)
        self.fleet.reapplies[unit_of(self.db, 1)] = engineer.Repair(RepairStatus.APPLIED)
        self.fleet.lease_unavailable = True
        # Wall time says 31 minutes, the boot clock five: not yet pending too long.
        self.elapsed, self.now = 5000 + 5 * 60, 1000 + 31 * 60
        self.job.check()
        self.assertEqual(self.rows("SELECT COUNT(*) FROM runs WHERE target='fleet' AND action='observe'"), [(0,)])
        self.elapsed, self.now = 5000 + 31 * 60, 1000 + 32 * 60
        self.job.check()
        (observed,), = self.rows("SELECT observed FROM runs WHERE target='fleet' AND action='observe'")
        self.assertEqual(observed, "reapply #1 pending for 31 min")

    def test_a_lease_that_finds_the_locks_free_ends_a_held_episode_even_when_it_then_holds(self):
        self.db.execute("INSERT INTO status VALUES (?, '500')", (keys.HELD_SINCE,))
        self.db.commit()
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        name = unit_of(self.db, run.id)
        self.fleet.reapplies[name] = engineer.Repair(RepairStatus.APPLIED)
        self.fleet.receipts[name] = {"started": True, "exit": 0}
        lease = self.fleet.lease

        def unreadable_under_the_lease():
            self.fleet.receipts[name] = b"{"  # Torn: the run stays pending for another pass.
            return lease()

        with patch.object(self.fleet, "installer_lock", return_value=engineer.LockState.HELD), \
                patch.object(self.fleet, "lease", side_effect=unreadable_under_the_lease):
            self.passes(1000)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=?", (run.id,)), [("started",)])
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], reapplier.RECEIPT_UNREADABLE)
        self.assertIsNone(self.job.journal.status(keys.HELD_SINCE), "the lease saw both locks free")

    def test_a_held_reapply_is_timed_on_the_boot_clock_it_launched_from(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung, self.inbox.up = True, False
        self.elapsed = 5000
        self.passes(1000)
        # Wall time says 31 minutes, the boot clock five (the wall clock stepped): not yet held too long.
        self.elapsed, self.now = 5000 + 5 * 60, 1000 + 31 * 60
        self.job.check()
        self.assertEqual(self.rows("SELECT COUNT(*) FROM runs WHERE target='fleet' AND action='observe'"), [(0,)])
        # The boot clock reaches 31 minutes while wall time says 32: the alert names the boot clock's minutes.
        self.elapsed, self.now = 5000 + 31 * 60, 1000 + 32 * 60
        self.job.check()
        (observed,), = self.rows("SELECT observed FROM runs WHERE target='fleet' AND action='observe'")
        self.assertEqual(observed, "reapply #1 running for 31 min")

    def test_the_error_fallback_reads_nothing(self):
        with patch.object(self.fleet, "installer_lock", return_value=model.LockState.UNKNOWN), \
                patch.object(self.fleet, "boot_clock", side_effect=AssertionError("no I/O in the fallback")), \
                patch.object(self.fleet, "scan", side_effect=AssertionError("no scan either")):
            self.job.check()
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"), [(model.INSTALLER_CHECK, "observed")])


if __name__ == "__main__":
    unittest.main()
