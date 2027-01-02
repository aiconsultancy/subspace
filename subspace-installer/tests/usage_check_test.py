#!/usr/bin/env python3
"""The first quota reading after an install (lib/usage_check.py, run by runtime.py check-usage-collection): it only
ever warns, within its time limit, about a reading that published nothing and about a guard state file or directory
that Stargate's snapshot mode refuses."""

from io import StringIO
import json
import os
from pathlib import Path
import signal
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
import usage_check  # noqa: E402

TREE = Path(__file__).resolve().parents[1]
COLLECTOR = runtime.USAGE_COLLECTOR_UNITS[0]
PROXY = "subspace-fleet-proxy.service"
CHECK = ["<root>/opt/lib/runtime.py", "check-usage-collection"]
GOOD = {"accounts": [{"provider": "claude", "status": "ok", "observedAt": 1, "windows": []},
                     {"provider": "codex", "status": "unavailable", "observedAt": 1, "windows": []}]}
LINE = 'python3 "$app/lib/runtime.py" check-usage-collection || true'
READING = usage_check.READING_WARNING.format(collector=COLLECTOR, proxy=PROXY) + "\n"
GATEWAY, OTHER = 54321, 12345  # Owners the stat results below report, whoever runs the tests.


def owned_by(uid, *paths):
    """An lstat that reports uid as the owner of paths, and the truth otherwise."""
    def lstat(path):
        info = os.lstat(path)
        if Path(path) not in paths:
            return info
        fields = list(info[:10])
        fields[4] = uid  # st_uid
        return os.stat_result(fields)
    return lstat


def ended(pid):
    """Whether a process has ended: gone, or a zombie waiting for its parent."""
    try:
        status = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return True
    return status.rsplit(")", 1)[1].split()[0] == "Z"


class UsageCheck(unittest.TestCase):
    """usage_check.check with paths in a test folder: one run that published the proxy's account list is silent; the
    state file and every directory above it follow Stargate's rule."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.snapshot = self.root / "balances.json"
        self.state = self.root / "state"
        self.state.mkdir(mode=0o755)
        self.guard = self.state / "usage-guard"
        self.state_file = self.guard / "quota.json"

    def check(self, *runs, lstat=os.lstat, gateway_uid=None):
        """check's result and stderr, the nth systemctl start doing runs[n] (or the last one): a return code, after
        writing its snapshot if it is a callable, or an exception to raise. Each start uses up a second of simulated
        time, or its whole timeout when it never returns. The directories are this folder's."""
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
            result = usage_check.check(
                collector=COLLECTOR, proxy=PROXY, snapshot=self.snapshot, state_file=self.state_file,
                directories=(self.root, self.state, self.guard),
                gateway_uid=os.getuid() if gateway_uid is None else gateway_uid,
                run=run, clock=lambda: now[0], sleep=sleep, lstat=lstat)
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
        self.assertEqual(outcome, (False, READING))
        self.assertLessEqual(self.elapsed, usage_check.SECONDS + usage_check.RETRY)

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
                 "an oversized file": self.write(raw=b" " * usage_check.SNAPSHOT_LIMIT + json.dumps(GOOD).encode()),
                 "no snapshot at all": 0}
        for name, outcome in cases.items():
            with self.subTest(name):
                self.snapshot.unlink(missing_ok=True)
                self.assert_warned(self.check(outcome))
                self.assertTrue(all(timeout <= usage_check.SECONDS for _, timeout in self.calls))

    def test_a_snapshot_the_run_did_not_replace_is_not_published(self):
        # Left from before the install, or written by a timer run whose temporary file our start joined.
        self.write()()
        self.assert_warned(self.check(0))

    def test_the_state_file_and_the_directories_above_it(self):
        file = usage_check.STATE_WARNING.format(path=self.state_file) + "\n"

        def directory(path):
            return usage_check.STATE_DIRECTORY_WARNING.format(path=path) + "\n"

        def regular():
            self.guard.mkdir(mode=0o755)
            self.state_file.write_text("{}\n")

        def symlink():
            self.guard.mkdir(mode=0o755)
            (self.root / "target.json").write_text("{}\n")
            self.state_file.symlink_to(self.root / "target.json")

        def hard_link():
            regular()
            os.link(self.state_file, self.root / "other.json")

        def linked_directory():
            # As when /var/lib moved to another disk behind a symbolic link.
            (self.root / "elsewhere").mkdir(mode=0o755)
            self.guard.symlink_to(self.root / "elsewhere")

        def writable(path, mode):
            def prepare():
                self.guard.mkdir(mode=0o755)
                path.chmod(mode)
            return prepare

        cases = {  # name: (prepare, the collector's run, expected stderr)
            "missing file and directory": (lambda: None, self.write(), ""),
            "missing file": (lambda: self.guard.mkdir(mode=0o755), self.write(), ""),
            "regular": (regular, self.write(), ""),
            "symlink": (symlink, self.write(), file),
            "hard link": (hard_link, self.write(), file),
            "a directory that is a symbolic link": (linked_directory, self.write(), directory(self.guard)),
            "a group-writable directory": (writable(self.guard, 0o775), self.write(), directory(self.guard)),
            "a world-writable parent": (writable(self.state, 0o757), self.write(), directory(self.state)),
            "both warnings": (symlink, 1, READING + file),
        }
        for name, (prepare, outcome, expected) in cases.items():
            with self.subTest(name):
                self.state.chmod(0o755)
                subprocess.run(["rm", "-rf", "--", str(self.guard), *(str(self.root / leftover) for leftover in
                                ("target.json", "other.json", "elsewhere"))], check=True)
                prepare()
                self.assertEqual(self.check(outcome)[1], expected)
        self.state.chmod(0o755)
        subprocess.run(["rm", "-rf", "--", str(self.guard)], check=True)
        symlink()
        everything = (self.root, self.state, self.guard)
        with self.subTest("a directory owned by another account"):
            lstat = owned_by(OTHER, *everything)
            self.assertEqual(self.check(self.write(), lstat=lstat, gateway_uid=GATEWAY)[1], directory(self.root))
        with self.subTest("root-owned directories with another gateway user"):
            # Root's directories are accepted for any gateway user: only the file is refused here.
            lstat = owned_by(0, *everything)
            self.assertEqual(self.check(self.write(), lstat=lstat, gateway_uid=GATEWAY)[1], file)
        with self.subTest("the gateway user's own directories"):
            lstat = owned_by(GATEWAY, *everything)
            self.assertEqual(self.check(self.write(), lstat=lstat, gateway_uid=GATEWAY)[1], file)

        def denied(path):
            # As for an account that cannot look into the state directory, whoever runs the test.
            if Path(path) == self.guard:
                raise PermissionError(13, "Permission denied", str(path))
            return os.lstat(path)

        with self.subTest("lstat raises PermissionError"):
            self.assertEqual(self.check(self.write(), lstat=denied), (True, ""))
        with self.subTest("no gateway user"):
            self.assertIsNone(usage_check.state_warning(self.state_file, everything, None))


