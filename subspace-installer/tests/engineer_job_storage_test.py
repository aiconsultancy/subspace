#!/usr/bin/env python3
"""Exercise durable model jobs and settlement policy without starting a worker."""

from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_journal import Journal  # noqa: E402
from engineer_launcher import ModelResult  # noqa: E402
from engineer_model import (Action, Fault, GATEWAY, GATEWAY_CHECK, Job, JobState, ModelStatus, OFFICER_CHECK,  # noqa: E402
                            Outcome, PROXY, PROXY_CHECK, ScanResult)
from engineer_settlement import settle  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")
PROVIDER_DOWN = ModelResult(ModelStatus.PROVIDER_UNAVAILABLE)
UNVERIFIED = ModelResult(ModelStatus.UNVERIFIED)
ESCALATION = Fault(GATEWAY, "stopped", "gateway did not settle", Action.ESCALATE)
MODEL_FAULT = Fault(GATEWAY, "model repair", "fixture model run", Action.MODEL)
DOWN = ScanResult({GATEWAY: False}, {GATEWAY_CHECK: False}, True, {GATEWAY: ESCALATION})
UP = ScanResult({GATEWAY: True}, {GATEWAY_CHECK: True}, True, {})


class SettlementTest(unittest.TestCase):
    def test_state_machine_table(self):
        for request, attempts, result, scan, expected in (
            (None, 1, VERIFIED, UP, (JobState.HELD, 0, Outcome.RESTORED)),
            (None, 1, VERIFIED, None, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (None, 1, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 300, Outcome.BACKOFF)),
            (None, 1, ModelResult(ModelStatus.UNAVAILABLE), DOWN, (JobState.QUEUED, 300, Outcome.BACKOFF)),
            (None, 1, ModelResult(ModelStatus.SYSTEMD_FAILED), DOWN, (JobState.QUEUED, 300, Outcome.BACKOFF)),
            (None, 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF)),
            (None, 3, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 3600, Outcome.BACKOFF)),
            (None, 4, PROVIDER_DOWN, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (None, 1, UNVERIFIED, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (None, 1, UNVERIFIED, UP, (JobState.HELD, 0, Outcome.CLEARED)),
            ("fixture request", 2, PROVIDER_DOWN, DOWN, (JobState.QUEUED, 900, Outcome.BACKOFF)),
            ("fixture request", 2, UNVERIFIED, DOWN, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            ("fixture request", 1, VERIFIED, None, (JobState.DONE, 0, Outcome.ANSWERED)),
        ):
            with self.subTest(request=request, attempts=attempts, result=result):
                job = Job(1, GATEWAY, request, JobState.RUNNING, attempts, 1000)
                settlement = settle(job, result, scan)
                self.assertEqual((settlement.state, settlement.delay, settlement.outcome), expected)
                self.assertEqual(settlement.verified, result.status is ModelStatus.VERIFIED)
                if settlement.outcome is Outcome.ANSWERED:
                    self.assertEqual(settlement.answer, VERIFIED.answer)
                    self.assertNotIn(VERIFIED.answer, settlement.message)

    def test_running_unit_with_failed_endpoint_is_not_restored(self):
        for unit, check in ((GATEWAY, GATEWAY_CHECK), (GATEWAY, OFFICER_CHECK), (PROXY, PROXY_CHECK)):
            with self.subTest(unit=unit, check=check):
                scan = ScanResult({unit: True}, {check: False}, True, {})
                job = Job(1, unit, None, JobState.RUNNING, 1, 1000)
                self.assertIs(settle(job, VERIFIED, scan).outcome, Outcome.UNRESOLVED)


class StorageTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.now = 1000
        self.journal = Journal(self.db, lambda: self.now)

    def test_additive_schema_leaves_existing_version_one_data_in_place(self):
        self.journal.set_status("lastPass", {"at": 999})
        self.db.execute("DROP TABLE model_jobs")  # The launcher has the same journal version without the jobs table.
        self.db.commit()
        journal = Journal(self.db)
        self.assertEqual(journal.status("lastPass"), {"at": 999})
        self.assertEqual(self.db.execute("PRAGMA user_version").fetchone(), (1,))
        self.assertIsNone(journal.due_job())

    def test_ordinary_escalation_has_no_job_until_the_caller_opts_in(self):
        self.journal.begin(ESCALATION)
        self.assertIsNone(self.journal.due_job())
        self.db.execute("CREATE TRIGGER reject_job BEFORE INSERT ON model_jobs BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.journal.begin(ESCALATION, enqueue=True)
        self.assertEqual(len(self.journal.recover()), 1)
        self.db.execute("DROP TRIGGER reject_job")
        for _ in range(2):
            self.journal.begin(ESCALATION, enqueue=True)
        self.assertEqual(self.journal.job_counts(), {"queued": 1})

    def test_claim_is_exclusive_and_waits_out_a_started_repair(self):
        self.journal.begin(ESCALATION, enqueue=True)
        job = self.journal.due_job()
        repair = Fault(GATEWAY, "stopped", "fixture repair", Action.RESTART)
        run = self.journal.begin(repair)
        with closing(sqlite3.connect(self.path)) as db:
            second = Journal(db, lambda: self.now)
            self.assertIsNone(second.claim(job))
            self.journal.settle(run, repair, Outcome.RESTORED, {}, retry_after=60)
            running = second.claim(job)
            self.assertEqual((running.state, running.attempts), (JobState.RUNNING, 1))
            self.assertEqual(self.journal.running_jobs(), [running])
            self.assertIsNone(self.journal.claim(job))

    def test_deferral_persists_without_a_run_or_counting_an_attempt(self):
        self.journal.enqueue_request("operator:1", "Check this fixture")
        queued = self.journal.due_job()
        self.journal.defer_job(queued, 300, scan_failed=True)
        self.assertIsNone(self.journal.due_job())
        self.now += 300
        with closing(sqlite3.connect(self.path)) as db:
            journal = Journal(db, lambda: self.now)
            job = journal.due_job()
            self.assertEqual((job.attempts, job.scan_failures), (0, 1))
            running = journal.claim(job)
            journal.defer_job(running, 60)
            self.assertEqual(journal.running_jobs(), [running])
            journal.requeue_unstarted(running, 60)
            self.assertIsNone(journal.due_job())
            self.assertIsNone(journal.summary()["lastRun"])
            self.assertEqual(journal.pending_reports(), [])
            self.now += 60
            job = journal.due_job()
            self.assertEqual((job.attempts, job.scan_failures, job.started), (0, 0, None))

    def test_settlement_and_report_commit_together_and_ignore_a_stale_writer(self):
        self.journal.begin(ESCALATION, enqueue=True)
        job = self.journal.claim(self.journal.due_job())
        settlement = settle(job, VERIFIED, UP)
        self.db.execute("CREATE TRIGGER reject_report BEFORE INSERT ON reports BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.journal.settle_job(job, settlement, MODEL_FAULT, {}, str)
        self.assertEqual(self.journal.running_jobs(), [job])
        self.assertEqual(self.journal.summary()["lastRun"]["action"], Action.ESCALATE.value)
        self.db.execute("DROP TRIGGER reject_report")
        self.assertTrue(self.journal.settle_job(job, settlement, MODEL_FAULT, {}, str))
        self.assertFalse(self.journal.settle_job(job, settlement, MODEL_FAULT, {}, str))
        self.assertEqual(self.journal.pending_reports(), [(2, "2")])
        self.assertEqual(self.journal.job_counts(), {"held": 1})
        self.journal.retire_jobs(UP)
        self.assertEqual(self.journal.job_counts(), {"done": 1})
        self.journal.begin(ESCALATION, enqueue=True)
        self.assertNotEqual(self.journal.due_job().id, job.id)

    def test_request_receipt_survives_restart_and_keeps_scope(self):
        identity = "fixture-operator:request-1"
        text = "Why is this captain offline?"
        id_ = self.journal.enqueue_request(identity, text, GATEWAY)
        with closing(sqlite3.connect(self.path)) as db:
            journal = Journal(db, lambda: self.now)
            self.assertEqual(journal.enqueue_request(identity, text, GATEWAY), id_)
            with self.assertRaises(ValueError):
                journal.enqueue_request(identity, "Different request")
            job = journal.claim(journal.due_job())
            journal.settle_job(job, settle(job, VERIFIED, None), MODEL_FAULT, {}, None)
            self.assertIsNone(journal.request_result(id_, "another-operator:"))
            receipt = journal.request_result(id_, "fixture-operator:")
            self.assertEqual((receipt["state"], receipt["result"]), ("done", VERIFIED.answer))
            self.assertEqual(journal.pending_reports(), [])


if __name__ == "__main__":
    unittest.main()
