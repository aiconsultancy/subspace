#!/usr/bin/env python3
"""Exercise durable model jobs and settlement policy without starting a worker."""

import json
from pathlib import Path
import re
import sqlite3
from subprocess import CompletedProcess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
from engineer_journal import RECENT_RUN_LIMIT, Journal  # noqa: E402
from engineer_launcher import ModelResult  # noqa: E402
import engineer_report  # noqa: E402
from engineer_model import (API_CHECK, FINAL, GATEWAY, GATEWAY_CHECK, OFFICER_CHECK, PROXY, PROXY_CHECK, Action, Fault,  # noqa: E402
                            Job, JobKind, JobState, ModelStatus, Outcome, RepairStatus, Repair, Request, ScanResult, Settlement)
from engineer_settlement import retirement, scan_retry_after, settlement_for  # noqa: E402
from engineer_test import FleetVM, Inbox  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")
PROVIDER_DOWN = ModelResult(ModelStatus.PROVIDER_UNAVAILABLE)
UNVERIFIED = ModelResult(ModelStatus.UNVERIFIED)
INTERRUPTED = ModelResult(ModelStatus.INTERRUPTED)
ESCALATION = Fault(GATEWAY, "stopped", "gateway did not settle", Action.ESCALATE)
DOWN = ScanResult({GATEWAY: False}, {GATEWAY_CHECK: False}, True, {GATEWAY: ESCALATION})
UP = ScanResult({GATEWAY: True}, {GATEWAY_CHECK: True, OFFICER_CHECK: True}, True, {})


def job(kind=JobKind.FAULT, attempts=1, request=None, state=JobState.RUNNING, *, target=GATEWAY, scan_failures=0):
    return Job(1, kind, target, request, state, attempts, 1000 if state is JobState.RUNNING else None,
               scan_failures, version=0)


