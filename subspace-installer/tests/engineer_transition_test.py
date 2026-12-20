"""Transitions, the verification deadline, fleet-wide gating and escalation evidence."""

import contextlib
from dataclasses import replace
import io
import json
import sqlite3
import subprocess
import unittest
from unittest.mock import patch

from engineer_fakes import Fixture, FleetVM, GATEWAY, OTHER, TIMER, fault
import engineer
import engineer_journal as keys
import engineer_model as model
import engineer_probes
from engineer_model import Action
import engineer_report


class TransitionTests(Fixture):
    def real_fleet(self, vm):
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n"
        fleet = engineer.Fleet(self.job.config, run=vm.run, irc_probe=lambda _: True, sleep=lambda _: None,
                               spawn=vm.spawn, clock=lambda: 3, boot_clock=self.boot_clock)
        self.job.fleet = self.job.reapplies.fleet = fleet
        return fleet

    def test_a_transitioning_gateway_is_never_a_confirmed_endpoint_failure(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken, vm.dashboard = False, False, False  # Its dashboard would fail.
        base = "LoadState=loaded\nUnitFileState=enabled\nStateChangeTimestampMonotonic=1000000\n"
        for case, props, transition, diagnosis in (
                ("starting", "ActiveState=activating\nNRestarts=0\nTimeoutStartUSec=20min\n",
                 model.Transition.STARTING, None),
                ("stopping", "ActiveState=deactivating\nNRestarts=0\n", model.Transition.STOPPING, None),
                # A systemd fault seen mid-start keeps its transition: the diagnosis stands, the endpoint is not asked.
                ("an activation loop", "ActiveState=activating\nSubState=auto-restart\nNRestarts=4\n",
                 model.Transition.STARTING, "activation loop"),
                ("an overdue start", "ActiveState=activating\nNRestarts=0\nTimeoutStartUSec=1s\n",
                 model.Transition.STARTING, "activation loop")):
            with self.subTest(case):
                vm.gateway_properties = base + props
                vm.commands.clear()
                scan = self.real_fleet(vm).scan()
                self.assertEqual(scan.transitioning, {GATEWAY: transition})
                self.assertFalse(any("http://stargate/api/fleet" in args for args in vm.commands), "never probed")
                self.assertNotIn(model.GATEWAY_CHECK, scan.endpoints)
                self.assertEqual(scan.unavailable[model.GATEWAY_CHECK], f"{GATEWAY} {transition.value}")
                self.assertEqual(scan.endpoint_faults, {}, "no endpoint diagnosis")
                status = model.PassResult(model.LockState.FREE, model.LockState.FREE, scan).to_status()
                line = engineer_report.line(1, "fixture", scan, "#example-fleet", "monitor")
                if diagnosis is None:
                    self.assertEqual((scan.faults, status["faults"]), ({}, []))
                    self.assertIsNone(status["checks"][GATEWAY])
                    self.assertIn("impact: none observed", line)
                else:
                    self.assertEqual(scan.faults[GATEWAY].observed, diagnosis)
                    self.assertEqual(status["faults"], [GATEWAY], "the systemd diagnosis stands")
                    self.assertIn(f"impact: {GATEWAY};", line)
                    self.assertEqual(scan.overdue, {GATEWAY} if case == "an overdue start" else set())

    def pending_restart(self, unit=GATEWAY):
        """A restart of unit settled pending, as unit could not be read after it."""
        self.fleet.faults[unit] = fault(unit)
        repair = self.fleet.repair

        def unreadable(item):
            result = repair(item)
            self.fleet.unread.add(unit)
            return result

        with patch.object(self.fleet, "repair", side_effect=unreadable):
            self.passes(1000)
        (run, evidence), = self.job.journal.awaiting()
        self.assertEqual(list(evidence["verificationPending"]), [unit])
        return run

    def test_verification_that_expires_without_evidence_ends_unverified_never_failed(self):
        self.inbox.up = False  # Each report stays queued, so a recheck rewrites it.
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.after_reapply = lambda: self.fleet.unread.add(GATEWAY)
        self.passes(1000, 1001)
        (run, evidence), = self.job.journal.awaiting()
        since = evidence["verifyingSince"]
        self.passes(since + model.VERIFICATION_LIMIT - 1)
        self.assertEqual(len(self.job.journal.awaiting()), 1, "still within the deadline")
        self.passes(since + model.VERIFICATION_LIMIT)
        self.assertEqual(self.job.journal.awaiting(), [])
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
        verification = json.loads(verification)
        self.assertEqual(outcome, model.Outcome.UNVERIFIED.value)
        self.assertEqual(verification["units"], {GATEWAY: model.Outcome.UNVERIFIED.value})
        self.assertEqual((verification["unitReasons"], verification["after"]),
                         ({GATEWAY: model.NOT_VERIFIED}, "0/1 restored"))
        self.assertEqual(self.novel, [], "no novel-fault escalation")
        self.assertEqual(self.job.journal.failed_actions(GATEWAY), set(), "not a confirmed failure on the ladder")
        self.assertEqual(self.rows("SELECT outcome FROM retry WHERE target=? AND action='reapply'", (GATEWAY,)),
                         [(model.Outcome.UNVERIFIED.value,)], "no restore credit either")
        (report,), = self.rows("SELECT message FROM reports WHERE run=?", (run.id,))
        self.assertIn("installer reapply not verified", report)
        single = self.pending_restart(OTHER)
        self.passes(1000 + model.VERIFICATION_LIMIT + 60)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (single.id,))
        self.assertEqual((outcome, json.loads(verification)["after"]), ("not verified", model.NOT_VERIFIED))
        (report,), = self.rows("SELECT message FROM reports WHERE run=?", (single.id,))
        self.assertIn(f"not verified ({model.NOT_VERIFIED})", report)

    def test_a_confirmed_overdue_transition_at_the_cap_is_unresolved(self):
        run = self.pending_restart()
        self.fleet.unread.clear()
        self.fleet.starting.add(GATEWAY)
        self.passes(1000 + model.VERIFICATION_LIMIT)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
        self.assertEqual((outcome, json.loads(verification)["unitReasons"]),
                         ("unresolved", {GATEWAY: model.STARTUP_OVERDUE}))

    def test_wall_clock_steps_neither_expire_nor_extend_the_elapsed_cap(self):
        self.elapsed = 100
        run = self.pending_restart()
        (_, evidence), = self.job.journal.awaiting()
        self.assertEqual(evidence["verifyingSince"], 1000)
        self.assertEqual(evidence["verificationClock"], {"bootId": self.boot_id, "boottime": 100})
        self.elapsed += model.VERIFICATION_LIMIT - 1
        for wall in (5000, 50):
            self.passes(wall)
            self.assertEqual(self.job.journal.awaiting(), [(run, evidence)])
        self.elapsed += 1
        self.passes(51)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=?", (run.id,)), [("not verified",)])
        self.assertEqual(self.job.journal.awaiting(), [])

    def test_a_reboot_expires_pending_verification_without_failing_the_transition(self):
        self.elapsed = 100
        run = self.pending_restart()
        self.boot_id, self.elapsed = "example-next-boot", 2
        self.fleet.unread.clear()
        self.fleet.stopping.add(GATEWAY)
        self.passes(1001)
        (outcome, evidence), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
        self.assertEqual((outcome, json.loads(evidence)["unitReasons"]), ("not verified", {GATEWAY: model.NOT_VERIFIED}))
        self.assertEqual(self.job.journal.awaiting(), [])
        self.assertEqual(self.job.journal.failed_actions(GATEWAY), set())
        self.assertNotIn(GATEWAY, self.job.journal.status(keys.LAST_PASS)["faults"])

    def test_a_full_recheck_refreshes_a_pending_reason_without_restarting_the_clock(self):
        run = self.pending_restart()
        (_, old), = self.job.journal.awaiting()
        ladder = self.job.journal.ladder(GATEWAY, Action.RESTART)
        self.fleet.unread.clear()
        self.fleet.stopping.add(GATEWAY)
        self.passes(1100)
        (current, recorded), = self.job.journal.awaiting()
        self.assertEqual(current, run)
        reason = "still stopping after the repair"
        self.assertEqual(recorded["verificationPending"], {GATEWAY: reason})
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["verificationPending"][GATEWAY], reason)
        self.assertEqual(recorded["after"], reason)
        for key in ("verifyingSince", "verificationClock"):
            self.assertEqual(recorded[key], old[key])
        self.assertEqual(self.job.journal.ladder(GATEWAY, Action.RESTART), ladder)
        self.assertEqual(self.fleet.repairs, [(Action.RESTART, GATEWAY)])

    def test_the_deadline_is_judged_at_the_sample_so_a_stop_that_finished_after_it_is_not_a_failure(self):
        run = self.pending_restart()
        self.fleet.unread.clear()
        self.fleet.stopping.add(GATEWAY)
        verified = self.job.verified

        def sample_then_decide_late(*args, **kwargs):
            result = verified(*args, **kwargs)
            self.now += model.VERIFICATION_LIMIT  # The decision comes after the cap; the sample came before it.
            return result

        with patch.object(self.job, "verified", side_effect=sample_then_decide_late):
            self.passes(1000 + model.VERIFICATION_LIMIT - 30)
        self.assertEqual([item.id for item, _ in self.job.journal.awaiting()], [run.id], "still stopping, in time")
        # The stop finished meanwhile: the next sample shows it, and the run ends on that, not on the deadline.
        self.fleet.stopping.clear()
        self.fleet.skipped.add(GATEWAY)
        self.passes(self.now + 1)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE id=?", (run.id,))
        self.assertEqual((outcome, json.loads(verification)["unitReasons"]),
                         ("removed", {GATEWAY: model.STOPPED_ON_PURPOSE}))

    def test_a_fleet_wide_operation_waits_for_another_runs_pending_participant(self):
        run = self.pending_restart()
        with self.db:  # The fleet's cooldown has expired.
            self.db.execute("DELETE FROM retry WHERE target='fleet'")
        self.fleet.faults[OTHER] = fault(OTHER, Action.REAPPLY, "not-found")
        self.fleet.faults[TIMER] = fault(TIMER, Action.START)
        self.passes(1100)
        self.assertNotIn((Action.REAPPLY, None), self.fleet.repairs, "a reapply could restart the pending gateway")
        self.assertIn((Action.START, TIMER), self.fleet.repairs, "an unrelated unit's own repair still runs")
        self.fleet.unread.clear()
        self.passes(1200)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE id=?", (run.id,)), [("restored",)])
        self.assertIn((Action.REAPPLY, None), self.fleet.repairs, "once it settles, the reapply goes ahead")

    def test_an_agent_listener_is_its_own_check_never_the_gateways(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken, vm.dashboard = False, False, True
        vm.settings["api"] = {"url": "https://api.example.com/api", "agentUrl": "http://127.0.0.1:3001"}
        vm.api_up = False  # The listener's request goes through the API, so it is not made.
        self.real_fleet(vm)
        self.passes(1000)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs WHERE target=?", (GATEWAY,)),
                         [("restart", "restored")])
        self.assertEqual(self.job.journal.awaiting(), [])
        scan = self.job.fleet.scan()
        self.assertNotIn(model.OFFICER_CHECK, scan.required[GATEWAY])
        vm.api_up, vm.officer_up = True, False
        scan = self.job.fleet.scan()
        self.assertIs(scan.endpoints[model.OFFICER_CHECK], False)
        self.assertIn(model.OFFICER_CHECK, scan.faults, "reported apart from the gateway")
        self.assertTrue(scan.restored(GATEWAY))
        vm.settings["api"] = {"url": "https://api.example.com/api", "enrolment": True}
        self.assertIn(model.OFFICER_CHECK, self.job.fleet.scan().required[GATEWAY], "an enrolled fleet's goes through it")

    def test_the_journal_alone_authorises_the_planner(self):
        self.pending_restart()
        self.fleet.faults.update({GATEWAY: fault(observed="unit unavailable"), OTHER: fault(OTHER),
                                  TIMER: fault(TIMER, Action.REAPPLY, "not-found")})
        self.fleet.unread.add(GATEWAY)
        # The pass's own scan lost track of the pending gateway, and names a pending unit the journal does not have.
        scan = replace(self.fleet.scan(), verification_pending={OTHER: "fixture"})
        self.job.plan_repairs(scan, checked=model.LockState.FREE, lock=model.LockState.FREE, freed=False)
        self.assertEqual(self.fleet.repairs[1:], [(Action.RESTART, OTHER)],
                         "the gateway and fleet-wide work wait for the journal's participant; OTHER is not pending")

    def test_the_deadline_is_judged_at_the_systemd_sample_even_if_a_probe_crosses_it(self):
        vm = FleetVM(self.path)
        vm.settings["api"] = {"url": "https://api.example.com/api"}
        vm.gateway_properties = ("LoadState=loaded\nActiveState=deactivating\nUnitFileState=enabled\nNRestarts=0\n"
                                 "StateChangeTimestampMonotonic=1000000\n")
        run = vm.run

        def slow_probe(*args, **kwargs):
            if any("https://api.example.com/health" in str(arg) for arg in args):
                self.elapsed += 60  # The API probe crosses the deadline, after the systemd sample.
            return run(*args, **kwargs)

        vm.run = slow_probe
        fleet = self.real_fleet(vm)
        self.elapsed = 400
        since = model.BootTime(self.boot_id, self.elapsed - model.VERIFICATION_LIMIT + 10)
        scan = fleet.scan()
        self.assertEqual(scan.sampled_at, model.BootTime(self.boot_id, 400))
        self.assertGreater(self.elapsed - since.seconds, model.VERIFICATION_LIMIT)
        judged, expired = model.verification_scan(scan, since, [GATEWAY])
        self.assertFalse(expired)
        self.assertEqual(judged.stability_failures, {}, "still stopping in time, as sampled")

    def test_the_deadline_applies_only_to_the_runs_own_participants(self):
        self.fleet.stopping.add(OTHER)
        self.fleet.starting.add(GATEWAY)
        scan = self.fleet.scan()
        since = model.BootTime(self.boot_id, self.now - model.VERIFICATION_LIMIT)
        judged, expired = model.verification_scan(scan, since, [GATEWAY])
        self.assertTrue(expired)
        self.assertEqual(set(judged.stability_failures), {GATEWAY}, "OTHER's transition is not this run's")

    def test_an_early_complete_block_is_not_judged_at_a_later_batch_timeout(self):
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{OTHER}\n"
        self.elapsed, now = 399, 19
        fleet.clock = lambda: now
        run = vm.run

        def partial(*args, **kwargs):
            nonlocal now
            if args[1:2] == ("show",) and len(args) > 5:
                # The first block finished in time. Collecting the second block took the batch past both deadlines.
                props = (f"Id={GATEWAY}\nLoadState=loaded\nActiveState=activating\nType=oneshot\n"
                         "StateChangeTimestampMonotonic=1000000\nTimeoutStartUSec=20s")
                self.elapsed, now = 411, 31
                return engineer.CommandResult(model.COMMAND_TIMEOUT, props + f"\n\nId={OTHER}\nActiveSta")
            return run(*args, **kwargs)

        fleet.run = partial
        scan = fleet.scan()
        self.assertEqual(scan.transitioning, {GATEWAY: model.Transition.STARTING})
        self.assertNotIn(OTHER, scan.properties, "do not use the incomplete block")
        self.assertEqual(scan.sampled_at, model.BootTime(self.boot_id, 399))
        self.assertNotIn(GATEWAY, scan.overdue)
        judged, expired = model.verification_scan(scan, model.BootTime(self.boot_id, 100), [GATEWAY])
        self.assertFalse(expired)
        self.assertEqual(judged.stability_failures, {})

    def test_an_inactive_unit_with_a_queued_start_job_is_starting_never_stopped_or_failed(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken, vm.dashboard = False, False, False  # Its dashboard would fail.
        fleet = self.real_fleet(vm)
        waiting = "LoadState=loaded\nActiveState=inactive\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\nJob=77\n"
        start = (0, f"77 {GATEWAY} start waiting\n")  # Waiting on a dependency's start job.
        for file_state in ("enabled", "disabled"):
            for listed, transition in ((start, model.Transition.STARTING), ((1, ""), model.Transition.QUEUED),
                                       ((0, f"78 {GATEWAY} start waiting\n"), model.Transition.QUEUED),
                                       ((0, f"77 {GATEWAY} stop waiting\n"), model.Transition.STOPPING)):
                with self.subTest(file_state=file_state, listed=listed):
                    vm.gateway_properties, vm.job_list = waiting + f"UnitFileState={file_state}\n", listed
                    vm.commands.clear()
                    scan = fleet.scan()
                    self.assertEqual(scan.transitioning, {GATEWAY: transition})
                    self.assertEqual((scan.stopped, scan.faults), (frozenset(), {}), "neither stopped nor failed")
                    self.assertIsNone(scan.health(GATEWAY))
                    self.assertFalse(any("http://stargate/api/fleet" in args for args in vm.commands), "never probed")
                    self.assertEqual(scan.unavailable[model.GATEWAY_CHECK], f"{GATEWAY} {transition.value}")
                    self.assertIn((model.SYSTEMCTL, "list-jobs", "--no-legend", "--full", "--", GATEWAY), vm.commands)
        # A job whose direction is unknown is never a deadline failure: past the deadline, its unit is unverified.
        vm.job_list = (1, "")
        scan = fleet.scan()
        since = model.BootTime(self.boot_id, self.now - model.VERIFICATION_LIMIT)
        judged, expired = model.verification_scan(scan, since, [GATEWAY])
        self.assertTrue(expired)
        self.assertEqual(judged.stability_failures, {})
        self.assertIs(model.participant(judged, GATEWAY, expired=expired), model.Outcome.UNVERIFIED)
        vm.gateway_properties = waiting.replace("Job=77", "Job=0") + "UnitFileState=disabled\n"
        vm.commands.clear()
        self.assertEqual(fleet.scan().stopped, {GATEWAY}, "without a job, a disabled inactive unit is stopped")
        self.assertFalse(any("list-jobs" in args for args in vm.commands), "and no job is asked about")

    def test_a_job_without_a_direction_keeps_the_transition_show_saw(self):
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)  # Its clock is three seconds after a state change at one second.
        base = "LoadState=loaded\nUnitFileState=enabled\nNRestarts=0\nStateChangeTimestampMonotonic=1000000\nJob=77\n"
        for listed in ((1, ""), (0, f"78 {GATEWAY} start waiting\n")):  # list-jobs failed, or named another job.
            with self.subTest(listed=listed):
                vm.job_list = listed
                # Activating past its own finite start timeout: starting, overdue, so its systemd diagnosis stands.
                vm.gateway_properties = base + "ActiveState=activating\nTimeoutStartUSec=1s\n"
                scan = fleet.scan()
                self.assertEqual((scan.transitioning, scan.overdue), ({GATEWAY: model.Transition.STARTING}, {GATEWAY}))
                self.assertEqual(scan.faults[GATEWAY].observed, "activation loop")
                vm.gateway_properties = base + "ActiveState=deactivating\n"
                self.assertEqual(fleet.scan().transitioning, {GATEWAY: model.Transition.STOPPING})

    def test_stability_is_credited_only_between_two_settled_samples(self):
        settled = {"ActiveState": "active", "NRestarts": "0", "StateChangeTimestampMonotonic": "1000000"}
        final = {model.GATEWAY: settled}
        calm = {model.GATEWAY: model.UnitAssessment()}
        self.assertEqual(model.sample_stability({model.GATEWAY: settled}, final, [model.GATEWAY], calm),
                         ({model.GATEWAY}, {}))
        for baseline in ({**settled, "Job": "77"}, {**settled, "ActiveState": "activating"}):
            with self.subTest(baseline=baseline):
                self.assertEqual(model.sample_stability({model.GATEWAY: baseline}, final, [model.GATEWAY], calm),
                                 (set(), {}), "a baseline in transition earns no credit")
        # A changed restart counter is still independent evidence of failure.
        restarted = {model.GATEWAY: {**settled, "NRestarts": "1"}}
        self.assertEqual(model.sample_stability({model.GATEWAY: {**settled, "Job": "77"}}, restarted, [model.GATEWAY],
                                                calm), (set(), {model.GATEWAY: "restarted again"}))

    def test_the_officer_probe_keeps_only_its_marker_on_stdout(self):
        request = self.path / "subspace-request"
        for code, ok in ((0, True), (3, False)):
            with self.subTest(code=code):
                request.write_text(f"#!/bin/sh\necho response body\necho diagnostics >&2\nexit {code}\n")
                request.chmod(0o755)
                result = subprocess.run(["/bin/sh", "-c", engineer_probes.OFFICER_WRAPPER, str(request), "/api/v1/me"],
                                        capture_output=True, text=True)
                self.assertEqual((result.stdout, result.stderr), (engineer_probes.PROBE_STARTED + "\n", ""))
                answer = engineer_probes.officer_answer(model.CommandResult(result.returncode, result.stdout))
                self.assertEqual(answer, (ok, None))
        missing = subprocess.run(["/bin/sh", "-c", engineer_probes.OFFICER_WRAPPER, str(self.path / "absent")],
                                 capture_output=True, text=True)
        self.assertEqual(engineer_probes.officer_answer(model.CommandResult(missing.returncode, missing.stdout)),
                         (None, engineer_probes.WRAPPER_FAILED))

    def test_an_active_gateway_with_a_job_is_neither_probed_nor_credited_as_stable(self):
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)
        vm.gateway_properties = ("LoadState=loaded\nActiveState=active\nNRestarts=0\nJob=77\n"
                                 "StateChangeTimestampMonotonic=1000000\n")
        for kind, transition in (("stop", model.Transition.STOPPING), ("restart", model.Transition.STARTING),
                                 ("start", model.Transition.STARTING), ("verify-active", model.Transition.QUEUED)):
            with self.subTest(kind=kind):
                vm.job_list = (0, f"77 {GATEWAY} {kind} waiting\n")
                vm.commands.clear()
                scan = fleet.verify([GATEWAY], sample=True)
                self.assertEqual(scan.transitioning, {GATEWAY: transition})
                self.assertNotIn(model.GATEWAY_CHECK, scan.endpoints)
                self.assertFalse(any("http://stargate/api/fleet" in args for args in vm.commands))
                self.assertNotIn(GATEWAY, scan.verified_units)
                self.assertFalse(scan.restored(GATEWAY))

    def test_status_takes_pending_from_the_journal_not_a_carried_scan(self):
        self.pending_restart()
        self.fleet.unread.clear()
        self.fleet.missing_samples.add(GATEWAY)  # Healthy, but its recheck's stability sample is missing.
        self.fleet.faults[OTHER] = fault(OTHER)
        self.passes(1100)
        self.assertIn((Action.RESTART, OTHER), self.fleet.repairs, "the pass went on to a carried scan")
        self.assertEqual(list(self.job.pending()), [GATEWAY], "the journal row is still pending")
        status = self.job.journal.status(keys.LAST_PASS)
        self.assertEqual(list(status["verificationPending"]), [GATEWAY])
        self.assertIsNone(status["checks"][GATEWAY], "not healthy while the journal awaits it")
        self.assertIs(status["checks"][OTHER], True)
        self.assertNotIn(OTHER, status.get("verificationPending", {}))

    def test_a_oneshot_still_activating_past_its_timeout_fails_in_the_journal_and_in_status(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        self.real_fleet(vm)
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{OTHER}\n"
        self.job.fleet.clock = lambda: 13  # The sample after the settle interval, 12 seconds after the restart.
        oneshot = "LoadState=loaded\nType=oneshot\nUnitFileState=enabled\nNRestarts=0\nTimeoutStartUSec=5s\n"
        vm.unit_properties[OTHER] = oneshot + "ActiveState=failed\nStateChangeTimestampMonotonic=500000\n"
        run = vm.run

        def restart_leaves_it_activating(*args, **kwargs):
            if "restart" in args and OTHER in args:
                vm.unit_properties[OTHER] = oneshot + "ActiveState=activating\nStateChangeTimestampMonotonic=1000000\n"
            return run(*args, **kwargs)

        vm.run = self.job.fleet.run = restart_leaves_it_activating
        self.passes(1000)
        (outcome, verification), = self.rows("SELECT outcome, verification FROM runs WHERE target=?", (OTHER,))
        self.assertEqual((outcome, json.loads(verification)["unitReasons"]),
                         ("unresolved", {OTHER: model.STARTUP_OVERDUE}))
        self.assertEqual(self.job.pending(), {})
        status = self.job.journal.status(keys.LAST_PASS)
        self.assertIn(OTHER, status["faults"], "the verdict's deadline failure is the pass's too")
        self.assertIs(status["checks"][OTHER], False)
        self.assertNotIn("verificationPending", status)

    def oneshot_overdue_after_restart(self, vm):
        """OTHER, a oneshot left activating past its start timeout by its restart: a deadline verdict (STARTUP_OVERDUE)
        on the next pass."""
        self.real_fleet(vm)
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{OTHER}\n"
        self.job.fleet.clock = lambda: 13
        oneshot = "LoadState=loaded\nType=oneshot\nUnitFileState=enabled\nNRestarts=0\nTimeoutStartUSec=5s\n"
        vm.unit_properties[OTHER] = oneshot + "ActiveState=failed\nStateChangeTimestampMonotonic=500000\n"
        run = vm.run

        def restart_leaves_it_activating(*args, **kwargs):
            if "restart" in args and OTHER in args:
                vm.unit_properties[OTHER] = oneshot + "ActiveState=activating\nStateChangeTimestampMonotonic=1000000\n"
            return run(*args, **kwargs)

        vm.run = self.job.fleet.run = restart_leaves_it_activating

    def test_a_deadline_failure_shows_in_status_only_once_its_verdict_has_committed(self):
        vm = FleetVM(self.path)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        self.oneshot_overdue_after_restart(vm)
        write = self.job.journal.write_settlement
        failed = []

        def failing_write(run_id, settlement, status=None):
            if settlement.deadline_faults and not failed:
                failed.append(run_id)
                raise sqlite3.OperationalError("disk I/O error")
            return write(run_id, settlement, status)

        with patch.object(self.job.journal, "write_settlement", side_effect=failing_write), \
                contextlib.redirect_stderr(io.StringIO()):
            self.passes(1000)
        self.assertTrue(failed, "the deadline verdict was written, and its write failed")
        status = self.job.journal.status(keys.LAST_PASS)
        self.assertNotIn(OTHER, status["faults"], "a verdict that did not commit adds no failure")
        self.assertIsNot(status["checks"].get(OTHER), False)

    def test_journal_pending_never_hides_a_failure_another_scan_confirms(self):
        self.pending_restart()  # The journal awaits GATEWAY.
        self.fleet.unread.clear()
        self.fleet.faults[GATEWAY] = fault(observed="failed")  # Confirmed by an unrelated scan.
        result = model.PassResult(model.LockState.FREE, model.LockState.FREE, self.fleet.scan())
        pending = self.job.pending()
        status = result.to_status(pending=pending)
        self.assertEqual(status["faults"], [GATEWAY])
        self.assertIs(status["checks"][GATEWAY], False)
        self.assertEqual(status["verificationPending"], pending)
        # Without a failure, pending leaves the unit unknown, not healthy.
        self.fleet.faults.clear()
        healthy = replace(result, scan=self.fleet.scan()).to_status(pending=pending)
        self.assertIsNone(healthy["checks"][GATEWAY])

    def test_record_reads_pending_once_even_when_the_pass_did_not_scan(self):
        self.pending_restart()
        for scan in (None, self.fleet.scan()):
            with self.subTest(scanned=scan is not None), \
                    patch.object(self.job.journal, "awaiting", wraps=self.job.journal.awaiting) as awaiting:
                result = model.PassResult(model.LockState.HELD, model.LockState.HELD, scan)
                self.job.record(result, None)
                awaiting.assert_called_once_with()
                status = self.job.journal.status(keys.LAST_PASS)
                self.assertIn(GATEWAY, status["verificationPending"])
                if scan is None:
                    self.assertNotIn("checks", status)
                else:
                    self.assertIsNone(status["checks"][GATEWAY])

    def test_stability_sampling_follows_the_transition_model(self):
        # Through Fleet.verify: active at the baseline, then inactive with a queued restart, is a transition, not a
        # failure; a changed restart counter still is.
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)
        active = ("LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nNRestarts=0\n"
                  "StateChangeTimestampMonotonic=1000000\nJob=0\n")
        run = vm.run
        for restarts, failures in (("0", {}), ("1", {GATEWAY: "restarted again"})):
            with self.subTest(restarts=restarts):
                vm.gateway_properties, vm.job_list, shown = active, (0, f"77 {GATEWAY} restart waiting\n"), []

                def queued_after_baseline(*args, **kwargs):
                    batched = args[1:2] == ("show",) and args[2].startswith("--property=Id,") and GATEWAY in args
                    result = run(*args, **kwargs)
                    if batched:
                        shown.append(vm.gateway_properties)
                        # After the baseline sample, the restart is queued for the final one.
                        vm.gateway_properties = active.replace("ActiveState=active", "ActiveState=inactive") \
                            .replace("Job=0", "Job=77").replace("NRestarts=0", f"NRestarts={restarts}")
                    return result

                vm.run = fleet.run = queued_after_baseline
                scan = fleet.verify([GATEWAY], sample=True)
                self.assertIn("ActiveState=active", shown[0], "active at the baseline")
                self.assertIn("ActiveState=inactive", shown[1], "inactive, with its job, at the final sample")
                self.assertEqual(scan.transitioning, {GATEWAY: model.Transition.STARTING})
                self.assertEqual({unit: item.observed for unit, item in scan.stability_failures.items()}, failures)
                vm.run = fleet.run = run

    def test_overdue_is_judged_at_the_sample_even_if_the_job_lookup_crosses_the_deadline(self):
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)
        vm.files[str(model.ETC / "units")] = f"{GATEWAY}\n{OTHER}\n"
        vm.gateway_properties = ("LoadState=loaded\nUnitFileState=enabled\nActiveState=activating\nNRestarts=0\n"
                                 "StateChangeTimestampMonotonic=1000000\nTimeoutStartUSec=20s\n")
        vm.unit_properties[OTHER] = ("LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nNRestarts=0\n"
                                     "StateChangeTimestampMonotonic=1000000\nJob=77\n")
        vm.job_list = (0, f"77 {OTHER} start waiting\n")
        clock = {"now": 3}  # Two seconds into the start; its timeout is 20.
        run = vm.run

        def slow_list_jobs(*args, **kwargs):
            if "list-jobs" in args:
                clock["now"] = 30  # The lookup returns past the start's deadline.
            return run(*args, **kwargs)

        vm.run = fleet.run = slow_list_jobs
        fleet.clock = lambda: clock["now"]
        scan = fleet.scan()
        self.assertEqual(scan.overdue, frozenset(), "not overdue when sampled")
        self.assertEqual(scan.transitioning, {GATEWAY: model.Transition.STARTING, OTHER: model.Transition.STARTING})

    def test_a_queued_job_is_looked_up_by_the_canonical_name_of_an_alias(self):
        vm = FleetVM(self.path)
        fleet = self.real_fleet(vm)
        canonical = "example-gateway-real.service"
        vm.gateway_properties = ("LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nNRestarts=0\n"
                                 "StateChangeTimestampMonotonic=1000000\nJob=77\n")
        vm.job_list = (0, f"77 {canonical} start waiting\n")  # list-jobs names units canonically.
        run = vm.run

        def aliased(*args, **kwargs):
            result = run(*args, **kwargs)
            if args[1:2] == ("show",) and args[2].startswith("--property=Id,"):
                stdout = result.stdout.replace(f"Id={GATEWAY}\n", f"Id={canonical}\nNames={canonical} {GATEWAY}\n")
                return engineer.CommandResult(result.returncode, stdout)
            return result

        vm.run = fleet.run = aliased
        vm.commands.clear()
        scan = fleet.scan()
        self.assertEqual(scan.transitioning, {GATEWAY: model.Transition.STARTING}, "mapped back to the inventory name")
        self.assertIn((model.SYSTEMCTL, "list-jobs", "--no-legend", "--full", "--", canonical), vm.commands)

    def test_an_escalation_carries_the_evidence_that_resolved_its_participant(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.fleet.after_reapply = lambda: self.fleet.unread.add(GATEWAY)
        self.passes(1000, 1001)
        self.fleet.unread.clear()
        self.fleet.faults[GATEWAY] = fault(observed="failed after the reapply")
        self.passes(1200)
        (verification,), = self.rows("SELECT verification FROM runs WHERE action='escalate'")
        verification = json.loads(verification)
        self.assertEqual(verification["escalates"], 1)
        self.assertEqual(verification["evidence"], {"outcome": "unresolved", "at": 1200, "check": False,
                                                    "reason": "failed after the reapply"})
        self.assertEqual([(item.key, item.observed) for item in self.novel], [(GATEWAY, "failed after the reapply")])
        self.assertEqual(self.job.journal.status(keys.LAST_PASS)["faults"], [GATEWAY])


if __name__ == "__main__":
    unittest.main()
