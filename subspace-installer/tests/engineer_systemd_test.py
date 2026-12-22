"""Exercise the shared pipe-mode launcher without contacting host systemd."""

import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_systemd  # noqa: E402
from engineer_integration import Attempt  # noqa: E402
from engineer_launcher import unit_name  # noqa: E402
from engineer_systemd import (BOUNDED_UNIT, SYSTEMCTL, run_transient, stop_unit, unit_activity,  # noqa: E402
                               wait_for_unit)
from systemd_fake import Units  # noqa: E402


def emitting(*chunks, started=True, code=0):
    """A launch whose unit writes its start line, when started, then chunks to stdout and stderr in turn."""
    def spawn(argv, **kwargs):
        marker = argv[argv.index("-c") + 2] if started else None
        lines = ([f"{marker}\n".encode()] if marker else []) + list(chunks)
        script = (f"import os\nfor i, chunk in enumerate({lines!r}): os.write(1 + i % 2 if i else 1, chunk)\n"
                  f"raise SystemExit({code})")
        return subprocess.Popen((sys.executable, "-B", "-c", script), **kwargs)
    return spawn


def unit_in(argv):
    return next(arg.removeprefix("--unit=") for arg in argv if arg.startswith("--unit="))


def unit_of(spawn):
    return unit_in(spawn.call_args.args[0])


def stalled(action=None, started=True):
    """A launch whose client has written its start line (when started) and is still running at its deadline, ending
    once killed; action(unit) records the unit's state as it launches. Use within stalled_reads()."""
    child = MagicMock(spec=subprocess.Popen)
    child.wait.return_value = -9
    child.poll.return_value = None

    def spawn(argv, **_):
        child.start_line = f"{argv[argv.index('-c') + 2]}\n".encode() if started else b""
        if action is not None:
            action(unit_in(argv))
        return child
    return Mock(side_effect=spawn), child


def stalled_reads():
    """_read_output for stalled() clients: the start line arrives, then the deadline passes."""
    def read(child, deadline, capture):
        if child.start_line:
            capture(child.start_line)
        return False
    return patch("engineer_systemd._read_output", side_effect=read)


