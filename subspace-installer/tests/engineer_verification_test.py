"""Verification evidence, fresh diagnoses and ladder expiry in the same repair pass."""

from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest
from unittest.mock import patch

from engineer_fakes import Fixture, FleetVM, GATEWAY, OTHER, TIMER, fault, reapply_props, reapply_unit, unit_of
import engineer
import engineer_journal as keys
import engineer_model as model
from engineer_model import Action
import engineer_probes
import engineer_report


class VerificationTests(Fixture):
    def test_failed_dashboard_confirms_failure_when_the_gateway_systemd_sample_is_missing(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken, vm.dashboard = False, False, True
        vm.show_omits.add(GATEWAY)
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        self.job.fleet = self.job.reapplies.fleet = engineer.Fleet(
            self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lambda _: None, spawn=vm.spawn)
        fault_ = model.Fault(model.FLEET, "1 unit", "fixture", Action.REAPPLY)
        run = self.job.journal.begin(fault_, [GATEWAY])
        vm.reapplies[unit_of(self.db, run.id)] = reapply_props(0)
        verified = self.job.fleet.verify([GATEWAY], sample=True)
        self.assertIn(GATEWAY, verified.unread)
        self.assertIn(GATEWAY, verified.endpoint_faults)
        self.passes(1000)
        (outcome, evidence), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
        self.assertEqual((outcome, json.loads(evidence)["units"]), ("unresolved", {GATEWAY: "unresolved"}))
        self.assertEqual([(item.key, item.observed) for item in self.novel], [(GATEWAY, "dashboard not responding")])
        status = self.job.journal.status(keys.LAST_PASS)
        self.assertIn(GATEWAY, status["faults"])
        self.assertIs(status["checks"][GATEWAY], False)
        self.assertIn(f"impact: {GATEWAY}, {model.GATEWAY_CHECK};",
                      engineer_report.line(1, "fixture", verified, "#example-fleet", "monitor"))

    def test_officer_failure_during_settle_prevents_restoration_and_ladder_clear(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken, vm.officer_up = True, False, True
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        vm.unit_properties[GATEWAY] = ("LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                                       "StateChangeTimestampMonotonic=1000000\n")
        requests = []

        def request(*args, **kwargs):
            if "/api/v1/me" in args:
                requests.append(vm.officer_up)
            return vm.run(*args, **kwargs)

        def sleep(seconds):
            if seconds == engineer.SETTLE_SECONDS:
                vm.officer_up = False

        fleet = engineer.Fleet(self.job.config, run=request, irc_probe=lambda _: True, sleep=sleep)
        self.job.fleet = fleet
        run = self.job.journal.begin(fault(action=Action.RESTART), [GATEWAY])
        with self.db:
            self.db.execute("INSERT INTO retry VALUES (?, 'reload', 1, 2000, 'unresolved', 0)", (GATEWAY,))
        verified = fleet.verify([GATEWAY], sample=True)
        self.assertEqual(requests, [False], "the only officer request runs after settling")
        self.assertIn(GATEWAY, verified.verified_units, "systemd stayed stable")
        self.assertIs(verified.health(GATEWAY), False)
        self.assertIs(self.job.accept(verified, settle=((run, {}),))[0][run.id], model.Outcome.UNRESOLVED)
        self.assertEqual(self.rows("SELECT action, outcome FROM retry WHERE target=? ORDER BY action", (GATEWAY,)),
                         [("reload", "unresolved"), ("restart", "unresolved")])

    def test_unreadable_probe_inputs_prove_neither_failure_nor_restoration(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lambda _: None)
        for unit, name, check in ((GATEWAY, "stargate.json", model.GATEWAY_CHECK),
                                  (model.PROXY, "proxy.json", model.PROXY_CHECK)):
            path = str(model.ETC / name)
            with self.subTest(unit=unit):
                vm.files[str(model.ETC / "units")] = f"{unit}\n"
                vm.files[path] = b"not JSON"
                vm.commands.clear()
                scan = fleet.verify([unit], sample=True)
                self.assertNotIn(check, scan.endpoints)
                self.assertNotIn(unit, scan.endpoint_faults)
                self.assertIn(name, scan.faults[model.CONFIG].cause)
                self.assertIsNone(model.participant(scan, unit))
                self.assertFalse(any("/usr/bin/curl" in args and any("/api/fleet" in arg or "/v1/models" in arg
                                                                     for arg in args) for args in vm.commands))
                del vm.files[path]
                vm.gateway_up = vm.proxy_up = False
                vm.unit_properties[unit] = ("LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                                            "StateChangeTimestampMonotonic=1000000\n")
                if unit == GATEWAY:
                    vm.gateway_setting_broken = True
                scan = fleet.verify([unit], sample=True)
                self.assertIs(scan.endpoints[check], False, "a curl request failed, unlike the unreadable input")
                self.assertIn(unit, scan.endpoint_faults)
                self.assertEqual(model.participant(scan, unit), model.Outcome.UNRESOLVED)
                vm.gateway_up = vm.proxy_up = True
                vm.gateway_setting_broken = False

    def test_partial_reapply_escalates_only_confirmed_failures_and_rechecks_pending_without_replaying(self):
        self.fleet.faults.update({unit: fault(unit, Action.REAPPLY) for unit in (GATEWAY, OTHER, TIMER)})

        def partial_reapply():
            self.fleet.starting.add(GATEWAY)
            self.fleet.missing_samples.add(TIMER)
            self.fleet.faults[OTHER] = fault(OTHER)

        self.fleet.after_reapply = partial_reapply
        self.passes(1000, 1001)
        (verification,) = self.rows("SELECT verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual(json.loads(verification)["units"],
                         {GATEWAY: "verification pending", TIMER: "verification pending", OTHER: "unresolved"})
        self.assertEqual([item.key for item in self.novel], [OTHER])
        self.assertEqual(self.fleet_backoff(), [("reapply", 1, 1061)])
        # A later pass still lacks one sample, but can independently prove the gateway healthy.
        self.fleet.starting.clear()
        self.passes(1070)
        self.assertEqual(self.pending_verification(), [(1, TIMER, Action.REAPPLY)])
        self.assertEqual(self.rows("SELECT attempts FROM retry WHERE target=? AND action='reapply'", (TIMER,)), [(1,)])
        self.assertNotIn(GATEWAY, self.job.journal.status(keys.LAST_PASS)["verificationPending"])
        # Only positive failure escalates the timer, without charging or running a second reapply.
        self.fleet.faults[TIMER] = fault(TIMER, Action.START)
        self.passes(1080)
        self.assertEqual([item.key for item in self.novel], [OTHER, TIMER])
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.fleet_backoff(), [("reapply", 1, 1061)])
        self.assertEqual(self.rows("SELECT attempts, outcome FROM retry WHERE target=? AND action='reapply'", (TIMER,)),
                         [(1, "unresolved")])

    def test_reapply_with_only_pending_evidence_is_not_unresolved(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.after_reapply = lambda: self.fleet.unread.add(GATEWAY)
        self.passes(1000, 1001, 1100)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("verification pending",)])
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.novel, [])
        self.fleet.unread.clear()
        awaiting = self.job.journal.awaiting()
        with self.db:
            self.db.execute("CREATE TRIGGER refused_resolution BEFORE UPDATE OF outcome ON retry "
                            "BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.job.settle_outstanding(None, [], awaiting)
        self.assertEqual(self.job.journal.summary()["lastRun"]["outcome"], "verification pending")
        self.assertEqual(self.job.journal.awaiting(), awaiting)
        self.db.execute("DROP TRIGGER refused_resolution")
        self.passes(1200)
        self.assertEqual(self.pending_verification(), [])
        resolved = self.job.journal.summary()["lastRun"]
        self.assertEqual(resolved["outcome"], "restored")
        self.assertEqual(resolved["verification"]["units"], {GATEWAY: "restored"})
        self.assertNotIn("verificationPending", resolved["verification"])
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])

    def test_a_timer_repair_exposes_gateway_failure_to_the_pending_reapply_not_the_planner(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)

        def partial_reapply():
            self.fleet.starting.add(GATEWAY)
            self.fleet.faults[TIMER] = fault(TIMER, Action.START)

        self.fleet.after_reapply = partial_reapply
        repair = self.fleet.repair

        def repair_timer(item):
            result = repair(item)
            if item.key == TIMER:
                self.fleet.starting.remove(GATEWAY)
                self.fleet.faults[GATEWAY] = fault(observed="failed after timer start")
            return result

        with patch.object(self.fleet, "repair", side_effect=repair_timer):
            self.passes(1000, 1001)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None), (Action.START, TIMER)])
        self.assertEqual([(item.key, item.observed) for item in self.novel], [(GATEWAY, "failed after timer start")])
        (outcome, evidence), = self.rows("SELECT outcome, verification FROM runs WHERE action='reapply'")
        self.assertEqual((outcome, json.loads(evidence)["unitReasons"]),
                         ("unresolved", {GATEWAY: "failed after timer start"}))
        self.assertEqual(self.pending_verification(), [])

    def test_an_incidental_healthy_sample_does_not_restore_a_pending_reapply_unit(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)

        def partial_reapply():
            self.fleet.starting.add(GATEWAY)
            self.fleet.faults[TIMER] = fault(TIMER, Action.START)

        self.fleet.after_reapply = partial_reapply
        repair = self.fleet.repair

        def repair_timer(item):
            result = repair(item)
            self.fleet.starting.remove(GATEWAY)
            return result

        with patch.object(self.fleet, "repair", side_effect=repair_timer):
            self.passes(1000, 1001)
        self.assertEqual(self.pending_verification(), [(1, GATEWAY, Action.REAPPLY)])
        self.passes(1002)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("restored",)])

    def pending_reapply(self):
        """A reapply of the gateway settled pending, as the gateway could not be read after it."""
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.after_reapply = lambda: self.fleet.unread.add(GATEWAY)
        self.passes(1000, 1001, 1100)
        (verification,), = self.rows("SELECT verification FROM runs WHERE id=1")
        return json.loads(verification)

    def pending_verification(self):
        return [(run.id, unit, run.fault.action) for run, verification in self.job.journal.awaiting()
                for unit in sorted(verification["verificationPending"])]

    def test_old_recheck_cannot_rewrite_a_newer_pending_fleet_or_unit_row(self):
        first_verification = self.pending_reapply()
        (first, _), = self.job.journal.awaiting()
        second = self.job.journal.begin(first.fault, first.units)
        pending = self.fleet.verify(first.units, sample=True)
        self.job.journal.settle(second.id, self.job.settlement(second, pending))
        self.fleet.unread.clear()
        restored = self.fleet.verify(first.units, sample=True)
        rows = {target: self.job.journal.ladder(target, Action.REAPPLY) for target in (model.FLEET, GATEWAY)}
        self.assertEqual({row.run for row in rows.values()}, {second.id})
        # The recheck only says what it intends; the journal's guarded update (owner and pending) decides.
        older, _ = self.job.recheck(first, first_verification, restored)
        self.assertIs(older.outcome, model.Outcome.RESTORED)
        self.assertEqual({change.target for change in older.changes}, {model.FLEET, GATEWAY})
        with self.job.journal.transaction():
            self.job.journal.write_update(first.id, older)
        self.assertEqual({target: self.job.journal.ladder(target, Action.REAPPLY) for target in rows}, rows)
        (second, verification), = self.job.journal.awaiting()
        newer, _ = self.job.recheck(second, verification, restored)
        self.assertEqual(newer.clears, (model.Clear(GATEWAY, Action.REAPPLY),))
        with self.job.journal.transaction():
            self.job.journal.write_update(second.id, newer)
        for target in rows:
            ladder = self.job.journal.ladder(target, Action.REAPPLY)
            self.assertEqual((ladder.run, ladder.outcome), (second.id, model.Outcome.RESTORED))

    def test_an_older_reloads_recheck_cannot_clear_a_newer_restarts_row(self):
        fault_, units = self.job.fleet_fault(Action.RELOAD, [fault(action=Action.RELOAD)])
        self.fleet.faults[GATEWAY] = fault(action=Action.START)
        first = self.job.journal.begin(self.fleet.faults[GATEWAY], units)
        self.job.journal.settle(first.id, self.job.settlement(first, self.fleet.verify(units, sample=True)))
        self.job.record_observed(fault(action=Action.WATCH), self.fleet.scan())
        watch = self.job.journal.ladder(GATEWAY, Action.WATCH)
        self.fleet.faults.clear()
        older = self.job.journal.begin(fault_, units)
        self.fleet.unread.add(GATEWAY)
        self.job.journal.settle(older.id, self.job.settlement(older, self.fleet.verify(units, sample=True)))
        self.fleet.unread.clear()
        self.fleet.faults[GATEWAY] = fault()
        newer = self.job.journal.begin(fault(), units)
        self.job.journal.settle(newer.id, self.job.settlement(newer, self.fleet.verify(units, sample=True)))
        restart = self.job.journal.ladder(GATEWAY, Action.RESTART)
        self.assertEqual((restart.run, restart.outcome), (newer.id, model.Outcome.UNRESOLVED))

        self.fleet.faults.clear()
        self.job.settle_outstanding(None, [], self.job.journal.awaiting())
        self.assertEqual(self.job.journal.ladder(GATEWAY, Action.RESTART), restart)
        self.assertEqual(self.job.journal.ladder(GATEWAY, Action.WATCH), watch)
        self.assertIsNone(self.job.journal.ladder(GATEWAY, Action.START), "restoration clears older repair rows")
        reload = self.job.journal.ladder(GATEWAY, Action.RELOAD)
        self.assertEqual((reload.run, reload.outcome), (older.id, model.Outcome.RESTORED))
        self.assertEqual(self.job.journal.awaiting(), [])

    def test_expiry_keeps_a_pending_reload_row_through_incidental_failure_then_health(self):
        self.fleet.units.append(OTHER)
        reload_, units = self.job.fleet_fault(Action.RELOAD, [fault(action=Action.RELOAD)])
        run = self.job.journal.begin(reload_, units)
        self.fleet.unread.add(GATEWAY)
        verified = self.fleet.verify(units, sample=True)
        self.job.accept(verified, settle=((run, {}),))
        unit_row = self.job.journal.ladder(GATEWAY, Action.RELOAD)
        cooldown = self.job.journal.ladder(model.FLEET, Action.RELOAD)
        self.assertIs(unit_row.outcome, model.Outcome.PENDING)
        self.now += 70  # Both backoffs elapsed, but not the verification deadline.
        self.fleet.unread.clear()
        self.fleet.faults.update({TIMER: fault(TIMER, Action.START), OTHER: fault(OTHER, Action.RESTART)})
        repair = self.fleet.repair

        def repairs(item):
            result = repair(item)
            if item.key == TIMER:
                self.fleet.faults[GATEWAY] = fault(observed="failed incidentally")
            else:
                self.fleet.faults.pop(GATEWAY)
            return result

        with patch.object(self.fleet, "repair", side_effect=repairs):
            finished = self.job.plan_repairs(self.fleet.scan(), checked=model.LockState.FREE,
                                             lock=model.LockState.FREE, freed=False)
        self.assertEqual(self.fleet.repairs, [(Action.START, TIMER), (Action.RESTART, OTHER)])
        self.assertTrue(finished.scan.restored(GATEWAY), "the latest scan lost the pending evidence")
        self.assertEqual(self.job.journal.ladder(GATEWAY, Action.RELOAD), unit_row)
        self.assertEqual(self.job.journal.ladder(model.FLEET, Action.RELOAD), cooldown)
        self.job.settle_outstanding(None, [], self.job.journal.awaiting())
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=?", (run.id,)), [("restored",)])

    def test_unavailable_observation_has_no_pending_repair_fields(self):
        self.fleet.unread.add(GATEWAY)
        self.fleet.faults[GATEWAY] = fault(action=Action.OBSERVE, observed="unit unreadable")
        self.passes(1000)
        outcome, data = self.rows("SELECT outcome, verification FROM runs")[0]
        record = json.loads(data)
        self.assertEqual((outcome, record["after"], record["checks"][GATEWAY]), ("observed", "unit unreadable", None))
        self.assertFalse({"verificationPending", "verifyingSince", "verificationClock"} & record.keys())
        self.assertEqual(self.job.journal.awaiting(), [])

    def test_expiry_ignores_pending_text_not_owned_by_the_journal(self):
        with self.db:
            self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 1000, 'restored', 1)", (GATEWAY,))
            self.db.execute("INSERT INTO retry VALUES (?, 'reload', 1, 1000, 'restored', 1)", (model.FLEET,))
        evidence = replace(self.fleet.scan(), verification_pending={GATEWAY: "a verify scan's own evidence"})
        scan = evidence.carrying()  # The pass goes on without it: only the journal says what is pending.
        self.assertEqual(scan.verification_pending, {})
        self.job.expire(scan)
        self.assertEqual(self.rows("SELECT target FROM retry"), [])

    def test_one_participant_model_settles_and_rechecks_a_run(self):
        restored, pending, removed = model.Outcome.RESTORED, model.Outcome.PENDING, model.Outcome.REMOVED
        unresolved = model.Outcome.UNRESOLVED
        for results, waiting, fleet_wide, expected in (
                ({GATEWAY: restored, OTHER: pending}, {OTHER: "fixture"}, True,
                 (pending, "1/2 restored; 1 awaiting verification")),
                ({GATEWAY: restored, OTHER: unresolved, TIMER: pending}, {TIMER: "fixture"}, True,
                 (unresolved, "1/3 restored; 1 awaiting verification")),
                ({GATEWAY: removed, OTHER: restored}, {}, True, (restored, "1/1 restored")),
                ({GATEWAY: removed}, {}, False, (removed, None)), ({GATEWAY: restored}, {}, False, (restored, None)),
                ({GATEWAY: model.Outcome.DEFERRED, OTHER: removed}, {}, True, (model.Outcome.DEFERRED, "0/1 restored")),
                ({GATEWAY: model.Outcome.OBSERVED}, {}, False, (model.Outcome.OBSERVED, None))):
            with self.subTest(results=results):
                outcome, after = expected
                self.assertEqual(model.aggregate(results), outcome)
                run = model.Run(1, 1000, fault(model.FLEET if fleet_wide else GATEWAY, Action.REAPPLY), list(results))
                if fleet_wide:  # seen_after owns what was seen after, a fleet-wide run's count included.
                    self.assertEqual(model.seen_after(run, outcome, results, waiting, {}), after)
                self.assertEqual(model.seen_after(run, outcome, results, waiting, {}, repair_ran=False),
                                 model.REPAIR_NOT_RUN)

    def test_removed_run_summary_uses_the_two_recorded_terminal_reasons(self):
        report = model.Fault(model.FLEET, "2 units", "fixture", Action.REAPPLY)
        run = self.job.journal.begin(report, [GATEWAY, TIMER])
        self.fleet.skipped.add(GATEWAY)
        self.fleet.starting.add(TIMER)
        verified = self.fleet.verify(run.units, sample=True)
        self.assertIs(self.job.accept(verified, settle=((run, {}),))[0][run.id], model.Outcome.PENDING)
        self.assertEqual(self.job.journal.summary()["lastRun"]["verification"]["unitReasons"],
                         {GATEWAY: "stopped on purpose"})
        self.fleet.units.remove(GATEWAY)  # Its later state is now 'removed', not how the run settled it.
        self.fleet.starting.remove(TIMER)
        self.fleet.skipped.add(TIMER)
        self.passes(1001)
        final = self.job.journal.summary()["lastRun"]["verification"]
        self.assertEqual(final["after"], "stopped on purpose")
        self.assertEqual(final["unitReasons"], {GATEWAY: "stopped on purpose", TIMER: "stopped on purpose"})

    def test_a_recheck_rewrites_the_run_keeps_its_first_checks_and_refreshes_a_queued_report(self):
        first = self.pending_reapply()
        with self.db:
            self.db.execute("UPDATE reports SET state='queued', message='as queued' WHERE run=1")
        self.fleet.unread.clear()
        self.now = 1200
        self.job.settle_outstanding(None, [], self.job.journal.awaiting())
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE id=1")
        verification = json.loads(verification)
        self.assertEqual(outcome, "restored")
        self.assertEqual(verification["checks"], first["checks"], "the settlement's own snapshot stays")
        self.assertEqual(verification["resolved"], {GATEWAY: {"outcome": "restored", "at": 1200, "check": True}})
        self.assertEqual((verification["units"], verification["after"]), ({GATEWAY: "restored"}, "1/1 restored"))
        (state, message), = self.rows("SELECT state, message FROM reports WHERE run=1")
        self.assertEqual(state, "queued")
        self.assertIn("installer reapply restored, 1/1 units restored", message)
        self.assertEqual(self.rows("SELECT outcome FROM retry WHERE target=? AND action='reapply'", (GATEWAY,)),
                         [("restored",)])

    def test_a_recheck_leaves_a_sent_report_as_it_went(self):
        self.pending_reapply()
        with self.db:
            self.db.execute("UPDATE reports SET state='sent', message='as sent' WHERE run=1")
        self.fleet.unread.clear()
        self.passes(1200)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=1"), [("restored",)])
        self.assertEqual(self.rows("SELECT state, message FROM reports WHERE run=1"), [("sent", "as sent")])

    def test_a_rechecked_failure_escalates_from_its_result_whatever_its_ladder_row(self):
        self.pending_reapply()
        with self.db:  # The row the settlement charged has gone, as by expiry: nothing for the recheck to update.
            self.db.execute("DELETE FROM retry WHERE target=?", (GATEWAY,))
        self.fleet.unread.clear()
        self.fleet.faults[GATEWAY] = fault(GATEWAY, Action.RESTART)
        self.passes(1200)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=1"), [("unresolved",)])
        self.assertIn((GATEWAY, Action.ESCALATE), [(item.key, item.action) for item in self.novel])

    def test_status_and_impact_list_confirmed_failures_only(self):
        unread = fault(GATEWAY, Action.OBSERVE, "unit unavailable")
        scan = model.ScanResult({GATEWAY: False, OTHER: False}, {model.IRC_CHECK: True}, True,
                                {GATEWAY: unread, OTHER: fault(OTHER)}, sampled_at=self.boot_clock(),
                                assessments={GATEWAY: model.UnitAssessment(fault=unread, unread=True)},
                                unavailable={model.API_CHECK: engineer_probes.WRAPPER_FAILED})
        status = model.PassResult(model.LockState.FREE, model.LockState.FREE, scan).to_status()
        self.assertEqual(status["faults"], [OTHER])
        self.assertEqual(status["unavailable"], {GATEWAY: "unit unavailable", model.API_CHECK: engineer_probes.WRAPPER_FAILED})
        self.assertEqual(status["checks"], {GATEWAY: None, OTHER: False, model.API_CHECK: None, model.IRC_CHECK: True,
                                            model.CONFIG: True})
        self.assertIn(f"impact: {OTHER};", engineer_report.line(1, "fixture", scan, "#example-fleet", "monitor"))
        self.assertFalse(scan.restored(GATEWAY), "restoration still needs a pass")

    def test_probe_wrappers_that_fail_are_unavailable_apart_from_failed_requests(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        vm.settings["api"] = {"url": "https://api.example.com/api", "enrolment": True}
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lambda _: None)
        scan = fleet.scan()
        self.assertEqual((scan.endpoints[model.GATEWAY_CHECK], scan.endpoints[model.OFFICER_CHECK]), (True, True))
        for case, setup, ok in (
                ("sudo could not start curl", lambda: setattr(vm, "curl_wrapper_fails", True), None),
                ("the connection failed", lambda: setattr(vm, "gateway_up", False), False),
                ("a non-200 answer", lambda: setattr(vm, "gateway_status", "503"), False)):
            with self.subTest(case):
                vm.gateway_up, vm.gateway_status, vm.curl_wrapper_fails = True, None, False
                setup()
                scan = fleet.scan()
                self.assertIs(scan.endpoints.get(model.GATEWAY_CHECK), ok)
                self.assertEqual(scan.unavailable.get(model.GATEWAY_CHECK),
                                 engineer_probes.WRAPPER_FAILED if ok is None else None)
                self.assertEqual(GATEWAY in scan.endpoint_faults, ok is False, "only a request that ran can fail")
        vm.gateway_up, vm.gateway_status, vm.curl_wrapper_fails = True, None, False
        for wrapper, ok in (((1, False), None), ((127, True), None), ((1, True), False), ((2, True), False)):
            with self.subTest(officer=wrapper):
                vm.officer_wrapper = wrapper
                scan = fleet.scan()
                self.assertIs(scan.endpoints.get(model.OFFICER_CHECK), ok)
                self.assertEqual(model.OFFICER_CHECK in scan.unavailable, ok is None)
                # Status and the report's impact list confirmed failures only.
                self.assertIs(scan.health(GATEWAY), None if ok is None else False)
                self.assertEqual(model.OFFICER_CHECK in scan.checks() and scan.checks()[model.OFFICER_CHECK] is False,
                                 ok is False)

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
                return engineer.CommandResult(engineer.COMMAND_TIMEOUT, None)
            return result

        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{TIMER}\n"
        fleet = engineer.Fleet(self.job.config, run=run, irc_probe=lambda _: True, sleep=sleeps.append)
        self.job.fleet = self.job.reapplies.fleet = fleet
        self.passes(1000)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs ORDER BY id"),
                         [("reload", "unresolved"), ("restart", "verification pending"), ("start", "restored")])
        self.assertEqual(sleeps, [engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS] * 3)
        self.assertEqual(self.rows("SELECT action, outcome FROM retry WHERE target=? ORDER BY action", (GATEWAY,)),
                         [("reload", "unresolved"), ("restart", "verification pending")])
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["verificationPending"][GATEWAY],
                         "still starting after the repair")
        (verification,), = self.rows("SELECT verification FROM runs WHERE action='restart'")
        self.assertIsNone(json.loads(verification)["checks"][GATEWAY])
        self.assertIs(self.job.journal.status(keys.LAST_PASS)["checks"][GATEWAY], False,
                      "the pass retains the reload's confirmed failure")

    def test_a_repair_that_could_not_launch_is_not_treated_as_possibly_applied(self):
        fleet = engineer.Fleet(self.job.config)
        with patch.object(subprocess, "run", side_effect=FileNotFoundError):
            repair = fleet.repair(fault())
        self.assertIs(repair.status, model.RepairStatus.FAILED)
        self.assertFalse(repair.needs_stability_check)
        scan = model.ScanResult({GATEWAY: True}, {}, True, {}, sampled_at=self.boot_clock())
        with patch.object(fleet, "scan", return_value=scan):
            scan = fleet.verify([GATEWAY], sample=repair.needs_stability_check)
        self.assertFalse(scan.restored(GATEWAY))
        self.assertEqual(scan.stability_failures, {})
        self.assertEqual(scan.verification_pending, {GATEWAY: "stability not checked; repair did not run"})

    def test_a_busy_reapply_settles_under_the_lease_without_sampling_or_false_failures(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, spawn=vm.spawn,
                               sleep=lambda _: self.fail("a busy reapply must not sample stability"))
        self.job.fleet = self.job.reapplies.fleet = fleet
        run = self.job.journal.begin(engineer.Fault(model.FLEET, "2 units", "fixture", Action.REAPPLY), [GATEWAY, OTHER])
        vm.reapplies[unit_of(self.db, run.id)] = reapply_props(model.BUSY)
        scan = fleet.scan

        def while_leased():
            self.assertTrue(vm.leased)
            return scan()

        with patch.object(fleet, "scan", side_effect=while_leased) as scanned:
            self.passes(1000)
        scanned.assert_called_once()
        outcome, report = self.rows("SELECT outcome, verification FROM runs")[0]
        self.assertEqual((outcome, json.loads(report)["after"], json.loads(report)["units"]),
                         ("deferred", "repair not run", {GATEWAY: "deferred", OTHER: "removed"}))
        self.assertTrue(self.job.journal.status(keys.LAST_PASS)["checks"][GATEWAY])
        self.assertEqual(self.rows("SELECT * FROM retry"), [])

    def test_sweep_requires_a_generated_name_and_a_confirmed_finished_transient(self):
        vm = FleetVM(self.path)
        finished, persistent, running, ambiguous = (reapply_unit(i, 1000) for i in range(1, 5))
        foreign = model.REAPPLY + "-custom.service"
        vm.reapplies = {finished: reapply_props(0), persistent: reapply_props(1).replace("Transient=yes", "Transient=no"),
                        running: reapply_props(0).replace("SubState=exited", "SubState=running"),
                        ambiguous: reapply_props(1).replace("Transient=yes\n", ""), foreign: reapply_props(1)}
        self.job.reapplies.fleet = engineer.Fleet(self.job.config, run=vm.run)
        self.job.reapplies.sweep()
        self.assertCountEqual(vm.reapplies, [persistent, running, ambiguous, foreign])
        self.assertFalse(any(foreign in command for command in vm.commands))

    def test_a_stopped_unit_ends_carried_stability_failures_and_does_not_block_fleet_expiry(self):
        before = self.fleet.scan().with_stability_failures({GATEWAY: fault()})
        self.fleet.skipped.add(GATEWAY)
        scan = self.fleet.scan().carrying(before)
        self.db.execute("INSERT INTO retry VALUES (?, 'reload', 1, 900, 'unresolved', 0)", (model.FLEET,))
        self.job.expire(scan)
        self.assertNotIn(GATEWAY, scan.units)
        self.assertEqual(self.rows("SELECT target FROM retry"), [])

    def test_an_interrupted_restart_while_activating_does_not_clear_or_expire_ladders(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        vm.gateway_properties = ("LoadState=loaded\nActiveState=activating\nNRestarts=0\n"
                                 "StateChangeTimestampMonotonic=1000000\nTimeoutStartUSec=30s\n")
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        sleeps = []
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, clock=lambda: 2, sleep=sleeps.append)
        self.job.fleet = self.job.reapplies.fleet = fleet
        run = self.job.journal.begin(fault(), [GATEWAY])  # The old process died after PID 1 took the restart.
        self.db.executemany("INSERT INTO retry VALUES (?, ?, 1, 900, 'unresolved', 0)",
                            [(GATEWAY, "reload"), (model.FLEET, "reapply")])
        self.db.commit()
        self.passes(1000)
        outcome, report = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))[0]
        self.assertEqual((outcome, json.loads(report)["after"], json.loads(report)["actionSucceeded"]),
                         ("verification pending", "still starting after the repair", None))
        self.assertCountEqual(self.rows("SELECT target, action FROM retry"),
                              [(GATEWAY, "reload"), (GATEWAY, "restart"), (model.FLEET, "reapply")])
        self.assertEqual(sleeps, [engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS])
        self.assertEqual(vm.repairs(), [])

    def real_verification(self, vm, sleeps, clock=lambda: 3):
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, clock=clock, sleep=sleeps.append,
                               boot_clock=self.boot_clock)
        self.job.fleet = self.job.reapplies.fleet = fleet

    def test_a_failed_disabled_unit_then_seen_inactive_settles_without_a_ladder(self):
        vm, sleeps = FleetVM(self.path), []
        props = "LoadState=loaded\nUnitFileState=disabled\n"
        vm.unit_properties[GATEWAY] = props + "ActiveState=failed\n"
        run = vm.run

        def restart(*args, **kwargs):
            if "restart" in args and args[-1] == GATEWAY:
                vm.unit_properties[GATEWAY] = props + "ActiveState=inactive\n"
            return run(*args, **kwargs)

        vm.run = restart
        self.real_verification(vm, sleeps)
        self.passes(1000, 1001)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("restart", "removed")])
        self.assertEqual(self.job.journal.summary()["lastRun"]["verification"]["after"], "stopped on purpose")
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["stoppedUnits"], {GATEWAY: "stopped on purpose"})
        self.assertEqual(self.rows("SELECT target FROM retry"), [])
        self.assertEqual(self.job.journal.awaiting(), [])
        self.assertEqual(sleeps, [engineer.STARTUP_GRACE, engineer.SETTLE_SECONDS])

    def test_a_timestamp_only_reload_is_pending_at_settlement_and_recheck_until_disabled(self):
        vm, sleeps = FleetVM(self.path), []
        vm.gateway_up, vm.gateway_setting_broken = True, False
        self.real_verification(vm, sleeps)
        props = "LoadState=loaded\nUnitFileState=enabled\nNRestarts=0\nTimeoutStartUSec=30s\n"
        active = props + "ActiveState=active\nStateChangeTimestampMonotonic=1000000\n"
        reloading = props + "ActiveState=reloading\nStateChangeTimestampMonotonic=2000000\n"

        def samples():
            vm.unit_properties[GATEWAY] = active
            vm.restarts_after[GATEWAY] = (1, reloading)

        run = self.job.journal.begin(fault(), [GATEWAY])  # A repair was sent just before shutdown.
        for now in (1000, 1001):
            samples()
            self.passes(now)
            self.assertEqual(self.pending_verification(), [(run.id, GATEWAY, Action.RESTART)])
            self.assertEqual(self.job.journal.summary()["lastRun"]["verification"]["after"],
                             "still starting after the repair")
        self.assertEqual(vm.repairs(), [])

        # Equivalent to systemctl disable --now while the run is waiting for proof.
        stopping = ("LoadState=loaded\nUnitFileState=disabled\nNRestarts=0\nTimeoutStartUSec=1s\n"
                    "StateChangeTimestampMonotonic=500000\n")
        vm.gateway_up = False
        vm.unit_properties[GATEWAY] = active
        vm.restarts_after[GATEWAY] = (1, stopping + "ActiveState=deactivating\n")
        self.passes(1002)
        self.assertEqual(self.pending_verification(), [(run.id, GATEWAY, Action.RESTART)])
        status = self.job.journal.status(keys.LAST_PASS)
        # The full recheck updated the journal's pending reason, which status reads only from the journal.
        self.assertEqual(status["verificationPending"][GATEWAY], "still stopping after the repair")
        self.assertIsNone(status["checks"][GATEWAY])
        self.assertIsNone(status["checks"][model.GATEWAY_CHECK], "no dashboard diagnosis during an intentional stop")
        self.assertEqual(status["unavailable"][model.GATEWAY_CHECK], f"{GATEWAY} stopping")
        self.assertNotIn(GATEWAY, status["faults"])

        vm.restarts_after.clear()
        vm.unit_properties[GATEWAY] = stopping + "ActiveState=inactive\n"
        self.passes(1003)
        self.assertEqual(self.job.journal.summary()["lastRun"]["verification"]["after"], "stopped on purpose")
        self.assertEqual(self.rows("SELECT id, outcome FROM runs"), [(run.id, "removed")])
        self.assertEqual(self.rows("SELECT target FROM retry"), [])
        self.assertEqual(self.job.journal.awaiting(), [])

    def test_a_restart_counter_change_is_failure_even_if_the_baseline_was_activating(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        self.real_verification(vm, [])
        props = "LoadState=loaded\nUnitFileState=enabled\nStateChangeTimestampMonotonic=1000000\n"
        vm.unit_properties[GATEWAY] = props + "ActiveState=activating\nNRestarts=0\n"
        vm.restarts_after[GATEWAY] = (1, props + "ActiveState=active\nNRestarts=1\n")
        scan = self.job.fleet.verify([GATEWAY], sample=True)
        self.assertEqual(model.participant(scan, GATEWAY), model.Outcome.UNRESOLVED)
        self.assertEqual(scan.stability_failures[GATEWAY].observed, "restarted again")
        self.assertIs(scan.health(GATEWAY), False)

    def test_a_hanging_oneshot_resolves_when_its_start_timeout_precedes_the_cap(self):
        vm = FleetVM(self.path)
        run = self.job.journal.begin(fault(), [GATEWAY])
        # Verification began long after dispatch, and this transition began one second before the first sample.
        start = run.started + 80
        self.real_verification(vm, [], clock=lambda: self.now - start + 10)
        vm.unit_properties[GATEWAY] = ("LoadState=loaded\nType=oneshot\nUnitFileState=enabled\nActiveState=activating\n"
                                       "NRestarts=0\nStateChangeTimestampMonotonic=9000000\nTimeoutStartUSec=30s\n")
        self.passes(start, start + 28)
        self.assertEqual(self.pending_verification(), [(run.id, GATEWAY, Action.RESTART)])
        self.passes(start + 29)
        self.assertEqual(self.pending_verification(), [])
        summary = self.job.journal.summary()["lastRun"]
        self.assertEqual(summary["outcome"], "unresolved")
        self.assertEqual(summary["verification"]["unitReasons"], {GATEWAY: model.STARTUP_OVERDUE})
        self.assertEqual(summary["verification"]["after"], model.STARTUP_OVERDUE)
        self.assertNotIn("verificationPending", self.job.journal.status(keys.LAST_PASS))
        self.assertEqual(vm.repairs(), [])

    def test_a_long_reapply_gets_a_fresh_verification_window_for_starting_or_stopping(self):
        for transition, reason in (("starting", model.STARTUP_OVERDUE), ("stopping", model.STOP_OVERDUE)):
            with self.subTest(transition=transition):
                # Dispatch time is deliberately already past the cap at the first verification sample.
                now = 1000 if transition == "starting" else 3000
                self.now = now
                self.fleet.starting.clear()
                self.fleet.stopping.clear()
                fault_, units = self.job.fleet_fault(Action.REAPPLY, [fault(action=Action.REAPPLY)])
                run = self.job.journal.begin(fault_, units)
                self.fleet.reapplies[unit_of(self.db, run.id)] = model.Repair(model.RepairStatus.APPLIED)
                self.fleet.receipts[unit_of(self.db, run.id)] = {"started": True, "exit": 0}
                getattr(self.fleet, transition).add(GATEWAY)
                settled = now + model.VERIFICATION_LIMIT + 10
                self.passes(settled, settled + model.VERIFICATION_LIMIT - 1)
                (_, evidence), = self.job.journal.awaiting()
                self.assertEqual(evidence["verifyingSince"], settled)
                self.assertEqual(list(evidence["verificationPending"]), [GATEWAY])
                self.passes(settled + model.VERIFICATION_LIMIT)
                self.assertFalse(self.job.journal.awaiting())
                (outcome, evidence), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
                self.assertEqual((outcome, json.loads(evidence)["unitReasons"]), ("unresolved", {GATEWAY: reason}))

    def test_a_later_timer_scan_settles_a_pending_reload_that_it_sees_stopped(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.RELOAD), TIMER: fault(TIMER, Action.START)})
        repair = self.fleet.repair
        self.db.execute("""CREATE TRIGGER keep_pending_reload BEFORE DELETE ON retry
                           WHEN OLD.action='reload' AND OLD.target<>'fleet'
                            AND (SELECT outcome FROM runs WHERE id=OLD.run)='verification pending'
                           BEGIN SELECT raise(ABORT, 'reload still pending'); END""")

        def repairs(item):
            result = repair(item)
            if item.action is Action.RELOAD:
                self.fleet.starting.add(GATEWAY)
            elif item.key == TIMER:
                self.fleet.starting.clear()
                self.fleet.skipped.add(GATEWAY)
            return result

        with patch.object(self.fleet, "repair", side_effect=repairs):
            self.passes(1000)
        (outcome, evidence), = self.rows("SELECT outcome, verification FROM runs WHERE action='reload'")
        self.assertEqual((outcome, json.loads(evidence)["unitReasons"]), ("removed", {GATEWAY: "stopped on purpose"}))
        self.assertFalse(self.job.journal.awaiting())
        self.assertEqual(self.rows("SELECT target FROM retry WHERE target=?", (GATEWAY,)), [])

    def test_a_prior_stability_failure_wins_over_pending_evidence_only_in_the_pass(self):
        older = self.fleet.scan().with_stability_failures({GATEWAY: fault(observed="restarted again")})
        self.fleet.starting.add(GATEWAY)
        newer = self.fleet.verify([GATEWAY], sample=True)
        self.assertIsNone(model.participant(newer, GATEWAY))
        combined = newer.carrying(older)
        self.assertIs(combined.checks()[GATEWAY], False)
        self.assertIn(GATEWAY, combined.confirmed_faults())

    def test_a_standalone_watch_failure_is_in_the_checks_and_irc_impact(self):
        unit = "example-helper.service"
        target = model.runs(unit)
        self.fleet.units.append(unit)
        self.fleet.jobs.add(unit)
        self.fleet.faults[target] = fault(target, Action.WATCH, "failed")
        self.passes(1000)
        status = self.job.journal.status(keys.LAST_PASS)
        self.assertIs(status["checks"][target], False)
        self.assertIn(target, status["faults"])
        self.assertIn(f"impact: {target}", self.inbox.messages[0])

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
        names = [GATEWAY, OTHER, absent]
        baseline = dict.fromkeys(names, before)
        output = (f"Id={OTHER}\nActiveState=active\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\n\n"
                  f"Id={GATEWAY}\nActiveState=active\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\n".encode())
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8, output=output)) as run:
            after = fleet.show_all(names, engineer.PROPERTIES)
            self.assertEqual(engineer.sample_stability(baseline, after, names, {}), ({OTHER}, {}))
        run.assert_called_once()

    def test_timeout_on_a_timer_job_line_ending_does_not_confirm_its_definition(self):
        output = b"Id=example.timer\nActiveState=active\n\nId=example.service\nLoadState=loaded\n"
        fleet = engineer.Fleet(self.job.config)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8, output=output)):
            blocks = fleet.show_all(["example.service", "example.timer"], engineer.PROPERTIES)
        self.assertEqual(set(blocks), {"example.timer"})
        assessment = engineer_probes.classify("example.service", blocks.get("example.service", {}), 1000, True)
        self.assertTrue(assessment.unread)
        self.assertIs(assessment.fault.action, engineer.Action.OBSERVE)

    def test_an_alias_uses_the_block_with_its_canonical_id(self):
        alias = "example-alias.service"
        output = f"Id={OTHER}\nActiveState=inactive\n\nId={GATEWAY}\nNames={GATEWAY} {alias}\nActiveState=active\n"
        fleet = engineer.Fleet(self.job.config, run=lambda *args, **_: engineer.CommandResult(1, output))
        blocks = fleet.show_all([alias, OTHER], "ActiveState")
        self.assertEqual(blocks[alias]["Id"], GATEWAY)
        self.assertEqual(blocks[alias]["ActiveState"], "active")
        self.assertEqual(blocks[OTHER]["ActiveState"], "inactive")
        single, ok = fleet.show(alias, "ActiveState")
        self.assertEqual(single, blocks[alias])
        self.assertFalse(ok, "the single-unit read retains the command result")

    def test_loaded_service_without_an_active_state_is_not_healthy(self):
        found = engineer_probes.classify(GATEWAY, {"LoadState": "loaded"}, 1000, False).fault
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
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 2, 900, 'unresolved', 0)", (GATEWAY,))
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
        self.db.execute("INSERT INTO retry VALUES (?, 'reapply', 1, 900, 'unresolved', 0)", (model.FLEET,))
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
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 2, 2000, 'unresolved', 0)", (OTHER,))
        old_watch, new_watch = model.runs(OTHER), model.runs(GATEWAY)
        self.db.execute("INSERT INTO retry VALUES (?, 'watch', 1, 2000, 'observed', 0)", (old_watch,))
        self.fleet.faults[new_watch] = fault(new_watch, engineer.Action.WATCH)
        run = self.job.journal.begin(fault(), [GATEWAY])
        self.fleet.units.remove(OTHER)
        scan = self.fleet.scan()
        self.db.execute("""CREATE TRIGGER blocked_watch BEFORE INSERT ON runs WHEN new.action='watch'
                         BEGIN SELECT raise(ABORT, 'fixture'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.job.accept(scan, settle=((run, {}),))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.assertEqual(self.rows("SELECT target, after FROM retry ORDER BY target"), [(OTHER, 2000), (old_watch, 2000)])
        self.assertEqual(self.rows("SELECT run FROM reports"), [])
        self.assertEqual(self.novel, [])
        self.db.execute("DROP TRIGGER blocked_watch")
        self.assertIs(self.job.accept(scan, settle=((run, {}),))[0][run.id], model.Outcome.RESTORED)
        self.assertEqual(self.rows("SELECT target FROM retry ORDER BY target"), [(GATEWAY,), (new_watch,)])

    def test_brokers_own_descriptors_can_disappear_before_the_committer_releases_the_lease(self):
        vm = FleetVM(self.path)
        vm.gateway_properties = "LoadState=bad-setting\nActiveState=inactive\n"
        children = []
        program = f'''import os, socket, sys
sys.path.insert(0, {str(Path(engineer.__file__).parent)!r})
import engineer_reapply_unit as helper
helper.SETUP_LOCK, helper.INSTALL_LOCK = {str(vm.lock_paths[0])!r}, {str(vm.lock_paths[1])!r}
helper.ROOT = os.geteuid()
with socket.socket(fileno=0) as channel:
    helper.send_lease(channel)
'''

        def spawn(_command, **kwargs):
            child = subprocess.Popen([sys.executable, "-B", "-c", program], **kwargs)
            children.append(child)
            return child

        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lambda _: None, spawn=spawn)
        self.job = engineer.Engineer(self.db, fleet, self.job.config, self.inbox.connect, lambda: self.now)
        self.passes(1000)
        name = unit_of(self.db, 1)
        settle = self.job.journal.write_settlement

        def while_holding(*args, **kwargs):
            # The broker has already closed both of its descriptors; these locks are held by the committer.
            self.assertEqual(children[0].poll(), 0)
            self.assertTrue(vm.leased)
            result = settle(*args, **kwargs)
            self.assertTrue(vm.leased)
            return result

        with patch.object(self.job.journal, "write_settlement", side_effect=while_holding) as written:
            self.passes(1001)
        written.assert_called_once()
        self.assertFalse(vm.leased)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])
        self.assertNotIn(name, vm.reapplies)

    def test_an_unconfirmed_launch_records_each_participant_without_charging_attempts(self):
        self.fleet.faults.update({unit: fault(unit, Action.REAPPLY) for unit in (GATEWAY, OTHER)})
        self.fleet.lost = True
        self.passes(1000, 1100)
        run = self.job.journal.summary()["lastRun"]
        self.assertEqual(run["verification"]["units"], {GATEWAY: "deferred", OTHER: "deferred"})
        self.assertEqual(self.fleet_backoff(), [("reapply", 0, 1160)])

    def test_a_later_repair_that_verifies_the_unit_supersedes_its_earlier_stability_failure(self):
        """A reload finds A unstable; after the timer's repair A is seen failed and restarted in the same pass, and
        passes both samples: each run settles from its own verification, so the reload is unresolved and the restart
        restored."""
        self.fleet.faults[GATEWAY] = fault(action=Action.RELOAD)
        self.fleet.faults[TIMER] = fault(TIMER, Action.START)
        self.fleet.crashes.add(GATEWAY)
        verify = self.fleet.verify

        def verify_then_restart(units, *, sample):
            scan = verify(units, sample=sample)
            if self.fleet.repairs[-1][0] is Action.RELOAD:  # The crash shows the unit failed again, then it stabilises.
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
        another_reapply = self.job.journal.begin(reapply.fault, reapply.units)
        crashed = self.job.journal.begin(fault(TIMER, Action.START), [TIMER])
        another = self.job.journal.begin(fault(OTHER), [OTHER])
        self.assertCountEqual([run.id for run in self.job.journal.started_runs()], [crashed.id, another.id])
        with patch.object(self.fleet, "verify", wraps=self.fleet.verify) as verify:
            self.job.settle_outstanding(None, [crashed, another], [])
        verify.assert_called_once_with(sorted([TIMER, OTHER]), sample=True)
        self.assertEqual(self.rows("SELECT id FROM runs WHERE outcome='started' ORDER BY id"),
                         [(reapply.id,), (another_reapply.id,)])


if __name__ == "__main__":
    unittest.main()
