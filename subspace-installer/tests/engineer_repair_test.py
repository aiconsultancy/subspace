"""Model repairs (lib/engineer_repair.py) on the update fixture with the ScriptedModel, through the real
IntegrationWorker. Only systemd is faked (FakeSystemd), and it runs each unit's command for real: the fork's conflict
and check repairs, the deployment repair, the planner's time bound and interrupted attempts."""

from contextlib import nullcontext
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_integrate_test as fork_tests  # noqa: E402
import engineer_update_deploy_test as deploy_tests  # noqa: E402
import engineer_launcher as launcher  # noqa: E402
import engineer_repair as repair  # noqa: E402
import engineer_update_runner as runner  # noqa: E402
import engineer_integration as integration  # noqa: E402
from engineer_integration import Attempt, IntegrationWorker  # noqa: E402
from engineer_model import ENGINEER_USER, LockState  # noqa: E402
from engineer_plans import PlanStore, StepState  # noqa: E402
from engineer_update_fixture import KIT_FIX, PORT, RESOLUTION, ScriptedModel  # noqa: E402

STEP = fork_tests.STEP
NOW = 1000.0
BOOT = "00000000-0000-4000-8000-000000000001"  # The fixture host's boot ID.
SYSTEMCTL = "/usr/bin/systemctl"


class FakeSystemd:
    """systemd for one host: a launched unit runs its command at once, as its User, in its WorkingDirectory, and keeps
    its result (RemainAfterExit) until it is stopped and collected. modes: "timeout" reaches the unit's RuntimeMaxSec
    instead of running the command; "running" leaves the unit running; "die" stops the planner once the unit is
    launched. planner_stopped() is what the planner's stop then does: its slice teardown stops and collects its
    units, and its scratch mount (StopWhenUnneeded) empties area."""

    def __init__(self, area=None):
        self.units, self.launched, self.modes, self.area, self.removed = {}, [], set(), area, []
        self.environments, self.pending = [], {}

    def planner_stopped(self):
        self.units.clear()
        if self.area is not None:
            for path in list(self.area.iterdir()):
                subprocess.run(("rm", "-rf", "--", str(path)), check=True)

    def run(self, *args, **kwargs):
        unit = args[-1]
        found = self.units.get(unit)
        if found is None:
            return subprocess.CompletedProcess(args, 4, f"Id={unit}\nLoadState=not-found\nActiveState=inactive\nJob=0\n")
        state, result, code, status = found
        return subprocess.CompletedProcess(args, 0, f"Id={unit}\nLoadState=loaded\nActiveState={state}\nJob=\n"
                                           f"SubState={'exited' if result else 'running'}\nResult={result}\n"
                                           f"ExecMainCode={code}\n"
                                           f"ExecMainStatus={status}\n")

    def root(self, *args, **kwargs):
        if args[0] == "/usr/bin/systemd-run":
            return self.systemd_run(args)
        if args[:2] == (SYSTEMCTL, "stop") and args[-1] in self.pending:
            if "die-on-stop" in self.modes:
                self.modes.discard("die-on-stop")
                raise KeyboardInterrupt  # The planner is killed before its stop.
            argv, cwd, env = self.pending.pop(args[-1])
            subprocess.run(argv, cwd=cwd, capture_output=True, timeout=60, env=env)  # It finishes as it stops.
        if args[:2] == (SYSTEMCTL, "stop") or args[:2] == (SYSTEMCTL, "reset-failed"):
            self.units.pop(args[-1], None)  # Stopped, then collected.
        if args[0] == "/usr/bin/rm":
            self.removed.append(args[1:])
            return subprocess.run(args, capture_output=True)
        return subprocess.CompletedProcess(args, 0)

    def systemd_run(self, args):
        unit = next(arg.removeprefix("--unit=") for arg in args if arg.startswith("--unit="))
        settings = [arg.removeprefix("--property=").split("=", 1) for arg in args if arg.startswith("--property=")]
        properties = dict(settings)
        environment = dict(value.split("=", 1) for key, value in settings if key == "Environment")
        argv = list(args[args.index("--") + 1:])
        self.launched.append((unit, properties, argv))
        self.environments.append(environment)
        if "seal-on-stop" in self.modes:  # Still running when the wait ends; it seals while being stopped.
            Path(environment[repair.STARTED_ENV]).write_text(BOOT)  # Its model had started.
            self.pending[unit] = argv, properties["WorkingDirectory"], {**os.environ, **environment}
            self.units[unit] = ("active", "", "", "")
        elif self.modes & {"timeout", "running"}:
            Path(environment[repair.STARTED_ENV]).write_text(BOOT)  # Its model had started, and is not done.
            # Killed by its RuntimeMaxSec, or still running when the planner dies.
            self.units[unit] = ("failed", "timeout", "2", "15") if "timeout" in self.modes else ("active", "", "", "")
        else:
            code = subprocess.run(argv, cwd=properties["WorkingDirectory"], capture_output=True, timeout=60,
                                  env={**os.environ, **environment}).returncode
            self.units[unit] = ("active", "success", "1", "0") if code == 0 else ("failed", "exit-code", "1", str(code))
        if "die" in self.modes:
            raise KeyboardInterrupt  # The planner is killed after its unit ended, before it read the result.
        return subprocess.CompletedProcess(args, 0)


class ScriptedRunner:
    """The tests' RepairRunner: the ScriptedModel, attached to the job, after marking the workspace as started
    (STARTED), then sealed with the installed command's own seal_handoff once the model succeeds. exit, if set, is
    the command's status instead; seal "no" ends it before the seal, "unreadable" first makes a checkout file
    unreadable, and "full" makes the seal's writes fail."""

    def __init__(self, model):
        self.model, self.exit, self.seal = model, None, "yes"

    def command(self, prompt, workspace):
        if self.exit is not None:
            return (sys.executable, "-c", f"raise SystemExit({self.exit})")
        start = ("import os, pathlib, subprocess, sys; started = pathlib.Path(os.environ[sys.argv[1]]); "
                 "started.write_text(sys.argv[2]); "
                 "code = subprocess.run([sys.argv[3], 'run', '--file', sys.argv[4]], stdout=subprocess.DEVNULL).returncode; "
                 "sys.path.insert(0, sys.argv[5]); import engineer_repair as r; workspace = pathlib.Path(sys.argv[4]).parent; "
                 "sys.argv[6] != 'unreadable' or (workspace / 'checkout' / 'unreadable.txt').touch(0); "
                 "sys.argv[6] != 'full' or setattr(r.os, 'fsync', lambda fd: r.os.strerror(28) + 0); "
                 "code or sys.argv[6] == 'no' or r.seal_handoff(workspace, started.parent, "
                 "r.AttemptRecord.load(started.parent / r.RECEIPT).claim); sys.exit(code)")
        return (sys.executable, "-c", start, repair.STARTED_ENV, BOOT, str(self.model.path),
                str(workspace / repair.CONTEXT), str(Path(repair.__file__).parent), self.seal)


