"""Exercise the disposable check-group scenario with a fake system manager."""

from contextlib import contextmanager
from pathlib import Path
import signal
import sys
import tempfile
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_acceptance_update as fixture  # noqa: E402
import engineer_check_group_guest as recipe  # noqa: E402
import engineer_model as model  # noqa: E402


class GuestScenarioTests(unittest.TestCase):
    def test_interrupt_during_workspace_allocation_cleans_up_registered_path(self):
        with tempfile.TemporaryDirectory() as work:
            workspace = Path(work) / "fixture"

            def allocate(**kwargs):
                workspace.mkdir()
                signal.raise_signal(signal.SIGINT)
                return str(workspace)

            with patch.object(fixture, "mkdtemp", side_effect=allocate), \
                    self.assertRaises(KeyboardInterrupt), fixture.fixture_host(self.fail):
                self.fail("interrupted fixture must not provision accounts")
            self.assertFalse(workspace.exists())

    def test_scenario_only_starts_scratch_then_runs_the_one_test_and_cleans_up(self):
        for fail, cleanup_fail in ((False, False), (True, False), (True, True)):
            with self.subTest(fail=fail, cleanup_fail=cleanup_fail), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                state, units = root / "state", root / "systemd"
                scratch = state / "engineer/pairs"
                units.mkdir()
                calls, retired, content = [], [], {}

                def command(*args, **kwargs):
                    calls.append((args, kwargs))
                    if args[0] == "/usr/bin/python3":
                        for item in units.iterdir():
                            content[item.name] = item.read_text()
                        return SimpleNamespace(returncode=int(fail))
                    return SimpleNamespace(returncode=0, stdout="not-found\n")

                @contextmanager
                def host(run):
                    staged = []
                    try:
                        yield root, ["fixture-user"], staged, "fixture", 1701
                    finally:
                        for entry in reversed(staged):
                            retired.append(entry.name)
                            entry.unlink()
                        if cleanup_fail:
                            raise OSError("fixture teardown error")

                with patch.multiple(model, STATE=state, UPDATE_SCRATCH=scratch), \
                        patch.object(fixture, "UNITS", units), patch.object(fixture, "fixture_host", host), \
                        patch.object(fixture, "require_disposable") as gate, \
                        patch("pwd.getpwnam", return_value=SimpleNamespace(pw_uid=1700)), \
                        patch("engineer_install.checked_cleanup_program", return_value=Path("/usr/bin/systemctl")):
                    if fail:
                        expected = "acceptance failed.*fixture teardown error" if cleanup_fail else "acceptance failed"
                        with self.assertRaisesRegex(ValueError, expected):
                            recipe.exercise(root, command)
                    else:
                        recipe.exercise(root, command)
                gate.assert_called_once_with(Path("/etc/subspace-disposable"))
                self.assertEqual([args[1:] for args, _ in calls if args[1] == "start"],
                                 [("start", "--", model.ENGINEER_PAIR_MOUNT)])
                self.assertNotIn("enable", [args[1] for args, _ in calls])
                definition = content[model.UPDATE]
                for expected in ("SupplementaryGroups=ss-fleet-engineer-check", "User=fixture-user",
                                 "MemorySwapMax=0", "RefuseManualStart=yes", "ExecStart=/usr/bin/false"):
                    self.assertIn(expected, definition)
                self.assertNotIn("LoadCredential", definition)
                self.assertIn(f"Where={scratch}", content[model.ENGINEER_PAIR_MOUNT])
                [test] = [(args, kwargs) for args, kwargs in calls if args[0] == "/usr/bin/python3"]
                self.assertEqual(test[0][-1], "GuestExportTests.test_installed_check_group_dynamic_user_reads_engineer_export")
                self.assertEqual(test[1]["env"]["ENGINEER_TEST_CHECK_GROUP"], "1")
                self.assertEqual(retired, [model.UPDATE, model.ENGINEER_PAIR_MOUNT])
                self.assertFalse(state.exists())
                self.assertEqual(list(units.iterdir()), [])

    def test_archive_rejects_checkout_or_writable_source(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work).resolve()
            (root / ".git").touch()
            with self.assertRaisesRegex(ValueError, "clean root-owned source archive"):
                recipe.require_archive(root)
            source = root / "writable.py"
            with patch.object(Path, "lstat", return_value=SimpleNamespace(st_mode=stat.S_IFREG | 0o666, st_uid=0)), \
                    self.assertRaisesRegex(ValueError, "protected archive path"):
                recipe.protected(source, directory=False)
            with patch.object(Path, "lstat", return_value=SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=1000)), \
                    self.assertRaisesRegex(ValueError, "not root-owned"):
                recipe.protected(source, directory=False)

    def test_missing_marker_prevents_fixture_creation(self):
        with patch.object(fixture, "require_disposable", side_effect=ValueError("not marked disposable")), \
                patch.object(fixture, "fixture_host", side_effect=self.fail), \
                self.assertRaisesRegex(ValueError, "not marked disposable"):
            recipe.exercise(Path("/fixture"), self.fail)


if __name__ == "__main__":
    unittest.main()