class SettlementTest(unittest.TestCase):
    def test_state_machine_table(self):
        request = JobKind.REQUEST
        for kind, attempts, result, scan, expected, cause in (
            # A restored fault is done; HELD is only for giving up.
            (JobKind.FAULT, 1, VERIFIED, UP, (JobState.DONE, 0, Outcome.RESTORED), "model verified"),
            (JobKind.FAULT, 1, INTERRUPTED, UP, (JobState.DONE, 0, Outcome.CLEARED), "model interrupted"),
            (JobKind.FAULT, 1, VERIFIED, None, (JobState.HELD, 0, Outcome.HELD), "model verified; fleet re-scan failed"),
            (JobKind.FAULT, 1, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 300, Outcome.BACKOFF), "model provider unavailable"),
            (JobKind.FAULT, 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF), "model provider unavailable"),
            (JobKind.FAULT, 3, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 3600, Outcome.BACKOFF), "model provider unavailable"),
            (JobKind.FAULT, 4, PROVIDER_DOWN, DOWN, (JobState.HELD, 0, Outcome.HELD), "model provider unavailable"),
            (JobKind.FAULT, 1, UNVERIFIED, DOWN, (JobState.HELD, 0, Outcome.HELD), "model unverified"),
            (JobKind.FAULT, 1, INTERRUPTED, DOWN, (JobState.HELD, 0, Outcome.HELD), "model interrupted"),
            (request, 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF), "model provider unavailable"),
            (request, 2, UNVERIFIED, DOWN, (JobState.FAILED, 0, Outcome.FAILED), "model unverified"),
            (request, 1, INTERRUPTED, UP, (JobState.FAILED, 0, Outcome.FAILED), "model interrupted"),
            (request, 1, VERIFIED, None, (JobState.DONE, 0, Outcome.ANSWERED), "model verified"),
            (request, 1, ModelResult(ModelStatus.VERIFIED), UP, (JobState.FAILED, 0, Outcome.FAILED), "model verified; no answer"),
        ):
            with self.subTest(kind=kind, attempts=attempts, result=result):
                settlement = settlement_for(job(kind, attempts, "fixture request" if kind is request else None), result, scan)
                self.assertEqual((settlement.state, settlement.delay, settlement.outcome), expected)
                self.assertEqual(settlement.observed, "operator request" if kind is request else "model repair")
                self.assertEqual(settlement.cause, cause)
                self.assertEqual(settlement.answer, VERIFIED.answer if settlement.outcome is Outcome.ANSWERED else None)
        self.assertFalse(ModelStatus.INTERRUPTED.retryable)
        self.assertEqual([scan_retry_after(job(attempts=0, state=JobState.QUEUED, scan_failures=n))
                          for n in (0, 1, 2, 7)], [300, 900, 3600, 3600])

    def test_retirement_table(self):
        unwatched, unknown = ScanResult({}, {}, True, {}), ScanResult({}, {}, None, {})
        for kind, state, scan, expected in (
            (JobKind.FAULT, JobState.QUEUED, UP, "cleared before launch"),
            (JobKind.FAULT, JobState.HELD, UP, "cleared"),
            (JobKind.FAULT, JobState.QUEUED, unwatched, "target no longer watched"),
            (JobKind.FAULT, JobState.QUEUED, unknown, None),
            (JobKind.FAULT, JobState.QUEUED, DOWN, None),
            (JobKind.FAULT, JobState.RUNNING, UP, None),
            (JobKind.FAULT, JobState.DONE, UP, None),
            (JobKind.FAULT, JobState.FAILED, UP, None),
            (JobKind.REQUEST, JobState.QUEUED, UP, None),
        ):
            with self.subTest(kind=kind, state=state, scan=scan):
                self.assertEqual(retirement(job(kind, state=state), scan), expected)

    def test_dependent_checks_distinguish_not_applicable_from_unknown(self):
        for unit, endpoints, expected, unknown in (
            (GATEWAY, {GATEWAY_CHECK: True}, Outcome.RESTORED, []),  # Missing = not applicable.
            (GATEWAY, {GATEWAY_CHECK: False}, Outcome.HELD, []),
            (GATEWAY, {GATEWAY_CHECK: True, OFFICER_CHECK: None}, Outcome.HELD, [OFFICER_CHECK]),
            (GATEWAY, {GATEWAY_CHECK: True, OFFICER_CHECK: False}, Outcome.HELD, []),
            (PROXY, {PROXY_CHECK: True}, Outcome.RESTORED, []),
            (PROXY, {PROXY_CHECK: False}, Outcome.HELD, []),
            (PROXY, {PROXY_CHECK: None}, Outcome.HELD, [PROXY_CHECK]),  # Present None = unknown.
        ):
            with self.subTest(unit=unit, endpoints=endpoints):
                scan = ScanResult({unit: True}, endpoints, True, {})
                self.assertEqual(scan.restored(unit), expected is Outcome.RESTORED)
                self.assertEqual(scan.unverified(unit), unknown)
                running = job(target=unit)
                self.assertIs(settlement_for(running, VERIFIED, scan).outcome, expected)

    def test_non_model_outcomes_and_unclaimed_attempts_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "Invalid model settlement outcome"):
            Settlement(0, Outcome.OBSERVED, "fixture observation", "fixture cause")
        with self.assertRaisesRegex(AssertionError, "must be claimed"):
            settlement_for(job(attempts=0), PROVIDER_DOWN, DOWN)

    def test_a_repair_verdict_and_the_job_policy_agree_on_an_activating_gateway(self):
        # systemd reports the gateway active, but its endpoint does not answer yet.
        activating = ScanResult({GATEWAY: True}, {GATEWAY_CHECK: False, OFFICER_CHECK: True}, True, {})
        restart = Fault(GATEWAY, "inactive", "service stopped", Action.RESTART)
        outcome, after, _ = engineer.Engineer.verdict(restart, activating, Repair(RepairStatus.APPLIED))
        self.assertIs(outcome, Outcome.UNRESOLVED)
        self.assertEqual(after, "dependent checks not passing")
        self.assertIs(settlement_for(job(), VERIFIED, activating).state, JobState.HELD)
        self.assertEqual(engineer.Engineer.verdict(restart, UP, Repair(RepairStatus.APPLIED))[:2],
                         (Outcome.RESTORED, "responding"))
        self.assertIs(settlement_for(job(), VERIFIED, UP).outcome, Outcome.RESTORED)


class StorageTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.now = 1000
        self.journal = Journal(self.db, lambda: self.now)

    def second(self):
        db = sqlite3.connect(self.path)
        self.addCleanup(db.close)
        return Journal(db, lambda: self.now)

    def healthy_fleet(self):
        vm = FleetVM(self.path.parent)
        vm.gateway_up, vm.gateway_setting_broken = True, False
        config_path = self.path.with_name("engineer.json")
        config_path.write_text(json.dumps(vm.config))
        config = engineer.load_config(config_path)
        fleet = engineer.Fleet(config, vm.run, lambda _: True, clock=lambda: self.now, sleep=lambda _: None)
        return vm, fleet

    def test_unreadable_fleet_file_leaves_gateway_and_proxy_jobs_open(self):
        vm, fleet = self.healthy_fleet()
        path = vm.config["fleetConfig"]

        def unreadable(*args, **kwargs):
            if args[-2:] == ("/usr/bin/cat", path):
                return CompletedProcess(args, 1, "")
            return vm.run(*args, **kwargs)

        fleet.run = unreadable
        scan = fleet.scan()
        self.assertIsNone(scan.endpoints[API_CHECK])
        for target, check in ((GATEWAY, OFFICER_CHECK), (PROXY, PROXY_CHECK)):
            with self.subTest(target=target):
                self.assertEqual(scan.unverified(target), [check])
                self.assertNotIn(target, scan.faults)
                fault = Fault(target, "unreachable", "fixture fault", Action.ESCALATE)
                run = self.journal.begin_escalation(fault)
                self.journal.settle(run, fault, Outcome.OBSERVED, {}, retry_after=None)
                queued = self.journal.due_job()
                self.assertIsNone(retirement(queued, scan))
                running = self.journal.claim(queued)
                self.assertTrue(self.journal.settle_job(running, settlement_for(running, VERIFIED, scan), {}))
                held = next(job for job in self.journal.open_jobs() if job.id == running.id)
                self.assertIs(held.state, JobState.HELD)
                self.assertIsNone(retirement(held, scan))

    def test_failed_api_leaves_officer_unverified_and_does_not_report_restoration(self):
        vm, fleet = self.healthy_fleet()
        vm.api_up = False
        scan = fleet.scan()
        self.assertTrue(scan.units[GATEWAY])
        self.assertTrue(scan.endpoints[GATEWAY_CHECK])
        self.assertIs(scan.endpoints[API_CHECK], False)
        self.assertIsNone(scan.endpoints[OFFICER_CHECK])
        restart = Fault(GATEWAY, "stopped", "fixture restart", Action.RESTART)
        repair = Repair(RepairStatus.APPLIED)
        outcome, after, _ = engineer.Engineer.verdict(restart, scan, repair)
        self.assertIs(outcome, Outcome.UNRESOLVED)
        self.assertEqual(after, "dependent checks not passing")
        report = engineer_report.report(1, restart, outcome, scan, fleet.config.irc.channel, repair.reason)
        self.assertIn("unresolved", report)
        self.assertIn("officer request unverified", report)
        self.assertNotIn("restored", report)

    def test_gateway_socket_that_opens_during_settle_counts_as_restored(self):
        vm, fleet = self.healthy_fleet()
        vm.gateway_up = False
        sleeps, probes = [], []

        def run(*args, **kwargs):
            result = vm.run(*args, **kwargs)
            if args[-1] == "http://stargate/api/fleet":
                if sleeps == [2]:
                    result.stdout = "000"
                probes.append((sum(sleeps), result.stdout))
            return result

        fleet.run, fleet.sleep = run, sleeps.append
        service = engineer.Engineer(self.db, fleet, fleet.config, Inbox().connect, lambda: self.now)
        service.check()
        self.assertEqual(self.journal.recent(GATEWAY), [(self.now, "restart", "restored")])
        self.assertEqual(sleeps, [2, engineer.SETTLE_SECONDS])
        self.assertIn((2, "000"), probes)
        self.assertIn((2 + engineer.SETTLE_SECONDS, "200"), probes)

    def test_partial_identity_index_matches_final_states(self):
        sql, = self.db.execute("SELECT sql FROM sqlite_master WHERE name='model_job_identity'").fetchone()
        excluded = re.search(r"state NOT IN \(([^)]+)\)", sql).group(1)
        self.assertEqual(set(re.findall(r"'([^']+)'", excluded)), {state.value for state in FINAL})

    def test_an_ordinary_run_queues_no_job_and_an_escalation_queues_one_atomically(self):
        self.journal.begin(ESCALATION)
        self.assertIsNone(self.journal.due_job())
        self.db.execute("CREATE TRIGGER reject_job BEFORE INSERT ON model_jobs BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.journal.begin_escalation(ESCALATION)
        self.assertEqual(len(self.journal.recover()), 1, "the run rolled back with the job")
        self.db.execute("DROP TRIGGER reject_job")
        for _ in range(2):
            self.journal.begin_escalation(ESCALATION)
        self.assertEqual(self.journal.job_counts(), {"queued": 1})
        self.assertIs(self.journal.due_job().kind, JobKind.FAULT)

    def test_a_run_without_a_retry_time_charges_no_attempt(self):
        repair = Fault(GATEWAY, "stopped", "fixture repair", Action.RESTART)
        for outcome in (Outcome.DEFERRED, Outcome.UNRESOLVED):  # deferred, or skipped for a running model job
            with self.subTest(outcome=outcome):
                self.journal.settle(self.journal.begin(repair), repair, outcome, {}, retry_after=None)
                self.assertEqual(self.journal.attempts(GATEWAY, Action.RESTART.value), 0)
                self.assertFalse(self.journal.blocked(GATEWAY))
        self.journal.settle(self.journal.begin(repair), repair, Outcome.UNRESOLVED, {}, retry_after=60)
        self.assertEqual(self.journal.attempts(GATEWAY, Action.RESTART.value), 1)

    def test_status_shows_model_jobs_per_state(self):
        self.assertEqual(self.journal.summary()["modelJobs"], {})
        self.journal.begin_escalation(ESCALATION)
        self.journal.enqueue_request(Request("fixture", "request-1", "Check this fixture"))
        self.journal.claim(self.journal.due_job())
        self.assertEqual(Journal.summary_at(self.path)["modelJobs"], {"queued": 1, "running": 1})

    def test_claim_is_exclusive_and_waits_out_a_started_repair(self):
        self.journal.begin_escalation(ESCALATION)
        queued = self.journal.due_job()
        repair = Fault(GATEWAY, "stopped", "fixture repair", Action.RESTART)
        run = self.journal.begin(repair)
        second = self.second()
        self.assertTrue(second.repair_in_progress())
        self.assertIsNone(second.claim(queued))
        self.journal.settle(run, repair, Outcome.RESTORED, {}, retry_after=60)
        self.assertFalse(second.repair_in_progress())
        running = second.claim(queued)
        self.assertEqual((running.state, running.attempts), (JobState.RUNNING, 1))
        self.assertEqual(self.journal.running_jobs(), [running])
        self.assertIsNone(self.journal.claim(queued))

    def test_deferral_is_queued_only_and_an_unstarted_claim_is_uncharged(self):
        self.journal.enqueue_request(Request("fixture", "request-1", "Check this fixture"))
        queued = self.journal.due_job()
        self.assertTrue(self.journal.defer_after_scan_failure(queued, 300))
        self.assertFalse(self.second().defer_after_scan_failure(queued, 300))
        self.assertIsNone(self.journal.due_job())
        self.now += 300
        journal = self.second()
        queued = journal.due_job()
        self.assertEqual((queued.attempts, queued.scan_failures), (0, 1))
        repair_run = journal.begin(Fault(GATEWAY, "stopped", "fixture repair", Action.RESTART))
        self.assertTrue(journal.repair_in_progress())
        self.assertTrue(journal.defer_job(queued, 60))
        self.assertIsNone(journal.due_job())
        self.now += 60
        queued = journal.due_job()
        self.assertEqual(queued.scan_failures, 1)
        journal.settle(repair_run, Fault(GATEWAY, "stopped", "fixture repair", Action.RESTART),
                       Outcome.RESTORED, {}, retry_after=60)
        running = journal.claim(queued)
        self.assertEqual(running.scan_failures, 0)
        self.assertIsNone(journal.due_job(), "due_job offers queued jobs only")
        self.assertFalse(journal.defer_job(running, 60), "a running job is not deferred")
        self.assertTrue(journal.requeue_unstarted(running, 60))
        self.assertFalse(journal.requeue_unstarted(running, 60), "only once")
        self.assertIsNone(journal.due_job())
        self.assertEqual(journal.recent(GATEWAY), [(1300, "restart", "restored")])
        self.assertEqual(journal.pending_reports(), [])
        self.now += 60
        again = journal.due_job()
        self.assertEqual((again.state, again.attempts, again.started), (JobState.QUEUED, 0, None))

    def test_settlement_records_the_model_run_and_report_together_and_a_stale_writer_loses(self):
        self.journal.begin_escalation(ESCALATION)
        queued = self.journal.due_job()
        claimed = self.journal.claim(queued)
        settlement = settlement_for(claimed, VERIFIED, UP)
        self.assertFalse(self.journal.settle_job(queued, settlement, {}, str), "only a running job settles")
        self.db.execute("CREATE TRIGGER reject_report BEFORE INSERT ON reports BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.journal.settle_job(claimed, settlement, {}, str)
        self.assertEqual(self.journal.running_jobs(), [claimed])
        self.db.execute("DROP TRIGGER reject_report")
        self.db.execute("CREATE TRIGGER forbid_started_model_run BEFORE INSERT ON runs "
                        "WHEN NEW.action='model' AND NEW.outcome='started' BEGIN SELECT raise(ABORT, 'fixture'); END")
        self.assertTrue(self.journal.settle_job(claimed, settlement, {"job": claimed.id}, report_for=str))
        self.assertFalse(self.journal.settle_job(claimed, settlement, {}, str))
        self.assertEqual(self.journal.pending_reports(), [(2, "2")])
        run = self.journal.summary()["lastRun"]
        self.assertEqual((run["target"], run["action"], run["started"], run["observed"], run["cause"], run["outcome"]),
                         (GATEWAY, Action.MODEL.value, claimed.started, "model repair", settlement.cause, "restored"))
        self.assertEqual(self.journal.job_counts(), {"done": 1})

    def test_a_final_fault_job_does_not_reserve_its_target_in_the_queue(self):
        self.journal.begin_escalation(ESCALATION)
        first = self.journal.claim(self.journal.due_job())
        self.assertTrue(self.journal.settle_job(first, settlement_for(first, VERIFIED, UP), {}))
        # The queue permits a new job once the repair policy allows another escalation.
        self.journal.begin_escalation(ESCALATION)
        second = self.journal.due_job()
        self.assertNotEqual(second.id, first.id)
        self.assertEqual(self.journal.job_counts(), {"done": 1, "queued": 1})

    def test_retirement_keeps_escalation_backoff_until_a_healthy_pass_expires_it(self):
        _, fleet = self.healthy_fleet()
        service = engineer.Engineer(self.db, fleet, fleet.config, Inbox().connect, lambda: self.now)
        run = self.journal.begin_escalation(ESCALATION)
        delay = engineer.backoff(ESCALATION, Outcome.OBSERVED, 0, recovered=False)
        self.journal.settle(run, ESCALATION, Outcome.OBSERVED, {}, retry_after=delay)
        queued = self.journal.due_job()
        self.assertTrue(self.journal.retire_job(queued, retirement(queued, UP)))
        self.journal.expire(UP.faults)
        self.now += delay - 1
        service.attempt(ESCALATION, DOWN)
        self.assertEqual(len(self.journal.recent(GATEWAY)), 1)
        self.assertTrue(self.journal.blocked(GATEWAY))
        self.now += 1
        self.journal.expire(DOWN.faults)
        service.attempt(ESCALATION, DOWN)
        self.assertEqual(len(self.journal.recent(GATEWAY)), 1)
        self.journal.expire(UP.faults)
        service.attempt(ESCALATION, DOWN)
        self.assertEqual(len(self.journal.recent(GATEWAY)), 2)

    def test_retire_job_closes_only_an_unchanged_job_with_its_reason(self):
        self.journal.begin_escalation(ESCALATION)
        self.journal.enqueue_request(Request("fixture", "request-1", "Check this fixture"))
        unwatched = ScanResult({}, {}, True, {})
        retired = [(job, reason) for job in self.journal.open_jobs() if (reason := retirement(job, unwatched))]
        self.assertEqual([(job.kind, reason) for job, reason in retired], [(JobKind.FAULT, "target no longer watched")])
        stale, reason = retired[0]
        self.journal.claim(stale)
        self.assertFalse(self.journal.retire_job(stale, reason), "the job changed since it was read")
        running, = self.journal.running_jobs()
        self.assertFalse(self.journal.retire_job(running, reason), "a running job cannot be retired")
        self.journal.requeue_unstarted(running, 0)
        self.assertFalse(self.second().retire_job(stale, reason), "requeue must not restore the old version")
        fresh = next(job for job in self.journal.open_jobs() if job.kind is JobKind.FAULT)
        self.assertTrue(self.journal.retire_job(fresh, reason))
        self.assertEqual(self.db.execute("SELECT state, cause FROM model_jobs WHERE kind='fault'").fetchone(),
                         ("done", "target no longer watched"))
        self.assertEqual(self.journal.job_counts(), {"done": 1, "queued": 1})

    def test_same_second_reclaim_does_not_restore_the_old_settlement_version(self):
        self.journal.begin_escalation(ESCALATION)
        stale = self.journal.claim(self.journal.due_job())
        other = self.second()
        self.assertTrue(other.requeue_unstarted(stale, 0))
        fresh = other.claim(other.due_job())
        self.assertEqual((stale.attempts, stale.started), (fresh.attempts, fresh.started))
        self.assertFalse(self.journal.settle_job(stale, settlement_for(stale, VERIFIED, UP), {}, str))
        self.assertEqual(self.journal.pending_reports(), [])
        self.assertEqual(self.journal.open_jobs(), [fresh])
        self.assertTrue(other.settle_job(fresh, settlement_for(fresh, VERIFIED, UP), {}))

    def test_a_request_belongs_to_its_caller_alone(self):
        text = "Why is this captain offline?"
        id_ = self.journal.enqueue_request(Request("fixture", "request-1", text, GATEWAY))
        journal = self.second()
        receipt = journal.request_result("fixture", id_)
        self.assertIs(receipt.state, JobState.QUEUED)
        self.assertEqual(receipt.due, 0)
        self.assertEqual(journal.enqueue_request(Request("fixture", "request-1", text, GATEWAY)), id_)
        self.assertNotEqual(journal.enqueue_request(Request("fixture2", "request-1", text, GATEWAY)), id_)
        with self.assertRaisesRegex(ValueError, "reused with different input"):
            journal.enqueue_request(Request("fixture", "request-1", "Different request"))
        for caller, key, body, target, field in (("", "request-1", text, None, "caller"),
                                                   ("é" * 65, "request-1", text, None, "caller"),
                                                   ("fixture", "", text, None, "ID"),
                                                   ("fixture", "é" * 65, text, None, "ID"),
                                                   ("fixture", "request-2", 5, None, "text"),
                                                   ("fixture", "request-2", "\ud800", None, "text"),
                                                   ("fixture", "request-2", text, "not a unit", "target"),
                                                   ("fixture", "r", text, 7, "target")):
            with self.subTest(caller=caller, key=key, body=body, target=target), \
                    self.assertRaisesRegex(ValueError, f"Invalid Engineer request {field}$"):
                Request(caller, key, body, target)
        claimed = journal.claim(journal.due_job())
        self.assertIs(claimed.kind, JobKind.REQUEST)
        journal.settle_job(claimed, settlement_for(claimed, VERIFIED, None), {})
        for caller in ("", "fixture2", "fixtur", "fixture:"):
            with self.subTest(caller=caller):
                self.assertIsNone(journal.request_result(caller, id_))
        receipt = journal.request_result("fixture", id_)
        self.assertEqual((receipt.state, receipt.answer, receipt.cause, receipt.due),
                         (JobState.DONE, VERIFIED.answer, "model verified", None))
        self.assertEqual(journal.pending_reports(), [])
        run = journal.summary()["lastRun"]
        self.assertEqual((run["observed"], run["cause"]), ("operator request", "model verified"))

    def test_a_failed_request_ends_failed_with_its_cause_and_no_answer(self):
        request = Request("fixture", "request-1", "Check this fixture")
        id_ = self.journal.enqueue_request(request)
        claimed = self.journal.claim(self.journal.due_job())
        self.assertTrue(self.journal.settle_job(claimed, settlement_for(claimed, UNVERIFIED, DOWN), {}))
        receipt = self.journal.request_result("fixture", id_)
        self.assertEqual((receipt.state, receipt.answer, receipt.cause), (JobState.FAILED, None, "model unverified"))
        self.assertEqual(self.journal.enqueue_request(request), id_, "a final request still reserves its key")
        self.assertIsNone(self.journal.due_job())

    def test_a_stored_answer_and_cause_are_bounded_so_any_receipt_fits_a_frame(self):
        import engineer_requests
        from dataclasses import replace
        from engineer_model import ANSWER_BYTES, CAUSE_BYTES, Receipt
        request = Request("fixture", "request-1", "Check this fixture")
        id_ = self.journal.enqueue_request(request)
        claimed = self.journal.claim(self.journal.due_job())
        long = replace(settlement_for(claimed, UNVERIFIED, DOWN), cause="é" * CAUSE_BYTES,
                       answer="a" * (ANSWER_BYTES + 9))
        self.assertTrue(self.journal.settle_job(claimed, long, {}))
        receipt = self.journal.request_result("fixture", id_)
        self.assertEqual((len(receipt.cause.encode()), len(receipt.answer.encode())), (CAUSE_BYTES, ANSWER_BYTES))
        # The largest receipt, every byte escaped in JSON, still fits one local request frame.
        worst = Receipt(2**63 - 1, max(JobState, key=lambda state: len(state.value)), 2**63 - 1, 2**63 - 1,
                        "\x01" * ANSWER_BYTES, "\x01" * CAUSE_BYTES)
        frame = engineer_requests.encode_frame(engineer_requests.tagged(engineer_requests.Reply.RECEIPT,
                                                                        engineer_requests.receipt_body(worst)))
        self.assertLessEqual(len(frame), engineer_requests.MAX_FRAME)

    def test_recent_limits_and_orders_runs_for_a_unit_or_no_target(self):
        for n in range(RECENT_RUN_LIMIT + 1):
            self.now += 1
            fault_run = self.journal.begin(ESCALATION)
            self.journal.settle(fault_run, ESCALATION, Outcome.OBSERVED, {}, retry_after=None)
            self.journal.enqueue_request(Request("fixture", f"request-{n}", "Check this fixture"))
            running = self.journal.claim(self.journal.due_job())
            self.assertIsNone(running.target)
            self.assertTrue(self.journal.settle_job(running, settlement_for(running, VERIFIED, None), {}))
        for target, action, outcome in ((GATEWAY, "escalate", "observed"), (None, "model", "answered")):
            self.assertEqual(self.journal.recent(target),
                             [(self.now - i, action, outcome) for i in range(RECENT_RUN_LIMIT)])


if __name__ == "__main__":
    unittest.main()
