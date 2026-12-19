#!/usr/bin/env python3
"""Exercise durable model jobs and settlement policy without starting a worker."""

from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_launcher import ModelResult  # noqa: E402
from engineer_model import (GATEWAY, GATEWAY_CHECK, OFFICER_CHECK, PROXY, PROXY_CHECK, Action, Fault, Job,  # noqa: E402
                            JobKind, JobState, ModelStatus, Outcome, RepairStatus, Repair, ScanResult)
from engineer_settlement import scan_retry_after, settle  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")
PROVIDER_DOWN = ModelResult(ModelStatus.PROVIDER_UNAVAILABLE)
UNVERIFIED = ModelResult(ModelStatus.UNVERIFIED)
INTERRUPTED = ModelResult(ModelStatus.INTERRUPTED)
ESCALATION = Fault(GATEWAY, "stopped", "gateway did not settle", Action.ESCALATE)
DOWN = ScanResult({GATEWAY: False}, {GATEWAY_CHECK: False}, True, {GATEWAY: ESCALATION})
UP = ScanResult({GATEWAY: True}, {GATEWAY_CHECK: True, OFFICER_CHECK: True}, True, {})


def job(kind=JobKind.FAULT, attempts=1, request=None):
    return Job(1, kind, GATEWAY, request, JobState.RUNNING, attempts, 1000)


