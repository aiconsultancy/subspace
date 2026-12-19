#!/usr/bin/env python3
"""Exercise the durable worker's decisions, journal and coordination with health checks."""

from contextlib import contextmanager
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_jobs as jobs  # noqa: E402
from engineer_launcher import ModelResult, attempt_path  # noqa: E402
from engineer_lock import pass_lock  # noqa: E402
from engineer_model import Action, Fault, GATEWAY, Job, JobState, LockState, ModelStatus, Outcome, ScanResult  # noqa: E402
from irc_client import IrcSettings  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")
PROVIDER_DOWN = ModelResult(ModelStatus.PROVIDER_UNAVAILABLE)
UNVERIFIED = ModelResult(ModelStatus.UNVERIFIED)


class Fleet:
    def __init__(self, path):
        self.path = path
        irc = IrcSettings("irc.example.com", 6697, True, "example-engineer", "fixture-password", "#example-engineering")
        self.config = engineer.EngineerConfig(path, str(path / "fleet.json"), 15, irc,
                                              {"subspace": {"checkout": None, "ref": "a" * 40}},
                                              (GATEWAY,), (), path / "engineer.json")
        self.action = Action.ESCALATE
        self.repairs = []
        self.active = False

    def scan(self):
        healthy = (self.path / "healthy").exists()
        fault = Fault(GATEWAY, "stopped", "gateway did not settle", self.action)
        return ScanResult({GATEWAY: healthy}, {"gateway endpoint": healthy, "IRC": True}, True,
                          {GATEWAY: fault} if not healthy else {})

    def installer_lock(self):
        return LockState.FREE

    def reapply_busy(self):
        return False

    def run(self, *args, **kwargs):
        assert "show" in args and args[-1].startswith("subspace-fleet-engineer-attempt-")
        return subprocess.CompletedProcess(args, 0, "active\n" if self.active else "inactive\n")

    def repair(self, fault):
        self.repairs.append((fault.key, fault.action))
        (self.path / "healthy").touch()
        return engineer.Repair(engineer.RepairStatus.APPLIED)

    def stays_up(self, unit, sleep):
        return (self.path / "healthy").exists()

    def root(self, *args, **kwargs):
        assert "--output-fields=MESSAGE_ID,PRIORITY" in args
        return subprocess.CompletedProcess(args, 0, json.dumps({"MESSAGE_ID": "b" * 32}))


class JobsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.fleet = Fleet(self.path)
        self.lock = (self.path / "model-claims.lock").open("a")
        self.addCleanup(self.lock.close)
        self.calls = []
        self.now = 1000
        self.open_db()

    def open_db(self):
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)

        @contextmanager
        def disconnected(*_):
            raise OSError("fixture IRC unavailable")
            yield

        self.engineer = engineer.Engineer(self.db, self.fleet, self.fleet.config, connect=disconnected,
                                          clock=lambda: self.now, sleep=lambda _: None)
        self.journal = self.engineer.journal

    def rows(self, sql):
        return self.db.execute(sql).fetchall()

    def enqueue(self):
        self.engineer.check()

    def worker(self, invoke):
        return jobs.ModelWorker(self.journal, self.fleet, self.fleet.config, self.lock, invoke)

    def step(self, result=VERIFIED, *, repair=False):
        def launch(settings, state, context, job, root):
            self.assertEqual((settings, state), (self.path / "engineer.json", self.path))
            if context:
                self.assertEqual(context["installedPins"], {"subspace": "a" * 40})
            self.calls.append((job, context.get("operatorRequest")))
            if repair:
                (self.path / "healthy").touch()
            return result

        self.worker(launch).step()

    def test_only_escalations_queue_and_the_job_is_atomic_with_its_run(self):
        self.fleet.action = Action.OBSERVE
        self.enqueue()
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])
        self.now += 60
        self.fleet.action = Action.ESCALATE
        self.db.execute("CREATE TRIGGER reject_job BEFORE INSERT ON model_jobs BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.enqueue()
        self.assertEqual(self.rows("SELECT action FROM runs"), [("observe",)])
        self.db.execute("DROP TRIGGER reject_job")
        self.enqueue()
        self.enqueue()
        self.assertEqual(self.rows("SELECT target, state FROM model_jobs"), [(GATEWAY, "queued")])

    def test_worker_verifies_restoration_and_keeps_attempt_evidence_until_settlement(self):
        self.enqueue()
        private = attempt_path(self.path, 1)
        interrupted_stage = private.with_name(".1-fixture1")

        def launch(*_):
            private.mkdir(parents=True)
            interrupted_stage.mkdir()
            (private / "result.json").write_text('{"status":"verified","answer":null}')
            self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("running", 1)])
            (self.path / "healthy").touch()
            return VERIFIED

        self.worker(launch).step()
        self.assertEqual(self.rows("SELECT state FROM model_jobs"), [("done",)])
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='model'"), [("restored",)])
        self.assertFalse(private.exists())
        self.assertFalse(interrupted_stage.exists())

    def test_request_survives_restart_and_keeps_its_answer_off_public_irc(self):
        first = self.journal.enqueue_request("request-1", "Why is this captain offline?", GATEWAY)
        self.db.close()
        self.open_db()
        self.assertEqual(self.journal.enqueue_request("request-1", "Why is this captain offline?", GATEWAY), first)
        with self.assertRaises(ValueError):
            self.journal.enqueue_request("request-1", "Different request")
        self.step()
        self.assertEqual(self.journal.request_result(first, "request-")["result"], VERIFIED.answer)
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("answered",)])

    def test_prelaunch_scan_failure_requeues_without_counting_an_attempt(self):
        self.enqueue()
        with patch.object(self.fleet, "scan", side_effect=ValueError("fixture private input")):
            self.step()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.rows("SELECT state, attempts, due FROM model_jobs"), [("queued", 0, 1060)])
        self.assertNotIn("fixture private input", str(self.rows("SELECT message FROM reports")))

    def test_health_pass_does_not_wait_for_a_worker_claim_lock(self):
        self.enqueue()
        before = self.journal.status("lastPass")["at"]
        self.now += 1
        with (self.path / "model-claims.lock").open("a") as claim, pass_lock(claim) as acquired, \
                (self.path / "check.lock").open("a") as health:
            self.assertTrue(acquired)
            self.step()
            engineer.run_passes(self.engineer, health, once=True)
        self.assertEqual(self.calls, [])
        self.assertGreater(self.journal.status("lastPass")["at"], before)

    def test_health_pass_retries_its_own_busy_lock_shortly(self):
        with (self.path / "check.lock").open("a") as health, (self.path / "check.lock").open("a") as other, pass_lock(other):
            def stop(seconds):
                self.assertEqual(seconds, 1)
                raise KeyboardInterrupt
            with self.assertRaises(KeyboardInterrupt):
                engineer.run_passes(self.engineer, health, sleep=stop)

    def test_active_model_skips_a_real_conflicting_repair_but_stale_row_does_not(self):
        self.enqueue()
        self.journal.claim(self.journal.due_job())
        self.now += 60
        self.fleet.action = Action.RESTART
        self.fleet.active = True
        self.engineer.check()
        self.assertEqual(self.fleet.repairs, [])
        self.assertEqual(self.journal.status("lastPass")["skippedRepairs"], [GATEWAY])
        self.fleet.active = False
        self.engineer.check()
        self.assertEqual(self.fleet.repairs, [(GATEWAY, Action.RESTART)])

    def test_missing_model_settings_do_not_stop_health_repair(self):
        self.enqueue()
        self.fleet.config = replace(self.fleet.config, model_settings=None)
        self.worker(None).step()  # No launcher is reached without settings.
        self.assertEqual(self.rows("SELECT state, result FROM model_jobs"), [("queued", "model unavailable")])
        self.now += 60
        self.fleet.action = Action.RESTART
        self.engineer.check()
        self.assertEqual(self.fleet.repairs, [(GATEWAY, Action.RESTART)])

    def test_retire_closes_queued_fault_and_allows_next_episode(self):
        self.enqueue()
        (self.path / "healthy").touch()
        self.engineer.check()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("done", 0)])
        (self.path / "healthy").unlink()
        self.now += 60
        self.enqueue()
        self.assertEqual(self.rows("SELECT state FROM model_jobs ORDER BY id"), [("done",), ("queued",)])

    def test_recovery_reuses_attempt_directory_and_does_not_claim_again(self):
        self.enqueue()
        job = self.journal.claim(self.journal.due_job())
        private = attempt_path(self.path, job.id)
        private.mkdir(parents=True)
        self.now += 60
        self.step(repair=True)
        self.assertEqual(self.calls, [(job.id, None)])
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("done", 1)])

    def test_interruption_without_attempt_directory_is_not_replayed(self):
        self.enqueue()
        self.journal.claim(self.journal.due_job())
        self.now += 60
        self.step()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("held", 1)])

    def test_bad_postcheck_keeps_verified_request_answer(self):
        self.journal.enqueue_request("request-1", "Check this fixture")
        scan = self.fleet.scan()
        with patch.object(self.fleet, "scan", side_effect=[scan, ValueError("private fixture")]):
            self.step()
        self.assertEqual(self.rows("SELECT state, result FROM model_jobs"), [("done", VERIFIED.answer)])
        receipt, = self.rows("SELECT verification FROM runs")[0]
        self.assertTrue(json.loads(receipt)["sessionVerified"])

    def test_state_machine_table(self):
        down = self.fleet.scan()
        healthy = ScanResult({GATEWAY: True}, {"gateway endpoint": True}, True, {})
        for request, attempts, result, scan, expected in (
            (None, 0, jobs.Skip.SCAN_FAILED, None, (JobState.QUEUED, 60, Outcome.BACKOFF)),
            (None, 0, jobs.Skip.FAULT_ABSENT, healthy, (JobState.DONE, 0, Outcome.CLEARED)),
            (None, 1, VERIFIED, healthy, (JobState.DONE, 0, Outcome.RESTORED)),
            (None, 1, VERIFIED, None, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (None, 1, PROVIDER_DOWN, down, (JobState.QUEUED, 300, Outcome.BACKOFF)),
            (None, 4, PROVIDER_DOWN, down, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            (None, 1, UNVERIFIED, down, (JobState.HELD, 0, Outcome.UNRESOLVED)),
            ("fixture request", 1, VERIFIED, None, (JobState.DONE, 0, Outcome.ANSWERED)),
        ):
            with self.subTest(request=request, attempts=attempts, result=result):
                job = Job(1, GATEWAY, request, JobState.RUNNING, attempts, self.now)
                settlement = jobs.settle(job, result, scan)
                self.assertEqual((settlement.state, settlement.delay, settlement.outcome), expected)


if __name__ == "__main__":
    unittest.main()