class RuntimeVerb(unittest.TestCase):
    """runtime.py check-usage-collection passes the installed paths and the gateway's user in, when the collector is
    installed."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.units = Path(folder.name) / "units"
        self.state = Path(folder.name) / "state"
        record = [runtime.GatewayCheck("ss-fleet-gateway", str(runtime.ETC / "gateway.json"))]
        for name, value in (("UNITS", self.units), ("STATE", self.state),
                            ("gateway_record", Mock(return_value=record))):
            patcher = patch.object(runtime, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_it_passes_what_the_check_needs(self):
        self.units.write_text(f"{PROXY}\n{COLLECTOR}\nsubspace-fleet-usage-collect.timer\n")
        with patch.object(runtime.usage_check, "check", return_value=True) as check, \
                patch.object(runtime.pwd, "getpwnam", return_value=Mock(pw_uid=GATEWAY)) as getpwnam:
            self.assertTrue(runtime.check_usage_collection())
        getpwnam.assert_called_once_with("ss-fleet-gateway")
        state = self.state / "usage-guard" / "quota.json"
        check.assert_called_once_with(collector=COLLECTOR, proxy=PROXY, snapshot=runtime.USAGE_SNAPSHOT,
                                      state_file=state, directories=(*reversed(state.parent.parents), state.parent),
                                      gateway_uid=GATEWAY)
        self.assertEqual(check.call_args.kwargs["directories"][0], Path("/"))

    def test_an_unknown_gateway_user_means_no_state_check(self):
        self.units.write_text(f"{COLLECTOR}\n")
        with patch.object(runtime.usage_check, "check", return_value=True) as check, \
                patch.object(runtime, "gateway_record", side_effect=runtime.Invalid("unreadable")):
            runtime.check_usage_collection()
        self.assertIsNone(check.call_args.kwargs["gateway_uid"])

    def test_without_the_collector_nothing_runs(self):
        for units in (f"{PROXY}\n", None):
            with self.subTest(units=units), patch.object(runtime.usage_check, "check") as check:
                if units is None:
                    self.units.unlink(missing_ok=True)
                else:
                    self.units.write_text(units)
                self.assertTrue(runtime.check_usage_collection())
                check.assert_not_called()


class InstallLine(unittest.TestCase):
    """install.sh's own line, run against a stand-in for the installed runtime.py: the real one, its paths in a test
    folder, and a recording systemctl first on PATH."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.calls = self.root / "systemctl-calls"
        line = next(text.strip() for text in (TREE / "install.sh").read_text().splitlines()
                    if "check-usage-collection" in text and not text.lstrip().startswith("#"))
        self.assertEqual(line, LINE)

    def program(self, systemctl, *, seconds, limit):
        units = self.root / "units"
        units.write_text(f"{PROXY}\n{COLLECTOR}\n")
        app = self.root / "app"
        (app / "lib").mkdir(parents=True, exist_ok=True)
        (app / "lib/runtime.py").write_text(
            f"import sys; sys.path[0] = {str(TREE / 'lib')!r}\nimport runtime\nfrom pathlib import Path\n"
            f"runtime.UNITS = Path({str(units)!r})\n"
            f"runtime.USAGE_SNAPSHOT = Path({str(self.root / 'balances.json')!r})\n"
            f"runtime.STATE = Path({str(self.root / 'state')!r}); runtime.usage_gateway_uid = lambda: None\n"
            f"runtime.usage_check.SECONDS = {seconds}; runtime.usage_check.LIMIT = {limit}\n"
            "runtime.main(sys.argv[1:])\n")
        stubs = self.root / "bin"
        stubs.mkdir(exist_ok=True)
        (stubs / "systemctl").write_text(f'#!/bin/sh\necho "$$ $*" >> {self.calls}\n{systemctl}\n')
        (stubs / "systemctl").chmod(0o755)
        self.calls.unlink(missing_ok=True)
        env = {"PATH": f"{stubs}:{Path(sys.executable).parent}:/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1"}
        return f"set -euo pipefail\napp={app}\n{LINE}\necho installed\n", env

    def systemctl_calls(self):
        return [line.split(" ", 1) for line in self.calls.read_text().splitlines()] if self.calls.exists() else []

    def wait_for_systemctl(self, process):
        deadline = time.monotonic() + 60
        while not self.systemctl_calls():
            self.assertIsNone(process.poll(), "the line ended before its systemctl ran")
            self.assertLess(time.monotonic(), deadline, "systemctl never ran")
            time.sleep(0.05)
        return time.monotonic()

    def test_closed_or_full_standard_error_never_fails_it(self):
        program, env = self.program("exit 1", seconds=1, limit=120)  # Time is not the point here.
        for close in ("", "exec 2>&-", "exec 2>/dev/full"):
            with self.subTest(close or "a pipe"):
                self.calls.unlink(missing_ok=True)
                result = subprocess.run(["bash", "-c", close + "\n" + program], capture_output=True, text=True,
                                        timeout=120, env=env)
                self.assertEqual([call[1] for call in self.systemctl_calls()], [f"start -- {COLLECTOR}"],
                                 "only the fixture's systemctl ran")
                self.assertEqual((result.returncode, result.stdout), (0, "installed\n"), result.stderr)
                self.assertEqual(result.stderr, "" if close else READING)

    def run_line(self, program, env, *, stderr=subprocess.PIPE, interrupt=False):
        """(seconds from the stub's start to the line's end, stdout) for a line run without a terminal."""
        process = subprocess.Popen(["bash", "-c", program], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=stderr, env=env, text=True, start_new_session=True)
        try:
            started = self.wait_for_systemctl(process)
            if interrupt:
                os.killpg(process.pid, signal.SIGINT)  # Ctrl-C reaches the foreground process group.
            output = process.communicate(timeout=120)[0]
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        return time.monotonic() - started, output, process.returncode

    def test_a_warning_nobody_reads_ends_at_the_verb_s_own_limit(self):
        program, env = self.program("exit 1", seconds=1, limit=3)
        read, write = os.pipe()
        os.set_blocking(write, False)
        try:
            while True:  # Fill the pipe; nobody ever reads it.
                os.write(write, b"x" * 4096)
        except BlockingIOError:
            pass
        os.set_blocking(write, True)
        with os.fdopen(read, "rb"):
            try:
                seconds, output, code = self.run_line(program, env, stderr=write)
            finally:
                os.close(write)
        self.assertEqual((code, output), (0, "installed\n"))
        self.assertLess(seconds, 30, "the alarm ended the blocked warning")

    def test_a_systemctl_that_never_returns_is_ended_by_the_check(self):
        program, env = self.program("exec sleep 600", seconds=2, limit=120)
        seconds, output, code = self.run_line(program, env)
        self.assertEqual((code, output), (0, "installed\n"))
        self.assertLess(seconds, 30)
        for pid, _ in self.systemctl_calls():
            self.assertTrue(ended(int(pid)), "the check's systemctl was ended")

    def test_ctrl_c_ends_the_line_without_waiting_for_the_check(self):
        program, env = self.program("exec sleep 600", seconds=100, limit=120)
        seconds, _, code = self.run_line(program, env, interrupt=True)
        self.assertLess(seconds, 10, "the interrupt ended it, not the check's limits")
        self.assertNotEqual(code, 0, "the install script stops on Ctrl-C")
        for pid, _ in self.systemctl_calls():
            self.assertTrue(ended(int(pid)))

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
