"""The guest repair driver's planner passes (engineer_repair_guest.child), here with FakeSystemd in place of real
systemd and sudo: each pass restores its case from the work directory as a new planner run does. The installed
command needs the root lease broker, so here a local runner stands in for it: the guest runs the real one."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_repair_guest as guest  # noqa: E402
import engineer_repair as repair  # noqa: E402
import engineer_repair_test as tests  # noqa: E402
from engineer_integration import BOOT_ID, IntegrationWorker  # noqa: E402


class LocalRunner(tests.ScriptedRunner):
    """The installed command's behaviour without its lease: sealed on success, and exit 75 when the model has nothing
    scripted (its provider unavailable). passes() marks it with this host's boot ID."""

    def command(self, prompt, workspace):
        if not any(self.model.directory.glob("step-*.json")):
            return (sys.executable, "-c", f"raise SystemExit({repair.RETRY_LATER})")
        return super().command(prompt, workspace)


def killed():
    raise KeyboardInterrupt  # The root side's SIGKILL or stop, at the pass's pause.


class GuestPassTests(unittest.TestCase):
    def passes(self, case, *, between=None, pause=killed):
        """Every planner run of case's schedule as one pass each, killed where the schedule says."""
        with tempfile.TemporaryDirectory() as folder:
            work, scratch = Path(folder) / "work", Path(folder) / "pairs"
            work.mkdir()
            scratch.mkdir()
            systemd = tests.FakeSystemd(scratch)

            def worker(self, launch, wait, area, plans=None):
                def counted(attempt, state_dir, argv, root, *, run):
                    return guest.count_launch(self.work, attempt, launch, state_dir, argv, root, run)
                # The real boot ID, as on a guest: the command marks itself with it.
                return IntegrationWorker(plans or self.repair_plans, self.state_dir, systemd.root, run=systemd.run,
                                         sleep=lambda _: None, launch=counted, wait=wait, area=area)

            environment = {"GUEST_WORK": str(work), "GUEST_SCRATCH": str(scratch),
                           "GUEST_APP": str(Path(repair.__file__).resolve().parents[1])}
            fork, deployment = guest.guest_classes()
            with patch.dict(os.environ, environment), patch.object(fork, "make_worker", worker), \
                    patch.object(deployment, "make_worker", worker), patch.object(guest, "pause", pause), \
                    patch.object(guest, "repair_runner", lambda case: LocalRunner(case.model)), \
                    patch.object(tests, "BOOT", BOOT_ID.read_text().strip()):  # This host's, as on a guest.
                for number, (pause, how) in enumerate(guest.SCHEDULES[case]):
                    os.environ.pop("GUEST_PAUSE", None)
                    os.environ["GUEST_BUDGET"] = str(guest.budget(pause))
                    os.environ["GUEST_RUN"] = str(number + 1)
                    if pause and pause != "mid":
                        os.environ["GUEST_PAUSE"] = pause
                    systemd.modes = {"die", "running"} if pause == "mid" else set()  # Ended while its model runs.
                    try:
                        guest.child(case, work)
                    except KeyboardInterrupt:
                        systemd.modes = set()
                        systemd.planner_stopped()
            return [json.loads(line) for line in (work / "results.jsonl").read_text().splitlines()]

    def test_every_case_meets_its_expectation_over_its_restored_passes(self):
        for case in guest.CASES:
            with self.subTest(case=case):
                results = self.passes(case)
                self.assertIsNone(guest.expect(case, results), results)

    def test_the_deployment_import_pause_comes_after_the_patch_is_read_and_before_its_commit(self):
        applied, at_pause = [], []
        apply_patch = repair.apply_patch

        def counted(tree, patch):
            applied.append(len(patch))
            return apply_patch(tree, patch)

        def paused():
            at_pause.append(len(applied))
            raise KeyboardInterrupt

        read = repair.ModelRepair.read_patch

        def reading(self, prompt, metadata):
            patch = read(self, prompt, metadata)
            at_pause.append("read")
            return patch

        with patch.object(repair, "apply_patch", counted), patch.object(repair.ModelRepair, "read_patch", reading):
            results = self.passes("deployment-killed-after-import", pause=paused)
        self.assertEqual(at_pause[:2], ["read", 0], "read, then paused, with nothing applied or committed yet")
        self.assertEqual(len(applied), 1, "applied once, by the next run, from the sealed patch; the run after "
                                          "finds it published")
        self.assertIsNone(guest.expect("deployment-killed-after-import", results), results)

    def test_teardown_runs_even_when_the_evidence_cannot_be_written(self):
        torn = []
        fixture = SimpleNamespace(teardown=lambda keep: torn.append(keep) or [])
        with tempfile.TemporaryDirectory() as folder:
            blocked = Path(folder) / "evidence"
            blocked.write_text("a file where the evidence directory should be")
            with self.assertRaises(OSError):
                guest.finish(fixture, {"cases": {}}, blocked, False)
            self.assertEqual(torn, [False], "torn down once, after the failed write")

            def failing(keep):
                raise RuntimeError("teardown failed too")

            with self.assertRaises(OSError), patch.object(sys, "stderr", new=open(os.devnull, "w")):
                guest.finish(SimpleNamespace(teardown=failing), {"cases": {}}, blocked, False)  # The save's error.

    def test_a_case_with_no_results_never_passes(self):
        for case in guest.CASES:
            with self.subTest(case=case):
                failure = guest.case_failure(case, {"results": [], "commands": []})
                self.assertIn(case, failure or "")

    def planner_run(self, work, *, code, stderr, finishing=None, state="inactive"):
        """Fixture.planner_run 2 of conflict against a fake systemctl whose start exits code with stderr; finishing,
        if given, is what the unit still does as the driver waits for it to settle."""
        fixture = guest.Fixture.__new__(guest.Fixture)
        fixture.notes, settled = [], []
        started = SimpleNamespace(poll=lambda: code, returncode=code, kill=lambda: None,
                                  communicate=lambda timeout: ("", stderr))

        def settle(self, *args):
            settled.append(args)
            if finishing:
                finishing()

        with patch.object(guest.Fixture, "planner_unit", lambda *args: None), \
                patch.object(guest.Fixture, "sample", lambda self: None), \
                patch.object(guest.Fixture, "settle", settle), \
                patch.object(guest.subprocess, "Popen", lambda *args, **kwargs: started), \
                patch.object(guest, "unit_state", lambda: {"ActiveState": state}), \
                patch.object(guest, "journal", lambda *args, **kwargs: ""):
            fixture.planner_run("conflict", work, 2)
        return fixture, settled

    def record(self, work, *runs):
        (work / "results.jsonl").write_text("".join(json.dumps({"run": run}) + "\n" for run in runs))

    def test_a_start_that_returns_0_without_its_own_record_fails_with_systemctls_output(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            self.record(work, 1)  # Only the earlier run's: this start joined a leftover run.
            with self.assertRaisesRegex(RuntimeError, r"conflict run 2: no result of its own.*joined a running"):
                self.planner_run(work, code=0, stderr="Job for the unit joined a running one")
            self.record(work, 1, 2)
            fixture, settled = self.planner_run(work, code=0, stderr="")
            self.assertEqual((settled, fixture.notes), ([("conflict", 2, None)], []))

    def test_a_start_that_exits_1_while_its_unit_goes_on_is_judged_by_the_unit_and_its_record(self):
        # The first Debian run: systemctl start exited 1 while the unit ran on and finished normally.
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            self.record(work, 1)
            fixture, settled = self.planner_run(work, code=1, stderr="Job canceled",
                                                finishing=lambda: self.record(work, 1, 2))
            self.assertEqual(settled, [("conflict", 2, None)], "waited for the unit, then judged it")
            self.assertEqual(fixture.notes, [{"case": "conflict", "run": 2, "systemctlStart": 1, "stderr": "Job canceled"}])
            with self.assertRaisesRegex(RuntimeError, r"run 2: the planner unit failed.*exited 1: 'Job canceled'"):
                self.planner_run(work, code=1, stderr="Job canceled", state="failed")
            self.record(work, 1)
            with self.assertRaisesRegex(RuntimeError, r"run 2: no result of its own"):
                self.planner_run(work, code=1, stderr="Job canceled")

    def test_a_planner_with_no_job_is_settled_however_systemd_prints_it(self):
        for job in ("", "0", None):
            with self.subTest(job=job):
                state = {"LoadState": "loaded", "ActiveState": "inactive", **({} if job is None else {"Job": job})}
                self.assertTrue(guest.settled(state, [], False))
        gone = {"LoadState": "not-found", "ActiveState": "inactive", "Job": "0"}  # A unit systemd no longer knows.
        self.assertTrue(guest.settled(gone, [], False))
        self.assertFalse(guest.settled({"ActiveState": "inactive", "Job": "42"}, [], False), "a queued job")
        self.assertFalse(guest.settled({"ActiveState": "deactivating", "Job": ""}, [], False))
        self.assertFalse(guest.settled({"ActiveState": "inactive", "Job": ""}, ["x.service"], False))
        self.assertFalse(guest.settled({"ActiveState": "inactive", "Job": ""}, [], True), "scratch still mounted")

    def bare_fixture(self, root):
        fixture = guest.Fixture.__new__(guest.Fixture)
        fixture.root, fixture.notes, fixture.seen = root, [], {}
        fixture.last = {"results": [{"run": 1}], "commands": [], "units": {}, "journal": "the previous case's"}
        return fixture

    def test_a_case_ending_in_error_reports_that_error_though_stopping_it_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            fixture = self.bare_fixture(Path(folder))
            calls = []

            def quiesce(self, case):
                calls.append(case)
                if len(calls) > 1:
                    raise RuntimeError("quiesce failed too")

            def failing(self, *args):
                raise RuntimeError("the run failed")

            with patch.object(guest.Fixture, "quiesce", quiesce), \
                    patch.object(guest.Fixture, "engineer_directory", lambda self, path: path.mkdir() or path), \
                    patch.object(guest.Fixture, "point_model", lambda self, directory: None), \
                    patch.object(guest.Fixture, "planner_run", failing), \
                    patch.object(guest, "journal", lambda *args, **kwargs: ""), \
                    patch.object(sys, "stderr", new=open(os.devnull, "w")):
                with self.assertRaisesRegex(RuntimeError, "the run failed"):
                    fixture.case("conflict")
            self.assertEqual(calls, ["conflict", "conflict"])
            self.assertEqual(fixture.notes, [{"case": "conflict", "quiesceFailed": "quiesce failed too"}])

    def test_a_case_whose_first_quiesce_fails_files_nothing_of_the_previous_case(self):
        with tempfile.TemporaryDirectory() as folder:
            fixture = self.bare_fixture(Path(folder))

            def quiesce(self, case):
                raise RuntimeError("an earlier run would not stop")

            with patch.object(guest.Fixture, "quiesce", quiesce):
                with self.assertRaisesRegex(RuntimeError, "would not stop"):
                    fixture.case("check")
            self.assertEqual(fixture.last["results"], [])
            self.assertIsNotNone(guest.case_failure("check", fixture.last))

    def test_a_missing_or_extra_record_fails_the_case(self):
        results = self.passes("check")
        for spoiled in ([results[1]], [results[0], results[1], results[1]], [{**results[0], "run": None}, results[1]]):
            with self.subTest(runs=[result.get("run") for result in spoiled]):
                self.assertIn("should each have one record", guest.expect("check", spoiled))

    def test_the_short_run_is_too_short_for_a_launch(self):
        self.assertLess(guest.budget(guest.SHORT), repair.RESERVE + repair.MINIMUM)
        modelled = repair.ModelRepair(None, None, None, None, deadline=1000.0 + guest.budget(guest.SHORT),
                                      clock=lambda: 1000.0)
        self.assertIsNone(modelled.seconds(), "only a replay or a recovery can happen in it")
        self.assertEqual(guest.budget(None), guest.budget("after-seal"))

    def test_a_planner_pass_runs_from_the_guest_layout_in_a_bare_environment(self):
        # The pass imports every fixture from src/, whose lib/ is the app root's: past every import and the
        # fixture's own setup, for a fork case and a deployment case, in a run too short to launch anything.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app, src = root / "app", root / "src"
            guest.build_layout(Path(guest.__file__).resolve().parents[2], app, src)
            for case in ("conflict", "deployment-killed-mid"):
                with self.subTest(case=case):
                    work, scratch = root / f"work-{case}", root / f"pairs-{case}"
                    work.mkdir()
                    scratch.mkdir()
                    ran = subprocess.run(
                        ("/usr/bin/env", "-i", "PATH=/usr/bin:/bin", f"GUEST_WORK={work}", f"GUEST_SCRATCH={scratch}",
                         f"GUEST_SETTINGS={root / 'engineer.json'}", f"GUEST_BUDGET={guest.budget(guest.SHORT)}",
                         f"GUEST_APP={app}", "GUEST_RUN=1",
                         "/usr/bin/python3", "-I", "-B", str(src / "subspace-installer/tests/engineer_repair_guest.py"),
                         "--child", "--case", case, "--work", str(work)), capture_output=True, text=True, timeout=600)
                    self.assertTrue((work / "case.pickle").is_file(), ran.stderr[-3000:])  # Set up, then saved.
                    self.assertTrue((work / "results.jsonl").is_file(), ran.stderr[-3000:])  # The pass finished.
                    # Too short to launch: no repair unit is ever started, whatever sudo this host allows.
                    self.assertFalse((work / "launches.jsonl").exists())
                    self.assertFalse((work / "units.jsonl").exists())
                    for fault in ("ModuleNotFoundError", "ImportError", "FileNotFoundError"):
                        self.assertNotIn(fault, ran.stderr)
            self.assertEqual((src / "subspace-installer/lib").resolve(), app / "lib")

    def test_the_planner_unit_is_the_shipped_update_unit_with_only_its_start_replaced(self):
        from engineer_install import update_unit
        from engineer_model import ENGINEER_USER
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            fixture = guest.Fixture.__new__(guest.Fixture)
            fixture.root, fixture.scratch, fixture.settings = root, root / "pairs", root / "engineer.json"
            fixture.units, fixture.ballast = [root / "pairs.mount", root / guest.UNIT], 0
            with patch.object(guest, "checked", lambda *args, **kwargs: None):
                fixture.planner_unit("killed-mid", root / "work-killed-mid", 1, "mid")
            text = fixture.units[1].read_text()
        shipped = update_unit(guest.APP, root / "unused.json", enabled=True, user=ENGINEER_USER,
                              home=root / "work-killed-mid", scratch=root / "pairs", memory_mib=guest.memory_mib(),
                              credentials=())
        kept = [line for line in shipped.split("\n") if not line.startswith(("ExecStart=", "ExecCondition="))]
        self.assertEqual([line for line in text.split("\n") if line in kept], kept, "every other line, in order")
        self.assertIn(f"RequiresMountsFor={root / 'pairs'}", text)
        self.assertEqual(sum(line.startswith("ExecStopPost=") for line in text.split("\n")), 3)
        self.assertIn(f"ExecStart=/usr/bin/python3 -I -B {guest.SRC}/subspace-installer/tests/engineer_repair_guest.py --child "
                      "--case killed-mid", text)
        self.assertIn(f"Environment=GUEST_SETTINGS={root / 'engineer.json'}", text)
        self.assertIn("Environment=GUEST_PAUSE=mid", text)

    def test_every_case_repairs_with_the_installed_command(self):
        fork, deployment = guest.guest_classes()
        with patch.dict(os.environ, {"GUEST_SETTINGS": "/var/lib/subspace-repair-guest/engineer.json"}):
            runner = guest.repair_runner(None)
        self.assertEqual(runner.command(None, Path("/workspace"))[:3], ("/usr/bin/python3", "-I", "-B"))
        self.assertEqual(runner.settings, Path("/var/lib/subspace-repair-guest/engineer.json"))
        self.assertIsNone(guest.expect_commands("conflict", [{"argv": [
            "/usr/bin/python3", "-I", "-B", f"{guest.APP}/lib/engineer_repair.py", "/w", "/s"],
            "properties": ["User=ss-fleet-engineer"]}], 1))
        self.assertIsNotNone(guest.expect_commands("conflict", [{"argv": [sys.executable, "-c", "pass"],
                                                                 "properties": ["User=ss-fleet-engineer"]}], 1))

    def test_the_guest_model_waits_once_when_slowed_and_after_marking_itself(self):
        with tempfile.TemporaryDirectory() as folder:
            model = guest.guest_model()(Path(folder))
            model.script(({"rules.py": "fixed\n"}, "Fixed."))
            (model.directory / "slow").touch()
            text = model.path.read_text()
            self.assertLess(text.index('if "run" in args:'), text.index('(here / "waiting")'))
            self.assertLess(text.index('(here / "waiting")'), text.index("sleep(900)"), "written as it starts to wait")
            self.assertLess(text.index("sleep(900)"), text.index("step-*.json"))
            with patch.dict(os.environ, {}):
                (model.directory / "slow").unlink()
                ran = subprocess.run((str(model.path), "run"), cwd=folder, capture_output=True, timeout=30)
            self.assertEqual(ran.returncode, 0, "unslowed, it answers at once")

    def test_a_fleet_or_an_earlier_run_is_refused_before_anything_is_created(self):
        fixture = guest.Fixture.__new__(guest.Fixture)
        fixture.root = Path("/nonexistent/subspace-repair-guest")
        listing = subprocess.CompletedProcess((), 0, "", "")
        with patch.object(guest.os.path, "lexists", lambda path: str(path) in {str(guest.LOCKS[0])}), \
                patch.object(guest, "run", lambda *args, **kwargs: listing):
            with self.assertRaisesRegex(RuntimeError, r"interrupted run of this driver.*rm -f -- /run/subspace-setup"):
                fixture.refuse_existing()


if __name__ == "__main__":
    unittest.main()
