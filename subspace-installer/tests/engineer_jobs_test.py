#!/usr/bin/env python3
"""Exercise the durable worker's decisions, journal and coordination with health checks."""

from contextlib import contextmanager
from dataclasses import replace
import io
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
from engineer_launcher import ModelResult, attempt_path, check_model_settings, write_receipt  # noqa: E402
from engineer_model import (MODEL_WORKER, PROXY, PROXY_CHECK, Action, Fault, GATEWAY, Job, JobKind,  # noqa: E402
                            JobState, LockState, ModelStatus, Request, ScanResult)
from engineer_settlement import PRELAUNCH_DELAY, Defer, Launch, Retired, admission  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
from irc_client import IrcSettings  # noqa: E402


VERIFIED = ModelResult(ModelStatus.VERIFIED, "Gateway diagnosis is complete.")
CONFIG = {"fleet": "example-fleet", "stateDir": "/var/lib/example", "fleetConfig": "/etc/example/fleet.json",
          "checkIntervalSeconds": 300, "units": [GATEWAY],
          "components": {"subspace": {"checkout": "/opt/example", "ref": None}},
          "irc": {"host": "irc.example.com", "port": 6697, "tls": True, "account": "example-engineer",
                  "channel": "#example-fleet", "password": "synthetic-password"}}
MODEL_SETTINGS = {"opencodeConfig": "/etc/example/engineer-opencode.json", "proxyKey": "fixture-proxy-key",
                  "sessionModel": {"providerID": "example-proxy", "id": "example-model", "variant": "medium"}}


