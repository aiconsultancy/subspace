"""The Engineer's fleet-wide repairs, its reapply's launch and settlement, and timer jobs."""

import json
import subprocess
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal as keys  # noqa: E402
import engineer_model as model  # noqa: E402
import engineer_probes  # noqa: E402
import engineer_reapplier as reapplier  # noqa: E402
from engineer_fakes import (GATEWAY, OTHER, TIMER, Fixture, FleetVM, Inbox, fault, reapply_props,  # noqa: E402
                            reapply_unit, unit_of)

Action, Outcome, RepairStatus = engineer.Action, engineer.Outcome, engineer.RepairStatus
INSTALLER = Path(__file__).resolve().parents[1]


def kind(name, props, timer_job=False):
    """What classify makes of a unit's properties at monotonic time 1000."""
    return engineer.classify(name, props, 1000, engineer_probes.is_timer_job(props, timer_job))


class FleetWideTest(Fixture):
    def test_two_units_share_one_reapply_and_keep_their_own_ladders(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), OTHER: fault(OTHER, Action.REAPPLY)})
        self.fleet.after_reapply = lambda: self.fleet.faults.update({OTHER: fault(OTHER, Action.REAPPLY)})
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        (target, observed, outcome, units, verification), = self.rows(
            "SELECT target, observed, outcome, units, verification FROM runs WHERE action='reapply'")
        self.assertEqual((target, observed, outcome, json.loads(units)),
                         ("fleet", "2 units", "unresolved", [OTHER, GATEWAY]))
        self.assertEqual(json.loads(verification)["units"], {OTHER: "unresolved", GATEWAY: "restored"})
        self.assertTrue(self.inbox.messages[0].startswith(
            f"Engineer #1: installer reapply unresolved, 1/2 units restored (not restored: {OTHER});"))
        # Only the unit the reapply did not restore escalates. The gateway was seen healthy, so its ladder is fresh.
        self.assertEqual([(item.key, item.action) for item in self.novel], [(OTHER, Action.ESCALATE)])
        self.assertEqual(self.rows(f"SELECT * FROM retry WHERE target='{GATEWAY}'"), [])
        self.assertEqual(self.fleet_backoff(), [("reapply", 1, 1060)])
        # The fleet-wide cooldown holds the next reapply back, whichever unit needs it, and grows.
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.after_reapply = None
        self.fleet.works[Action.REAPPLY] = False
        self.passes(1030)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.passes(1060, 1060)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)] * 2)
        self.assertEqual(self.fleet_backoff(), [("reapply", 2, 1180)])

    def test_a_settled_unresolved_reapply_escalates_its_unit_even_when_its_fault_changes(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY, observed="not-found")
        # The reapply installs the unit, which now loads but fails: a restart fault, not the same one.
        self.fleet.after_reapply = lambda: self.fleet.faults.update({GATEWAY: fault()})
        self.passes(1000, 1000, 1200)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)], "no restart after the failed reapply")
        self.assertEqual([(item.key, item.action, item.cause) for item in self.novel],
                         [(GATEWAY, Action.ESCALATE, "reapply did not restore the unit")])

    def test_a_fleet_wide_daemon_reload_runs_once_for_every_unit_that_needs_it(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.RELOAD), OTHER: fault(OTHER, Action.RELOAD)})
        self.passes(1000)
        self.assertEqual(self.fleet.repairs, [(Action.RELOAD, None)])
        (target, action, outcome, verification), = self.rows("SELECT target, action, outcome, verification FROM runs")
        self.assertEqual((target, action, outcome), ("fleet", "reload", "restored"))
        self.assertEqual(json.loads(verification)["units"], {OTHER: "restored", GATEWAY: "restored"})

    def test_each_fleet_action_has_its_own_cooldown_and_an_unresolved_reload_gets_one(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.RELOAD)
        self.fleet.works[Action.RELOAD] = False
        self.passes(1000)
        self.assertEqual(self.fleet_backoff(), [("reload", 1, 1060)])
        # The unit moves on to a reapply at once: the reload's cooldown does not hold back another action.
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.RELOAD, None), (Action.REAPPLY, None)])
        self.fleet.faults[OTHER] = fault(OTHER, Action.RELOAD)
        self.passes(1030)
        self.assertEqual(len(self.fleet.repairs), 2, "the reload cooldown holds")
        self.assertEqual(self.rows("SELECT action, attempts FROM retry WHERE target='fleet' ORDER BY action"),
                         [("reapply", 1), ("reload", 1)], "a restored reapply leaves the reload's backoff alone")

    def test_an_interrupted_daemon_reload_settles_its_recorded_units(self):
        self.job.journal.begin(engineer.Fault(engineer.FLEET, "", "fixture", Action.RELOAD), [GATEWAY, OTHER])
        self.fleet.faults[OTHER] = fault(OTHER, Action.OBSERVE)
        self.passes(1000)
        verification, outcome = self.rows("SELECT verification, outcome FROM runs WHERE id=1")[0]
        self.assertEqual((outcome, json.loads(verification)["units"]),
                         ("unresolved", {GATEWAY: "restored", OTHER: "unresolved"}))
        self.assertEqual(self.rows(f"SELECT action, outcome FROM retry WHERE target='{OTHER}' AND action='reload'"),
                         [("reload", "unresolved")])

    def test_a_hung_reapply_is_alerted_from_its_own_launch_and_passes_still_flush(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung, self.inbox.up = True, False
        self.job.journal.queue_report(99, "Engineer #99: a report queued while IRC was down")
        self.db.commit()
        self.passes(1000)
        unit = unit_of(self.db, 1)
        self.assertEqual(self.fleet.reapplies, {unit: reapplier.WAITING})
        self.inbox.up = True
        self.passes(1060)
        self.assertEqual(self.inbox.messages, ["Engineer #99: a report queued while IRC was down"])
        self.passes(1000 + 31 * 60, 1000 + 40 * 60)
        self.assertEqual(len(self.inbox.messages), 2)
        self.assertIn("reapply #1 running for 31 min", self.inbox.messages[1])
        self.assertIsNone(self.job.journal.status("installerHeldSince"), "not another installer's lock")
        self.assertEqual(self.job.journal.status("lastPass")["reapplyRun"], 1)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("started",)])
        self.fleet.reapplies[unit] = engineer.Repair(engineer.RepairStatus.APPLIED)
        self.passes(1000 + 41 * 60)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("unresolved",)])
        self.assertEqual(self.fleet.reapplies, {}, "unloaded once settled")

    def test_an_overdue_alert_is_recorded_and_queued_once_even_if_interrupted(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.hung = True
        self.passes(1000)
        self.db.execute("CREATE TRIGGER fail_report BEFORE INSERT ON reports BEGIN SELECT raise(ABORT, 'x'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.passes(1000 + 31 * 60)
        self.assertEqual((self.rows("SELECT count(*) FROM runs"), self.job.journal.status(keys.REAPPLY_ALERTED)),
                         ([(1,)], None))
        self.db.execute("DROP TRIGGER fail_report")
        self.passes(1000 + 32 * 60, 1000 + 33 * 60)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs ORDER BY id"),
                         [("reapply", "started"), ("observe", "observed")])
        self.assertEqual(len(self.inbox.messages), 1)

    def test_unconfirmed_launches_use_no_attempt_and_are_reported_after_three_in_a_row(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.lost = True
        for start in (1000, 1200, 1400):
            self.passes(start, start + reapplier.LAUNCH_GRACE)
        self.assertEqual(len(self.fleet.repairs), 3)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("deferred",)] * 3)
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target='fleet'"), [(0,)])
        self.assertEqual(len(self.inbox.messages), 1)
        self.assertIn("3 reapply launches unconfirmed", self.inbox.messages[0])

    def test_only_a_timer_job_stays_observed_after_an_unresolved_reapply(self):
        job = "example-medical.service"
        self.fleet.units.append(job)
        self.fleet.works[Action.REAPPLY] = False
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        # After the reapply the gateway is masked, only observed now; the timer job, outside any ladder, has failed.
        timer_job = engineer.Fault(model.runs(job), "failed", "timer job failed; its timer runs it again", Action.WATCH)
        self.fleet.after_reapply = lambda: self.fleet.faults.update(
            {GATEWAY: fault(observed="unit unavailable", action=Action.OBSERVE), timer_job.key: timer_job})
        self.db.execute("INSERT INTO retry VALUES (?, 'reapply', 1, 0, 'unresolved')", (job,))
        self.db.commit()
        self.passes(1000, 1000)
        self.assertEqual(sorted((item.key, item.action) for item in self.novel),
                         [(model.runs(job), Action.WATCH), (GATEWAY, Action.ESCALATE)])

    def test_a_unit_seen_unsteady_after_the_reapply_escalates_in_the_same_pass(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.crashes.add(GATEWAY)  # Restarts during the settle interval, then is active again.
        self.passes(1000, 1000)
        self.assertEqual(json.loads(self.rows("SELECT verification FROM runs WHERE id=1")[0][0])["units"],
                         {GATEWAY: "unresolved"})
        self.assertEqual([(item.key, item.action) for item in self.novel], [(GATEWAY, Action.ESCALATE)])
        self.assertIn(GATEWAY, self.job.journal.status("lastPass")["faults"], "status shows the verified pass")

    def test_a_later_repair_scan_does_not_erase_the_failed_settle_in_this_pass(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.crashes.add(GATEWAY)
        self.passes(1000)
        self.fleet.faults[TIMER] = fault(TIMER, Action.START)
        # The reapply's settle finds the crash. The timer repair then sees a fresh snapshot with both units up.
        self.passes(1001)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None), (Action.START, TIMER)])
        self.assertTrue(self.fleet.scan().checks()[GATEWAY])
        self.assertEqual(self.rows("SELECT outcome FROM retry WHERE target=? AND action='reapply'", (GATEWAY,)),
                         [("unresolved",)])
        last_pass = self.job.journal.status(keys.LAST_PASS)
        self.assertIn(GATEWAY, last_pass["faults"])
        self.assertFalse(last_pass["checks"][GATEWAY])
        self.assertTrue(last_pass["checks"][TIMER])

    def test_the_unconfirmed_streak_commits_with_its_settlement(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.lost = True
        for start in (1000, 1200):
            self.passes(start, start + reapplier.LAUNCH_GRACE)
        self.passes(1400)
        self.db.execute("CREATE TRIGGER fail_report BEFORE INSERT ON reports BEGIN SELECT raise(ABORT, 'x'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.passes(1400 + reapplier.LAUNCH_GRACE)
        self.assertEqual(self.job.journal.status(keys.UNCONFIRMED_COUNT), 2, "rolled back with the run")
        self.db.execute("DROP TRIGGER fail_report")
        self.passes(1500)
        self.assertEqual(len(self.inbox.messages), 1)
        self.assertIn("3 reapply launches unconfirmed", self.inbox.messages[0])

    def test_a_finished_reapply_waits_while_another_installer_holds_the_lock(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.works[Action.REAPPLY] = False
        self.passes(1000)
        self.fleet.busy = True  # Maintenance took the lock after the reapply finished.
        self.passes(1060, 1120)
        self.assertEqual((self.rows("SELECT outcome FROM runs"), self.novel), ([("started",)], []))
        self.assertEqual(self.job.journal.status("lastPass")["deferred"], "installer lock held")
        self.fleet.busy = False
        self.passes(1180)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("reapply", "unresolved"),
                                                                         ("escalate", "observed")])

    def test_a_fleet_report_names_whole_units_and_counts_the_rest(self):
        units = {f"example-{n:02}-with-a-long-name.service": Outcome.UNRESOLVED for n in range(6)}
        alert = engineer.Fault(engineer.FLEET, "6 units", "fixture cause", Action.REAPPLY)
        run = model.Run(9, 1000, alert, list(units))
        message = self.job.report(run, Outcome.UNRESOLVED, "0/6 restored", self.fleet.scan(), None, units)
        self.assertIn("0/6 units restored (not restored: example-00-with-a-long-name.service, "
                      "example-01-with-a-long-name.service +4 more)", message)

    def test_a_failed_timer_job_run_is_observed_once_and_never_repaired(self):
        job = "example-medical.service"
        props = {"LoadState": "loaded", "ActiveState": "failed", "Type": "oneshot", "TriggeredBy": TIMER}
        item = kind(job, props)
        self.assertEqual((item.observed, item.action), ("failed", Action.WATCH))
        self.assertIs(kind(job, {**props, "NeedDaemonReload": "yes"}).action, Action.WATCH)
        self.assertIsNone(kind(job, {**props, "ActiveState": "active", "NeedDaemonReload": "yes"}))
        self.assertEqual(kind(job, {**props, "TriggeredBy": ""}).action, Action.RESTART)
        self.assertEqual(item.key, model.runs(job), "its runs are their own target")
        self.fleet.units.append(job)
        self.fleet.jobs.add(job)
        self.fleet.faults[item.key] = item
        self.passes(1000, 1060, 1200, 5000)
        self.assertEqual((self.fleet.repairs, self.novel), ([], [item]))
        self.assertEqual(len(self.inbox.messages), 1)
        self.assertEqual(self.rows("SELECT action FROM runs"), [("watch",)])

    def test_a_unit_backing_off_at_the_fleet_action_joins_the_run_another_unit_triggers(self):
        # The gateway's restart failed and is backing off: it is at a reapply, but cannot trigger one itself.
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 5000, 'unresolved')", (GATEWAY,))
        self.db.commit()
        self.fleet.faults[GATEWAY] = fault()
        self.passes(1000)
        self.assertEqual(self.fleet.repairs, [])
        self.fleet.faults[OTHER] = fault(OTHER, Action.REAPPLY)
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        units, verification = self.rows("SELECT units, verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual(json.loads(units), [OTHER, GATEWAY])
        self.assertEqual(json.loads(verification)["units"], {OTHER: "restored", GATEWAY: "restored"})

    def test_an_unresolved_participant_escalates_at_once_whatever_its_restart_cooldown(self):
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 5000, 'unresolved')", (GATEWAY,))
        self.db.commit()
        self.fleet.faults[GATEWAY], self.fleet.faults[OTHER] = fault(), fault(OTHER, Action.REAPPLY)
        self.fleet.crashes.add(GATEWAY)  # The reapply leaves it unresolved, its restart still backing off.
        self.passes(1000, 1000)
        verification, = self.rows("SELECT verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual(json.loads(verification)["units"], {OTHER: "restored", GATEWAY: "unresolved"})
        self.assertEqual([(item.key, item.action) for item in self.novel], [(GATEWAY, Action.ESCALATE)])
        self.passes(1060, 1200)
        self.assertEqual(self.rows("SELECT count(*) FROM runs WHERE action='escalate'"), [(1,)], "once per ladder")

    def test_a_launch_shown_then_lost_is_told_from_one_never_shown_and_neither_is_charged(self):
        for shown, reason in ((True, reapplier.LOST.reason), (False, reapplier.NEVER_SHOWN.reason)):
            with self.subTest(shown=shown):
                self.db.execute("DELETE FROM runs")
                self.db.commit()
                run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1", "fixture", Action.REAPPLY), [GATEWAY])
                if shown:
                    self.fleet.reapplies[unit_of(self.db, run.id)] = reapplier.WAITING
                    self.passes(self.now)
                    self.fleet.reapplies.clear()  # Lost before engineer_reapply_unit.py wrote its receipt.
                self.passes(run.started + reapplier.LAUNCH_GRACE)
                verification, = self.db.execute("SELECT verification FROM runs WHERE id=?", (run.id,)).fetchone()
                self.assertEqual(json.loads(verification)["repairError"], reason)
                self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target='fleet'"), [(0,)])

    def test_a_unit_systemctl_cannot_show_holds_the_pass_but_is_never_taken_as_shown(self):
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1", "fixture", Action.REAPPLY), [GATEWAY])
        self.fleet.reapplies[unit_of(self.db, run.id)] = reapplier.UNREADABLE
        self.passes(1000 + reapplier.LAUNCH_GRACE)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)], "held")
        self.assertIsNone(self.job.journal.status(keys.REAPPLY_SHOWN))
        self.fleet.reapplies.clear()
        self.passes(1060 + reapplier.LAUNCH_GRACE)
        verification, = self.rows("SELECT verification FROM runs")[0]
        self.assertEqual(json.loads(verification)["repairError"], reapplier.NEVER_SHOWN.reason)

    def test_a_receipt_that_is_not_utf_8_is_not_evidence_of_a_start(self):
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        self.fleet.receipts[unit_of(self.db, run.id)] = b'{"started": true, "exit": 0, "note": "\xff"}'
        self.passes(1000 + reapplier.LAUNCH_GRACE)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("started",)])
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["deferred"], reapplier.RECEIPT_UNREADABLE)

    def test_an_unreadable_inventory_never_ends_the_ladders_its_settlement_kept(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        self.fleet.inventory = False  # The settlement's own scan cannot read the inventory.
        self.passes(1000)
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs ORDER BY id"),
                         [("fleet", "reapply", "unresolved"), (GATEWAY, "escalate", "observed"),
                          (engineer.CONFIG, "observe", "observed")])
        rows = self.rows("SELECT target, action FROM retry ORDER BY target, action")
        self.assertEqual(rows, [("fleet", "reapply"), (engineer.CONFIG, "observe"), (GATEWAY, "escalate"),
                                (GATEWAY, "reapply")])
        self.passes(5000)  # Past every backoff, still unreadable: nothing was observed, so nothing ends.
        self.assertEqual(self.rows("SELECT target, action FROM retry ORDER BY target, action"), rows)
        self.fleet.inventory = True
        self.passes(9000)
        self.assertEqual(self.rows("SELECT target, action FROM retry"), [], "seen restored, every ladder ends")

    def test_a_timer_jobs_runs_are_their_own_target_apart_from_its_definitions_ladder(self):
        job, job_runs = "example-medical.service", model.runs("example-medical.service")
        self.fleet.units.append(job)
        self.fleet.jobs.add(job)
        self.fleet.faults[job] = fault(job, Action.REAPPLY, "not loaded")
        self.fleet.works[Action.REAPPLY] = False
        self.passes(1000, 1000)
        self.assertEqual([(item.key, item.action) for item in self.novel], [(job, Action.ESCALATE)])
        self.fleet.works[Action.REAPPLY] = True
        del self.fleet.faults[job]  # Restored by the operator; its runs still fail.
        self.fleet.faults[job_runs] = fault(job_runs, Action.WATCH)
        self.passes(1200, 5000)
        self.assertEqual([item.action for item in self.novel], [Action.ESCALATE, Action.WATCH], "its runs reported")
        self.assertEqual(self.rows("SELECT target, action FROM retry ORDER BY target"), [(job_runs, "watch")],
                         "its definition's ladder ended, seen restored; its runs keep their own row")
        # A run state that could not be read is not a passing one: the runs' row stays.
        del self.fleet.faults[job_runs]
        self.fleet.jobs.discard(job)
        self.passes(9000)
        self.assertEqual(self.rows("SELECT target FROM retry"), [(job_runs,)])
        self.fleet.jobs.add(job)  # Read, and not failing: it ends.
        self.passes(9100)
        self.assertEqual(self.rows("SELECT target FROM retry"), [])
        self.fleet.faults[job] = fault(job, Action.REAPPLY, "not loaded")  # Broken again: a fresh ladder.
        self.passes(9200, 9200)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs WHERE id>3 ORDER BY id"),
                         [("reapply", "restored")])
        self.assertEqual(len(self.fleet.repairs), 2)

    def test_a_unit_listed_but_stopped_on_purpose_keeps_its_ladder_until_it_is_no_longer_listed(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.works[Action.REAPPLY] = False
        self.passes(1000, 1000)
        rows = self.rows("SELECT action FROM retry WHERE target=? ORDER BY action", (GATEWAY,))
        self.assertEqual(rows, [("escalate",), ("reapply",)])
        del self.fleet.faults[GATEWAY]
        self.fleet.skipped.add(GATEWAY)  # The operator stopped and disabled it: listed, but not observed.
        self.passes(9000)
        self.assertEqual(self.rows("SELECT action FROM retry WHERE target=? ORDER BY action", (GATEWAY,)), rows)
        self.fleet.units.remove(GATEWAY)  # Uninstalled: the inventory no longer lists it.
        self.passes(9100)
        self.assertEqual(self.rows("SELECT action FROM retry WHERE target=?", (GATEWAY,)), [])

    def test_a_participant_removed_by_the_reapply_is_recorded_removed_and_never_escalated(self):
        self.fleet.works[Action.REAPPLY] = False
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), OTHER: fault(OTHER, Action.REAPPLY)})
        # The reinstall uninstalls OTHER: the live inventory no longer lists it.
        self.fleet.after_reapply = lambda: (self.fleet.units.remove(OTHER), self.fleet.faults.pop(OTHER))
        self.passes(1000, 1000)
        verification, = self.rows("SELECT verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual(json.loads(verification)["units"], {GATEWAY: "unresolved", OTHER: "removed"})
        self.assertEqual([item.key for item in self.novel], [GATEWAY], "only the unit still there escalates")
        self.assertEqual(self.rows("SELECT action FROM retry WHERE target=?", (OTHER,)), [])
        self.assertIn(f"not restored: {GATEWAY})", self.inbox.messages[0])
        self.assertIn("0/1 units restored", self.inbox.messages[0])

    def test_an_all_removed_fleet_run_keeps_only_the_fleet_cooldown(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), OTHER: fault(OTHER, Action.REAPPLY)})

        def uninstall():
            self.fleet.units.remove(GATEWAY)
            self.fleet.units.remove(OTHER)

        self.fleet.after_reapply = uninstall
        self.passes(1000, 1001)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs")
        verification = json.loads(verification)
        self.assertEqual((outcome, verification["after"], verification["units"]),
                         ("removed", "removed", dict.fromkeys((GATEWAY, OTHER), "removed")))
        self.assertEqual(self.rows("SELECT target, action, outcome, after FROM retry"),
                         [("fleet", "reapply", "removed", 1061)])

    def test_a_removed_unit_repair_leaves_no_ladder_row(self):
        self.fleet.faults[GATEWAY] = fault()
        original_repair = self.fleet.repair

        def repair_then_remove(item):
            result = original_repair(item)
            self.fleet.units.remove(item.key)
            return result

        with patch.object(self.fleet, "repair", side_effect=repair_then_remove):
            self.passes(1000)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs")
        self.assertEqual((outcome, json.loads(verification)["after"]), ("removed", "removed"))
        self.assertEqual(self.rows("SELECT target FROM retry"), [])

    def test_a_pass_that_launches_a_reapply_first_ends_the_rows_it_saw_restored(self):
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 900, 'restored')", (OTHER,))  # A: recovered.
        self.db.commit()
        self.fleet.hung = True  # B's reapply is still running when the pass ends.
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        self.assertEqual(self.rows("SELECT target FROM retry WHERE target=?", (OTHER,)), [])
        last = self.job.journal.status(keys.LAST_PASS)
        self.assertEqual((last["deferred"], last["checks"][OTHER]), ("installer reapply running", True),
                         "the pass keeps the scan it acted on")

    def test_a_timer_runs_fault_is_journalled_before_the_reapply_handoff(self):
        job = "example-medical.service"
        self.fleet.units.append(job)
        self.fleet.jobs.add(job)
        target = model.runs(job)
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), target: fault(target, Action.WATCH)})
        self.fleet.hung = True
        original_launch = self.job.reapplies.launch

        def launch(item, units):
            self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"), [(target, "watch", "observed")])
            return original_launch(item, units)

        with patch.object(self.job.reapplies, "launch", side_effect=launch):
            self.passes(1000, 1001)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.rows("SELECT action, outcome FROM runs ORDER BY id"),
                         [("watch", "observed"), ("reapply", "started")])

    def test_a_completed_receipt_beats_a_helper_killed_in_cleanup(self):
        for state, receipt, expected in (
            (reapplier.ENDED, {"started": True, "exit": 0}, (True, None)),
            (reapplier.ENDED, {"started": True}, (False, reapplier.INCOMPLETE_RUN)),
            (engineer.Repair(RepairStatus.APPLIED), {"started": True}, (True, None)),
            (engineer.Repair(RepairStatus.APPLIED), {"started": True, "exit": 1}, (False, reapplier.INCOMPLETE_RUN)),
        ):
            with self.subTest(receipt=receipt):
                for table in ("runs", "retry", "reports"):
                    self.db.execute(f"DELETE FROM {table}")
                self.db.commit()
                run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1", "fixture", Action.REAPPLY), [GATEWAY])
                self.fleet.reapplies[unit_of(self.db, run.id)] = state
                self.fleet.receipts[unit_of(self.db, run.id)] = receipt
                self.passes(1000)
                verification = json.loads(self.rows("SELECT verification FROM runs WHERE id=?", (run.id,))[0][0])
                self.assertEqual((verification["actionSucceeded"], verification.get("repairError")), expected)

    def test_a_gone_unit_is_settled_from_its_receipt(self):
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 units", "fixture", Action.REAPPLY), [GATEWAY])
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        # The helper records install.sh's own status, never a refusal: any status that would read as one is 1.
        self.fleet.receipts[unit_of(self.db, run.id)] = {"started": True, "exit": 1}
        self.passes(1000 + reapplier.LAUNCH_GRACE)
        verification, = self.rows("SELECT verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual(json.loads(verification)["repairError"], reapplier.INCOMPLETE_RUN)
        self.assertEqual(self.fleet_backoff(), [("reapply", 1, 1060 + 60)], "the attempt that ran is charged")

    def test_receipts_decode_by_their_own_rule(self):
        for code, repair in ((0, engineer.Repair(RepairStatus.APPLIED)),
                             *((code, reapplier.INCOMPLETE) for code in (1, 2, 75, *model.ERRORS))):
            with self.subTest(code=code):
                self.assertEqual(reapplier.decode_receipt(json.dumps({"started": True, "exit": code}).encode()), repair)
        self.assertEqual(reapplier.decode_receipt(b'{"started": true}'), reapplier.STARTED)
        for data in (b'{"exit": "0"}', b"[]", b"not json"):
            self.assertEqual(reapplier.decode_receipt(data), reapplier.RECEIPT_UNREADABLE)

    def test_without_a_receipt_a_finished_reapply_changed_nothing(self):
        """A helper that failed before staging, or was killed (as by the OOM killer) while staging, left no
        receipt: install.sh never ran, so nothing is charged as a change and no stability check is made."""
        killed = {"LoadState": "loaded", "ActiveState": "failed", "SubState": "failed", "Result": "oom-kill",
                  "ExecMainCode": "2", "ExecMainStatus": "9"}
        crashed = {"LoadState": "loaded", "ActiveState": "failed", "SubState": "failed", "Result": "exit-code",
                   "ExecMainCode": "1", "ExecMainStatus": "1"}
        zero = {**crashed, "ActiveState": "active", "SubState": "exited", "Result": "success", "ExecMainStatus": "0"}
        for label, props in (("helper failure before staging", crashed), ("OOM kill during staging", killed),
                             ("normal zero without a receipt", zero)):
            with self.subTest(label):
                for table in ("runs", "retry", "reports"):
                    self.db.execute(f"DELETE FROM {table}")
                self.db.commit()
                run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1", "fixture", Action.REAPPLY), [GATEWAY])
                name = unit_of(self.db, run.id)
                with patch.object(self.fleet, "show", side_effect=lambda unit, _, props=props, name=name:
                                  (props, True) if unit == name else ({"LoadState": "not-found"}, True)):
                    self.assertEqual(self.job.reapplies.poll(), reapplier.Settle(run, reapplier.NOT_STARTED))
                self.assertFalse(reapplier.NOT_STARTED.may_have_changed)
                self.assertEqual(reapplier.NOT_STARTED.reason, "stopped before the installer ran")

    def test_applied_needs_the_terminal_oneshot_state_and_a_normal_zero_exit(self):
        done = {"LoadState": "loaded", "ActiveState": "active", "SubState": "exited", "Result": "success",
                "ExecMainCode": "1", "ExecMainStatus": "0", "Job": ""}
        self.assertEqual(reapplier.unit_state(done, True), engineer.Repair(RepairStatus.APPLIED))
        for change in ({"SubState": "running"}, {"ExecMainCode": "2"}, {"ExecMainStatus": "1"},
                       {"ActiveState": "failed"}, {"Result": "exit-code"}):
            with self.subTest(change=change):
                self.assertIs(reapplier.unit_state({**done, **change}, True), reapplier.ENDED)
        failed = {**done, "ActiveState": "failed", "SubState": "failed", "Result": "exit-code", "ExecMainStatus": "1"}
        self.assertEqual(reapplier.unit_state(failed, True), reapplier.exited(1))
        self.assertIs(reapplier.unit_state({**failed, "ExecMainStatus": "0"}, True), reapplier.ENDED)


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

    def test_an_unavailable_lease_stops_the_settlement_without_counting_as_held(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000)
        self.fleet.lease_unavailable = True
        self.passes(1060)
        last = self.job.journal.status(keys.LAST_PASS)
        self.assertEqual((last["deferred"], last["installerLock"]), ("installer lock unavailable", "free"))
        self.assertIsNone(self.job.journal.status(keys.HELD_SINCE))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.fleet.lease_unavailable = False
        self.passes(1120)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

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
        self.db.execute("INSERT INTO retry VALUES ('fleet', 'reapply', 3, 999, 'restored')")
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


class ReapplyLaunchTest(unittest.TestCase):
    """The Fleet and Engineer together against FleetVM, around the reapply unit's launch and settlement."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.vm, self.inbox, self.now, self.sleeps = FleetVM(self.path), Inbox(), 1000, []
        self.vm.gateway_properties = "LoadState=bad-setting\nActiveState=inactive\n"
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        (self.path / "engineer.json").write_text(json.dumps(self.vm.config))
        config = engineer.load_config(self.path / "engineer.json")
        fleet = engineer.Fleet(config, self.vm.run, lambda _: self.inbox.up, lambda: self.now, self.sleeps.append,
                               self.vm.spawn)
        self.job = engineer.Engineer(self.db, fleet, config, self.inbox.connect, lambda: self.now)

    def rows(self, query, params=()):
        return self.db.execute(query, params).fetchall()

    def test_only_the_live_inventory_proves_a_unit_removed(self):
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        live = "example-live.service"  # Installed since the Engineer started: only the live inventory names it.
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 0, 'unresolved')", (live,))
        self.db.commit()
        self.job.check()  # No units file: the startup snapshot is probed, but proves nothing gone.
        self.assertEqual(self.rows("SELECT target FROM retry WHERE target=?", (live,)), [(live,)])
        self.vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{engineer.PROXY}\n"
        self.job.check()  # Read, and it no longer lists the unit.
        self.assertEqual(self.rows("SELECT target FROM retry WHERE target=?", (live,)), [])

    def test_a_healthy_fallback_scan_cannot_end_the_fleet_ladder(self):
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = True
        self.db.execute("INSERT INTO retry VALUES ('fleet', 'reapply', 1, 0, 'unresolved')")
        self.db.commit()
        scan = self.job.fleet.scan()
        self.assertTrue(scan.restored(GATEWAY))
        self.assertIsNone(scan.listed)
        self.job.check()
        self.assertEqual(self.rows("SELECT target FROM retry"), [(model.FLEET,)])
        self.vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{engineer.PROXY}\n"
        self.job.check()
        self.assertEqual(self.rows("SELECT target FROM retry"), [])

    def test_a_timer_jobs_retry_in_progress_does_not_end_its_runs_episode(self):
        timer, job = "example-maintenance.timer", "example-maintenance.service"
        self.vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        states = {"failed": "ActiveState=failed\nResult=exit-code", "activating": "ActiveState=activating\nResult=",
                  "freshly loaded": "ActiveState=inactive\nResult=success\nExecMainExitTimestampMonotonic=0\n"
                                    "ExecMainCode=0\nExecMainStatus=0",
                  "succeeded": "ActiveState=inactive\nResult=success\nExecMainExitTimestampMonotonic=1000000\n"
                               "ExecMainCode=1\nExecMainStatus=0"}
        for self.now, state in ((1000, "failed"), (5000, "activating"), (9000, "failed"), (15000, "freshly loaded"),
                                (20000, "succeeded")):
            with self.subTest(state=state):
                self.vm.unit_properties[job] = f"LoadState=loaded\nType=oneshot\n{states[state]}\n"
                self.job.check()
                rows = self.rows("SELECT target, action FROM retry")
                self.assertEqual(rows, [] if state == "succeeded" else [(model.runs(job), "watch")])
        self.assertEqual(self.rows("SELECT action FROM runs"), [("watch",)], "one episode, reported once")

    def test_a_dependent_check_that_applies_but_was_not_made_is_not_a_pass(self):
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        self.assertTrue(self.job.fleet.scan().restored(GATEWAY))
        self.vm.api_up = False  # The officer request goes through the API, so it is not made.
        scan = self.job.fleet.scan()
        self.assertNotIn(model.OFFICER_CHECK, scan.endpoints)
        self.assertEqual(scan.failing_dependents(GATEWAY), [model.OFFICER_CHECK])
        self.assertFalse(scan.restored(GATEWAY))
        self.assertEqual(engineer.escalation(GATEWAY, scan).observed, "officer request not checked")
        self.vm.settings.pop("api")  # Without an API the check does not apply.
        self.assertTrue(self.job.fleet.scan().restored(GATEWAY))

    def test_a_unit_stopped_and_disabled_on_purpose_is_listed_but_not_observed(self):
        self.vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        self.vm.gateway_properties = "LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
        scan = self.job.fleet.scan()
        self.assertIn(GATEWAY, scan.listed)
        self.assertFalse(scan.covers(GATEWAY) or scan.restored(GATEWAY))
        self.assertFalse(self.job.ended(GATEWAY, scan), "a ladder kept, not ended by the stop")

    def test_a_launch_that_times_out_is_settled_from_its_unit(self):
        self.vm.launch_rc = 125  # command()'s timeout: systemd had already queued the job.
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome, units FROM runs"), [("started", f'["{GATEWAY}"]')])
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        self.assertEqual(self.vm.reapplies, {})

    def test_install_failure_still_checks_the_stability_of_units_it_started(self):
        self.vm.repair_works = False
        self.vm.partial_reapply = True
        self.vm.unit_properties[engineer.PROXY] = "LoadState=bad-setting\nActiveState=inactive\n"
        self.job.check()
        (receipt,) = (self.path / "reapply").glob("*.json")
        self.assertEqual(json.loads(receipt.read_text()), {"started": True, "exit": 1})
        self.assertTrue(self.vm.gateway_up)
        self.vm.unit_properties[engineer.PROXY] = ("LoadState=loaded\nActiveState=active\n"
                                                  "StateChangeTimestampMonotonic=1000000\nNRestarts=0\n")

        def sleep(seconds):
            self.sleeps.append(seconds)
            if seconds == engineer.SETTLE_SECONDS:
                self.vm.gateway_properties = "LoadState=loaded\nActiveState=failed\nNRestarts=1\n"

        self.job.fleet.sleep = sleep
        self.vm.commands.clear()
        self.job.check()
        self.assertEqual(self.sleeps, [engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS])
        batch = (engineer.SYSTEMCTL, "show", "--property=Id,Names," + engineer.PROPERTIES, "--", GATEWAY, engineer.PROXY)
        self.assertEqual(self.vm.commands.count(batch), 2, "one batch before and one after the settle interval")
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE action='reapply'")
        verification = json.loads(verification)
        self.assertEqual((outcome, verification["actionSucceeded"], verification["units"]),
                         ("unresolved", False, {GATEWAY: "unresolved", engineer.PROXY: "restored"}))

    def test_a_launch_systemd_never_took_uses_no_rung(self):
        self.vm.launch_rc, self.vm.launch_queues = 125, False
        self.job.check()
        self.now += reapplier.LAUNCH_GRACE - 1
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)], "systemd may not show it yet")
        self.now += 1
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("deferred",)])
        self.assertEqual(self.rows("SELECT target, attempts FROM retry"), [("fleet", 0)], "a minute's wait, no attempt")

    def test_a_crash_after_the_launch_waits_for_the_queued_unit_and_then_settles(self):
        self.vm.reapply_waits = "queued"
        self.job.check()
        unit = unit_of(self.db, 1)
        # A new Engineer, as after a crash: the started run is the pending reapply, and its unit says it was taken.
        self.job = engineer.Engineer(self.db, self.job.fleet, self.job.config, self.inbox.connect, lambda: self.now)
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.job.journal.status("lastPass")["deferred"], "installer reapply running")
        self.vm.reapplies[unit] = reapply_props(4)
        self.job.check()
        verification, outcome = self.rows("SELECT verification, outcome FROM runs")[0]
        self.assertEqual((outcome, json.loads(verification)["repairError"]), ("unresolved", model.ERRORS[4]))

    def test_a_crash_between_settlement_and_unload_leaves_one_settlement_and_no_blocked_launch(self):
        self.vm.repair_works = False
        self.job.check()
        with patch.object(self.job.reapplies, "release", side_effect=KeyboardInterrupt), \
                self.assertRaises(KeyboardInterrupt):
            self.job.check()
        self.assertEqual(list(self.vm.reapplies), [unit_of(self.db, 1)], "settled, still loaded")
        self.vm.repair_works = True
        self.db.execute("DELETE FROM retry")
        self.db.commit()
        self.job.check()
        self.assertEqual(list(self.vm.reapplies), [unit_of(self.db, 3)], "the leftover is unloaded")
        self.assertEqual(self.rows("SELECT id, action, outcome FROM runs"),
                         [(1, "reapply", "unresolved"), (2, "escalate", "observed"), (3, "reapply", "started")],
                         "the escalation was committed with the settlement")

    def test_a_job_whose_installed_timer_is_disabled_and_unloaded_is_still_only_observed(self):
        timer, job = "example-maintenance.timer", "example-maintenance.service"
        self.vm.files[str(model.ETC / "units")] = f"{engineer.GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_properties = None
        self.vm.gateway_up = self.vm.dashboard = True
        self.vm.gateway_setting_broken = False
        self.vm.unit_properties[timer] = "LoadState=not-found\nActiveState=inactive\nUnitFileState=disabled\n"
        self.vm.unit_properties[job] = "LoadState=loaded\nActiveState=failed\nType=oneshot\nTriggeredBy=\n"
        scan = self.job.fleet.scan()
        self.assertIs(scan.faults[model.runs(job)].action, Action.WATCH)
        self.assertTrue(scan.restored(job), "its definition is loaded and valid; only its runs fail")

    def test_no_installer_can_take_the_lock_while_a_finished_reapply_is_verified(self):
        self.job.check()
        taken = []
        self.job.fleet.sleep = lambda _: taken.append(self.vm.run(*engineer.SUDO, *engineer.INSTALLER_LOCKS,
                                                                  "/usr/bin/true").returncode)
        self.job.check()
        self.assertEqual((taken, self.vm.leased), ([75, 75], False))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        self.vm.installer_locked = engineer.INSTALL_LOCK
        with self.job.fleet.lease() as held:
            self.assertIs(held.lock, engineer.LockState.HELD)
        self.assertTrue(held.released)

    def test_a_silent_lease_helper_stops_the_settlement_and_a_stuck_one_is_stopped(self):
        self.job.check()
        self.vm.lease_silent = True
        with patch.object(engineer, "LEASE_TIMEOUT", 0.05):
            self.job.check()
        self.assertEqual(self.job.journal.status("lastPass")["deferred"], "installer lock unavailable")
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.vm.lease_silent, self.vm.lease_stuck = False, True
        holders = []
        spawn = self.vm.spawn
        with patch.object(self.job.fleet, "spawn", lambda *a, **k: holders.append(spawn(*a, **k)) or holders[-1]):
            self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        holders[0].terminate.assert_called_once_with()
        holders[0].kill.assert_called_once_with()
        self.job.check()  # Supervision goes on.

    def test_a_lease_child_that_cannot_be_signalled_is_left_and_the_pass_stops(self):
        self.job.check()
        self.vm.lease_unsignalled = True
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        last = self.job.journal.status("lastPass")
        self.assertEqual((last["deferred"], last["installerLock"]), ("installer lock unavailable", "free"))
        self.assertEqual(last["checks"][engineer.GATEWAY], True, "the settlement's scan is kept")
        self.vm.lease_unsignalled = False
        self.job.check()  # Supervision goes on.

    def test_a_restored_timer_job_definition_is_verified_from_its_load_state(self):
        timer, job = "example-maintenance.timer", "example-maintenance.service"
        self.vm.files[str(model.ETC / "units")] = f"{engineer.GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        waiting = "LoadState=loaded\nActiveState=inactive\nType=oneshot\nUnitFileState=static\n"
        running = "LoadState=loaded\nActiveState=activating\nType=oneshot\nUnitFileState=static\n"
        run = self.vm.run

        def reinstall(*args, **kwargs):
            if "/usr/bin/systemd-run" in args:
                self.vm.unit_properties[job] = after
                self.vm.restarts_after.pop(job, None)
                if after == running:  # It runs, then finishes during settlement.
                    self.vm.restarts_after[job] = (1, waiting)
            return run(*args, **kwargs)
        self.job.fleet.run = reinstall
        for after in (waiting, running):
            with self.subTest(after=after):
                self.vm.unit_properties[job] = "LoadState=not-found\nActiveState=inactive\n"
                self.db.execute("DELETE FROM retry")
                self.db.commit()
                self.job.check()
                self.job.check()
                verification, outcome = self.rows("SELECT verification, outcome FROM runs ORDER BY id DESC")[0]
                self.assertEqual((outcome, json.loads(verification)["units"]), ("restored", {job: "restored"}))

    def test_a_restored_timer_job_definition_with_a_failed_run_is_restored_plus_a_watch(self):
        timer, job = "example-maintenance.timer", "example-maintenance.service"
        self.vm.files[str(model.ETC / "units")] = f"{engineer.GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        self.vm.unit_properties[job] = "LoadState=not-found\nActiveState=inactive\n"
        run = self.vm.run

        def reinstall(*args, **kwargs):
            if "/usr/bin/systemd-run" in args:  # Its definition loads again, and its first run fails.
                self.vm.unit_properties[job] = "LoadState=loaded\nActiveState=failed\nType=oneshot\n"
            return run(*args, **kwargs)
        self.job.fleet.run = reinstall
        self.job.check()
        self.job.check()
        self.assertEqual([(action, outcome, json.loads(verification).get("units")) for action, outcome, verification
                          in self.rows("SELECT action, outcome, verification FROM runs ORDER BY id")],
                         [("reapply", "restored", {job: "restored"}),
                          ("watch", "observed", {model.runs(job): "unresolved"})])

    def test_a_reboot_after_the_installer_ran_settles_the_run_as_interrupted_and_charges_it(self):
        self.vm.reapply_waits = "running"
        self.job.check()
        unit = unit_of(self.db, 1)
        self.assertEqual(json.loads((self.path / "reapply" / f"{unit}.json").read_text()), {"started": True})
        del self.vm.reapplies[unit]  # A reboot: the unit and its result are gone, the receipt is not.
        self.now += reapplier.LAUNCH_GRACE
        self.job.check()
        verification, outcome = self.rows("SELECT verification, outcome FROM runs WHERE id=1")[0]
        self.assertEqual((outcome, json.loads(verification)["repairError"]),
                         ("unresolved", "installer reapply was interrupted"))
        self.assertEqual(self.rows("SELECT target, attempts FROM retry WHERE target='fleet'"), [("fleet", 1)])

    def test_a_socket_that_opens_after_the_installer_finishes_is_not_escalated(self):
        self.job.check()
        self.vm.dashboard = False  # The gateway runs, but its socket opens a moment after the installer exits.
        self.job.fleet.sleep = lambda seconds: setattr(self.vm, "dashboard", True)
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_the_units_a_repair_was_for_are_checked_over_one_shared_settle_interval(self):
        self.vm.gateway_properties, self.vm.gateway_up, self.vm.gateway_setting_broken = None, True, False
        crashed = ("LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nNRestarts=1\n"
                   "StateChangeTimestampMonotonic=2000000\n")
        self.vm.unit_properties[GATEWAY] = ("LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                                           "StateChangeTimestampMonotonic=1000000\n")
        self.vm.restarts_after[GATEWAY] = (1, crashed)
        scan = self.job.fleet.verify(Action.RELOAD, engineer.Repair(engineer.RepairStatus.APPLIED),
                                     [GATEWAY, engineer.PROXY])
        self.assertEqual(self.sleeps, [2, engineer.SETTLE_SECONDS])
        self.assertEqual(scan.stability_failures[GATEWAY].observed, "restarted again")
        self.assertNotIn(engineer.PROXY, scan.stability_failures)

    def test_a_stalled_systemctl_costs_the_settle_check_one_timeout_and_leaves_its_units_unverified(self):
        self.vm.gateway_properties, self.vm.gateway_up, self.vm.gateway_setting_broken = None, True, False
        settled = []
        def sleep(seconds):
            settled.append(len(self.vm.commands))
            self.vm.show_stalls = seconds == engineer.SETTLE_SECONDS
        self.job.fleet.sleep = sleep
        scan = self.job.fleet.verify(Action.RELOAD, engineer.Repair(engineer.RepairStatus.APPLIED),
                                     [GATEWAY, engineer.PROXY])
        after = self.vm.commands[settled[-1]:]
        self.assertEqual(after, [(engineer.SYSTEMCTL, "show", "--property=Id,Names," + engineer.PROPERTIES, "--", GATEWAY,
                                  engineer.PROXY)], "one command, so one timeout, for every unit")
        self.assertEqual({unit: scan.stability_failures[unit].observed for unit in (GATEWAY, engineer.PROXY)},
                         dict.fromkeys((GATEWAY, engineer.PROXY), "stability unverified"))
        self.assertFalse(scan.restored(GATEWAY) or scan.restored(engineer.PROXY))

    def test_one_unit_missing_from_either_batched_sample_leaves_only_that_unit_unverified(self):
        self.vm.gateway_properties, self.vm.gateway_up, self.vm.gateway_setting_broken = None, True, False
        for missing_at in (engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS):
            with self.subTest(missing_at=missing_at):
                def sleep(seconds):
                    self.vm.show_omits = {engineer.PROXY} if seconds == missing_at else set()
                self.job.fleet.sleep = sleep
                self.vm.commands.clear()
                scan = self.job.fleet.verify(Action.RELOAD, engineer.Repair(engineer.RepairStatus.APPLIED),
                                             [GATEWAY, engineer.PROXY])
                self.assertEqual(scan.stability_failures[engineer.PROXY].observed, "stability unverified")
                self.assertTrue(scan.restored(GATEWAY), "a valid sample counts, whatever systemctl's exit status")
                calls = [call for call in self.vm.commands if "show" in call]
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0], (engineer.SYSTEMCTL, "show", "--property=Id,Names," + engineer.PROPERTIES,
                                             "--", GATEWAY, engineer.PROXY))
        # Blocks are taken by the unit each names, never by their order.
        shown = engineer.Fleet(self.job.fleet.config, run=lambda *args, **kwargs: subprocess.CompletedProcess(
            args, 1, f"Id={engineer.PROXY}\nActiveState=failed\n\nId={GATEWAY}\nActiveState=active\n"))
        self.assertEqual({unit: props["ActiveState"] for unit, props in
                          shown.show_all([GATEWAY, engineer.PROXY, "example-gone.service"], "ActiveState").items()},
                         {GATEWAY: "active", engineer.PROXY: "failed"})

    def test_incomplete_stability_samples_do_not_count_as_restored(self):
        service, timer = GATEWAY, TIMER
        stable = {"ActiveState": "active", "StateChangeTimestampMonotonic": "1000000"}
        service_stable = {**stable, "NRestarts": "0"}
        for sample in ({**service_stable, "StateChangeTimestampMonotonic": "0"},
                       {**service_stable, "StateChangeTimestampMonotonic": "invalid"},
                       stable, {**service_stable, "NRestarts": "invalid"}):
            for before, after in ((sample, service_stable), (service_stable, sample), (sample, sample)):
                with self.subTest(before=before, after=after):
                    scan = model.ScanResult({}, {}, True, {}, properties={service: before, timer: stable})
                    with patch.object(self.job.fleet, "show_all", return_value={service: after, timer: stable}) as show:
                        self.assertEqual(self.job.fleet.sample_stability(scan, [service, timer]),
                                         ({timer}, {service: "stability unverified"}))
                    show.assert_called_once_with([service, timer], engineer.PROPERTIES)


if __name__ == "__main__":
    unittest.main()
