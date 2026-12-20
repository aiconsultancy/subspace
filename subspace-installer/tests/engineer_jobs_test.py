#!/usr/bin/env python3
"""Exercise the durable worker's decisions, journal and coordination with health checks."""

from contextlib import contextmanager
import fcntl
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
from engineer_launcher import ModelResult, attempt_path, write_receipt  # noqa: E402
from engineer_model import Action, Fault, GATEWAY, LockState, ModelStatus, Request, ScanResult  # noqa: E402
from irc_client import IrcSettings  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")


class Fleet(engineer.Fleet):
    def __init__(self, path):
        self.path = path
        irc = IrcSettings("irc.example.com", 6697, True, "example-engineer", "fixture-password", "#example-engineering")
        self.config = engineer.EngineerConfig(path, str(path / "fleet.json"), 15, irc,
                                              None, (GATEWAY,), (), {"subspace": "a" * 40, "fixture-component": None},
                                              frozenset({0}))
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
        return subprocess.CompletedProcess(args, 0, "ActiveState=" + ("active" if self.active else "inactive"))

    def repair(self, fault):
        self.repairs.append((fault.key, fault.action))
        (self.path / "healthy").touch()
        return engineer.Repair(engineer.RepairStatus.APPLIED)

    def verify(self, fault, repair):
        return self.scan()

    def root(self, *args, **kwargs):
        assert "--output-fields=MESSAGE_ID" in args
        return subprocess.CompletedProcess(args, 0, 'not JSON\n{"MESSAGE_ID": 0}\n' + json.dumps({"MESSAGE_ID": "b" * 32}))


class JobsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.fleet = Fleet(self.path)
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
                                          clock=lambda: self.now)
        self.journal = self.engineer.journal

    def rows(self, sql):
        return self.db.execute(sql).fetchall()

    def enqueue(self):
        self.engineer.check()

    def worker(self, invoke):
        return jobs.ModelWorker(self.journal, self.fleet, self.fleet.config, self.path / "engineer.json", invoke)

    def step(self, result=VERIFIED):
        def launch(settings, state, context, job, root):
            self.assertEqual((settings, state), (self.path / "engineer.json", self.path))
            self.assertEqual(context["installedPins"], {"subspace": "a" * 40, "fixture-component": None})
            self.assertEqual(context["recentJournalMessageIds"], ["b" * 32] if context["target"] else [])
            self.calls.append((job, context.get("operatorRequest")))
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

        def launch(*_):
            private.mkdir(parents=True)
            (private / "result.json").write_text('{"status":"verified","answer":null}')
            self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("running", 1)])
            (self.path / "healthy").touch()
            return VERIFIED

        self.worker(launch).step()
        self.assertEqual(self.rows("SELECT state FROM model_jobs"), [("done",)])
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='model'"), [("restored",)])
        self.assertFalse(private.exists())

    def test_request_survives_restart_and_keeps_its_answer_off_public_irc(self):
        request = Request("fixture", "request-1", "Why is this captain offline?", GATEWAY)
        first = self.journal.enqueue_request(request)
        self.db.close()
        self.open_db()
        self.assertEqual(self.journal.enqueue_request(request), first)
        with self.assertRaises(ValueError):
            self.journal.enqueue_request(Request("fixture", "request-1", "Different request"))
        self.step()
        self.assertEqual(self.journal.request_result("fixture", first)["answer"], VERIFIED.answer)
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("answered",)])
        self.assertNotIn(VERIFIED.answer, str(self.journal.summary()))

    def test_persistent_prelaunch_scan_failure_requeues_without_runs_reports_or_attempts(self):
        self.enqueue()
        runs, reports = self.rows("SELECT * FROM runs"), self.rows("SELECT * FROM reports")
        with patch.object(self.fleet, "scan", side_effect=ValueError("fixture private input")):
            for delay in (300, 900, 3600, 3600):
                self.step()
                self.now += delay
                self.assertEqual(self.rows("SELECT state, attempts, due FROM model_jobs"), [("queued", 0, self.now)])
        self.assertEqual(self.calls, [])
        self.assertEqual((self.rows("SELECT * FROM runs"), self.rows("SELECT * FROM reports")), (runs, reports))

    def test_health_pass_retries_its_own_busy_lock_shortly(self):
        with (self.path / "check.lock").open("a") as health, (self.path / "check.lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
        self.assertEqual(self.rows("SELECT outcome FROM runs ORDER BY id DESC LIMIT 1"), [("model_conflict",)])
        verify, = self.rows("SELECT verification FROM runs WHERE outcome='model_conflict'")[0]
        self.assertEqual(json.loads(verify), {"checks": self.fleet.scan().checks(), "after": "stopped", "actionSucceeded": None})
        self.assertEqual(self.journal.attempts(GATEWAY, Action.RESTART.value), 0)
        self.fleet.active = False
        self.engineer.check()
        self.assertEqual(self.fleet.repairs, [(GATEWAY, Action.RESTART)])

    def test_an_active_health_repair_prevents_a_model_claim(self):
        self.enqueue()
        self.journal.begin(Fault(GATEWAY, "stopped", "fixture failed", Action.RESTART))
        self.step()
        self.assertFalse(self.calls)
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("queued", 0)])

    def test_activating_gateway_defers_and_can_escalate_again(self):
        self.enqueue()
        self.now += 60
        props = {"LoadState": "loaded", "ActiveState": "activating", "UnitFileState": "enabled"}
        self.assertIsNone(engineer.classify(GATEWAY, props, self.now))
        activating = ScanResult({GATEWAY: True}, {"gateway endpoint": False}, True, {})
        with patch.object(self.fleet, "scan", return_value=activating):
            self.step()
            self.engineer.check()
        self.assertEqual(self.rows("SELECT state, attempts, due FROM model_jobs"), [("queued", 0, 1120)])
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",)])
        self.assertEqual(self.calls, [])
        self.now += 60
        self.enqueue()
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",), ("escalate",)])
        self.step()
        self.assertEqual(self.calls, [(1, None)])

    def test_failed_prelaunch_discard_requeues_without_using_an_attempt(self):
        self.enqueue()
        with patch.object(jobs, "discard_attempt", return_value=False), patch.object(sys, "stderr"), \
             patch.object(self.journal, "claim", wraps=self.journal.claim) as claim:
            self.step()
        claim.assert_not_called()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.rows("SELECT state, attempts, due, started FROM model_jobs"), [("queued", 0, 1060, None)])
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",)])

    def test_retire_closes_queued_fault_and_allows_next_episode(self):
        self.enqueue()
        (self.path / "healthy").touch()
        self.engineer.check()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("done", 0)])
        # Retirement leaves the escalation's retry row to expire, which clears it once the target has stayed
        # healthy past its backoff; only then can a new episode escalate again.
        self.now += 120
        self.engineer.check()
        (self.path / "healthy").unlink()
        self.enqueue()
        self.assertEqual(self.rows("SELECT state FROM model_jobs ORDER BY id"), [("done",), ("queued",)])

    def test_recovery_reuses_attempt_directory_and_does_not_claim_again(self):
        self.enqueue()
        job = self.journal.claim(self.journal.due_job())
        private = attempt_path(self.path, job.id)
        private.mkdir(parents=True)
        write_receipt(private, VERIFIED)
        self.now += 60
        (self.path / "healthy").touch()
        self.step()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("done", 1)])

    def test_claim_without_attempt_directory_returns_to_queue_without_a_run(self):
        self.enqueue()
        self.journal.claim(self.journal.due_job())
        self.now += 60
        self.fleet.active = True
        self.step()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("running", 1)])
        self.fleet.active = False
        self.step()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.rows("SELECT state, attempts, due, started FROM model_jobs"), [("queued", 0, 1120, None)])
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",)])
        self.now += 60
        self.step()
        self.assertEqual(self.calls, [(1, None)])

    def test_job_for_an_unwatched_target_is_retired_without_inference(self):
        self.enqueue()
        with patch.object(self.fleet, "scan", return_value=ScanResult({}, {}, False, {})):
            self.step()
        self.assertEqual(self.rows("SELECT state FROM model_jobs"), [("queued",)])
        self.now += 60
        with patch.object(self.fleet, "scan", return_value=ScanResult({}, {}, True, {})):
            self.step()
        self.assertEqual(self.rows("SELECT state, attempts, cause FROM model_jobs"),
                         [("done", 0, "target no longer watched")])
        self.assertEqual(self.calls, [])

    def test_bad_postcheck_keeps_verified_request_answer(self):
        self.journal.enqueue_request(Request("fixture", "request-1", "Check this fixture"))
        scan = self.fleet.scan()
        with patch.object(self.fleet, "scan", side_effect=[scan, ValueError("private fixture")]):
            self.step()
        self.assertEqual(self.rows("SELECT state, answer FROM model_jobs"), [("done", VERIFIED.answer)])
        receipt, = self.rows("SELECT verification FROM runs")[0]
        self.assertTrue(json.loads(receipt)["sessionVerified"])

if __name__ == "__main__":
    unittest.main()