class Repairs:
    """A ModelRepair over the real IntegrationWorker and FakeSystemd, with a clock and the planner's deadline."""

    def assert_attempt_rows_inert(self, db, plan_id):
        """The plan's repair attempt rows change nothing the plan reports or selects: not its status, its show
        state, its selection or whether a later plan may replace it, as the same plan without them."""
        from engineer_updates import HELD, show, status

        def seen():
            shown = show(db, plan_id)
            return (status(db), shown["state"], shown["selected"], PlanStore(db).selection(plan_id),
                    [step for step in shown["steps"] if ":repair-" not in step["name"]])

        attempts = [step for step in PlanStore(db).steps(plan_id) if ":repair-" in step.name]
        self.assertTrue(attempts)
        self.assertTrue(all(step.selected is None and step.due != HELD for step in attempts), attempts)
        before = seen()
        with db:
            for table in ("plan_step_claims", "plan_step_outcomes", "plan_steps"):
                db.execute(f"DELETE FROM {table} WHERE plan=? AND step LIKE '%:repair-%'", (plan_id,))
        self.assertEqual(seen(), before)

    def setup_repairs(self, plans, state, area, model):
        self.systemd, self.now, self.deadline, self.boot = FakeSystemd(area), NOW, None, BOOT
        self.area, self.state_dir = area, state
        self.sealed = state / "repair-patches"
        self.runner = ScriptedRunner(model)
        self.repair_plans = plans

    def make_worker(self, launch, wait, area, plans=None):
        return IntegrationWorker(plans or self.repair_plans, self.state_dir, self.systemd.root, run=self.systemd.run,
                                 sleep=lambda _: None, launch=launch, wait=wait, area=area, boot=lambda: self.boot)

    def model_repair(self):
        return repair.ModelRepair(self.make_worker, self.runner, self.sealed, self.area, deadline=self.deadline,
                                  clock=lambda: self.now)

    def launches(self):
        return len(self.systemd.launched)


