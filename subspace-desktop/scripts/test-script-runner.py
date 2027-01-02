#!/usr/bin/env python3
"""Bounded checks for interrupting test-scripts.sh."""

import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("test-scripts.sh")
DESKTOP_SESSION_FIXTURE = RUNNER.with_name("test-desktop-session.sh")
DESKTOP_SESSION_HELPER = RUNNER.with_name("desktop-session.sh")
FIXTURE = re.compile(r"\$root/scripts/(test-[A-Za-z0-9_.-]+)")

PYTHON_STUB = """\
#!/usr/bin/env python3
import os, subprocess, sys
state = os.environ["RUNNER_TEST_STATE"]
child = subprocess.Popen([sys.executable, "-c",
    "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(300)"])
with open(os.path.join(state, f"proc.{os.getpid()}"), "w") as file:
    file.write(f"{os.getpid()} {child.pid} {os.getppid()}\\n")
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
printf '%s\\n' "$$ $child $PPID" >"$state/proc.$$"
: >"$state/started.$name"
wait "$child"
"""

CALLER = """\
#!/usr/bin/env bash
set -u
state="$1"
runner="$2"
printf '%s\\n' "$$" >"$state/caller.pid"
if [[ -n "${CALLER_GATE_FILE:-}" ]]; then
	: >"$state/caller.ready"
	while [[ ! -f "$CALLER_GATE_FILE" ]]; do sleep 0.05; done
fi
bash "$runner" >"$state/runner.log" 2>&1 &
runner_pid=$!
printf '%s\\n' "$runner_pid" >"$state/runner.pid"
status=0
wait "$runner_pid" || status=$?
printf '%s\\n' "$status" >"$state/runner.status"
printf 'alive\\n' >"$state/caller.alive"
sleep 60
"""

CLEANUPS = []
CLEANING = False
POSIX = (
    os.name == "posix"
    and hasattr(os, "killpg")
    and hasattr(signal, "SIGHUP")
    and hasattr(signal, "SIGINT")
    and hasattr(signal, "SIGTERM")
    and hasattr(signal, "SIGKILL")
    and hasattr(signal, "SIGSTOP")
)
SIGNALS = tuple(
    getattr(signal, name)
    for name in ("SIGHUP", "SIGINT", "SIGTERM")
    if hasattr(signal, name)
)


def register_cleanup(callback):
    CLEANUPS.append(callback)


def unregister_cleanup(callback):
    if callback in CLEANUPS:
        CLEANUPS.remove(callback)


def handle_signal(signum, _frame):
    global CLEANING
    if CLEANING:
        return
    CLEANING = True
    for sig in SIGNALS:
        signal.signal(sig, signal.SIG_IGN)
    for callback in list(CLEANUPS):
        try:
            callback()
        except Exception:
            pass
    os._exit(128 + signum)


def install_signal_handlers():
    if not POSIX:
        return
    for sig in SIGNALS:
        signal.signal(sig, handle_signal)


def block_signals():
    if not POSIX or not hasattr(signal, "pthread_sigmask"):
        return None
    return signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)


def restore_signals(previous):
    if previous is not None:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


def unblock_child_signals():
    signal.pthread_sigmask(signal.SIG_SETMASK, [])


CHILD_PREEXEC = (
    unblock_child_signals
    if POSIX and hasattr(signal, "pthread_sigmask")
    else None
)