class SettlementTest(unittest.TestCase):
    def test_state_machine_table(self):
        request = JobKind.REQUEST
        for kind, attempts, result, scan, expected in (
            (JobKind.FAULT, 1, VERIFIED, UP, (JobState.HELD, 0, Outcome.RESTORED)),
            (JobKind.FAULT, 1, VERIFIED, None, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (JobKind.FAULT, 1, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 300, Outcome.BACKOFF)),
            (JobKind.FAULT, 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF)),
            (JobKind.FAULT, 3, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 3600, Outcome.BACKOFF)),
            (JobKind.FAULT, 4, PROVIDER_DOWN, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (JobKind.FAULT, 1, UNVERIFIED, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            # An interrupted attempt is never retried.
            (JobKind.FAULT, 1, INTERRUPTED, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (JobKind.FAULT, 1, INTERRUPTED, UP, (JobState.HELD, 0, Outcome.CLEARED)),
            (request, 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF)),
            (request, 2, UNVERIFIED, DOWN, (JobState.FAILED, 0, Outcome.UNRESOLVED)),
            (request, 1, INTERRUPTED, UP, (JobState.FAILED, 0, Outcome.UNRESOLVED)),
            (request, 1, VERIFIED, None, (JobState.DONE, 0, Outcome.ANSWERED)),
        ):
            with self.subTest(kind=kind, attempts=attempts, result=result):
                settlement = settle(job(kind, attempts, "fixture request" if kind is request else None), result, scan)
                self.assertEqual((settlement.state, settlement.delay, settlement.outcome), expected)
                self.assertTrue(settlement.message.startswith("model "), "message is always the cause")
                self.assertEqual(settlement.answer, VERIFIED.answer if settlement.outcome is Outcome.ANSWERED else None)
                self.assertEqual(settlement.verified, result is VERIFIED and settlement.delay == 0)
        self.assertFalse(ModelStatus.INTERRUPTED.retryable)
        self.assertEqual([scan_retry_after(Job(1, JobKind.FAULT, GATEWAY, None, JobState.QUEUED, 0, None, n))
                          for n in (0, 1, 2, 7)], [300, 900, 3600, 3600])

    def test_running_unit_with_failed_endpoint_is_not_restored(self):
        for unit, check in ((GATEWAY, GATEWAY_CHECK), (GATEWAY, OFFICER_CHECK), (PROXY, PROXY_CHECK)):
            with self.subTest(unit=unit, check=check):
                scan = ScanResult({unit: True}, {check: False}, True, {})
                self.assertFalse(scan.restored(unit))
                self.assertIs(settle(Job(1, JobKind.FAULT, unit, None, JobState.RUNNING, 1, 1000), VERIFIED, scan)
                              .outcome, Outcome.UNRESOLVED)

    def test_a_repair_verdict_and_the_job_policy_agree_on_an_activating_gateway(self):
        # systemd reports the gateway active, but its endpoint does not answer yet.
        activating = ScanResult({GATEWAY: True}, {GATEWAY_CHECK: False, OFFICER_CHECK: True}, True, {})
        restart = Fault(GATEWAY, "inactive", "service stopped", Action.RESTART)
        repairer = engineer.Engineer.__new__(engineer.Engineer)
        outcome, _, _ = repairer.verdict(restart, activating, Repair(RepairStatus.APPLIED))
        self.assertIs(outcome, Outcome.UNRESOLVED)
        self.assertIs(settle(job(), VERIFIED, activating).outcome, Outcome.UNRESOLVED)
        self.assertIs(repairer.verdict(restart, UP, Repair(RepairStatus.APPLIED))[0], Outcome.RESTORED)
        self.assertIs(settle(job(), VERIFIED, UP).outcome, Outcome.RESTORED)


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

    def test_the_schema_is_made_once_and_an_unknown_version_is_refused(self):
        self.journal.set_status("lastPass", {"at": 999})
        self.assertEqual(Journal(self.db).status("lastPass"), {"at": 999})
        self.db.execute("PRAGMA user_version=2")
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            Journal(self.db)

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
        self.journal.enqueue_request("fixture", "request-1", "Check this fixture")
        queued = self.journal.due_job()
        self.assertTrue(self.journal.defer_job(queued, 300, scan_failed=True))
        self.assertIsNone(self.journal.due_job())
        self.now += 300
        journal = self.second()
        queued = journal.due_job()
        self.assertEqual((queued.attempts, queued.scan_failures), (0, 1))
        running = journal.claim(queued)
        self.assertFalse(journal.defer_job(running, 60), "a running job is not deferred")
        self.assertTrue(journal.requeue_unstarted(running, 60))
        self.assertFalse(journal.requeue_unstarted(running, 60), "only once")
        self.assertIsNone(journal.due_job())
        self.assertIsNone(journal.summary()["lastRun"])
        self.assertEqual(journal.pending_reports(), [])
        self.now += 60
        again = journal.due_job()
        self.assertEqual((again.state, again.attempts, again.started), (JobState.QUEUED, 0, None))

    def test_settlement_records_the_model_run_and_report_together_and_a_stale_writer_loses(self):
        self.journal.begin_escalation(ESCALATION)
        claimed = self.journal.claim(self.journal.due_job())
        settlement = settle(claimed, VERIFIED, UP)
        self.db.execute("CREATE TRIGGER reject_report BEFORE INSERT ON reports BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.journal.settle_job(claimed, settlement, {}, str)
        self.assertEqual(self.journal.running_jobs(), [claimed])
        self.db.execute("DROP TRIGGER reject_report")
        self.assertTrue(self.journal.settle_job(claimed, settlement, {"job": claimed.id}, str))
        self.assertFalse(self.journal.settle_job(claimed, settlement, {}, str))
        self.assertEqual(self.journal.pending_reports(), [(2, "2")])
        run = self.journal.summary()["lastRun"]
        self.assertEqual((run["target"], run["action"], run["started"], run["cause"], run["outcome"]),
                         (GATEWAY, Action.MODEL.value, claimed.started, settlement.message, "restored"))
        self.assertEqual(self.journal.job_counts(), {"held": 1})
        self.assertTrue(self.journal.retire_jobs(UP))
        self.assertFalse(self.journal.retire_jobs(UP))
        self.assertEqual(self.journal.job_counts(), {"done": 1})
        self.journal.begin_escalation(ESCALATION)
        self.assertNotEqual(self.journal.due_job().id, claimed.id)

    def test_faults_the_scan_no_longer_watches_are_retired_but_running_ones_and_requests_are_not(self):
        self.journal.begin_escalation(ESCALATION)
        self.journal.enqueue_request("fixture", "request-1", "Check this fixture")
        unwatched = ScanResult({}, {}, True, {})
        self.assertTrue(self.journal.retire_jobs(unwatched))
        self.assertEqual(self.journal.job_counts(), {"done": 1, "queued": 1})
        self.assertEqual(self.db.execute("SELECT result FROM model_jobs WHERE kind='fault'").fetchone(),
                         ("target no longer watched",))
        self.journal.begin_escalation(ESCALATION)
        self.assertFalse(self.journal.retire_jobs(ScanResult({}, {}, None, {})), "not without a valid config")

    def test_a_request_belongs_to_its_caller_alone(self):
        text = "Why is this captain offline?"
        id_ = self.journal.enqueue_request("fixture", "request-1", text, GATEWAY)
        journal = self.second()
        self.assertEqual(journal.enqueue_request("fixture", "request-1", text, GATEWAY), id_)
        self.assertNotEqual(journal.enqueue_request("fixture2", "request-1", text, GATEWAY), id_)
        with self.assertRaisesRegex(ValueError, "reused with different input"):
            journal.enqueue_request("fixture", "request-1", "Different request")
        for caller, key in (("", "request-1"), ("fixture", ""), ("fixture", "é" * 65)):
            with self.subTest(caller=caller, key=key), self.assertRaisesRegex(ValueError, "Invalid Engineer request"):
                journal.enqueue_request(caller, key, text)
        claimed = journal.claim(journal.due_job())
        self.assertIs(claimed.kind, JobKind.REQUEST)
        journal.settle_job(claimed, settle(claimed, VERIFIED, None), {})
        for caller in ("", "fixture2", "fixtur", "fixture:"):
            with self.subTest(caller=caller):
                self.assertIsNone(journal.request_result(caller, id_))
        receipt = journal.request_result("fixture", id_)
        self.assertEqual((receipt["state"], receipt["result"]), ("done", VERIFIED.answer))
        self.assertEqual(journal.pending_reports(), [])
        run = journal.summary()["lastRun"]
        self.assertEqual((run["observed"], run["cause"]), ("operator request", "model verified; fleet re-scan failed"))

    def test_a_failed_request_ends_failed_with_its_cause(self):
        id_ = self.journal.enqueue_request("fixture", "request-1", "Check this fixture")
        claimed = self.journal.claim(self.journal.due_job())
        self.assertTrue(self.journal.settle_job(claimed, settle(claimed, UNVERIFIED, DOWN), {}))
        receipt = self.journal.request_result("fixture", id_)
        self.assertEqual((receipt["state"], receipt["result"]), ("failed", "model unverified"))
        self.assertIsNone(self.journal.due_job())


if __name__ == "__main__":
    unittest.main()
