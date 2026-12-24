"""The guest repair driver's planner passes (engineer_repair_guest.child), here with FakeSystemd in place of real
systemd and sudo: each pass restores its case from the work directory as a new planner run does. The installed
command needs the root lease broker, so here a local runner stands in for it: the guest runs the real one."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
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

    def test_a_planner_pass_runs_from_the_guest_layout_in_a_bare_environment(self):
        # The pass imports every fixture from src/, whose lib/ is the app root's: past every import and the
        # fixture's own setup, for a fork case and a deployment case. Without the root launcher it stops there.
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
                         f"GUEST_SETTINGS={root / 'engineer.json'}", "GUEST_BUDGET=1200", f"GUEST_APP={app}",
                         "/usr/bin/python3", "-I", "-B", str(src / "subspace-installer/tests/engineer_repair_guest.py"),
                         "--child", "--case", case, "--work", str(work)), capture_output=True, text=True, timeout=600)
                    self.assertTrue((work / "case.pickle").is_file(), ran.stderr[-3000:])  # Set up, then saved.
                    self.assertTrue((work / "results.jsonl").is_file(), ran.stderr[-3000:])  # The pass finished.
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
                fixture.planner_unit("killed-mid", root / "work-killed-mid", "mid")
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
            self.assertLess(text.index('if "run" in args:'), text.index("sleep(900)"))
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