def wait_until(predicate, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


def process_alive(pid):
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def group_alive(pgid):
    if pgid <= 1:
        return False
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def read_int(path):
    try:
        return int(path.read_text().strip())
    except (OSError, ValueError):
        return None


def read_first_int(path):
    try:
        return int(path.read_text().splitlines()[0].strip())
    except (OSError, ValueError, IndexError):
        return None


def recorded_pids(state):
    pids = set()
    if not state.is_dir():
        return pids
    for path in state.glob("proc.*"):
        try:
            pids.update(int(part) for part in path.read_text().split())
        except (OSError, ValueError):
            continue
    return pids


def kill_tree(pids):
    own = os.getpgrp()
    groups = {pid for pid in pids if pid > 1}
    for pid in list(pids):
        try:
            groups.add(os.getpgid(pid))
        except ProcessLookupError:
            pass
    for group in groups:
        if group != own:
            try:
                os.killpg(group, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    for pid in pids:
        if pid > 1 and pid != os.getpid():
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass


class Fixture:
    def __init__(self, *, root=None, ignore_term=False, gate=False):
        self.owns_root = root is None
        base = os.environ.get("TMPDIR") or None
        self.base = Path(root) if root else Path(tempfile.mkdtemp(prefix="subspace-script-runner-test.", dir=base))
        self.scripts = self.base / "project" / "subspace-desktop" / "scripts"
        self.scripts.mkdir(parents=True, exist_ok=True)
        self.state = self.base / "state"
        self.tmp = self.base / "tmp"
        self.bin = self.base / "bin"
        for directory in (self.state, self.tmp, self.bin):
            directory.mkdir()
        self.runner = self.scripts / RUNNER.name
        shutil.copy2(RUNNER, self.runner)
        if ignore_term:
            text = self.runner.read_text()
            marker = "group_packaging() {\n"
            assert marker in text
            self.runner.write_text(text.replace(marker, marker + "\ttrap '' TERM\n", 1))
        for name in sorted(set(FIXTURE.findall(self.runner.read_text()))):
            stub = self.scripts / name
            stub.write_text(PYTHON_STUB if stub.suffix == ".py" else SHELL_STUB)
        rustup = self.bin / "rustup"
        rustup.write_text("#!/bin/sh\nexit 1\n")
        rustup.chmod(0o755)
        self.caller_script = self.base / "caller.sh"
        self.caller_script.write_text(CALLER)
        self.gate = gate
        self.caller = None
        self.stopped = False
        self._cleanup_callback = self.force_stop

    def start(self):
        env = os.environ.copy()
        env["PATH"] = f"{self.bin}{os.pathsep}{env['PATH']}"
        env["TMPDIR"] = str(self.tmp)
        env["RUNNER_TEST_STATE"] = str(self.state)
        if self.gate:
            env["CALLER_GATE_FILE"] = str(self.state / "gate")
        previous = block_signals()
        try:
            self.caller = subprocess.Popen(
                ["bash", str(self.caller_script), str(self.state), str(self.runner)],
                cwd=self.base, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True, preexec_fn=CHILD_PREEXEC,
            )
            register_cleanup(self._cleanup_callback)
        finally:
            restore_signals(previous)

    def wait_started(self, timeout=15):
        return wait_until(
            lambda: (self.state / "runner.pid").exists()
            and len(list(self.state.glob("started.*"))) >= 4,
            timeout,
        )

    def runner_pid(self):
        return read_int(self.state / "runner.pid")

    def recorded_pids(self):
        return recorded_pids(self.state)

    def group_leaders(self):
        leaders = set()
        for path in self.state.glob("proc.*"):
            try:
                parts = [int(part) for part in path.read_text().split()]
            except (OSError, ValueError):
                continue
            if len(parts) == 3:
                leaders.add(parts[2])
        return leaders

    def _detached_alive(self, caller, pids):
        if caller is not None:
            if caller.poll() is None:
                return True
            if group_alive(caller.pid):
                return True
        return any(process_alive(pid) for pid in pids)

    def stop(self, grace=0.5):
        if self.stopped:
            return
        self.stopped = True
        unregister_cleanup(self._cleanup_callback)
        caller = self.caller
        pids = self.recorded_pids()
        if caller is not None:
            try:
                os.killpg(caller.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            if not self._detached_alive(caller, pids):
                break
            time.sleep(0.05)
        pids |= self.recorded_pids()
        if caller is not None:
            pids.add(caller.pid)
        kill_tree(pids)
        if caller is not None:
            try:
                caller.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        if self.owns_root:
            shutil.rmtree(self.base, ignore_errors=True)

    def force_stop(self):
        self.stop(grace=0.3)


def state_pids(base):
    state = base / "state"
    pids = recorded_pids(state)
    for name in ("caller.pid", "runner.pid"):
        pid = read_int(state / name)
        if pid is not None:
            pids.add(pid)
    return pids


def start_outer_fixture(gate):
    base = Path(tempfile.mkdtemp(prefix="subspace-script-runner-outer.", dir=os.environ.get("TMPDIR") or None))
    env = os.environ.copy()
    env["OUTER_FIXTURE_GATE"] = "1" if gate else "0"
    previous = block_signals()
    try:
        child = subprocess.Popen(
            [sys.executable, "-I", str(Path(__file__).resolve()), "--outer-fixture", str(base)],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True, preexec_fn=CHILD_PREEXEC,
        )

        def cleanup():
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            kill_tree(state_pids(base))

        register_cleanup(cleanup)
    finally:
        restore_signals(previous)
    return base, child, cleanup


@contextmanager
def running_outer_fixture(gate):
    base, child, cleanup = start_outer_fixture(gate)
    try:
        yield base, child
    finally:
        unregister_cleanup(cleanup)
        cleanup()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        shutil.rmtree(base, ignore_errors=True)


def run_outer_fixture(base):
    gate = os.environ.get("OUTER_FIXTURE_GATE") == "1"
    fixture = Fixture(root=base, gate=gate)
    fixture.start()
    (base / "fixture.ready").write_text("ready\n")
    time.sleep(30)
    fixture.stop()
    return 1


@unittest.skipUnless(POSIX, "uses POSIX process groups and signals")
class ScriptRunnerSignalTests(unittest.TestCase):
    def _caller_alive(self, fixture):
        return (fixture.state / "caller.alive").exists()

    def assert_fixture_stopped(self, fixture):
        pids = fixture.recorded_pids()
        self.assertTrue(wait_until(lambda: not any(process_alive(pid) for pid in pids), 8),
                        f"fixture processes survived: {sorted(pid for pid in pids if process_alive(pid))}")
        self.assertIsNone(fixture.caller.poll(), "caller died with the runner")

    def test_runner_only_sigterm_stops_groups_without_harming_caller(self):
        fixture = Fixture()
        try:
            fixture.start()
            self.assertTrue(fixture.wait_started(), "runner did not start four groups")
            os.kill(fixture.runner_pid(), signal.SIGTERM)
            self.assertTrue(wait_until(lambda: self._caller_alive(fixture), 10),
                            "runner did not finish within 10 seconds of SIGTERM")
            self.assertEqual(int((fixture.state / "runner.status").read_text()), 143)
            self.assert_fixture_stopped(fixture)
            self.assertEqual(list(fixture.tmp.glob("subspace-script-tests.*")), [], "runner left logs behind")
        finally:
            fixture.stop()

    def test_stopped_group_leader_does_not_hang_cleanup(self):
        fixture = Fixture()
        try:
            fixture.start()
            self.assertTrue(fixture.wait_started(), "runner did not start four groups")
            leaders = fixture.group_leaders()
            self.assertGreaterEqual(len(leaders), 4)
            for leader in leaders:
                os.kill(leader, signal.SIGSTOP)
            os.kill(fixture.runner_pid(), signal.SIGTERM)
            self.assertTrue(wait_until(lambda: self._caller_alive(fixture), 10),
                            "runner did not finish within 10 seconds with a stopped leader")
            self.assertEqual(int((fixture.state / "runner.status").read_text()), 143)
            self.assert_fixture_stopped(fixture)
        finally:
            fixture.stop()

    def test_term_ignoring_group_leader_does_not_hang_cleanup(self):
        fixture = Fixture(ignore_term=True)
        try:
            fixture.start()
            self.assertTrue(fixture.wait_started(), "runner did not start four groups")
            os.kill(fixture.runner_pid(), signal.SIGTERM)
            self.assertTrue(wait_until(lambda: self._caller_alive(fixture), 10),
                            "runner did not finish within 10 seconds with a TERM-ignoring leader")
            self.assertEqual(int((fixture.state / "runner.status").read_text()), 143)
            self.assert_fixture_stopped(fixture)
        finally:
            fixture.stop()

    def test_outer_interruption_cleans_startup_caller(self):
        with running_outer_fixture(gate=True) as (base, child):
            self.assertTrue(wait_until(
                lambda: (base / "fixture.ready").exists() and (base / "state" / "caller.ready").exists(), 15))
            caller_pid = read_int(base / "state" / "caller.pid")
            self.assertIsNotNone(caller_pid)
            self.assertFalse((base / "state" / "runner.pid").exists())
            os.killpg(child.pid, signal.SIGTERM)
            self.assertEqual(child.wait(timeout=10), 143)
            self.assertTrue(wait_until(lambda: not process_alive(caller_pid), 5),
                            "startup caller survived outer interruption")
            self.assertFalse(group_alive(caller_pid))

    def test_outer_interruption_cleans_running_fixture(self):
        with running_outer_fixture(gate=False) as (base, child):
            self.assertTrue(wait_until(
                lambda: (base / "fixture.ready").exists()
                and (base / "state" / "runner.pid").exists()
                and len(list((base / "state").glob("started.*"))) >= 4, 15))
            pids = state_pids(base)
            caller_pid = read_int(base / "state" / "caller.pid")
            os.killpg(child.pid, signal.SIGTERM)
            self.assertEqual(child.wait(timeout=10), 143)
            self.assertTrue(wait_until(lambda: not any(process_alive(pid) for pid in pids), 8),
                            f"detached processes survived: {sorted(pid for pid in pids if process_alive(pid))}")
            if caller_pid is not None:
                self.assertFalse(group_alive(caller_pid))


    def test_outer_runner_interruption_stops_stopped_desktop_session_mock(self):
        base = Path(tempfile.mkdtemp(prefix="subspace-desktop-session-runner.", dir=os.environ.get("TMPDIR") or None))
        project = base / "project" / "subspace-desktop" / "scripts"
        project.mkdir(parents=True)
        runner = project / RUNNER.name
        # The bootout below stays out on purpose, which must not use up the
        # steps that the runner waits before it kills a group.
        text = RUNNER.read_text()
        patience = "tries < 20"
        self.assertEqual(text.count(patience), 1)
        runner.write_text(text.replace(patience, "tries < 100"))
        for script in (DESKTOP_SESSION_FIXTURE, DESKTOP_SESSION_HELPER):
            shutil.copy2(script, project / script.name)
        quick_python = "#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n"
        quick_shell = "#!/usr/bin/env bash\nexit 0\n"
        for name in sorted(set(FIXTURE.findall(runner.read_text()))):
            if name == DESKTOP_SESSION_FIXTURE.name:
                continue
            stub = project / name
            stub.write_text(quick_python if stub.suffix == ".py" else quick_shell)
        wrappers = base / "bin"
        wrappers.mkdir()
        tmp = base / "tmp"
        tmp.mkdir()
        marker = base / "waiting"
        real_grep = shutil.which("grep")
        real_sleep = shutil.which("sleep")
        real_python = shutil.which("python3")
        real_rm = shutil.which("rm")
        uname = wrappers / "uname"
        uname.write_text("#!/bin/sh\necho Darwin\n")
        uname.chmod(0o755)
        rustup = wrappers / "rustup"
        rustup.write_text("#!/bin/sh\nexit 1\n")
        rustup.chmod(0o755)
        grep = wrappers / "grep"
        grep.write_text(
            "#!/bin/sh\n"
            'if [ "$1" = "-q" ] && [ "$2" = "started" ]; then\n'
            f'\t{shlex.quote(real_grep)} "$@" || exit 1\n'
            f"\t: >{shlex.quote(str(marker))}\n"
            f"\texec {shlex.quote(real_sleep)} 30\n"
            "fi\n"
            f'exec {shlex.quote(real_grep)} "$@"\n'
        )
        grep.chmod(0o755)
        # The interrupted helper's bootout stays out until the fixture removes
        # its folder, which it must not do before the helper has ended. So the
        # bootout gives up after 1.5 seconds, longer than the fixture takes to
        # stop its jobs.
        removed = base / "removed"
        removed_early = base / "removed-early"
        rm = wrappers / "rm"
        rm.write_text(
            "#!/bin/sh\n"
            f'[ "$2" != "${{FIXTURE:-none}}" ] || : >{shlex.quote(str(removed))}\n'
            f'exec {shlex.quote(real_rm)} "$@"\n'
        )
        rm.chmod(0o755)
        python = wrappers / "python3"
        python.write_text(
            "#!/bin/sh\n"
            f'if [ "$2" = "bootout" ] && [ -e {shlex.quote(str(marker))} ]; then\n'
            "\tstep=0\n"
            f"\twhile [ ! -e {shlex.quote(str(removed))} ] && [ $step -lt 15 ]; do\n"
            f"\t\t{shlex.quote(real_sleep)} 0.1\n"
            "\t\tstep=$((step + 1))\n"
            "\tdone\n"
            f"\t[ ! -e {shlex.quote(str(removed))} ] || : >{shlex.quote(str(removed_early))}\n"
            "\texit 0\n"
            "fi\n"
            f'exec {shlex.quote(real_python)} "$@"\n'
        )
        python.chmod(0o755)
        env = os.environ.copy()
        env["PATH"] = f"{wrappers}{os.pathsep}{env['PATH']}"
        env["TMPDIR"] = str(tmp)
        child = None
        unrelated = None
        job_pids = set()

        def cleanup():
            if child is not None and child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            for path in tmp.glob("subspace-desktop-session-test.*/job-*"):
                if path.name != "job-unrelated":
                    pid = read_first_int(path)
                    if pid is not None:
                        kill_tree({pid})
            kill_tree(job_pids)
            if unrelated is not None:
                kill_tree({unrelated.pid})
                try:
                    unrelated.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass

        previous = block_signals()
        try:
            unrelated = subprocess.Popen(
                ["sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True, preexec_fn=CHILD_PREEXEC,
            )
            child = subprocess.Popen(
                ["bash", str(runner)], cwd=base, env=env,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True, preexec_fn=CHILD_PREEXEC,
            )
            register_cleanup(cleanup)
        finally:
            restore_signals(previous)
        try:
            self.assertTrue(wait_until(marker.exists, 15), "desktop-session fixture did not reach its mock")
            fixture_dirs = list(tmp.glob("subspace-desktop-session-test.*"))
            self.assertEqual(len(fixture_dirs), 1)
            fixture_dir = fixture_dirs[0]
            active = []
            for path in fixture_dir.glob("job-*"):
                pid = read_first_int(path)
                if pid is not None and group_alive(pid):
                    active.append(pid)
            self.assertEqual(len(active), 1, active)
            job_pid = active[0]
            job_pids.add(job_pid)
            (fixture_dir / "job-unrelated").write_text(
                f"{unrelated.pid}\n/nonexistent/unrelated-run.sh\n")
            os.killpg(job_pid, signal.SIGSTOP)
            os.kill(child.pid, signal.SIGTERM)
            self.assertEqual(child.wait(timeout=10), 143)
            self.assertTrue(wait_until(lambda: not process_alive(job_pid) and not group_alive(job_pid), 8),
                            "stopped desktop-session mock survived outer runner interruption")
            self.assertTrue(process_alive(unrelated.pid), "fixture signalled an unrelated process")
            self.assertTrue(group_alive(unrelated.pid))
            self.assertFalse(removed_early.exists(), "fixture removed its folder under a running helper")
            self.assertFalse(fixture_dir.exists(), "fixture folder was not removed")
            self.assertEqual(list(tmp.glob("subspace-script-tests.*")), [], "runner left logs behind")
        finally:
            unregister_cleanup(cleanup)
            cleanup()
            if child is not None:
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            shutil.rmtree(base, ignore_errors=True)

    def test_product_fixture_cleanup_ignores_stale_daemon_pid(self):
        base = Path(tempfile.mkdtemp(prefix="subspace-product-fixture.", dir=os.environ.get("TMPDIR") or None))
        unrelated = None

        def cleanup():
            if unrelated is not None:
                kill_tree({unrelated.pid})
                try:
                    unrelated.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            shutil.rmtree(base, ignore_errors=True)

        previous = block_signals()
        try:
            unrelated = subprocess.Popen(
                ["sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True, preexec_fn=CHILD_PREEXEC,
            )
            register_cleanup(cleanup)
        finally:
            restore_signals(previous)
        try:
            fixture_repo = base / "subspace-products.fixture"
            fixture = fixture_repo / "subspace-desktop"
            fixture.mkdir(parents=True)
            (fixture / "daemon.pid").write_text(f"{unrelated.pid}\n")
            script = Path(__file__).resolve().with_name("product-fixture.sh")
            code = (
                "set -euo pipefail\n"
                f"source {shlex.quote(str(script))}\n"
                f"fixture_repo={shlex.quote(str(fixture_repo))}\n"
                f"fixture={shlex.quote(str(fixture))}\n"
                "cleanup_product_fixture\n"
            )
            result = subprocess.run(["bash", "-c", code], timeout=10, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(fixture_repo.exists(), "cleanup did not remove the fixture root")
            self.assertTrue(process_alive(unrelated.pid), "stale daemon PID killed an unrelated sleep 60")
            self.assertTrue(group_alive(unrelated.pid))
        finally:
            unregister_cleanup(cleanup)
            cleanup()

def main():
    install_signal_handlers()
    if len(sys.argv) == 3 and sys.argv[1] == "--outer-fixture":
        sys.exit(run_outer_fixture(Path(sys.argv[2])))
    unittest.main()


if __name__ == "__main__":
    main()