class ForkRepairTests(fork_tests.IntegrationTests, Repairs):
    def setUp(self):
        super().setUp()
        self.setup_repairs(self.plans, self.state, self.scratch, self.model)

    def conflict(self):
        self.fixture.conflicting_release()
        return self.fixture.commit(self.fixture.subspace_oss, "example.md", "An upstream line. \n")

    def run_fork(self, release, files=None, *, script=True):
        """One planner run of a fork plan integrating release, the model scripted to write files; its record."""
        if script and files is not None:
            self.model.script((files, "Kept the fork's rule."))
        fork = self.fork(release() if callable(release) else release)
        self.current = plan = getattr(self, "current", None) or self.plan(fork)
        with self.integration(fork, self.model_repair()) as integration:
            return self.phase(integration, plan)

    def attempt(self):
        return self.plans.step(self.current.id, f"{STEP}:repair-1")

    def test_a_textual_conflict_is_repaired_to_a_tested_head(self):
        prepared = self.run_fork(self.conflict(), RESOLUTION)
        self.assertEqual(prepared.get("repairs"), 1, prepared)
        self.assertTrue(prepared["testedHead"])
        self.assertEqual(prepared["checks"], [{"run": 2, "failed": 0, "failures": []}])
        unit, properties, _ = self.systemd.launched[0]
        workspace = Attempt(self.current.id, f"{STEP}:repair-1", self.scratch).workspace
        self.assertEqual(properties["WorkingDirectory"], str(workspace / "home"))
        self.assertEqual(properties["User"], ENGINEER_USER)
        self.assertFalse(workspace.exists(), "reclaimed once its patch was sealed")
        self.assertEqual(self.launches(), 1)

    def test_the_workspace_is_removed_as_root_and_an_unreadable_checkout_is_a_charged_failure(self):
        self.run_fork(self.conflict(), RESOLUTION)
        workspace = Path(self.systemd.launched[0][1]["WorkingDirectory"]).parent
        self.assertEqual(self.systemd.removed, [("-rf", "--one-file-system", "--", str(workspace))])
        self.assertFalse(workspace.exists())
        self.doCleanups()
        self.setUp()
        self.current = None
        self.runner.seal = "unreadable"  # The command's seal cannot read the checkout it diffs.
        result = self.run_fork(self.conflict(), RESOLUTION)
        self.assertIn("its checkout could not be read", result["reason"])
        step = self.plans.step(self.current.id, STEP)
        self.assertEqual((step.state, step.failures), (StepState.FAILED, 1))

    def test_the_engineers_workspace_is_the_planners_scratch_never_dynamicusers_private_storage(self):
        self.run_fork(self.conflict(), RESOLUTION)
        workspace = Path(self.systemd.launched[0][1]["WorkingDirectory"]).parent
        self.assertTrue(workspace.is_relative_to(self.scratch))
        self.assertFalse(workspace.is_relative_to(Path("/var/lib/private")))
        with self.assertRaisesRegex(ValueError, "private storage"):
            self.model_repair().prepare(Attempt(1, f"{STEP}:repair-1"), SimpleNamespace(worktree=self.scratch))

    def test_a_clean_merge_that_breaks_the_local_rule_is_repaired(self):
        prepared = self.run_fork(self.fixture.breaking_release, PORT)
        self.assertEqual((prepared.get("repairs"), [batch["failed"] for batch in prepared["checks"]]), (1, [1, 0]))

    def test_an_unconfirmed_repair_blocks_the_step(self):
        result = self.run_fork(self.conflict(), {})  # The model answers and changes nothing.
        self.assertIn("conflict repair not confirmed", result["reason"])
        self.assertIs(self.plans.step(self.current.id, STEP).state, StepState.BLOCKED)

    def test_the_clean_path_never_asks_the_model(self):
        prepared = self.run_fork(self.fixture.newer_release, None)
        self.assertTrue(prepared["testedHead"])
        self.assertEqual((prepared["repairs"], self.launches(), self.model.calls()), (0, 0, []))

    def killed(self, candidate, *modes):
        """A planner run killed with its attempt launched; then its stop, which empties the scratch."""
        self.systemd.modes = {"die", *modes}
        with self.assertRaises(KeyboardInterrupt):
            self.run_fork(candidate, RESOLUTION)
        self.systemd.modes = set()
        self.systemd.planner_stopped()
        self.plans.recover_running(self.current.id)  # As the next planner run does under updates.lock.

    def assert_charged_once(self, candidate):
        for run in range(3):  # This run, then later ones past the integrate step's backoff.
            self.plans.clock = lambda: 10**9 * (run + 1)
            self.assertIn("conflict repair not confirmed", self.run_fork(candidate)["reason"])
        attempt = self.attempt()
        self.assertEqual((attempt.state, attempt.attempts, attempt.failures, self.launches()),
                         (StepState.FAILED, 1, 1, 1))

    def test_a_planner_killed_mid_attempt_charges_it_once_although_its_scratch_is_gone(self):
        candidate = self.conflict()
        self.killed(candidate, "running")
        self.assertEqual(list(self.scratch.iterdir()), [], "the scratch mount stopped with the planner")
        self.assert_charged_once(candidate)
        self.assert_attempt_rows_inert(self.plans.db, self.current.id)  # A failed attempt row.

    def test_a_done_attempt_row_changes_nothing_the_plan_reports_or_selects(self):
        self.run_fork(self.conflict(), RESOLUTION)
        self.assert_attempt_rows_inert(self.plans.db, self.current.id)

    def test_a_planner_killed_after_its_repair_sealed_its_result_uses_it_uncharged_whatever_the_boot(self):
        for boot in (BOOT, "00000000-0000-4000-8000-000000000002"):
            with self.subTest(boot=boot):
                self.doCleanups()
                self.setUp()
                self.current = None
                candidate = self.conflict()
                self.killed(candidate)  # The unit ended, its record written, before the planner read it.
                self.assertEqual(list(self.scratch.iterdir()), [], "the scratch mount stopped with the planner")
                self.boot = boot
                prepared = self.run_fork(candidate)
                self.assertEqual((prepared.get("repairs"), prepared["repairPaths"], self.launches()),
                                 (1, sorted(RESOLUTION), 1))
                self.assertTrue(prepared["testedHead"])
                self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.DONE, 0))

    def test_a_planner_killed_after_the_model_finished_but_before_the_seal_charges_it_once(self):
        candidate = self.conflict()
        self.runner.seal = "no"
        self.killed(candidate)
        self.runner.seal = "yes"
        self.assert_charged_once(candidate)

    def test_a_partial_or_another_claims_record_or_none_after_success_is_one_charge(self):
        for case in ("truncated", "another claim", "none, the unit's success retained across a reboot"):
            with self.subTest(case=case):
                self.doCleanups()
                self.setUp()
                self.current = None
                candidate = self.conflict()
                self.killed(candidate)
                record, = self.state.glob(f"integration-attempts/*/{integration.HANDOFF}")
                if case == "truncated":
                    record.write_text(record.read_text()[:-5])
                elif case == "another claim":
                    record.write_text(json.dumps({**json.loads(record.read_text()), "claim": "an-earlier-claim"}))
                else:
                    record.unlink()
                    self.boot = "00000000-0000-4000-8000-000000000002"
                    self.systemd.units[self.systemd.launched[0][0]] = ("active", "success", "1", "0")  # RemainAfterExit
                self.assert_charged_once(candidate)

    def sealing_on_stop(self, *, die=False, die_on_stop=False, boot=BOOT):
        """A run whose attempt outlives the wait for it and seals as the worker stops it."""
        candidate = self.conflict()
        self.systemd.modes = {"seal-on-stop", *(["die"] if die else []), *(["die-on-stop"] if die_on_stop else [])}
        with patch.object(repair.ModelRepair, "wait", lambda _self: 0.05):
            if die or die_on_stop:
                with self.assertRaises(KeyboardInterrupt):
                    self.run_fork(candidate, RESOLUTION)
                self.systemd.modes.discard("die")
                self.plans.recover_running(self.current.id)
                self.boot = boot
                return candidate, self.run_fork(candidate)
            return candidate, self.run_fork(candidate, RESOLUTION)

    def assert_sealed_result_used(self, prepared):
        self.assertEqual((prepared.get("repairs"), prepared.get("repairPaths"), self.launches()),
                         (1, sorted(RESOLUTION), 1), prepared)
        self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.DONE, 0))

    def test_a_fresh_launch_whose_wait_ends_uses_a_result_sealed_as_its_unit_stops(self):
        self.assert_sealed_result_used(self.sealing_on_stop()[1])  # Provisionally STOPPED, then sealed.

    def test_a_recovered_attempt_whose_wait_ends_uses_a_result_sealed_as_its_unit_stops(self):
        self.assert_sealed_result_used(self.sealing_on_stop(die=True)[1])  # Provisionally requeued, then sealed.

    def test_a_restart_with_stopped_saved_uses_a_result_sealed_as_its_unit_stops(self):
        self.assert_sealed_result_used(self.sealing_on_stop(die_on_stop=True)[1])  # STOPPED saved, killed, sealed.

    def test_nothing_sealed_as_the_unit_stops_keeps_the_charge_or_the_requeue(self):
        self.runner.seal = "no"
        _, result = self.sealing_on_stop()
        self.assertIn("not confirmed", result["reason"])
        self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.FAILED, 1))
        self.doCleanups()
        self.setUp()
        self.current = None
        self.runner.seal = "no"
        _, result = self.sealing_on_stop(die=True, boot="00000000-0000-4000-8000-000000000002")
        self.assertIn("waits for a later run", result["reason"])
        self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.PENDING, 0))

    def test_a_recovered_attempt_started_on_this_boot_that_outlasts_the_wait_is_charged_once(self):
        # A timeout costs exactly one attempt (#726 review): recovered with a mark from this boot, it is charged.
        self.runner.seal = "no"
        candidate, result = self.sealing_on_stop(die=True)
        self.assertIn("not confirmed", result["reason"])
        self.assertEqual((self.attempt().state, self.attempt().attempts, self.attempt().failures, self.launches()),
                         (StepState.FAILED, 1, 1, 1))
        self.plans.clock = lambda: 10**9
        self.assertIn("not confirmed", self.run_fork(candidate)["reason"])
        self.assertEqual((self.attempt().failures, self.launches()), (1, 1), "never relaunched or charged again")

    def test_a_recovered_attempt_waits_what_the_planner_can_spare_less_its_stop_and_record(self):
        waits = []

        def waited(name, run, sleep, *, timeout, clock=None):
            waits.append(timeout)
            raise integration.UnitWaitTimeout("still running")

        for spare, expected in ((10_000, 10_000 - integration.JOB_TIMEOUT_SECONDS - 15), (50, 1)):
            with self.subTest(spare=spare):
                self.doCleanups()
                self.setUp()
                self.current = None
                candidate = self.conflict()
                self.systemd.modes = {"seal-on-stop", "die"}
                with self.assertRaises(KeyboardInterrupt):
                    self.run_fork(candidate, RESOLUTION)
                self.systemd.modes = set()
                self.plans.recover_running(self.current.id)
                self.deadline, self.now = NOW + spare, NOW
                with patch.object(integration, "unit_result", waited), \
                        patch.object(repair.ModelRepair, "too_late", lambda *args: False):
                    self.run_fork(candidate)
                self.assertEqual(waits[-1], expected)  # Room left to stop the unit and record the charge.

    def test_a_unit_that_succeeds_without_sealing_is_one_charge_not_a_requeue(self):
        self.runner.seal = "no"
        self.assertIn("not confirmed", self.run_fork(self.conflict(), RESOLUTION)["reason"])
        self.assertEqual((self.attempt().state, self.attempt().failures, self.launches()), (StepState.FAILED, 1, 1))

    def test_a_seal_that_cannot_be_written_exits_1_and_is_charged_once(self):
        self.runner.seal = "full"  # Its fsync fails: no space left on the device.
        self.assertIn("not confirmed", self.run_fork(self.conflict(), RESOLUTION)["reason"])
        attempt = self.attempt()
        self.assertEqual((attempt.state, attempt.failures, attempt.result["status"], self.launches()),
                         (StepState.FAILED, 1, "failed", 1))

    def test_an_attempt_started_before_a_reboot_is_requeued_uncharged(self):
        candidate = self.conflict()
        self.killed(candidate, "running")
        self.boot = "00000000-0000-4000-8000-000000000002"
        self.assertIn("waits for a later run", self.run_fork(candidate)["reason"])
        self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.PENDING, 0))
        self.assertEqual(self.run_fork(candidate, RESOLUTION).get("repairs"), 1)
        self.assertEqual(self.launches(), 2)

    def test_too_little_time_spends_no_attempt_failure_or_round_and_one_run_does_not_loop(self):
        candidate = self.conflict()
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
        for run in (1, 2):  # However many runs start late; each planner run takes the step once.
            result = self.run_fork(candidate)
            self.assertIn("too little time left", result["reason"])
            step = self.plans.step(self.current.id, STEP)
            self.assertEqual((step.state, step.failures, step.attempts), (StepState.WAITING, 0, run))
            self.assertIsNone(self.attempt())
        self.assertEqual(self.launches(), 0)
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM
        prepared = self.run_fork(candidate, RESOLUTION)
        self.assertEqual((prepared.get("repairs"), self.launches()), (1, 1))

    def test_time_running_out_while_staging_defers_without_charge_or_launch(self):
        candidate = self.conflict()
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM
        staged = self.model_repair().prepare

        def slow(attempt, prompt):
            argv = staged(attempt, prompt)
            self.now += 1  # Staging took the last second this run could give a repair.
            return argv

        with patch.object(repair.ModelRepair, "prepare", lambda _self, attempt, prompt: slow(attempt, prompt)):
            result = self.run_fork(candidate, RESOLUTION)
        self.assertEqual(result["reason"], repair.TOO_LATE)
        self.assertEqual((self.launches(), self.attempt().state, self.attempt().failures), (0, StepState.PENDING, 0))

    def deferred_three_times(self, candidate, reason, action):
        """Three planner runs in a row that defer the repair uncharged: each waits, the third saying what to check."""
        for run in (1, 2, 3):
            self.plans.clock = lambda: 10**9 * run  # Each run past the step's last due time.
            result = self.run_fork(candidate)
            step = self.plans.step(self.current.id, STEP)
            self.assertIn(reason, result["reason"])
            self.assertEqual((step.state, step.failures, result["deferrals"], "action" in result),
                             (StepState.WAITING, 0, run, run == 3))
        self.assertIn(action, result["action"])
        self.plans.clock = lambda: 10**10  # The next due run tries again by itself.

    def test_a_model_unavailable_three_runs_in_a_row_says_so_and_repairs_once_it_returns(self):
        candidate = self.conflict()
        self.runner.exit = repair.RETRY_LATER
        self.deferred_three_times(candidate, "waits for a later run", "unavailable for 3 runs: check its provider")
        self.assertEqual((self.attempt().state, self.attempt().failures, self.launches()), (StepState.PENDING, 0, 3))
        self.runner.exit = None
        prepared = self.run_fork(candidate, RESOLUTION)
        self.assertEqual((prepared.get("repairs"), self.launches(), self.attempt().attempts), (1, 4, 4))
        self.assertNotIn("deferrals", prepared)
        self.assertIs(self.attempt().state, StepState.DONE)

    def test_a_short_run_replays_a_sealed_patch_or_recovers_a_seal_without_a_launch(self):
        # MINIMUM is a launch's budget: replaying a sealed result or settling a receipt launches nothing.
        read = repair.ModelRepair.read_patch

        def killed(_self, prompt, metadata):
            read(_self, prompt, metadata)
            raise KeyboardInterrupt  # The planner is killed once the patch is replayed, before its retest commit.

        for kill in ("after the patch was read", "after the seal"):
            with self.subTest(kill=kill):
                self.doCleanups()
                self.setUp()
                self.current = None
                candidate = self.conflict()
                if kill == "after the seal":
                    self.killed(candidate)
                else:
                    with patch.object(repair.ModelRepair, "read_patch", killed), self.assertRaises(KeyboardInterrupt):
                        self.run_fork(candidate, RESOLUTION)
                    self.systemd.planner_stopped()
                    self.plans.recover_running(self.current.id)
                self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
                prepared = self.run_fork(candidate)
                self.assertEqual((prepared.get("repairs"), prepared.get("repairPaths"), self.launches(),
                                  "deferrals" in prepared, len(self.model.calls())), (1, sorted(RESOLUTION), 1, False, 1))
                self.assertTrue(prepared["testedHead"])

    def test_three_runs_in_a_row_too_short_to_launch_say_so(self):
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
        self.deferred_three_times(self.conflict(), "too little time left", "3 planner runs in a row had too little time left")
        self.assertEqual((self.attempt(), self.launches()), (None, 0))

    def test_the_attempt_runs_within_the_planner_run(self):
        for left, seconds in ((10_000, launcher.RUNTIME_SECONDS), (900, 900 - repair.RESERVE)):
            with self.subTest(left=left):
                self.deadline = NOW + left
                self.assertEqual(self.model_repair().seconds(), seconds)
        self.deadline = NOW + 900
        self.run_fork(self.conflict(), RESOLUTION)
        _, properties, _ = self.systemd.launched[0]
        self.assertEqual(properties["RuntimeMaxSec"], str(900 - repair.RESERVE + repair.GIT_TIMEOUT))

    def test_a_model_that_could_not_start_waits_uncharged(self):
        candidate = self.conflict()
        self.runner.exit = repair.RETRY_LATER  # A busy installer or an unreachable provider.
        result = self.run_fork(candidate)
        self.assertIn("waits for a later run", result["reason"])
        self.assertEqual((self.attempt().state, self.attempt().failures), (StepState.PENDING, 0))
        self.runner.exit = None
        self.assertEqual(self.run_fork(candidate, RESOLUTION).get("repairs"), 1)

    def test_a_recovered_unit_ended_at_its_own_limit_during_the_wait_is_charged_once(self):
        candidate = self.conflict()
        self.killed(candidate, "running")
        unit = self.systemd.launched[0][0]
        self.systemd.units[unit] = ("active", "", "", "")  # Still running as the next run recovers it.
        shown, polls = self.systemd.run, []

        def run(*args, **kwargs):
            polls.append(args)
            if len(polls) == 3:
                self.systemd.units[unit] = ("failed", "timeout", "2", "15")  # systemd ends it at its RuntimeMaxSec.
            return shown(*args, **kwargs)

        with patch.object(self.systemd, "run", run):
            self.assertIn("conflict repair not confirmed", self.run_fork(candidate)["reason"])
        self.plans.clock = lambda: 10**9
        self.assertIn("conflict repair not confirmed", self.run_fork(candidate)["reason"])
        attempt = self.attempt()
        self.assertEqual((attempt.state, attempt.attempts, attempt.failures, self.launches()),
                         (StepState.FAILED, 1, 1, 1))

    def test_a_repair_that_times_out_is_one_attempt_whatever_the_restarts(self):
        candidate = self.conflict()
        self.killed(candidate, "timeout")  # Timed out, and the planner killed before it settled the attempt.
        for run in range(3):  # Each later run past the integrate step's backoff.
            self.plans.clock = lambda: 10**9 * (run + 1)
            self.assertIn("conflict repair not confirmed", self.run_fork(candidate)["reason"])
        attempt = self.attempt()
        self.assertEqual((attempt.state, attempt.attempts, attempt.failures, self.launches()),
                         (StepState.FAILED, 1, 1, 1))


