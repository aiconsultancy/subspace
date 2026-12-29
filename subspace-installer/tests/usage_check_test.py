#!/usr/bin/env python3
"""The first quota reading after an install (runtime.py check-usage-collection): it only ever warns, within its time
limit, about a reading that published nothing and about a guard state file that Stargate's snapshot mode refuses."""

from io import StringIO
import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from install_restore_test import calls_of, restore_file  # noqa: E402
import install_trace  # noqa: E402
import runtime  # noqa: E402

TREE = Path(__file__).resolve().parents[1]
COLLECTOR = runtime.USAGE_COLLECTOR_UNITS[0]
CHECK = ["<root>/opt/lib/runtime.py", "check-usage-collection"]
GOOD = {"accounts": [{"provider": "claude", "status": "ok", "observedAt": 1, "windows": []},
                     {"provider": "codex", "status": "unavailable", "observedAt": 1, "windows": []}]}
LINE = 'timeout --kill-after=5 60 python3 "$app/lib/runtime.py" check-usage-collection || true'
USER = pwd.getpwuid(os.getuid()).pw_name


class FirstUsageCollection(unittest.TestCase):
    """After the cutover, a fleet with the collector checks that one run published the proxy's account list, and the
    guard's state file and the directories above it, and only ever warns."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.units = self.root / "units"
        self.units.write_text(f"subspace-fleet-proxy.service\n{COLLECTOR}\nsubspace-fleet-usage-collect.timer\n")
        self.snapshot = self.root / "balances.json"
        # Everything Stargate's walk sees lies in this folder, owned by this account as the gateway's user.
        self.state = self.root / "state"
        self.state.mkdir(mode=0o755)
        record = [runtime.GatewayCheck(USER, str(runtime.ETC / "gateway.json"))]
        for name, value in (("UNITS", self.units), ("USAGE_SNAPSHOT", self.snapshot), ("STATE", self.state),
                            ("FILESYSTEM_ROOT", self.root), ("gateway_record", Mock(return_value=record))):
            patcher = patch.object(runtime, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def check(self, *runs):
        """check_usage_collection's result and stderr, the nth systemctl start doing runs[n] (or the last one): a
        return code, after writing its snapshot if it is a callable, or an exception to raise. Each start uses up a
        second of simulated time, or its whole timeout when it never returns."""
        now, calls = [0.0], []

        def run(argv, **options):
            calls.append((argv, options["timeout"]))
            outcome = runs[min(len(calls), len(runs)) - 1]
            if isinstance(outcome, subprocess.TimeoutExpired):
                now[0] += options["timeout"]
                raise outcome
            now[0] += 1
            if isinstance(outcome, BaseException):
                raise outcome
            if callable(outcome):
                outcome = outcome()
            return subprocess.CompletedProcess(argv, outcome)

        def sleep(seconds):
            now[0] += seconds

        error = StringIO()
        with patch.object(sys, "stderr", error):
            result = runtime.check_usage_collection(run=run, clock=lambda: now[0], sleep=sleep)
        self.calls, self.elapsed = calls, now[0]
        return result, error.getvalue()

    def write(self, value=GOOD, *, raw=None):
        def publish():
            # As Stargate publishes: a new file renamed into place.
            staged = self.snapshot.with_suffix(".tmp")
            staged.write_bytes(raw if raw is not None else json.dumps(value).encode())
            staged.replace(self.snapshot)
            return 0
        return publish

    def assert_warned(self, outcome):
        self.assertEqual(outcome, (False, runtime.USAGE_CHECK_WARNING + "\n"))
        self.assertLessEqual(self.elapsed, runtime.USAGE_CHECK_SECONDS + runtime.USAGE_CHECK_RETRY)

    def test_a_published_account_list_is_silent(self):
        self.assertEqual(self.check(self.write()), (True, ""))
        self.assertEqual(self.calls[0][0], ["systemctl", "start", "--", COLLECTOR])

    def test_a_provider_without_an_account_or_only_unavailable_entries_still_count(self):
        fresh = {"accounts": [{"provider": "codex", "status": "unavailable", "observedAt": 1, "windows": []}]}
        self.assertEqual(self.check(self.write(fresh)), (True, ""))
        # Signed in, but every request to the providers failed: the proxy's list was read, as v0.57.0 also accepted.
        failing = {"accounts": [{**entry, "status": "unavailable"} for entry in GOOD["accounts"]]}
        self.assertEqual(self.check(self.write(failing)), (True, ""))

    def test_one_miss_then_a_published_list_is_silent(self):
        self.assertEqual(self.check(self.write({"accounts": []}), self.write()), (True, ""))
        self.assertEqual(len(self.calls), 2)

    def test_every_unpublished_reading_warns_once_at_the_end(self):
        def link():
            target = self.root / "target.json"
            target.write_text(json.dumps(GOOD))
            self.snapshot.unlink(missing_ok=True)
            self.snapshot.symlink_to(target)
            return 0

        cases = {"a failed start": 1, "a start that never returns": subprocess.TimeoutExpired("systemctl", 45),
                 "systemctl missing": FileNotFoundError("systemctl"),
                 "a whole reading that failed": self.write({"status": "unavailable", "accounts": []}),
                 "a link": link, "a malformed file": self.write(raw=b"{not json"),
                 "no accounts list": self.write({"pluginAccounts": []}), "not an object": self.write([GOOD]),
                 "an oversized file": self.write(raw=b" " * runtime.USAGE_SNAPSHOT_LIMIT + json.dumps(GOOD).encode()),
                 "no snapshot at all": 0}
        for name, outcome in cases.items():
            with self.subTest(name):
                self.snapshot.unlink(missing_ok=True)
                self.assert_warned(self.check(outcome))
                self.assertTrue(all(timeout <= runtime.USAGE_CHECK_SECONDS for _, timeout in self.calls))

    def test_a_snapshot_the_run_did_not_replace_is_not_published(self):
        # Left from before the install, or written by a timer run whose temporary file our start joined.
        self.write()()
        self.assert_warned(self.check(0))

    def test_the_state_file_and_the_directories_above_it(self):
        state = runtime.usage_guard_file()
        file = runtime.USAGE_STATE_WARNING.format(path=state) + "\n"

        def directory(path):
            return runtime.USAGE_STATE_DIRECTORY_WARNING.format(path=path) + "\n"

        def regular():
            state.parent.mkdir(mode=0o755)
            state.write_text("{}\n")

        def symlink():
            state.parent.mkdir(mode=0o755)
            (self.root / "target.json").write_text("{}\n")
            state.symlink_to(self.root / "target.json")

        def hard_link():
            regular()
            os.link(state, self.root / "other.json")

        def linked_directory():
            # As when /var/lib moved to another disk behind a symbolic link.
            (self.root / "elsewhere").mkdir(mode=0o755)
            state.parent.symlink_to(self.root / "elsewhere")

        def writable(path, mode):
            def prepare():
                state.parent.mkdir(mode=0o755)
                path.chmod(mode)
            return prepare

        cases = {  # name: (prepare, the collector's run, expected stderr)
            "missing file and directory": (lambda: None, self.write(), ""),
            "missing file": (lambda: state.parent.mkdir(mode=0o755), self.write(), ""),
            "regular": (regular, self.write(), ""),
            "symlink": (symlink, self.write(), file),
            "hard link": (hard_link, self.write(), file),
            "a directory that is a symbolic link": (linked_directory, self.write(), directory(state.parent)),
            "a group-writable directory": (writable(state.parent, 0o775), self.write(), directory(state.parent)),
            "a world-writable parent": (writable(self.state, 0o757), self.write(), directory(self.state)),
            "both warnings": (symlink, 1, runtime.USAGE_CHECK_WARNING + "\n" + file),
        }
        for name, (prepare, outcome, expected) in cases.items():
            with self.subTest(name):
                self.state.chmod(0o755)
                subprocess.run(["rm", "-rf", "--", str(state.parent), *(str(self.root / leftover) for leftover in
                                ("target.json", "other.json", "elsewhere"))], check=True)
                prepare()
                self.assertEqual(self.check(outcome)[1], expected)
        self.state.chmod(0o755)
        with self.subTest("a directory owned by another account"), \
                patch.object(runtime.pwd, "getpwnam", return_value=Mock(pw_uid=os.getuid() + 1)):
            self.assertEqual(self.check(self.write())[1], directory(self.root))
        subprocess.run(["rm", "-rf", "--", str(state.parent)], check=True)
        symlink()
        real_lstat = Path.lstat

        def denied(path):
            # As for an account that cannot look into the state directory, whoever runs the test.
            if path == state.parent:
                raise PermissionError(13, "Permission denied", str(path))
            return real_lstat(path)

        with self.subTest("lstat raises PermissionError"), patch.object(Path, "lstat", denied):
            self.assertEqual(self.check(self.write()), (True, ""))
        with self.subTest("no gateway record"), patch.object(runtime, "gateway_record", return_value=None):
            self.assertEqual(self.check(self.write()), (True, ""))
        with self.subTest("no collector"):
            self.units.write_text("subspace-fleet-proxy.service\n")
            self.assertEqual(self.check(AssertionError("started")), (True, ""))

    def test_without_the_collector_nothing_runs(self):
        self.units.write_text("subspace-fleet-proxy.service\n")
        self.assertEqual(self.check(AssertionError("started")), (True, ""))
        self.units.unlink()
        self.assertEqual(self.check(AssertionError("started")), (True, ""))

    def install_line(self, systemctl, *, limit="2", check_seconds=1):
        """A program that runs install.sh's own line, with its time limit shortened to limit seconds, against a
        stand-in for the installed runtime.py: the real one, its paths in this folder, and a recording systemctl."""
        line = next(text.strip() for text in (TREE / "install.sh").read_text().splitlines()
                    if "check-usage-collection" in text and not text.lstrip().startswith("#"))
        self.assertEqual(line, LINE)
        app = self.root / "app"
        (app / "lib").mkdir(parents=True, exist_ok=True)
        (app / "lib/runtime.py").write_text(
            f"import sys; sys.path[0] = {str(TREE / 'lib')!r}\nimport runtime\nfrom pathlib import Path\n"
            f"runtime.UNITS = Path({str(self.units)!r}); runtime.USAGE_SNAPSHOT = Path({str(self.snapshot)!r})\n"
            f"runtime.STATE = Path({str(self.state)!r}); runtime.FILESYSTEM_ROOT = Path({str(self.root)!r})\n"
            f"runtime.gateway_record = lambda: None\nruntime.USAGE_CHECK_SECONDS = {check_seconds}\n"
            "runtime.main(sys.argv[1:])\n")
        stubs = self.root / "bin"
        stubs.mkdir(exist_ok=True)
        (stubs / "systemctl").write_text(f"#!/bin/sh\necho \"$$ $*\" >> {self.root / 'systemctl-calls'}\n{systemctl}\n")
        (stubs / "systemctl").chmod(0o755)
        (self.root / "systemctl-calls").unlink(missing_ok=True)
        shortened = line.replace("--kill-after=5 60", f"--kill-after=1 {limit}")
        env = {"PATH": f"{stubs}:{Path(sys.executable).parent}:/usr/bin:/bin"}
        return f"set -euo pipefail\napp={app}\n{shortened}\necho installed\n", env

    def systemctl_calls(self):
        return [line.split(" ", 1) for line in (self.root / "systemctl-calls").read_text().splitlines()]

    def test_install_sh_s_own_line_never_fails_with_standard_error_closed_or_full(self):
        program, env = self.install_line("exit 1")
        for close in ("", "exec 2>&-", "exec 2>/dev/full"):
            with self.subTest(close or "a pipe"):
                (self.root / "systemctl-calls").unlink(missing_ok=True)
                result = subprocess.run(["bash", "-c", close + "\n" + program], capture_output=True, text=True,
                                        timeout=60, env=env)
                self.assertEqual([call[1] for call in self.systemctl_calls()], [f"start -- {COLLECTOR}"],
                                 "only the fixture's systemctl ran")
                self.assertEqual((result.returncode, result.stdout), (0, "installed\n"), result.stderr)
                self.assertEqual(result.stderr, "" if close else runtime.USAGE_CHECK_WARNING + "\n")

    def test_the_time_limit_ends_a_stuck_systemctl_and_a_warning_nobody_reads(self):
        # The stuck systemctl outlives the check's own limit, which is longer than the line's; the second check ends
        # its tries at once and blocks writing its warning. Only the line's time limit can end either.
        for name, systemctl, check_seconds in (("a systemctl that never returns", "exec sleep 600", 30),
                                               ("a full standard error pipe", "exit 1", 1)):
            with self.subTest(name):
                program, env = self.install_line(systemctl, check_seconds=check_seconds)
                (self.root / "systemctl-calls").unlink(missing_ok=True)
                read, write = os.pipe()
                os.set_blocking(write, False)
                try:
                    while True:  # Fill the pipe; nobody ever reads it.
                        os.write(write, b"x" * 4096)
                except BlockingIOError:
                    pass
                os.set_blocking(write, True)
                started = time.monotonic()
                with os.fdopen(read, "rb"):
                    result = subprocess.run(["bash", "-c", program], stdin=subprocess.DEVNULL,
                                            stdout=subprocess.PIPE, stderr=write, text=True, timeout=60, env=env,
                                            start_new_session=True)  # No terminal, as under install.sh's caller.
                    os.close(write)
                self.assertLess(time.monotonic() - started, 15)
                self.assertGreaterEqual(time.monotonic() - started, 2, "ended by the line's time limit")
                self.assertEqual((result.returncode, result.stdout), (0, "installed\n"))
                for pid, _ in self.systemctl_calls():
                    with self.assertRaises(ProcessLookupError, msg="the check's systemctl was ended with it"):
                        os.kill(int(pid), 0)

    def test_the_install_paths_that_run_it(self):
        environment = {"TRACE_UNITS": " ".join((*install_trace.UNITS, *runtime.USAGE_COLLECTOR_UNITS)),
                       "TRACE_ONESHOT": COLLECTOR}
        fleet = ["--config", "<root>/input/fleet.json"]
        paths = {  # name: (arguments, installed before, whether it checks)
            "fresh install": (["install", *fleet], False, True),
            "upgrade": (["upgrade"], True, True),
            "reapply": (["upgrade", "--reapply"], True, True),
            "restore": (["upgrade", "--restore", "<root>/restore/restore.json"], True, True),
            "--no-systemd": (["upgrade", "--no-systemd"], True, False),
            "dry run": (["upgrade", "--dry-run"], True, False),
        }
        for name, (arguments, installed, checks) in paths.items():
            with self.subTest(name):
                run = install_trace.install_run(TREE, arguments=arguments, installed=installed,
                                                environment=environment, before=restore_file)
                self.assertEqual(run["code"], 0, run["stderr"])
                calls = calls_of(run)
                checked = [index for index, call in enumerate(calls) if call[1:3] == CHECK]
                self.assertEqual(len(checked), int(checks))
                if checks:
                    activated = next(index for index, call in enumerate(calls) if "activate-stargate" in call)
                    self.assertGreater(checked[0], activated, "only once the gateway that reads the snapshot runs")
                # The oneshot has no [Install], as runtime renders it: it is never in the strict activation batch.
                self.assertFalse([call for call in calls if call[0] == "systemctl" and COLLECTOR in call])


if __name__ == "__main__":
    unittest.main()