class Fleet(engineer.Fleet):
    def __init__(self, path):
        self.path = path
        self.boot_clock = lambda: engineer.BootTime("fixture", 1000)
        irc = IrcSettings("irc.example.com", 6697, True, "example-engineer", "fixture-password", "#example-engineering")
        self.config = engineer.EngineerConfig(path, str(path / "fleet.json"), 15, irc,
                                              (GATEWAY,), (),
                                              {"subspace": "a" * 40, "fixture-component": None})
        self.action = Action.ESCALATE
        self.repairs = []
        self.active = False
        self.proxy_up = True
        self.lock = LockState.FREE

    def scan(self):
        healthy = (self.path / "healthy").exists()
        fault = Fault(GATEWAY, "stopped", "gateway did not settle", self.action)
        return ScanResult({GATEWAY: healthy}, {"gateway endpoint": healthy, PROXY_CHECK: self.proxy_up, "IRC": True},
                          True, {GATEWAY: fault} if not healthy else {}, sampled_at=self.boot_clock())

    @contextmanager
    def lease(self):
        yield self

    def installer_lock(self):
        return self.lock

    def reapply_busy(self):
        return False

    def run(self, *args, **kwargs):
        assert "show" in args and args[-1].startswith("subspace-fleet-engineer-attempt-")
        shown = "ActiveState=active\nLoadState=loaded" if self.active else "ActiveState=inactive\nLoadState=not-found"
        return subprocess.CompletedProcess(args, 0, shown)

    def repair(self, fault):
        self.repairs.append((fault.key, fault.action))
        (self.path / "healthy").touch()
        return engineer.Repair(engineer.RepairStatus.APPLIED)

    def verify(self, units, *, sample):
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
        self.engineer.sweep_due = False
        self.journal = self.engineer.journal

    def rows(self, sql):
        return self.db.execute(sql).fetchall()

    def queue_integration(self, key="fixture:integrate"):
        with self.db:
            self.db.execute("INSERT INTO model_jobs (kind, key) VALUES (?, ?)", (JobKind.INTEGRATE.value, key))
        return self.journal.due_job(integration=True)

    def test_integration_has_its_own_claim_and_does_not_block_repairs(self):
        integration = self.journal.claim(self.queue_integration())
        self.assertIsNotNone(integration)
        self.assertEqual(self.journal.running_jobs(), [])
        self.assertEqual(self.journal.running_jobs(integration=True), [integration])
        self.assertIsNone(self.journal.claim(self.queue_integration("other")))
        self.assertFalse(jobs.conflicts(self.journal, self.fleet))
        self.fleet.action = Action.RESTART
        self.engineer.check()
        self.assertEqual(len(self.fleet.repairs), 1)

    def test_installer_and_repair_claim_do_not_block_integration(self):
        self.enqueue()
        repair = self.journal.claim(self.journal.due_job())
        self.assertIsNotNone(repair)
        self.fleet.lock = LockState.HELD
        calls = []

        def systemd(*args, **kwargs):
            self.assertIn("-integration-", args[-1])
            return subprocess.CompletedProcess(args, 0, "ActiveState=inactive\n")

        def launch(state, job_id, argv, root, *, run):
            calls.append(job_id)
            private = attempt_path(state, job_id)
            private.mkdir(parents=True)
            write_receipt(private, ModelResult(ModelStatus.CHECK_REQUIRED))

        queued = self.queue_integration()
        worker = jobs.IntegrationWorker(self.journal, self.path, self.fleet.root, lambda _: ("/bin/true",),
                                        run=systemd, invoke=launch)
        worker.step()
        worker.step()
        self.assertEqual(calls, [queued.id])
        self.assertEqual(self.journal.running_jobs(), [repair])
        self.assertFalse(self.journal.running_jobs(integration=True))
        self.assertEqual(self.rows("SELECT state, cause FROM model_jobs WHERE kind='integrate'"),
                         [("done", "check_required")])
        self.assertEqual(self.rows("SELECT COUNT(*) FROM runs WHERE action='model'"), [(0,)])

    def test_integration_claim_ignores_a_started_repair_run(self):
        fault = Fault(GATEWAY, "stopped", "fixture failure", Action.RESTART)
        self.journal.begin(fault, [GATEWAY])
        self.assertTrue(self.journal.repair_in_progress())
        self.assertIsNotNone(self.journal.claim(self.queue_integration()))

    def enqueue(self):
        self.engineer.check()

    def write_settings(self):
        path = self.path / "engineer.json"
        path.write_text(json.dumps({**CONFIG, "stateDir": str(self.path)}))
        return path

    def worker(self, invoke):
        return jobs.ModelWorker(self.journal, self.fleet, self.fleet.config, self.path / "engineer.json", invoke)

    def step(self, result=VERIFIED):
        def launch(settings, state, context, job, root):
            self.assertEqual((settings, state), (self.path / "engineer.json", self.path))
            self.assertEqual(context["installedPins"], {"subspace": "a" * 40, "fixture-component": None})
            self.assertEqual(context["recentJournalMessageIds"], ["b" * 32] if context["target"] else [])
            self.calls.append((job, context.get("operatorRequest")))
            attempt_path(self.path, job).mkdir(parents=True)
            write_receipt(attempt_path(self.path, job), result)
            return ModelResult(ModelStatus.STOPPED)  # ignored: the next pass settles from the receipt

        self.settle(self.worker(launch))

    def settle(self, worker):
        """Launch, then settle on the next pass as the worker's loop would."""
        worker.step()
        if self.journal.running_jobs():
            worker.step()

    def test_only_escalations_queue_and_the_job_is_atomic_with_its_run(self):
        self.fleet.action = Action.OBSERVE
        self.enqueue()
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(0,)])
        self.now += 60
        self.fleet.action = Action.ESCALATE
        self.db.execute("CREATE TRIGGER reject_job BEFORE INSERT ON model_jobs BEGIN SELECT raise(ABORT, 'fixture'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.engineer.record_observed(self.fleet.scan().faults[GATEWAY], self.fleet.scan())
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
            write_receipt(private, VERIFIED)
            self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("running", 1)])
            (self.path / "healthy").touch()
            return VERIFIED

        self.settle(self.worker(launch))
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
        self.assertEqual(self.journal.request_result("fixture", first).answer, VERIFIED.answer)
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("answered",)])
        self.assertNotIn(VERIFIED.answer, str(self.journal.summary()))

    def test_a_claimed_attempt_blocks_any_repair_until_its_unit_stops_past_the_ceiling(self):
        self.enqueue()
        claimed = self.journal.claim(self.journal.due_job())  # the gateway's attempt, not yet known to systemd
        self.fleet.action = Action.RESTART
        restart = Fault(PROXY, "failed", "fixture proxy stopped", Action.RESTART)
        # The gateway's escalation backs off for 60 s, so a pass sees its fault as skipped only after that.
        for at, active in ((claimed.started + 16, False), (claimed.started + 60, False),
                           (claimed.started + jobs.ATTEMPT_CEILING + 1, True)):
            with self.subTest(at=at, active=active):
                self.now, self.fleet.active = at, active
                runs = self.rows("SELECT count(*) FROM runs")
                self.engineer.attempt(restart, self.fleet.scan())
                self.assertIn(PROXY, self.engineer.skipped)
                if at == claimed.started + 16:
                    continue
                self.engineer.check()
                self.assertEqual(self.fleet.repairs, [])
                self.assertEqual(self.journal.status("lastPass")["skippedRepairs"], [GATEWAY])
                self.assertEqual(self.rows("SELECT count(*) FROM runs"), runs, "a skipped repair leaves no run")
        self.now, self.fleet.active = claimed.started + jobs.ATTEMPT_CEILING, False
        self.engineer.check()
        self.assertEqual(self.fleet.repairs, [(GATEWAY, Action.RESTART)])
        self.assertNotIn("skippedRepairs", self.journal.status("lastPass"))

    def test_stalled_worker_excludes_repairs_even_after_the_claim_ceiling(self):
        self.enqueue()

        def paused(*args):
            self.now += jobs.ATTEMPT_CEILING + 10
            self.assertTrue(jobs.conflicts(self.journal, self.fleet))

        self.worker(paused).step()
        self.assertFalse(jobs.conflicts(self.journal, self.fleet))

    def test_install_starting_during_context_collection_defers_without_charge(self):
        self.enqueue()
        worker = self.worker(self.fail)
        with patch.object(worker, "fleet_free", side_effect=[True, False]):
            worker.step()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("queued", 0)])

    def test_admission_launches_only_with_a_scan_a_live_target_and_a_healthy_proxy(self):
        up = self.fleet.scan()
        proxy = {PROXY: Fault(PROXY, "failed", "fixture", Action.RESTART)}
        cleared = ScanResult({GATEWAY: True}, {"gateway endpoint": True, PROXY_CHECK: True}, True, {}, sampled_at=None, required={GATEWAY: ("gateway endpoint",)})
        clear = ScanResult({GATEWAY: True}, {"gateway endpoint": False, PROXY_CHECK: True}, True, {}, sampled_at=None, required={GATEWAY: ("gateway endpoint",)})
        fault = Job(1, JobKind.FAULT, GATEWAY, None, JobState.QUEUED, 0, None, 0, version=0)
        request = Job(2, JobKind.REQUEST, None, "Why?", JobState.QUEUED, 0, None, 0, version=0)
        for job, scan, stale, expected in (
                (fault, up, False, Launch()), (request, up, False, Launch()),
                (fault, None, False, Defer(300, "fleet scan failed", scan_failed=True)),
                (fault, cleared, False, Retired("cleared before launch")),
                (fault, clear, False, Defer(PRELAUNCH_DELAY, "target clear; waiting for it to stay so")),
                (request, replace(up, endpoints={**up.endpoints, PROXY_CHECK: False}), False,
                 Defer(PRELAUNCH_DELAY, "model proxy down or unknown")),
                (fault, replace(up, endpoints={**up.endpoints, PROXY_CHECK: None}), False,
                 Defer(PRELAUNCH_DELAY, "model proxy down or unknown")),
                (fault, replace(up, system_faults={**up.faults, **proxy}), False,
                 Defer(PRELAUNCH_DELAY, "model proxy down or unknown")),
                (request, up, True, Defer(PRELAUNCH_DELAY, "an earlier attempt's state could not be removed"))):
            with self.subTest(job=job.kind, expected=expected):
                self.assertEqual(admission(job, scan, stale), expected)

    def test_a_deferred_job_spends_no_attempt_and_status_says_why(self):
        self.enqueue()
        self.fleet.proxy_up = None
        self.now += PRELAUNCH_DELAY
        self.step()
        self.assertEqual((self.calls, self.rows("SELECT state, attempts FROM model_jobs")), ([], [("queued", 0)]))
        job_id = str(self.rows("SELECT id FROM model_jobs")[0][0])
        self.assertEqual(self.journal.status(jobs.STATUS),
                         {job_id: {"at": self.now, "deferred": "model proxy down or unknown"}})
        notes = self.journal.status(jobs.STATUS)
        self.journal.set_status(jobs.STATUS, {**notes, "999": {"at": 0, "deferred": "a closed job's reason"}})
        with patch("sys.stdout", new=io.StringIO()) as output:
            engineer.main(["status", "--config", str(self.write_settings())])
        self.assertEqual(json.loads(output.getvalue())[jobs.STATUS], notes, "only open jobs' reasons")
        self.fleet.proxy_up = True
        self.now += PRELAUNCH_DELAY
        self.step()
        self.assertEqual(len(self.calls), 1)
        self.assertIsNone(self.journal.status(jobs.STATUS))

    def test_the_worker_survives_operational_errors_and_stops_on_others(self):
        worker = self.worker(lambda *_: VERIFIED)
        sleeps = []
        for error, survives in ((OSError("fixture"), True), (sqlite3.OperationalError("locked"), True),
                                (ValueError("fixture"), False), (AssertionError("bug"), False)):
            with self.subTest(error=type(error).__name__), patch.object(worker, "step", side_effect=error), \
                    patch("sys.stderr", new=io.StringIO()) as log:
                def stop(seconds):
                    sleeps.append(seconds)
                    raise KeyboardInterrupt
                with self.assertRaises(KeyboardInterrupt if survives else type(error)):
                    worker.loop(sleep=stop)
                if survives:
                    self.assertIn(type(error).__name__, log.getvalue())

    def test_an_install_during_an_attempt_delays_its_settlement_until_it_ends(self):
        self.enqueue()
        self.now += 60

        def launch(settings, state, context, job, root):
            attempt_path(self.path, job).mkdir(parents=True)
            write_receipt(attempt_path(self.path, job), VERIFIED)
            (self.path / "healthy").touch()
            self.fleet.lock = LockState.HELD
            return VERIFIED

        worker = self.worker(launch)
        worker.step()
        worker.step()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("running", 1)])
        self.assertEqual(self.rows("SELECT count(*) FROM runs WHERE action='model'"), [(0,)])
        self.fleet.lock = LockState.FREE
        worker.step()
        self.assertEqual(self.rows("SELECT state FROM model_jobs"), [("done",)])
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='model'"), [("restored",)])

    def test_a_started_repair_holds_the_worker_without_a_scan(self):
        self.enqueue()
        self.journal.begin(Fault(GATEWAY, "stopped", "fixture failed", Action.RESTART), [GATEWAY])
        self.now += 60
        with patch.object(self.fleet, "scan", side_effect=AssertionError("scanned")):
            self.step()
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("queued", 0)])

    def test_a_failed_rescan_after_an_attempt_is_reported_as_unknown(self):
        self.enqueue()
        self.now += 60
        scans = iter([self.fleet.scan()])

        def scan():
            try:
                return next(scans)
            except StopIteration:
                raise ValueError("fixture scan failure") from None

        with patch.object(self.fleet, "scan", side_effect=scan):
            self.step(ModelResult(ModelStatus.STOPPED))
        verification, = self.rows("SELECT verification FROM runs WHERE action='model'")[0]
        self.assertIsNone(json.loads(verification)["checks"])
        message, = self.rows("SELECT message FROM reports ORDER BY run DESC LIMIT 1")[0]
        self.assertIn("(not re-scanned)", message)
        self.assertIn("impact: not checked", message)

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

    def test_an_active_health_repair_prevents_a_model_claim(self):
        self.enqueue()
        self.journal.begin(Fault(GATEWAY, "stopped", "fixture failed", Action.RESTART), [GATEWAY])
        self.step()
        self.assertFalse(self.calls)
        self.assertEqual(self.rows("SELECT state, attempts FROM model_jobs"), [("queued", 0)])

    def test_activating_gateway_defers_and_keeps_its_open_escalation(self):
        self.enqueue()
        self.now += 60
        props = {"LoadState": "loaded", "ActiveState": "activating", "UnitFileState": "enabled"}
        self.assertIsNone(engineer.classify(GATEWAY, props, self.now, False).fault)
        activating = ScanResult({GATEWAY: True}, {"gateway endpoint": False}, True, {}, sampled_at=None, required={GATEWAY: ("gateway endpoint",)})
        with patch.object(self.fleet, "scan", return_value=activating):
            self.step()
            self.engineer.check()
        self.assertEqual(self.rows("SELECT state, attempts, due FROM model_jobs"), [("queued", 0, 1120)])
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",)])
        self.assertEqual(self.calls, [])
        self.now += 60
        self.enqueue()
        self.assertEqual(self.rows("SELECT action FROM runs"), [("escalate",)])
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
        with patch.object(self.fleet, "scan", return_value=ScanResult({}, {}, False, {}, sampled_at=None)):
            self.step()
        self.assertEqual(self.rows("SELECT state FROM model_jobs"), [("queued",)])
        self.now += 60
        with patch.object(self.fleet, "scan", return_value=ScanResult({}, {}, True, {}, sampled_at=None, listed=frozenset())):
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