class DeploymentRepairTests(deploy_tests.ProductionDeployFixture, Repairs):
    def setUp(self):
        super().setUp()
        self.model = ScriptedModel(self.root / "model")
        self.setup_repairs(None, self.state, self.scratch, self.model)

    def production(self, forge=None, **options):
        production = super().production(forge, **options)
        production.deployment_repair, production.repair_runner = None, self.runner
        production.deadline = self.deadline
        return production

    def failing_remote(self):
        """The deployment repository whose kit check fails, as its proved remote (ProductionDeployFixture.remote)."""
        self.fx.clean_release()
        self.base["deployment"]["repository"] = deploy_tests.url(self.deployment_remote(fixed=False))

    def run_plan(self):
        with patch.object(runner, "IntegrationWorker", lambda plans, state, root, launch, wait, area:
                          self.make_worker(launch, wait, area, plans)), \
                patch.object(repair.time, "monotonic", lambda: self.now):
            return self.plan_with(self.production(self.deployment_forge))

    def repairs(self, result):
        return (self.deploy(result["plan"]).external or {}).get("repairs", 0)

    def test_a_deployment_repair_commits_through_add_fix_and_publishes_once(self):
        self.failing_remote()
        self.model.script((KIT_FIX, "Listed the synced helper."))
        result = self.run_plan()
        self.assertEqual(result["state"], "waiting", result)
        pull, = self.forge.pulls(deploy_tests.REPO)
        self.assertEqual(len(self.forge.commits(deploy_tests.REPO, pull["number"])), 2, "a second commit, never a rewrite")
        self.assertEqual((self.repairs(result), self.launches()), (1, 1))
        self.run_plan()
        self.assertEqual((len(self.forge.pulls(deploy_tests.REPO)), self.launches()), (1, 1))
        self.assert_attempt_rows_inert(self.db, result["plan"])

    def test_too_little_time_spends_no_deployment_round(self):
        self.failing_remote()
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
        for _ in range(2):
            result = self.run_plan()
            step = self.deploy(result["plan"])
            self.assertEqual((result["state"], step.state, step.failures, self.repairs(result)),
                             ("waiting", StepState.WAITING, 0, 0))
        self.assertEqual((self.launches(), self.forge.pulls(deploy_tests.REPO)), (0, []))

    def test_a_deployment_repair_that_times_out_spends_one_round_and_later_runs_launch_nothing(self):
        self.failing_remote()
        self.systemd.modes = {"timeout"}
        for _ in range(4):
            result = self.run_plan()
            self.assertEqual(self.repairs(result), 1, "exactly one round, however many runs")
            self.clock.now += 10**6  # Past the step's backoff.
        self.assertEqual((result["state"], self.launches(), self.forge.pulls(deploy_tests.REPO)), ("failed", 1, []))

    def test_a_deployment_repair_without_a_usable_patch_spends_one_round(self):
        self.failing_remote()
        self.model.script(({}, "Changed nothing."))
        for _ in range(3):
            result = self.run_plan()
            self.assertEqual(self.repairs(result), 1, "one round for one repair, however many runs")
            self.clock.now += 10**6  # Past the step's backoff.
        self.assertEqual((result["state"], self.launches(), self.forge.pulls(deploy_tests.REPO)), ("failed", 1, []))

    def test_a_resumed_deployment_repair_deferred_for_time_keeps_its_round(self):
        self.failing_remote()

        def killed(_self, attempt, prompt):
            raise KeyboardInterrupt  # The planner is killed after the round was reserved, before any launch.

        with patch.object(repair.ModelRepair, "prepare", killed), self.assertRaises(KeyboardInterrupt):
            self.run_plan()
        self.systemd.planner_stopped()
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1  # The resuming run is too short to repair.
        result = self.run_plan()
        self.assertEqual((result["state"], self.repairs(result), self.launches()), ("waiting", 1, 0))
        self.deadline = None
        self.model.script((KIT_FIX, "Listed the synced helper."))
        for _ in range(2):  # The first full run requeues the killed run's unrecorded claim; the next repairs.
            self.clock.now += 10**6  # Past the step's backoff.
            result = self.run_plan()
            self.assertEqual(self.repairs(result), 1, "the resumed round, counted once")
        self.assertEqual((result["state"], self.launches(), len(self.forge.pulls(deploy_tests.REPO))), ("waiting", 1, 1))

    def deployment_deferred_three_times(self, action):
        for run in (1, 2, 3):
            result = self.run_plan()
            step = self.deploy(result["plan"])
            self.assertEqual((result["state"], step.state, step.failures, step.result["deferrals"],
                              "action" in step.result), ("waiting", StepState.WAITING, 0, run, run == 3))
            self.clock.now += 10**6  # Past the step's retry: the next due run tries again by itself.
        self.assertIn(action, step.result["action"])
        return result

    def test_a_deployment_model_unavailable_three_runs_in_a_row_says_so_then_repairs_once(self):
        self.failing_remote()
        self.runner.exit = repair.RETRY_LATER
        result = self.deployment_deferred_three_times("unavailable for 3 runs: check its provider")
        self.assertEqual((self.repairs(result), self.launches(), self.forge.pulls(deploy_tests.REPO)), (0, 3, []))
        self.runner.exit = None
        self.model.script((KIT_FIX, "Listed the synced helper."))
        result = self.run_plan()
        self.assertEqual((result["state"], self.repairs(result), self.launches()), ("waiting", 1, 4))
        self.assertEqual(len(self.forge.pulls(deploy_tests.REPO)), 1)

    def test_a_short_deployment_run_replays_a_sealed_patch_or_recovers_a_seal_without_a_launch(self):
        read = repair.ModelRepair.read_patch

        def killed(_self, prompt, metadata):
            read(_self, prompt, metadata)
            raise KeyboardInterrupt  # The planner is killed once the patch is replayed, before its commit.

        for kill in ("after the patch was read", "after the seal"):
            with self.subTest(kill=kill):
                self.doCleanups()
                self.setUp()
                if kill == "after the seal":
                    self.killed_after_the_seal()
                else:
                    self.failing_remote()
                    self.model.script((KIT_FIX, "Listed the synced helper."))
                    with patch.object(repair.ModelRepair, "read_patch", killed), self.assertRaises(KeyboardInterrupt):
                        self.run_plan()
                    self.systemd.planner_stopped()
                self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
                result = self.run_plan()
                step = self.deploy(result["plan"])
                self.assertEqual((result["state"], self.repairs(result), self.launches(), "deferrals" in step.result),
                                 ("waiting", 1, 1, False), "the resumed round, the patch replayed: no launch")
                self.assertEqual(len(self.forge.pulls(deploy_tests.REPO)), 1)

    def test_three_deployment_runs_in_a_row_too_short_to_launch_say_so(self):
        self.failing_remote()
        self.deadline = NOW + repair.RESERVE + repair.MINIMUM - 1
        result = self.deployment_deferred_three_times("3 planner runs in a row had too little time left")
        self.assertEqual((self.repairs(result), self.launches(), self.forge.pulls(deploy_tests.REPO)), (0, 0, []))

    def killed_deployment_repair(self, *modes):
        self.failing_remote()
        self.model.script((KIT_FIX, "Listed the synced helper."))
        self.systemd.modes = {"die", *modes}
        with self.assertRaises(KeyboardInterrupt):
            self.run_plan()
        self.systemd.modes = set()
        self.systemd.planner_stopped()
        for _ in range(3):
            result = self.run_plan()
            self.assertEqual(self.repairs(result), 1, "counted once, however many runs")
            self.clock.now += 10**6
        self.assertEqual((result["state"], self.launches(), self.forge.pulls(deploy_tests.REPO)), ("failed", 1, []))

    def test_a_planner_killed_mid_deployment_repair_charges_it_once(self):
        self.killed_deployment_repair("running")

    def test_a_planner_killed_after_the_model_finished_but_before_the_seal_charges_the_deployment_repair_once(self):
        self.runner.seal = "no"
        self.killed_deployment_repair()

    def killed_after_the_seal(self, boot=BOOT, spoil=None):
        self.failing_remote()
        self.model.script((KIT_FIX, "Listed the synced helper."))
        self.systemd.modes = {"die"}  # The unit ended, its record written, before the planner read it.
        with self.assertRaises(KeyboardInterrupt):
            self.run_plan()
        self.systemd.modes = set()
        self.systemd.planner_stopped()
        self.boot = boot
        if spoil:
            spoil(next(self.state.glob(f"integration-attempts/*/{integration.HANDOFF}")))

    def test_a_planner_killed_after_the_deployment_repair_sealed_its_result_uses_it_whatever_the_boot(self):
        for boot in (BOOT, "00000000-0000-4000-8000-000000000002"):
            with self.subTest(boot=boot):
                self.doCleanups()
                self.setUp()
                self.killed_after_the_seal(boot)
                result = self.run_plan()
                self.assertEqual((result["state"], self.repairs(result), self.launches()), ("waiting", 1, 1))
                pull, = self.forge.pulls(deploy_tests.REPO)
                self.assertEqual(len(self.forge.commits(deploy_tests.REPO, pull["number"])), 2, "the model's fix")

    def test_a_deployment_launch_whose_wait_ends_uses_a_result_sealed_as_its_unit_stops(self):
        self.failing_remote()
        self.model.script((KIT_FIX, "Listed the synced helper."))
        self.systemd.modes = {"seal-on-stop"}
        with patch.object(repair.ModelRepair, "wait", lambda _self: 0.05):
            result = self.run_plan()
        self.assertEqual((result["state"], self.repairs(result), self.launches()), ("waiting", 1, 1))
        self.assertEqual(len(self.forge.pulls(deploy_tests.REPO)), 1)

    def test_a_truncated_deployment_record_is_one_round_and_one_charge(self):
        self.killed_after_the_seal(spoil=lambda record: record.write_text(record.read_text()[:-5]))
        for _ in range(3):
            result = self.run_plan()
            self.assertEqual(self.repairs(result), 1, "counted once, however many runs")
            self.clock.now += 10**6
        self.assertEqual((result["state"], self.launches(), self.forge.pulls(deploy_tests.REPO)), ("failed", 1, []))


