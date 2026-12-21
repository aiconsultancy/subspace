"""Exercise the shared pipe-mode launcher without contacting host systemd."""

from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_systemd  # noqa: E402
from engineer_integration import Attempt  # noqa: E402
from engineer_launcher import unit_name  # noqa: E402
from engineer_systemd import BOUNDED_UNIT, Outcome, SYSTEMCTL, run_transient, stop_unit, unit_activity, wait_for_unit  # noqa: E402


class TransientTests(unittest.TestCase):
    def test_retirement_and_redacted_diagnostics_cover_both_attempt_types(self):
        for unit in (unit_name(4), Attempt(4, "integrate:example/project").unit):
            with self.subTest(unit=unit):
                noisy = subprocess.CompletedProcess([], 0, "ActiveState=fixture secret\nUser=ignored\nJob=0\n")
                queued = subprocess.CompletedProcess([], 0, "ActiveState=inactive\nJob=42\n")
                missing = subprocess.CompletedProcess([], 0, "ActiveState=inactive\n")
                stopped = subprocess.CompletedProcess([], 0, "ActiveState=inactive\nJob=0\n")
                self.assertEqual(unit_activity(unit, Mock(return_value=noisy)), "unknown")
                self.assertEqual(unit_activity(unit, Mock(return_value=missing)), "unknown")
                sleeper = Mock()
                wait_for_unit(unit, Mock(side_effect=[queued, stopped]), sleeper)
                sleeper.assert_called_once_with(1)
                root = Mock()
                stop_unit(unit, root, Mock(side_effect=[queued, stopped]))
                root.assert_called_once_with(SYSTEMCTL, "stop", "--job-mode=replace", "--", unit)
                with self.assertRaisesRegex(OSError, "Could not confirm unit stopped"):
                    stop_unit(unit, root, Mock(return_value=queued))

    def test_discarded_output_is_never_piped_and_actual_exit_codes_are_kept(self):
        child = MagicMock(spec=subprocess.Popen)
        child.wait.return_value = 125
        spawn = Mock(return_value=child)
        stop = Mock()
        with patch("engineer_systemd.time.monotonic", side_effect=[10, 11, 12.25]):
            result = run_transient("fixture", ("MemoryMax=1G",), ("/usr/bin/echo", "${HOME}", "a b"), 2,
                                   spawn=spawn, run=stop)
        args, options = spawn.call_args
        (argv,) = args
        self.assertEqual(result, Outcome("exited", 125, 2.25))
        self.assertEqual(argv[-3:], ("/usr/bin/echo", "$${HOME}", "a b"))
        self.assertIn("--property=RuntimeMaxSec=2s", argv)
        self.assertIn("--property=MemoryMax=1G", argv)
        self.assertIn("--property=SendSIGKILL=yes", argv)
        for prop in BOUNDED_UNIT:
            self.assertIn(f"--property={prop}", argv)
        self.assertEqual((options["stdout"], options["stderr"]), (subprocess.DEVNULL, subprocess.DEVNULL))
        self.assertEqual(set(options["env"]), {"PATH", "LANG"})
        stop.assert_not_called()

    def test_capture_delivers_both_streams_to_the_callback(self):
        chunks = []

        def spawn(_argv, **kwargs):
            script = "import os; os.write(1, b'out'); os.write(2, b'err')"
            return subprocess.Popen((sys.executable, "-B", "-c", script), **kwargs)

        result = run_transient("fixture", (), ("true",), 2, spawn=spawn, capture=chunks.append)
        self.assertEqual((result.status, result.exit_code), ("exited", 0))
        self.assertEqual(b"".join(chunks), b"outerr")

    def test_timeout_stops_the_same_unit_but_launch_failure_does_not(self):
        child = MagicMock(spec=subprocess.Popen)
        child.wait.side_effect = subprocess.TimeoutExpired([], 17)
        spawn, stop = Mock(return_value=child), Mock()
        result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=stop)
        self.assertEqual((result.status, result.exit_code), ("timedOut", None))
        child.kill.assert_called_once_with()
        unit = next(arg.removeprefix("--unit=") for arg in spawn.call_args.args[0] if arg.startswith("--unit="))
        stop.assert_called_once_with(SYSTEMCTL, "stop", "--", unit, timeout=10)

        spawn.side_effect = FileNotFoundError()
        stop.reset_mock()
        result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=stop)
        self.assertEqual((result.status, result.exit_code), ("launchFailed", None))
        stop.assert_not_called()

    def test_caller_cannot_override_the_baseline_or_set_unlisted_properties(self):
        spawn = Mock()
        for property, message in (("MemorySwapMax=infinity", "overrides the baseline"),
                                  ("SendSIGKILL=no", "overrides the baseline"),
                                  ("RuntimeMaxSec=infinity", "overrides the baseline"),
                                  ("TimeoutStopFailureMode=abort", "not allowlisted"),
                                  ("ExecStop=/bin/true", "not allowlisted"), ("MemoryMax", "not allowlisted")):
            with self.subTest(property=property), self.assertRaisesRegex(ValueError, message):
                run_transient("fixture", (property,), ("true",), 2, spawn=spawn)
        spawn.assert_not_called()
        self.assertFalse(engineer_systemd.UNIT_PROPERTIES & engineer_systemd.MANAGED_LIMITS)


if __name__ == "__main__":
    unittest.main()
