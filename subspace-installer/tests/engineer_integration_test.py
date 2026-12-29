"""Check isolated attempts and journal recovery with a fake systemd boundary."""

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_integration import (BOOT_ID, Attempt, AttemptRecord, IntegrationResult, IntegrationWorker, Launch, MOUNT_GUARD,
                                  RETRY_LATER, WORKSPACE_BYTES, WORKSPACE_INODES)  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_model import Action, COMMAND_TIMEOUT, Fault, GATEWAY, Request  # noqa: E402
from engineer_plans import PlanStore, StepState, digest  # noqa: E402
from engineer_workspace_guard import MOUNT_REFUSED, bounded_tmpfs  # noqa: E402

STEP = "integrate:example/project"


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.journal = Journal(db)
        self.plans = PlanStore(db)
        self.plan = self.plans.create("example", {"upstream": "a" * 40}, {})
        self.plans.evaluate(self.plan.id, {STEP: digest({"base": 1})})
        self.attempt = Attempt(self.plan.id, STEP)
        self.calls = []
        self.handoffs = []
        self.cleanup_fails = self.lose_reply = False
        self.storage_exists = self.mounted = False
        self.exit_code = 0
        self.launch_code = 0
        self.launch_queued = False
        self.timeout_completed = False
        self.stop_fails_unit = False
        self.queued = False
        self.active = "inactive"
        self.substate = "exited"
        self.result = "success"
        self.shown = 0

    def systemd(self, *args, **kwargs):
        self.assertEqual(args[-1], self.attempt.unit)
        self.shown += 1
        if self.active == "inactive" and not self.queued:
            return subprocess.CompletedProcess(args, 4, f"Id={self.attempt.unit}\nLoadState=not-found\n"
                                                        "ActiveState=inactive\nJob=0\n")
        return subprocess.CompletedProcess(args, 0, f"Id={self.attempt.unit}\nLoadState=loaded\n"
                                           f"ActiveState={self.active}\nJob={'42' if self.queued else ''}\n"
                                           f"SubState={self.substate}\nResult={self.result}\n"
                                           f"ExecMainCode=1\nExecMainStatus={self.exit_code}\n")

    def root(self, *args, **kwargs):
        if args[0] == "/usr/bin/test":
            return subprocess.CompletedProcess(args, int(not self.storage_exists))
        if args[0] == "/usr/bin/mountpoint":
            return subprocess.CompletedProcess(args, 0 if self.mounted else 32)
        if args[0] == "/usr/bin/install":
            self.storage_exists = True
            return subprocess.CompletedProcess(args, 0)
        if args[0] == "/usr/bin/mount":
            self.assertIn("size=268435456,nr_inodes=32768,mode=0700,nosuid,nodev,noexec", args)
            self.assertEqual(args[-1], str(self.attempt.storage))
            self.assertFalse(self.mounted)
            self.mounted = True
            return subprocess.CompletedProcess(args, 0)
        if args[0] == "/usr/bin/ln":
            self.assertTrue(self.mounted)
            return subprocess.CompletedProcess(args, 0)
        if args[0] == "/usr/bin/umount":
            self.assertTrue(self.mounted)
            self.assertFalse(self.queued)
            self.mounted = False
            return subprocess.CompletedProcess(args, 0)
        self.calls.append(args)
        if args[0] == "/usr/bin/systemctl":
            expected = ("reset-failed", "--", self.attempt.unit) if self.active == "failed" else (
                "stop", "--job-mode=replace", "--", self.attempt.unit)
            self.assertEqual(args[1:], expected)
            self.queued = False
            self.active = "failed" if args[1] == "stop" and self.stop_fails_unit else "inactive"
            return subprocess.CompletedProcess(args, 0)
        if args[0] == "/usr/bin/rm":
            self.assertFalse(self.mounted)
            private = () if self.attempt.area else (str(Path("/var/lib/private") / self.attempt.name),)
            self.assertEqual(args[1:], ("-rf", "--one-file-system", "--", str(self.attempt.workspace), *private))
            self.storage_exists = self.cleanup_fails
            return subprocess.CompletedProcess(args, int(self.cleanup_fails))
        self.assertEqual(args[0], "/usr/bin/systemd-run")
        self.assertEqual(kwargs["timeout"], 1275)
        if self.lose_reply:
            raise OSError("delivery unknown")
        if not self.launch_code or self.timeout_completed:
            self.active = "failed" if self.exit_code else "active"
        self.queued = self.launch_queued
        return subprocess.CompletedProcess(args, self.launch_code)

    def handoff(self, attempt):
        self.handoffs.append(attempt)
        return {"patchDigest": "b" * 64}

    def step(self, launch=None):
        options = {} if launch is None else {"launch": launch}
        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd, **options)
        return worker.step(self.plan.id, STEP, lambda _: ("/bin/true", "two words; stays one arg", "$HOME", "$(true)"),
                           self.handoff)

    def test_bad_prelaunch_records_do_not_claim_start_or_clean_the_unit(self):
        exact = f"Id={self.attempt.unit}\nLoadState=loaded\nActiveState=inactive\nJob=0\n"
        for answer in (exact.replace(self.attempt.unit, "other.service"), exact.replace("LoadState=loaded\n", ""),
                       exact.replace("Job=0", "Job=42"), exact + "\n" + exact):
            with self.subTest(answer=answer), self.assertRaisesRegex(OSError, "ready for a new attempt"):
                worker = IntegrationWorker(self.plans, self.state, self.fail,
                                           run=lambda *_args, **_kw: subprocess.CompletedProcess([], 0, answer),
                                           launch=self.fail)
                worker.step(self.plan.id, STEP, self.fail, self.fail)
            self.assertEqual(self.plans.step(self.plan.id, STEP).attempts, 0)
            self.assertFalse(self.attempt.record_path(self.state).exists())
        self.assertIs(self.step(), IntegrationResult.COMPLETED)

    def test_integration_uses_the_plan_claim_and_does_not_hold_repair_admission(self):
        fault = Fault(GATEWAY, "stopped", "fixture failure", Action.RESTART)
        self.journal.begin(fault, [GATEWAY])
        result = self.step()
        self.assertIs(result, IntegrationResult.COMPLETED)
        self.assertEqual(self.handoffs, [self.attempt])
        step, = self.plans.steps(self.plan.id)
        self.assertIs(step.state, StepState.DONE)
        self.assertEqual(step.result, {"status": "completed", "handoff": {"patchDigest": "b" * 64}})
        self.assertEqual(self.journal.job_counts(), {})
        flags = self.calls[0]
        for setting in ("DynamicUser=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateNetwork=yes",
                        "RestrictAddressFamilies=~AF_UNIX", "MemoryMax=1G", "MemorySwapMax=0", "TasksMax=64",
                        f"ReadWritePaths={self.attempt.workspace}", "RuntimeMaxSec=1200", "StandardError=null"):
            self.assertIn(f"--property={setting}", flags)
        self.assertFalse(any("LoadCredential" in flag or "User=ss-fleet-engineer" in flag for flag in flags))
        self.assertIn(f"--property=InaccessiblePaths=-/etc/subspace-fleet -/etc/opencode -/run /tmp /var/tmp {self.state}",
                      flags)
        self.assertIn("--property=TemporaryFileSystem=/dev/shm:ro", flags)
        self.assertEqual(flags[flags.index("--") + 1:][:2], ("/usr/bin/env", "-i"))
        self.assertFalse(any(flag.startswith("--property=JobTimeout") for flag in flags))
        self.assertEqual(flags[flags.index("/usr/bin/python3") + 1:][:3], ("-I", "-B", str(MOUNT_GUARD)))
        self.assertIn(f"TMPDIR={self.attempt.workspace}", flags)
        self.assertEqual(flags[-4:], ("/bin/true", "two words; stays one arg", "$$HOME", "$$(true)"))
        self.assertEqual(self.calls[-1][0], "/usr/bin/rm")
        self.assertFalse(self.storage_exists)
        self.assertEqual(list((self.state / "integration-attempts").iterdir()), [])
        self.assertNotIn("--collect", flags)
        self.assertNotIn("--wait", flags)
        self.assertIn("--property=RemainAfterExit=yes", flags)

    def test_repair_job_can_be_claimed_while_an_integration_step_is_running(self):
        def launch(*args, **kwargs):
            self.assertIs(self.plans.steps(self.plan.id)[0].state, StepState.RUNNING)
            self.journal.enqueue_request(Request("example", "request-id", "Check the fixture"))
            self.assertIsNotNone(self.journal.claim(self.journal.due_job()))
            self.active = "active"
            return Launch.STARTED

        self.assertIs(self.step(launch), IntegrationResult.COMPLETED)
        self.assertEqual(len(self.journal.running_jobs()), 1)

    def test_restart_retries_cleanup_without_relaunch_or_reimport(self):
        self.cleanup_fails = True
        with self.assertRaisesRegex(OSError, "remove the integration workspace"):
            self.step()
        self.assertIs(self.plans.steps(self.plan.id)[0].state, StepState.RUNNING)
        self.cleanup_fails = False
        self.assertIs(self.step(), IntegrationResult.COMPLETED)
        self.assertEqual(self.handoffs, [self.attempt])
        self.assertEqual([args[0] for args in self.calls],
                         ["/usr/bin/systemd-run", "/usr/bin/systemctl", "/usr/bin/rm", "/usr/bin/rm"])

    def test_worker_recovers_success_that_systemd_retained_after_launch_reply_was_lost(self):
        self.lose_reply = True
        with self.assertRaisesRegex(OSError, "delivery unknown"):
            self.step()
        self.assertIsNone(AttemptRecord.load(self.attempt.record_path(self.state)).status)
        self.active = "active"  # The recipe ended normally after the worker went away.
        self.assertIs(self.step(), IntegrationResult.COMPLETED)
        self.assertEqual(self.handoffs, [self.attempt])
        self.assertEqual([args[0] for args in self.calls],
                         ["/usr/bin/systemd-run", "/usr/bin/systemctl", "/usr/bin/rm"])

    def test_worker_charges_retained_failure_once_without_importing(self):
        self.lose_reply = True
        with self.assertRaisesRegex(OSError, "delivery unknown"):
            self.step()
        self.active, self.exit_code = "failed", 1
        self.assertIs(self.step(), IntegrationResult.FAILED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.attempts, step.failures, self.handoffs), (1, 1, []))

    def test_restart_reclaims_uncertain_launch_and_requeues_it_without_a_failure(self):
        self.lose_reply = True
        with self.assertRaisesRegex(OSError, "delivery unknown"):
            self.step()
        self.assertIsNone(self.step())  # No launch result: retried later, never charged as a failure.
        self.assertEqual(self.handoffs, [])
        self.assertEqual([args[0] for args in self.calls], ["/usr/bin/systemd-run", "/usr/bin/rm"])
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures, step.attempts), (StepState.PENDING, 0, 1))
        self.assertFalse(self.attempt.private(self.state).exists())

    def killed_mid_attempt(self, *, started, boot=None):
        """The planner dies while its attempt runs; its stop then leaves no unit (systemd's "gone") and empties its
        scratch. A started command marked itself, with the boot ID, beside its receipt."""
        def launch(attempt, state_dir, *args, **kwargs):
            self.active = "active"
            if started:
                attempt.started_path(state_dir).write_text(boot or BOOT_ID.read_text())
            raise KeyboardInterrupt  # The planner is killed before it reads the outcome.

        with self.assertRaises(KeyboardInterrupt):
            self.step(launch)
        self.active = "inactive"

    def test_a_started_attempt_stopped_with_its_planner_is_charged_once(self):
        # Without the STARTED mark, "gone" requeued it uncharged on every run: a restart loop with no limit.
        # (StepRepair never asks the worker again for a settled attempt: engineer_repair_test.)
        self.killed_mid_attempt(started=True)
        self.mounted = False  # The planner's scratch went with it: the mark is in the state directory.
        self.assertIs(self.step(), IntegrationResult.STOPPED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.attempts, step.failures), (StepState.FAILED, 1, 1))
        self.assertFalse(self.attempt.private(self.state).exists(), "the mark goes with its receipt")

    def test_a_claim_killed_before_its_receipt_is_launched_once_uncharged(self):
        step = self.plans.step(self.plan.id, STEP)
        self.assertIsNotNone(self.plans.start_step(self.plan.id, STEP, step.input_digest))  # Then the planner died.
        self.assertIs(self.step(), IntegrationResult.COMPLETED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures), (StepState.DONE, 0))
        self.assertEqual(len([args for args in self.calls if args[0] == "/usr/bin/systemd-run"]), 1)

    def test_an_attempt_that_never_started_or_started_before_a_reboot_is_requeued_uncharged(self):
        for started, boot in ((False, None), (True, "00000000-0000-4000-8000-000000000002")):
            with self.subTest(started=started, boot=boot):
                self.setUp()
                self.killed_mid_attempt(started=started, boot=boot)
                self.assertIsNone(self.step())
                step = self.plans.step(self.plan.id, STEP)
                self.assertEqual((step.state, step.failures), (StepState.PENDING, 0))
                self.assertFalse(self.attempt.private(self.state).exists(), "no mark for a later attempt to inherit")

    def test_pre_launch_errors_settle_once_as_failures_without_starting_a_unit(self):
        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd)

        def bad_recipe(_):
            raise RuntimeError("could not prepare fixture checkout")

        with patch("engineer_integration.allocate", side_effect=OSError("fixture allocation failed")):
            self.assertIs(worker.step(self.plan.id, STEP, self.fail, self.handoff), IntegrationResult.PREPARATION_FAILED)
        self.assertIs(worker.step(self.plan.id, STEP, bad_recipe, self.handoff), IntegrationResult.PREPARATION_FAILED)
        self.assertIs(worker.step(self.plan.id, STEP, lambda _: ("relative-executable",), self.handoff),
                      IntegrationResult.PREPARATION_FAILED)
        self.assertIs(worker.step(self.plan.id, STEP, lambda _: (None,), self.handoff),
                      IntegrationResult.PREPARATION_FAILED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures, step.attempts), (StepState.FAILED, 4, 4))
        self.assertEqual(step.result, {"status": "preparation_failed", "handoff": None,
                                       "error": {"phase": "recipe", "type": "ValueError"}})
        self.assertEqual([args[0] for args in self.calls], ["/usr/bin/rm"] * 4)
        self.assertFalse(self.attempt.record_path(self.state).exists())

    def test_legacy_unrecorded_result_requeues_without_charging(self):
        self.assert_pending_recovery("unrecorded")

    def test_null_result_requeues_without_charging(self):
        self.assert_pending_recovery(None)

    def assert_pending_recovery(self, status):
        step = self.plans.step(self.plan.id, STEP)
        claim = self.plans.start_step(self.plan.id, STEP, step.input_digest)
        path = self.attempt.record_path(self.state)
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"claim": claim.token, "digest": step.input_digest, "status": status}))
        self.assertIsNone(AttemptRecord.load(path).status)
        self.assertIsNone(self.step())
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures), (StepState.PENDING, 0))

    def test_receipt_write_failure_is_charged_without_touching_workspace_or_systemd(self):
        with patch.object(AttemptRecord, "save", side_effect=OSError("fixture receipt unwritable")):
            self.assertIs(self.step(), IntegrationResult.PREPARATION_FAILED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures), (StepState.FAILED, 1))
        self.assertFalse(self.calls)
        self.assertFalse(self.storage_exists)
        self.assertFalse(self.attempt.private(self.state).exists())

    def test_preflight_refuses_invalid_state_before_allocation(self):
        with patch("engineer_integration.allocate") as allocation:
            for path in (self.state / "has spaces", Path("/var/lib"), self.attempt.workspace / "state",
                         self.attempt.storage / "state"):
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "separate from the disposable workspace"):
                    IntegrationWorker(self.plans, path, self.root, run=self.systemd)
        allocation.assert_not_called()
        self.assertFalse(self.calls)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.attempts, step.failures), (StepState.PENDING, 0, 0))

    def test_worker_validates_the_state_directory_once(self):
        with patch("engineer_integration.checked_state_dir", return_value=self.state) as checked:
            worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd)
            self.assertIs(worker.step(self.plan.id, STEP, lambda _: ("/bin/true",), self.handoff),
                          IntegrationResult.COMPLETED)
            checked.assert_called_once_with(self.state)

    def test_known_failure_survives_unwritable_receipt_and_failed_cleanup(self):
        original_save = AttemptRecord.save
        writes = []

        def write_once(record, path):
            if writes:
                raise OSError("fixture can no longer write receipts")
            writes.append(path)
            original_save(record, path)

        def failed_recipe(_):
            raise ValueError("fixture recipe refused")

        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd)
        self.cleanup_fails = True
        with patch.object(AttemptRecord, "save", write_once):
            with self.assertRaisesRegex(OSError, "remove the integration workspace"):
                worker.step(self.plan.id, STEP, failed_recipe, self.handoff)
            failed = self.plans.step(self.plan.id, STEP)
            self.assertEqual((failed.state, failed.failures, failed.attempts), (StepState.FAILED, 1, 1))
            [path] = writes
            self.assertIsNone(AttemptRecord.load(path).status)
            self.cleanup_fails = False
            self.assertIsNone(worker.step(self.plan.id, STEP, self.fail, self.handoff))
        self.assertEqual(self.plans.step(self.plan.id, STEP), failed)
        self.assertFalse(path.exists())
        self.assertEqual([args[0] for args in self.calls], ["/usr/bin/rm", "/usr/bin/rm"])

    def test_stale_claim_reclaims_without_handoff_or_settlement(self):
        def launch(*args, **kwargs):
            self.plans.evaluate(self.plan.id, {STEP: digest({"base": 2})})
            self.active = "active"
            return Launch.STARTED

        self.assertIsNone(self.step(launch))
        self.assertIs(self.plans.steps(self.plan.id)[0].state, StepState.PENDING)
        self.assertEqual(self.handoffs, [])
        self.assertEqual([args[0] for args in self.calls], ["/usr/bin/systemctl", "/usr/bin/rm"])

    def test_exit_75_requeues_only_a_model_repair_and_fails_an_ordinary_job(self):
        self.exit_code = RETRY_LATER  # An ordinary job's own status: no claim that its work never started.
        self.assertIs(self.step(), IntegrationResult.FAILED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.attempts, step.failures), (StepState.FAILED, 1, 1))
        self.setUp()
        with TemporaryDirectory() as area:
            self.attempt = Attempt(self.plan.id, STEP, Path(area))

            def launch(attempt, state_dir, *args, **kwargs):
                self.active, self.exit_code = "failed", RETRY_LATER  # The model repair's command could not start.
                return Launch.STARTED

            worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd, launch=launch,
                                       area=Path(area))
            self.assertIsNone(worker.step(self.plan.id, STEP, lambda _: ("/bin/true",), self.handoff))
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures, self.handoffs), (StepState.PENDING, 0, []))

    def test_nonzero_process_exit_reclaims_without_handoff(self):
        self.exit_code = 1
        self.assertIs(self.step(), IntegrationResult.FAILED)
        self.assertEqual(self.handoffs, [])
        self.assertEqual(self.calls[-1][0], "/usr/bin/rm")
        self.assertIs(self.plans.steps(self.plan.id)[0].state, StepState.FAILED)

    def test_retirement_reclaims_interrupted_workspace_without_importing(self):
        self.lose_reply = True
        with self.assertRaises(OSError):
            self.step()
        self.assertTrue(self.mounted)
        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd)
        worker.retire(self.plan.id, STEP)
        self.assertFalse(self.storage_exists)
        self.assertEqual(self.handoffs, [])
        self.assertIs(self.plans.steps(self.plan.id)[0].state, StepState.FAILED)

    def test_completed_receipt_after_reboot_does_not_import_from_a_missing_mount(self):
        path = self.attempt.record_path(self.state)
        path.parent.mkdir(parents=True)
        step = self.plans.step(self.plan.id, STEP)
        claim = self.plans.start_step(self.plan.id, STEP, step.input_digest)
        AttemptRecord(claim.token, step.input_digest, IntegrationResult.COMPLETED).save(path)
        self.assertIs(self.step(), IntegrationResult.STOPPED)
        self.assertEqual(self.handoffs, [])
        self.assertIs(self.plans.step(self.plan.id, STEP).state, StepState.FAILED)

    def test_in_unit_guard_refuses_to_launch_from_an_ordinary_directory(self):
        marker = self.state / "launched"
        refused = subprocess.run((sys.executable, "-I", "-B", str(MOUNT_GUARD), str(self.state), str(WORKSPACE_BYTES),
                                  str(WORKSPACE_INODES), "/usr/bin/touch", str(marker)), check=False)
        self.assertEqual(refused.returncode, MOUNT_REFUSED)
        self.assertFalse(marker.exists())

    def test_workspace_guard_checks_type_bytes_and_inodes(self):
        self.assertTrue(bounded_tmpfs("tmpfs", SimpleNamespace(f_blocks=4, f_frsize=512, f_files=8), 2048, 8))
        for kind, blocks, inodes in (("ext4", 4, 8), ("tmpfs", 5, 8), ("tmpfs", 4, 9), ("tmpfs", 0, 8)):
            with self.subTest(kind=kind, blocks=blocks, inodes=inodes):
                self.assertFalse(bounded_tmpfs(kind, SimpleNamespace(f_blocks=blocks, f_frsize=512, f_files=inodes),
                                               2048, 8))

    def test_workspace_refusal_is_distinct_from_recipe_failure(self):
        self.exit_code = MOUNT_REFUSED
        self.assertIs(self.step(), IntegrationResult.WORKSPACE_REFUSED)
        self.assertEqual(self.plans.step(self.plan.id, STEP).result["status"], "workspace_refused")
        self.assertEqual(self.handoffs, [])

    def test_launcher_timeout_still_cancels_when_recording_the_outcome_fails(self):
        self.launch_queued = True
        self.launch_code = COMMAND_TIMEOUT
        save = AttemptRecord.save

        def fail_outcome(record, path):
            if record.status is IntegrationResult.STOPPED:
                raise OSError("no space")
            save(record, path)

        with patch.object(AttemptRecord, "save", fail_outcome), self.assertRaisesRegex(OSError, "no space"):
            self.step()
        self.assertFalse(self.queued)

    def test_launcher_timeout_cancels_the_queued_unit_before_cleanup(self):
        self.launch_queued = True
        self.launch_code = COMMAND_TIMEOUT
        self.assertIs(self.step(), IntegrationResult.STOPPED)
        self.assertFalse(self.queued)
        self.assertFalse(self.mounted)
        self.assertEqual(self.plans.step(self.plan.id, STEP).result["status"], "stopped")

    def test_launcher_timeout_preserves_a_retained_success(self):
        self.launch_code = COMMAND_TIMEOUT
        self.timeout_completed = True
        self.assertIs(self.step(), IntegrationResult.COMPLETED)
        self.assertEqual(self.handoffs, [self.attempt])
        self.assertEqual(self.plans.step(self.plan.id, STEP).failures, 0)

    def test_launcher_timeout_cancels_even_when_the_first_result_query_times_out(self):
        self.launch_code = COMMAND_TIMEOUT
        self.launch_queued = True

        def systemd(*args, **kwargs):
            if any("ExecMainStatus" in arg for arg in args):
                return subprocess.CompletedProcess(args, COMMAND_TIMEOUT, "")
            return self.systemd(*args, **kwargs)

        def root(*args, **kwargs):
            if args[0] == "/usr/bin/systemctl":
                self.assertIs(AttemptRecord.load(self.attempt.record_path(self.state)).status, IntegrationResult.STOPPED)
            return self.root(*args, **kwargs)

        worker = IntegrationWorker(self.plans, self.state, root, run=systemd)
        self.assertIs(worker.step(self.plan.id, STEP, lambda _: ("/bin/true",), self.handoff), IntegrationResult.STOPPED)
        self.assertFalse(self.queued)
        self.assertFalse(self.mounted)

    def test_running_unit_is_polled_until_the_manager_reports_runtime_timeout(self):
        self.substate = "running"
        waited = []

        def sleep(seconds):
            waited.append(seconds)
            self.active, self.result = "failed", "timeout"

        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd, sleep=sleep)
        self.assertIs(worker.step(self.plan.id, STEP, lambda _: ("/bin/true",), self.handoff), IntegrationResult.FAILED)
        self.assertEqual(waited, [1])
        self.assertEqual(self.handoffs, [])
        self.assertEqual(self.active, "inactive")

    def test_launcher_timeout_is_recorded_before_an_unconfirmed_stop_and_charged_on_recovery(self):
        path = self.attempt.record_path(self.state)
        self.launch_queued = True
        self.launch_code = COMMAND_TIMEOUT

        def root(*args, **kwargs):
            if args[0] == "/usr/bin/systemctl":
                self.assertIs(AttemptRecord.load(path).status, IntegrationResult.STOPPED)
            return self.root(*args, **kwargs)

        def systemd(*args, **kwargs):
            shown = self.systemd(*args, **kwargs)
            if self.active == "inactive" and any(call[0] == "/usr/bin/systemctl" for call in self.calls):
                return subprocess.CompletedProcess(args, COMMAND_TIMEOUT, "")
            return shown

        worker = IntegrationWorker(self.plans, self.state, root, run=systemd)
        with self.assertRaisesRegex(OSError, "Could not confirm unit stopped"):
            worker.step(self.plan.id, STEP, lambda _: ("/bin/true",), self.handoff)
        self.assertTrue(self.mounted)
        self.assertFalse(self.queued)
        self.assertIs(AttemptRecord.load(path).status, IntegrationResult.STOPPED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures), (StepState.RUNNING, 0))

        # A fresh worker sees the unit inactive and charges the existing claim once, without launching or importing.
        self.assertIs(self.step(), IntegrationResult.STOPPED)
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures, step.attempts), (StepState.FAILED, 1, 1))
        self.assertEqual([args[0] for args in self.calls], ["/usr/bin/systemd-run", "/usr/bin/systemctl", "/usr/bin/rm"])
        self.assertEqual(self.handoffs, [])
        self.assertFalse(path.exists())

    def test_a_launch_failure_is_not_a_workspace_refusal(self):
        self.active, self.exit_code = "failed", MOUNT_REFUSED  # A stale unit without this attempt's receipt.
        self.launch_code = 1  # systemd-run refused the launch; no unit outcome may be adopted.
        self.assertIs(self.step(), IntegrationResult.STOPPED)
        self.assertEqual(self.plans.step(self.plan.id, STEP).result["status"], "stopped")
        self.assertEqual(self.handoffs, [])
        self.assertEqual(self.calls[0][1], "reset-failed")

    def test_recovery_timeout_cancels_the_queued_unit_before_cleanup(self):
        self.lose_reply = True
        with self.assertRaises(OSError):
            self.step()
        self.queued = True
        self.stop_fails_unit = True
        with patch("engineer_integration.WAIT_SECONDS", 0):
            self.assertIsNone(self.step())
        step = self.plans.step(self.plan.id, STEP)
        self.assertEqual((step.state, step.failures, step.attempts), (StepState.PENDING, 0, 1))
        self.assertEqual([args[1] for args in self.calls if args[0] == "/usr/bin/systemctl"], ["stop", "reset-failed"])
        self.assertEqual(self.active, "inactive")
        self.lose_reply = False
        self.assertIs(self.step(), IntegrationResult.COMPLETED)
        self.assertEqual(self.plans.step(self.plan.id, STEP).failures, 0)

    def test_retire_keeps_the_handoff_if_import_succeeded_before_cleanup_failed(self):
        self.cleanup_fails = True
        with self.assertRaises(OSError):
            self.step()
        self.cleanup_fails = False
        worker = IntegrationWorker(self.plans, self.state, self.root, run=self.systemd)
        worker.retire(self.plan.id, STEP)
        self.assertEqual(self.handoffs, [self.attempt])
        step = self.plans.step(self.plan.id, STEP)
        self.assertIs(step.state, StepState.DONE)
        self.assertEqual(step.result, {"status": "completed", "handoff": {"patchDigest": "b" * 64}})


if __name__ == "__main__":
    unittest.main()