class TransientTests(unittest.TestCase):
    def test_not_found_exit_requires_exact_absence_and_no_job(self):
        unit = "fixture.service"
        absent = f"Id={unit}\nLoadState=not-found\nActiveState=inactive\nJob=0\n"
        run = Mock(return_value=subprocess.CompletedProcess([], 4, absent))
        self.assertEqual(unit_activity(unit, run), "inactive")
        self.assertEqual(engineer_systemd.unit_result(unit, run, Mock(), timeout=0).state, "gone")
        for output in (absent.replace(unit, "other.service"), absent.replace("Job=0\n", ""),
                       absent.replace("Job=0", "Job=9")):
            run.return_value = subprocess.CompletedProcess([], 4, output)
            self.assertEqual(unit_activity(unit, run), "unknown")
            with self.assertRaisesRegex(OSError, "Could not confirm retained unit state"):
                engineer_systemd.unit_result(unit, run, Mock(), timeout=0)

    def test_retirement_and_redacted_diagnostics_cover_both_attempt_types(self):
        for unit in (unit_name(4), Attempt(4, "integrate:example/project").unit):
            with self.subTest(unit=unit):
                noisy = subprocess.CompletedProcess([], 0, "ActiveState=fixture secret\nUser=ignored\nJob=0\n")
                queued = subprocess.CompletedProcess([], 0, f"Id={unit}\nLoadState=loaded\nActiveState=inactive\nJob=42\n")
                missing = subprocess.CompletedProcess([], 0, "ActiveState=inactive\n")
                stopped = subprocess.CompletedProcess([], 0, f"Id={unit}\nLoadState=loaded\nActiveState=inactive\nJob=0\n")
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

    def test_uncaptured_output_is_read_and_dropped_after_its_start_line(self):
        # Every run writes its start line once the guard's traps are in place; a caller that wants no output gets
        # none, and the unit's own exit status is kept.
        spawn = Mock(side_effect=emitting(b"secret diagnostics", code=1))
        units = Units(result="exit-code", status=125)
        result = run_transient("fixture", ("MemoryMax=1G",), ("/usr/bin/echo", "${HOME}", "a b"), 2, spawn=spawn,
                               run=units)
        args, options = spawn.call_args
        (argv,) = args
        self.assertEqual((result.status, result.exit_code, result.result), ("exited", 125, "exit-code"))
        self.assertEqual(argv[-3:], ("/usr/bin/echo", "$${HOME}", "a b"))
        guarded = ("/bin/sh", "-c", engineer_systemd.REACHED.replace("$", "$$"))
        self.assertEqual(argv[argv.index("--") + 1:][:3], guarded)
        self.assertNotIn("--collect", argv, "the unit stays until its verdict is read")
        self.assertIn("--property=RuntimeMaxSec=2s", argv)
        self.assertIn("--property=MemoryMax=1G", argv)
        for prop in BOUNDED_UNIT:
            self.assertIn(f"--property={prop}", argv)
        self.assertEqual((options["stdout"], options["stderr"]), (subprocess.PIPE, subprocess.STDOUT))
        self.assertEqual(set(options["env"]), {"PATH", "LANG"})
        unit = unit_of(spawn)
        self.assertEqual(units.verbs, [("show", unit), ("reset-failed", unit)])
        # Without its start line, no run is taken for one, whatever its client says.
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(started=False), run=Units())
        self.assertEqual(result.status, "launchFailed")

    def test_a_start_cancelled_or_failed_before_it_ran_is_never_a_result(self):
        # Sol P1, Opus P2-1: a start job that failed (a dependency) or was cancelled leaves the unit inactive with
        # no job, the default Result=success and no main process (ExecMainCode=0). Its client fails.
        for capture in (None, list().append):
            for started in (True, False):
                with self.subTest(captured=capture is not None, started=started):
                    units = Units()
                    spawn = emitting(started=started, code=1)
                    launched = Mock(side_effect=lambda argv, **o: units.cancelled(unit_in(argv)) or spawn(argv, **o))
                    result = run_transient("fixture", (), ("true",), 2, spawn=launched, run=units, capture=capture)
                    self.assertEqual((result.status, result.exit_code), ("launchFailed", None))
        # A success whose main process did not exit 0, or whose client did not, is no success either.
        for status, client in ((3, 0), (0, 1)):
            with self.subTest(status=status, client=client):
                result = run_transient("fixture", (), ("true",), 2, spawn=emitting(code=client),
                                       run=Units(result="success", status=status, active="inactive"))
                self.assertEqual((result.status, result.exit_code), ("launchFailed", None))

    def test_an_explicit_not_found_reply_is_a_collected_unit_whatever_systemctls_status(self):
        # systemctl may exit 4 with a complete not-found block: the unit was collected, which only a success is.
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(), run=Units(not_found_exit=4))
        self.assertEqual((result.status, result.exit_code), ("exited", 0))
        # Exit 4 with anything but a complete block for this unit is not known, and the unit is stopped.
        def other(*argv, timeout=8, capture=False):
            if argv[1] == "show":
                return subprocess.CompletedProcess(argv, 4, "Id=another.service\nLoadState=not-found\n"
                                                            "ActiveState=inactive\nJob=\n")
            return subprocess.CompletedProcess(argv, 0, "")
        with self.assertRaisesRegex(OSError, "Could not confirm unit stopped"):
            run_transient("fixture", (), ("true",), 2, spawn=emitting(), run=other)

    def test_capture_delivers_both_streams_after_the_units_start_line(self):
        chunks = []
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(b"out", b"err"), run=Units(),
                               capture=chunks.append)
        self.assertEqual((result.status, result.exit_code), ("exited", 0))
        self.assertEqual(b"".join(chunks), b"outerr")

    def test_a_setup_failure_is_never_the_commands_exit_status(self):
        # systemd exits 203 when it cannot start the command; a command may exit 203 itself. Only a unit whose
        # start line arrived ran its command.
        for started, expected in ((False, ("launchFailed", None, "exit-code")), (True, ("exited", 203, "exit-code"))):
            with self.subTest(started=started):
                chunks = []
                spawn = emitting(b"Failed to execute: fixture\n", started=started, code=203)
                result = run_transient("fixture", (), ("true",), 2, spawn=spawn, capture=chunks.append,
                                       run=Units(result="exit-code", status=203))
                self.assertEqual((result.status, result.exit_code, result.result), expected)
                self.assertEqual(b"".join(chunks), b"Failed to execute: fixture\n")
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(started=False), capture=list().append,
                               run=Units())
        self.assertEqual(result.status, "launchFailed", "collected, but its command never started")

    def test_the_units_result_and_main_code_name_timeouts_signals_and_refusals(self):
        for result, code, status, expected in (
                ("timeout", "2", 15, ("timedOut", None)), ("signal", "2", 9, ("exited", 137)),
                ("core-dump", "3", 11, ("exited", 139)),
                # systemd records a death by SIGTERM, SIGINT, SIGHUP or SIGPIPE as success: ExecMainCode tells.
                ("success", "2", 13, ("exited", 141)),
                # A worker killed for memory: the main process's own status is no signal, and none is invented.
                ("oom-kill", "1", 0, ("failed", None)),
                ("success", "1", 0, ("exited", 0)), ("exit-code", "1", 3, ("exited", 3)),
                # A stop command (ExecStopPost=) that failed or ran out of time after a command that exited 0:
                # the main process's status is 0, the unit's Result is not success, and that is never exit 0.
                ("exit-code", "1", 0, ("failed", None)), ("timeout", "1", 0, ("timedOut", None)),
                ("resources", "1", 0, ("launchFailed", None)), ("start-limit-hit", "1", 0, ("launchFailed", None))):
            with self.subTest(result=result, code=code):
                client = 0 if result == "success" else 1
                outcome = run_transient("fixture", (), ("true",), 2, spawn=emitting(code=client),
                                        capture=list().append, run=Units(result=result, status=status, code=code))
                self.assertEqual((outcome.status, outcome.exit_code, outcome.result), (*expected, result))
        # Gone without a record: only a successful unit is collected, and systemd-run said so.
        for code, expected in ((0, ("exited", 0)), (1, ("launchFailed", None))):
            with self.subTest(collected=code):
                outcome = run_transient("fixture", (), ("true",), 2, spawn=emitting(code=code), capture=list().append,
                                        run=Units())
                self.assertEqual((outcome.status, outcome.exit_code), expected)

    def test_a_command_killed_by_a_clean_signal_fails_its_unit_and_is_never_exit_0(self):
        # The unit's main process is the GUARDED shell, run here for real: a command killed by SIGTERM, SIGINT,
        # SIGHUP or SIGPIPE, or the shell itself sent one, exits 128 + the signal, which systemd records as a failure
        # (Result=exit-code) and keeps, instead of a success it collects as soon as the client lets go.
        for script, marker in ((engineer_systemd.REACHED, "start"),):
            for signal, status in (("TERM", 143), ("INT", 130), ("HUP", 129), ("PIPE", 141)):
                with self.subTest(script=marker, signal=signal):
                    killed = subprocess.run(("/bin/sh", "-c", script, marker, "/bin/sh", "-c", f"kill -{signal} $$"),
                                            capture_output=True, text=True)
                    self.assertEqual(killed.returncode, status)
                    # A signal to the shell itself while the command runs (systemd's own stop signals every process).
                    shell = subprocess.run(("/bin/sh", "-c", script, marker, "/bin/sh", "-c",
                                            f"kill -{signal} $PPID; sleep 0.2"), capture_output=True, text=True)
                    self.assertEqual(shell.returncode, status)
                    self.assertEqual(killed.stdout, "start\n")
        done = subprocess.run(("/bin/sh", "-c", engineer_systemd.REACHED, "start", "/bin/sh", "-c", "exit 7"))
        self.assertEqual(done.returncode, 7)
        # Through the launcher: systemd-run propagates 143, and the failed unit is still there to read.
        units = Units()
        spawn = emitting(code=143)
        launched = Mock(side_effect=lambda argv, **options: units.ended(unit_in(argv), 143) or spawn(argv, **options))
        outcome = run_transient("fixture", (), ("true",), 2, spawn=launched, capture=list().append, run=units)
        self.assertEqual((outcome.status, outcome.exit_code, outcome.result), ("exited", 143, "exit-code"))
        argv = launched.call_args.args[0]
        self.assertEqual(argv[argv.index("--") + 1:][:3], ("/bin/sh", "-c", engineer_systemd.REACHED.replace("$", "$$")))

    def test_a_signal_before_the_guards_traps_is_never_a_start(self):
        # Sol P2: SIGTERM before the shell has set its traps is a clean death systemd records as success, and the
        # unit is collected. The start line is written only after the traps, so that run has none: launchFailed,
        # captured or not, though its client exits 0 and systemd has no record left.
        early = subprocess.run(("/bin/sh", "-c", "kill -TERM $$; " + engineer_systemd.REACHED, "start", "true"),
                               capture_output=True, text=True)
        self.assertEqual((early.returncode, early.stdout), (-15, ""), "killed cleanly, with no start line")
        for capture in (None, list().append):
            with self.subTest(captured=capture is not None):
                result = run_transient("fixture", (), ("true",), 2, spawn=emitting(started=False), run=Units(),
                                       capture=capture)
                self.assertEqual(result.status, "launchFailed")

    def test_a_late_client_keeps_the_verdict_of_a_unit_that_already_ended_failed_or_successful(self):
        # The verdict is read while the late client still holds the unit, so even a successful one is still there.
        for status, expected in ((1, ("exited", 1, "exit-code")), (0, ("exited", 0, "success"))):
            with self.subTest(status=status), stalled_reads():
                units = Units()
                spawn, child = stalled(lambda unit: units.ended(unit, status, held=True))
                result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=units)
                self.assertEqual((result.status, result.exit_code, result.result), expected)
                self.assertEqual(units.stopped("stop"), [], "an ended unit is not stopped")
                child.kill.assert_called_once_with()

    def test_a_unit_still_running_or_queued_is_stopped_and_has_no_result_yet(self):
        # At the client's deadline: timedOut. After a client that died early: launchFailed, never its default
        # Result=success, which a start still queued shows too, inactive, though it never ran. Either way no
        # unitResult, as the unit has none yet, and the stop replaces a queued start and is confirmed.
        for state, late, expected in (("running", True, "timedOut"), ("running", False, "launchFailed"),
                                      ("queued", True, "timedOut"), ("queued", False, "launchFailed")):
            with self.subTest(state=state, late=late):
                units = Units()
                if late:
                    spawn, _ = stalled(lambda unit: getattr(units, state)(unit))
                    with stalled_reads():
                        result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=units)
                else:
                    spawn = Mock(side_effect=lambda argv, **o: getattr(units, state)(unit_in(argv))
                                 or emitting()(argv, **o))
                    result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=units)
                self.assertEqual((result.status, result.exit_code, result.result), (expected, None, None))
                unit = unit_of(spawn)
                self.assertEqual(units.verbs, [("show", unit), ("show", unit), ("stop", unit), ("show", unit),
                                               ("reset-failed", unit)])
                self.assertIn((SYSTEMCTL, "stop", "--job-mode=replace", "--", unit), units.commands)

    def test_missing_unit_id_cannot_confirm_collection(self):
        def incomplete(*argv, **kwargs):
            if argv[1] == "show" and "ExecMainCode" in argv[2]:
                return subprocess.CompletedProcess(argv, 4, "LoadState=not-found\nActiveState=inactive\nJob=0\n")
            return Units()(*argv, **kwargs)

        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(), run=incomplete)
        self.assertEqual(result.status, "launchFailed")

    def test_late_start_is_stopped_after_client_is_reaped(self):
        units = Units()
        spawn, child = stalled(started=False)
        child.wait.side_effect = lambda: units.queued(unit_of(spawn))
        with stalled_reads():
            run_transient("fixture", (), ("true",), 2, spawn=spawn, run=units)
        unit = unit_of(spawn)
        self.assertIn(("stop", unit), units.verbs)
        self.assertIn(("show", unit), units.verbs[units.verbs.index(("stop", unit)) + 1:])

    def test_an_unknown_verdict_is_never_a_result_and_its_unit_is_stopped(self):
        # A failed query is not a unit systemd no longer has: the client's exit 0 is not taken for a success.
        units = Units(result="success", status=0, active="inactive", unknown=1)
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(), run=units)
        self.assertEqual((result.status, result.exit_code, result.result), ("launchFailed", None, None))
        # When the stop cannot be confirmed either, the launcher says so rather than report anything.
        units = Units(result="success", status=0, active="inactive", unknown=99)
        spawn = Mock(side_effect=emitting())
        with self.assertRaisesRegex(OSError, "Could not confirm unit stopped"):
            run_transient("fixture", (), ("true",), 2, spawn=spawn, run=units)
        self.assertEqual(units.stopped("stop"), [unit_of(spawn)] * 2)
        # A unit gone with no exit from its client: no evidence either way.
        with stalled_reads():
            spawn, _ = stalled()
            result = run_transient("fixture", (), ("true",), 2, spawn=spawn, run=Units())
        self.assertEqual((result.status, result.result), ("launchFailed", None))

    def test_buffered_output_is_delivered_on_every_path(self):
        # A start line cut short when a stalled client is killed is still passed on, as the client's own output.
        chunks = []
        result = run_transient("fixture", (), ("true",), 2, spawn=emitting(b"partial", started=False, code=1),
                               capture=chunks.append, run=Units(active="active", result="success"))
        self.assertEqual(result.status, "launchFailed")
        self.assertEqual(b"".join(chunks), b"partial")

    def test_launch_failure_controls_no_unit(self):
        units = Units()
        result = run_transient("fixture", (), ("true",), 2, spawn=Mock(side_effect=FileNotFoundError()), run=units)
        self.assertEqual((result.status, result.exit_code), ("launchFailed", None))
        self.assertEqual(units.verbs, [])

    def test_update_writers_are_tagged_and_verification_is_invocation_scoped(self):
        invocation = "1" * 32
        prefix = engineer_systemd.writer_prefix(invocation)
        slice_unit = engineer_systemd.writer_slice(invocation)
        spawn = Mock(side_effect=emitting())
        with patch.dict(os.environ, {"INVOCATION_ID": invocation}):
            run_transient("fixture", (f"PartOf={engineer_systemd.UPDATE}",), ("true",), 2, spawn=spawn, run=Units())
        self.assertTrue(any(arg.startswith(f"--unit={prefix}-") for arg in spawn.call_args.args[0]))
        self.assertIn(f"--property=Slice={slice_unit}", spawn.call_args.args[0])
        root = Mock()
        with patch.dict(os.environ, {"INVOCATION_ID": invocation, "SUBSPACE_ENGINEER_UPDATE": "1"}):
            engineer_systemd.transient(root, "stable-fixture-repair.service", ("true",), stderr="null")
        self.assertIn(f"--property=Slice={slice_unit}", root.call_args.args)
        active = f"{prefix}-{'a' * 32}.service"
        queued = f"{prefix}-{'b' * 32}.service"
        unrelated = f"{engineer_systemd.writer_prefix('2' * 32)}-{'c' * 32}.service"
        reads = iter((f"{active} loaded active running\n{unrelated} loaded active running\n{slice_unit} loaded active active\n",
                      f"17 {queued} start waiting\n"))

        def fake(*argv, **_):
            self.assertIn(argv[1], ("list-units", "list-jobs"))
            return subprocess.CompletedProcess(argv, 0, next(reads))

        self.assertEqual(engineer_systemd.update_writers(invocation, fake), [active, queued, slice_unit])

    def test_caller_cannot_override_the_baseline_or_set_unlisted_properties(self):
        spawn = Mock()
        for property, message in (("MemorySwapMax=infinity", "overrides the baseline"),
                                  ("SendSIGKILL=no", "overrides the baseline"),
                                  ("RuntimeMaxSec=infinity", "overrides the baseline"),
                                  ("TimeoutStopFailureMode=abort", "not allowlisted"),
                                  ("AppArmorProfile=unconfined", "not allowlisted"),
                                  ("ExecStop=/bin/true", "not allowlisted"), ("MemoryMax", "not allowlisted")):
            with self.subTest(property=property), self.assertRaisesRegex(ValueError, message):
                run_transient("fixture", (property,), ("true",), 2, spawn=spawn)
        with self.assertRaisesRegex(ValueError, "Unknown transient unit profile"):
            run_transient("fixture", (), ("true",), 2, spawn=spawn, profile="unconfined")
        spawn.assert_not_called()
        self.assertFalse(engineer_systemd.UNIT_PROPERTIES & engineer_systemd.MANAGED_LIMITS)


if __name__ == "__main__":
    unittest.main()