class WorkerSettingsTest(unittest.TestCase):
    """The worker's own unit and settings, which the health service neither repairs nor reads."""

    def test_worker_is_observed_even_when_disabled_or_missing(self):
        for props in ({}, {"ActiveState": "inactive", "UnitFileState": "disabled"},
                      {"ActiveState": "failed", "NeedDaemonReload": "yes"}):
            self.assertIs(engineer.classify(MODEL_WORKER, props, 1000, False).fault.action, Action.WATCH)
        self.assertIsNone(engineer.classify(MODEL_WORKER, {"ActiveState": "active"}, 1000, False).fault)

    def test_only_the_model_worker_requires_the_model_group(self):
        fields = {"opencodeConfig": "opencodeConfig must be an absolute path", "proxyKey": "proxyKey must be set",
                  "sessionModel": "sessionModel must be an object"}
        with TemporaryDirectory() as folder, patch.object(engineer.os, "umask"), patch.object(engineer, "ENGINEER_CONFIG", Path(folder) / "engineer.json"):
            path = Path(folder) / "engineer.json"
            valid = {**CONFIG, **MODEL_SETTINGS, "stateDir": str(Path(folder) / "engineer")}
            for key, message in fields.items():
                with self.subTest(key=key):
                    invalid = {**valid, key: None}
                    path.write_text(json.dumps(invalid))
                    with patch.object(engineer, "run_passes") as run:
                        engineer.main(["check", "--config", str(path)])
                    run.assert_called_once()
                    with self.assertRaisesRegex(Invalid, message):
                        engineer.main(["model-worker", "--config", str(path)])
        # A variant is optional; a present one is checked like the provider and model.
        with TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            session = {key: value for key, value in MODEL_SETTINGS["sessionModel"].items() if key != "variant"}
            path.write_text(json.dumps({**MODEL_SETTINGS, "sessionModel": session}))
            check_model_settings(path)
            path.write_text(json.dumps({**MODEL_SETTINGS, "sessionModel": {**session, "variant": "bad variant"}}))
            with self.assertRaisesRegex(Invalid, "optional variant"):
                check_model_settings(path)


if __name__ == "__main__":
    unittest.main()