class DeploymentAttemptNameTests(unittest.TestCase):
    def test_a_deployment_repair_reads_its_own_attempt_not_one_for_other_inputs_at_the_plain_name(self):
        import sqlite3
        from engineer_integrate import StepRepair
        from engineer_plans import digest
        plans = PlanStore(sqlite3.connect(":memory:"))
        plan = plans.create("example", {"upstream": "a" * 40}, {})
        prepared = SimpleNamespace(commit="b" * 40, changed=())
        step = repair.DeploymentRepair.step(prepared)

        def failed(name, inputs):
            plans.ensure_step(plan.id, name, inputs)
            claim = plans.start_step(plan.id, name, inputs)
            plans.finish_step(plan.id, name, inputs, StepState.FAILED, {"status": "failed"}, claim=claim.token,
                              charged=True)

        failed(f"{step}:repair-1", digest(["other inputs"]))  # The plain name, recorded for other inputs.
        repairing = repair.DeploymentRepair(SimpleNamespace(too_late=lambda *args: False), plan, plans)
        self.assertIsNotNone(repairing(prepared, []), "another input's failure is not this head's")
        own, key = StepRepair.attempt_name(plans, plan, step, "check", 1)
        self.assertEqual(own, f"{step}:repair-1-{key}")
        failed(own, key)
        self.assertIsNone(repairing(prepared, []), "this head's own failed attempt declines another round")


