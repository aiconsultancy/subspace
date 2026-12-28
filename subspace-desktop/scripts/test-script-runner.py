#!/usr/bin/env python3
"""Bounded check that interrupting test-scripts.sh stops its fixture groups."""

import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("test-scripts.sh")
FIXTURE = re.compile(r"\$root/scripts/(test-[A-Za-z0-9_.-]+)")

PYTHON_STUB = """\
#!/usr/bin/env python3
import os, subprocess, sys
state = os.environ["RUNNER_TEST_STATE"]
child = subprocess.Popen([sys.executable, "-c",
    "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(300)"])
with open(os.path.join(state, f"proc.{os.getpid()}"), "w") as file:
    file.write(f"{os.getpid()} {child.pid}\\n")
open(os.path.join(state, f"started.{os.path.basename(__file__)}"), "w").close()
child.wait()
"""

SHELL_STUB = """\
#!/usr/bin/env bash
set -euo pipefail
state="${RUNNER_TEST_STATE:?}"
name="$(basename "$0")"
python3 -c 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(300)' &
child=$!
printf '%s\\n' "$$ $child" >"$state/proc.$$"
: >"$state/started.$name"
wait "$child"
"""

CALLER = """\
#!/usr/bin/env bash
set -u
state="$1"
runner="$2"
bash "$runner" >"$state/runner.log" 2>&1 &
runner_pid=$!
printf '%s\\n' "$runner_pid" >"$state/runner.pid"
status=0
wait "$runner_pid" || status=$?
printf '%s\\n' "$status" >"$state/runner.status"
printf 'alive\\n' >"$state/caller.alive"
sleep 60
"""


def wait_until(predicate, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


def process_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def recorded_pids(state):
    pids = set()
    for path in state.glob("proc.*"):
        try:
            pids.update(int(part) for part in path.read_text().split())
        except (OSError, ValueError):
            continue
    return pids


# Only POSIX has process groups and SIGTERM; Windows keeps the fixture passing.
@unittest.skipIf(os.name != "posix" or not hasattr(os, "killpg"), "uses POSIX process groups")
class ScriptRunnerSignalTests(unittest.TestCase):
    def test_runner_only_sigterm_stops_groups_without_harming_caller(self):
        fixture = Path(tempfile.mkdtemp(prefix="subspace-script-runner-test.", dir=os.environ.get("TMPDIR") or None))
        caller = None
        try:
            project = fixture / "project"
            scripts = project / "subspace-desktop" / "scripts"
            scripts.mkdir(parents=True)
            runner = scripts / RUNNER.name
            shutil.copy2(RUNNER, runner)
            names = sorted(set(FIXTURE.findall(runner.read_text())))
            self.assertIn("test-script-runner.py", names)
            for name in names:
                stub = scripts / name
                stub.write_text(PYTHON_STUB if stub.suffix == ".py" else SHELL_STUB)
            state = fixture / "state"
            tmp = fixture / "tmp"
            state.mkdir()
            tmp.mkdir()
            fake_bin = fixture / "bin"
            fake_bin.mkdir()
            rustup = fake_bin / "rustup"
            rustup.write_text("#!/bin/sh\nexit 1\n")
            rustup.chmod(0o755)
            caller_script = fixture / "caller.sh"
            caller_script.write_text(CALLER)
            env = os.environ.copy()
            env["PATH"] = f"{fake_bin}{os.pathsep}{env['PATH']}"
            env["TMPDIR"] = str(tmp)
            env["RUNNER_TEST_STATE"] = str(state)
            caller = subprocess.Popen(
                ["bash", str(caller_script), str(state), str(runner)],
                cwd=fixture, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True,
            )

            def four_groups_started():
                return len(list(state.glob("started.*"))) >= 4

            if not wait_until(lambda: (state / "runner.pid").exists() and four_groups_started(), 15):
                self.fail(f"runner did not start four groups:\n{(state / 'runner.log').read_text() if (state / 'runner.log').exists() else ''}")
            runner_pid = int((state / "runner.pid").read_text())
            pids = recorded_pids(state)
            self.assertGreaterEqual(len(pids), 8, "expected a fixture and nested child per group")

            os.kill(runner_pid, signal.SIGTERM)
            if not wait_until(lambda: (state / "caller.alive").exists(), 10):
                self.fail("runner did not finish within 10 seconds of SIGTERM")
            status = int((state / "runner.status").read_text())
            self.assertEqual(status, 143)
            self.assertIsNone(caller.poll(), "caller died with the runner")
            self.assertTrue(wait_until(lambda: not any(process_alive(pid) for pid in pids), 8),
                            f"fixture processes survived SIGTERM: {sorted(p for p in pids if process_alive(p))}")
            self.assertEqual(list(tmp.glob("subspace-script-tests.*")), [], "runner left its log folder behind")
        finally:
            pids = recorded_pids(fixture / "state") if (fixture / "state").is_dir() else set()
            for pid in pids:
                try:
                    pgid = os.getpgid(pid)
                except ProcessLookupError:
                    continue
                if pgid != os.getpgrp():
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            if caller is not None:
                try:
                    os.killpg(caller.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    caller.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            shutil.rmtree(fixture, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