class InstalledRunnerTests(unittest.TestCase):
    def test_the_installed_runner_runs_the_engineers_model_from_its_own_home(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as folder:
            root = Path(folder)
            model = ScriptedModel(root / "app" / "bin")
            model.script(({"rules.py": "fixed\n"}, "Fixed."))
            profile = root / "engineer-opencode.json"
            profile.write_text("{}")
            settings = root / "engineer.json"
            settings.write_text(json.dumps({"sessionModel": {"providerID": "fixture", "id": "scripted-model"},
                                            "opencodeConfig": str(profile), "proxyKey": "example-key"}))
            workspace = root / "workspace"
            argv = repair.InstalledRunner(settings).command(None, workspace)
            self.assertEqual(argv, ("/usr/bin/python3", "-I", "-B", str(Path(repair.__file__).resolve()),
                                    str(workspace), str(settings)))
            (workspace / "checkout").mkdir(parents=True)
            (workspace / "checkout" / "AGENTS.md").write_text("A fork's own instructions.\n")
            (workspace / "home").mkdir()
            (workspace / repair.CONTEXT).write_text(json.dumps({"checkout": str(workspace / "checkout")}))
            repair.record_tree(workspace / "checkout", workspace / "before.git")
            integration.AttemptRecord("claim-1", "digest").save(root / integration.RECEIPT)

            def lease(lock):
                return lambda spawn: nullcontext(SimpleNamespace(lock=lock))

            marker = root / "started"
            with (patch.object(launcher, "INSTALL_ROOT", root / "app"),
                  patch.object(launcher, "MANAGED_CONFIG", root / "no-managed-config"),
                  patch.dict(os.environ, {repair.STARTED_ENV: str(marker)})):
                with patch.object(launcher, "Lease", lease(LockState.HELD)):
                    self.assertEqual(repair.main(workspace, settings), repair.RETRY_LATER, "a busy installer")
                self.assertFalse(marker.exists(), "not marked started while an installer holds its locks")
                with patch.object(launcher, "Lease", lease(LockState.FREE)):
                    self.assertEqual(repair.main(workspace, settings), 0)
            self.assertEqual((workspace / "checkout" / "rules.py").read_text(), "fixed\n")
            self.assertEqual(marker.read_text(), repair.BOOT_ID.read_text())
            sealed = json.loads((root / integration.HANDOFF).read_text())  # Beside the receipt, for its claim.
            self.assertEqual(sealed["claim"], "claim-1")
            self.assertIn(b"+fixed", (root / sealed["patch"]).read_bytes())
            self.assertNotIn("instructions", json.loads((workspace / repair.CONTEXT).read_text()))
            run, export = model.calls()
            self.assertEqual(run["cwd"], str(workspace / "home"), "the session's home, not the fork checkout")
            self.assertEqual(run["args"][-1], repair.MESSAGE)
            self.assertIn("export", export["args"])


class InstalledCommandTests(unittest.TestCase):
    def test_the_installed_runners_own_command_starts_in_a_real_isolated_interpreter(self):
        # Sol's P1 on #726: under -I the script's directory is off the path, so the command died importing its
        # siblings before the model started. This runs InstalledRunner.command's argv as it is, in a subprocess, from
        # a copied app root (engineer_launcher.INSTALL_ROOT is parents[1] of its own file) with the ScriptedModel as
        # bin/opencode. The child runs with no_new_privs, so sudo can never reach the root lease broker, on any host:
        # the furthest real outcome is RETRY_LATER from when_idle, and the lease and model run are the guest run's.
        import ctypes
        from tempfile import TemporaryDirectory
        if os.geteuid() == 0:
            self.skipTest("as root, sudo needs no privilege to gain: the lease is the guest run's")
        with TemporaryDirectory() as folder:
            root = Path(folder)
            app = root / "app"
            app.mkdir()
            subprocess.run(("cp", "-a", "--", str(Path(repair.__file__).resolve().parent), str(app / "lib")), check=True)
            ScriptedModel(app / "bin").script(({"rules.py": "fixed\n"}, "Fixed."))
            settings = root / "engineer.json"
            settings.write_text(json.dumps({"sessionModel": {"providerID": "fixture", "id": "scripted-model"},
                                            "opencodeConfig": str(root / "profile.json"), "proxyKey": "example-key"}))
            workspace = root / "workspace"
            for name in ("checkout", "home"):
                (workspace / name).mkdir(parents=True)
            (workspace / repair.CONTEXT).write_text(json.dumps({"checkout": str(workspace / "checkout")}))
            installed = repair.InstalledRunner(settings).command(None, workspace)
            argv = (installed[0], *installed[1:3], str(app / "lib/engineer_repair.py"), *installed[4:])
            self.assertEqual(argv[:3], ("/usr/bin/python3", "-I", "-B"))
            marker = root / "started"
            no_new_privileges = 38  # PR_SET_NO_NEW_PRIVS: a setuid sudo then gains nothing.
            ran = subprocess.run(argv, cwd=workspace / "home", capture_output=True, text=True, timeout=120,
                                 env={"PATH": "/usr/bin:/bin", repair.STARTED_ENV: str(marker)},
                                 preexec_fn=lambda: ctypes.CDLL(None, use_errno=True).prctl(no_new_privileges, 1, 0, 0, 0))
            self.assertEqual((ran.returncode, ran.stderr), (repair.RETRY_LATER, ""), "into when_idle, then refused")
            self.assertFalse(marker.exists(), "not marked started without the installer lease")


class RecordedTreeTests(unittest.TestCase):
    def test_a_store_holding_the_tree_leaves_only_changed_files_to_write(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as folder:
            root = Path(folder)
            source, tree = root / "source", root / "tree"
            subprocess.run(("git", "init", "--quiet", str(source)), check=True)
            for name in ("one.txt", "two.txt"):
                (source / name).write_text(f"{name}\n" * 1000)
            subprocess.run(("git", "-C", str(source), "add", "."), check=True)
            subprocess.run(("git", "-C", str(source), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                            "commit", "--quiet", "-m", "fixture"), check=True)
            subprocess.run(("cp", "-a", f"{source}/.", str(tree)), check=True)
            subprocess.run(("rm", "-rf", str(tree / ".git")), check=True)
            repair.record_tree(tree, root / "before.git", source / ".git/objects")
            repair.record_tree(tree, root / "alone.git")
            self.assertEqual(list((root / "before.git/objects").glob("??/*")), [], "every object was in the store")
            self.assertEqual(len(list((root / "alone.git/objects").glob("??/*"))), 3, "two blobs and their tree")
            (tree / "two.txt").write_text("changed\n")
            self.assertIn(b"+changed", repair.tree_diff(root / "before.git", tree))

    def ignored_tree(self, root):
        """A recorded tree whose .gitignore covers two tracked files, as a fork may track a generated file."""
        tree = root / "tree"
        tree.mkdir()
        (tree / ".gitignore").write_text("*.log\n")
        for name in ("edited.log", "deleted.log", "rules.py"):
            (tree / name).write_text(f"{name}\n")
        repair.record_tree(tree, root / "before.git")
        return tree

    def test_the_patch_keeps_tracked_ignored_files_and_leaves_out_new_ignored_output(self):
        # Opus's re-review of #726: staging with --force put the model tools' ignored output in the patch.
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as folder:
            tree = self.ignored_tree(Path(folder))
            (tree / "edited.log").write_text("edited by the repair\n")
            (tree / "deleted.log").unlink()
            (tree / "build-output.log").write_text("a tool's log\n")
            (tree / "new_rule.py").write_text("RULE = 1\n")
            patch = repair.tree_diff(Path(folder) / "before.git", tree)
            changed = {line.split(" b/")[-1] for line in patch.decode().splitlines() if line.startswith("diff --git")}
            self.assertEqual(changed, {"edited.log", "deleted.log", "new_rule.py"})

    def test_new_ignored_output_alone_is_an_empty_patch_and_refused(self):
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as folder:
            root = Path(folder)
            tree = self.ignored_tree(root)
            (tree / "build-output.log").write_text("a tool's log\n")
            workspace, private = root / "workspace", root / "private"
            workspace.mkdir()
            private.mkdir()
            (root / "before.git").rename(workspace / "before.git")
            tree.rename(workspace / "checkout")
            repair.seal_handoff(workspace, private, "claim-1")
            self.assertEqual(json.loads((private / integration.HANDOFF).read_text()),
                             {"claim": "claim-1", "refused": "empty"})


def load_tests(loader, tests, pattern):
    """Only this file's tests: the fixtures' own classes run in their own files."""
    suite = unittest.TestSuite()
    for case in (ForkRepairTests, DeploymentRepairTests, DeploymentAttemptNameTests, InstalledRunnerTests,
                 InstalledCommandTests, RecordedTreeTests):
        suite.addTests(case(name) for name in vars(case) if name.startswith("test_"))
    return suite


if __name__ == "__main__":
    unittest.main()
