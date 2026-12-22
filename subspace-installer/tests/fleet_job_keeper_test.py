"""Exercise fleet-job's keeper (lib/fleet_job_keeper.py): every process a job leaves, whatever its process group
or session, is stopped when the job ends, when it is stopped and when its supervisor is killed; the locks stay held
until then; the keeper signals only its own children, through pidfds; and each ending records what was stopped.
The keeper imports only the standard library, runs only under fleet-job's supervisor, and the suite's leftover check
catches a keeper left running. Each test's escaping processes carry a marker of their own, and its cleanup kills any
that is left."""

import ast
import contextlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
import uuid

from fleet_job_support import (KEEPER, SCRIPT, Fleet, fleet_job, fleet_processes, flock_holder, no_leftover_processes,
                               stop_fleet_processes, wait_for)

tearDownModule = no_leftover_processes

# A process that marks itself ready, then sleeps: argv[1] the file it creates, argv[2] the test's marker.
SLEEPER = "import os, sys, time; {setup}open(sys.argv[1], 'w').close(); time.sleep(300)"


def marked(marker):
    """The PIDs of every process whose command line carries marker."""
    found = []
    for entry in Path("/proc").iterdir():
        if entry.name.isdigit():
            try:
                if marker.encode() in (entry / "cmdline").read_bytes():
                    found.append(int(entry.name))
            except OSError:
                pass
    return found


def resume(pid):
    """Cleanup: SIGCONT a process the test stopped, if it is still there."""
    with contextlib.suppress(ProcessLookupError):
        os.kill(pid, signal.SIGCONT)


def kill_marked(marker):
    """Cleanup: SIGKILL whatever carries marker, then check that nothing does."""
    for pid in marked(marker):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    wait_for(lambda: not marked(marker), timeout=15, message=f"the processes marked {marker} to be gone")


class KeeperTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base = Path(self.directory.name)
        self.fleet = Fleet(self.base)
        self.marker = f"fleet-job-keeper-test-{uuid.uuid4().hex}"
        self.addCleanup(kill_marked, self.marker)
        self.addCleanup(stop_fleet_processes, self.fleet.root)
        self.addCleanup(lambda: (self.base / "go").touch())

    def escapes(self, then, ignore_term=False):
        """A job's script: a setsid grandchild and a setpgid one, both marked and each in a process group and
        session the job's own is not, then `then`. With ignore_term, the setsid one ignores SIGTERM."""
        python = sys.executable
        term = "import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN); " if ignore_term else ""
        setsid = SLEEPER.format(setup=term)
        setpgid = SLEEPER.format(setup="os.setpgid(0, 0); ")
        return ["--", "sh", "-c",
                f'setsid {python} -c "{setsid}" "{self.base}/setsid.ready" {self.marker} & '
                f'{python} -c "{setpgid}" "{self.base}/setpgid.ready" {self.marker} & '
                f'while [ ! -e "{self.base}/setsid.ready" ] || [ ! -e "{self.base}/setpgid.ready" ]; '
                'do sleep 0.05; done; '
                + then]

    def ready(self):
        wait_for(lambda: (self.base / "setsid.ready").exists() and (self.base / "setpgid.ready").exists(),
                 message="both marked grandchildren")

    def job_lock(self, record):
        return self.fleet.root / "alpha" / f"{record['job']}.lock"

    def started(self, *script, escapes=True):
        self.fleet.run("alpha", "run", "--label", "build:demo", "--detach", *script)
        record = wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        if escapes:
            self.ready()
        return record

    def test_a_normal_ending_stops_setsid_and_setpgid_grandchildren_and_records_them(self):
        completed = self.fleet.run("alpha", "run", "--label", "build:demo", *self.escapes("exit 0"))
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(marked(self.marker), [])  # Gone by the time the supervisor exits.
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["exitStatus"], record["swept"]["count"]), ("finished", 0, 2))
        self.assertTrue(all(name.startswith("python") for name in record["swept"]["commands"]),
                        record["swept"])
        self.assertIn("stopped 2 process(es) the job left", Path(record["log"]).read_text())

    def test_a_stop_stops_the_job_and_both_grandchildren(self):
        runner = self.fleet.start("alpha", "run", "--label", "build:demo",
                                  *self.escapes(f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done'))
        self.addCleanup(runner.stdout.close)
        record = wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        self.ready()
        os.kill(flock_holder(self.job_lock(record)), signal.SIGTERM)
        self.assertEqual(runner.wait(timeout=60), 1)
        self.assertEqual(marked(self.marker), [])
        ended = self.fleet.record("alpha")
        self.assertEqual((ended["state"], ended["reason"]), ("interrupted", "stopped"))
        self.assertGreaterEqual(ended["swept"]["count"], 3)  # The job and both grandchildren, at least.

    def test_a_killed_supervisor_has_its_keeper_stop_both_grandchildren(self):
        record = self.started(*self.escapes(f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done'))
        os.kill(flock_holder(self.job_lock(record)), signal.SIGKILL)
        wait_for(lambda: not marked(self.marker), message="the keeper to stop both grandchildren")
        ended = wait_for(lambda: self.fleet.record("alpha", "interrupted"), message="the keeper's ending")
        self.assertEqual(ended["reason"], "supervisor-gone")
        self.assertGreaterEqual(ended["swept"]["count"], 3)

    def test_the_locks_stay_held_until_the_sweep_ends_though_the_supervisor_is_killed(self):
        """A grandchild ignores SIGTERM, so the sweep lasts its grace: the job's and fleet's locks stay held all
        that time, by the keeper, after the supervisor is killed, and are free only once nothing is left."""
        fds = self.base / "fds"
        record = self.started(*self.escapes(f'for f in /proc/$$/fd/*; do readlink "$f"; done > "{fds}"; '
                                            f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done', ignore_term=True))
        held = {str(self.job_lock(record)), str(self.fleet.fleet_lock)}
        self.assertFalse(held & set(fds.read_text().split()), "the job inherited a lock")
        supervisor = flock_holder(self.job_lock(record))
        os.kill(supervisor, signal.SIGKILL)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:  # Well inside KEEP_GRACE: the SIGTERM-proof grandchild is still there.
            # /proc/locks still names the dead supervisor, which took them: probe that they are really held.
            for lock in (self.job_lock(record), self.fleet.fleet_lock):
                self.assertFalse(fleet_job.lock_free(lock), f"{lock} was released while the sweep went on")
            time.sleep(0.2)
        self.assertTrue(marked(self.marker))
        wait_for(lambda: fleet_job.lock_free(self.fleet.fleet_lock), timeout=60, message="the fleet lock")
        self.assertEqual(marked(self.marker), [])
        self.assertTrue(fleet_job.lock_free(self.job_lock(record)))

    def test_a_job_killed_by_a_signal_is_recorded_as_such_and_its_exit_code_passes_through(self):
        killed = self.fleet.run("alpha", "run", "--label", "check:signal", "--", "sh", "-c", "kill -KILL $$")
        exited = self.fleet.run("alpha", "run", "--label", "check:exit", "--", "sh", "-c", "exit 3")
        self.assertEqual((killed.returncode, exited.returncode), (137, 3))
        endings = {record["label"]: record for record in self.fleet.records("alpha")}
        self.assertEqual((endings["check:signal"]["reason"], endings["check:signal"]["exitStatus"]), ("signal", 137))
        self.assertEqual((endings["check:exit"]["reason"], endings["check:exit"]["exitStatus"]), ("exit-status", 3))
        self.assertEqual(endings["check:exit"]["swept"], {"count": 0, "commands": []})

    def test_a_command_that_cannot_start_fails_with_127(self):
        completed = self.fleet.run("alpha", "run", "--label", "check:missing", "--", f"/nonexistent/{self.marker}")
        self.assertEqual(completed.returncode, 127, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["exitStatus"]), ("failed", "exit-status", 127))
        self.assertIn("the job did not start", Path(record["log"]).read_text())

    # --- The keeper's own rules, each in a fresh process of its own -------------------------------------------------

    def keeper_script(self, body):
        """Run body in a fresh Python process with a Keeper of its own (`keeper`) and fleet_job_keeper imported."""
        code = textwrap.dedent(f"""
            import os, signal, subprocess, sys, time
            from unittest import mock
            sys.path.insert(0, {str(KEEPER.parent)!r})
            import fleet_job_keeper
            keeper = fleet_job_keeper.Keeper({{"locks": [], "swept": {str(self.base / "swept")!r}}}, os.getpid())
        """) + textwrap.dedent(body)
        return subprocess.run([sys.executable, "-c", code, self.marker], capture_output=True, text=True, timeout=60)

    def test_the_sweep_ends_only_when_wait_reports_no_child_not_when_a_scan_is_empty(self):
        completed = self.keeper_script("""
            child = subprocess.Popen(["sleep", "1"])
            started = time.monotonic()
            with mock.patch.object(keeper, "children", return_value=[]):
                keeper.sweep()
            elapsed = time.monotonic() - started
            try:
                os.waitpid(-1, os.WNOHANG)
                print("a child was left")
            except ChildProcessError:
                print(f"swept after {elapsed:.2f}")
        """)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        line = completed.stdout.strip()
        self.assertTrue(line.startswith("swept after "), completed.stdout + completed.stderr)
        self.assertGreaterEqual(float(line.rsplit(" ", 1)[1]), 0.8)

    def test_the_keeper_signals_only_its_own_children_and_only_through_a_pidfd(self):
        completed = self.keeper_script("""
            marker = sys.argv[1]
            child = subprocess.Popen(["sh", "-c", f'{sys.executable} -c "import time; time.sleep(300)" {marker} '
                                      '>/dev/null 2>&1 & echo $!; wait'], stdout=subprocess.PIPE, text=True)
            grandchild = int(child.stdout.readline())
            print("grandchild", keeper.signal(grandchild, signal.SIGTERM))  # Not the keeper's child: left alone.
            time.sleep(0.3)
            print("alive", os.path.exists(f"/proc/{grandchild}"))
            with mock.patch.object(fleet_job_keeper.os, "kill", side_effect=AssertionError("a bare PID was signalled")):
                keeper.sweep()
            print("swept", sorted(set(keeper.killed.values())))
            os.kill(grandchild, signal.SIGKILL)  # Not the keeper's to stop: this test's own cleanup.
        """)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.splitlines()[:2], ["grandchild None", "alive True"])
        self.assertIn("swept ['sh']", completed.stdout)

    def run_keeper(self, supervisor):
        """Run the keeper on its own, naming supervisor: it must start no job and write no ending."""
        started, ended = self.base / "started", self.base / "ended"
        spec = {"command": ["sh", "-c", f'touch "{started}"'], "locks": [], "swept": str(self.base / "swept"),
                "ending": ["sh", "-c", f'touch "{ended}"']}
        completed = subprocess.run([sys.executable, "-I", str(KEEPER), str(supervisor)], input=json.dumps(spec),
                                   capture_output=True, text=True, timeout=60)
        time.sleep(0.3)
        self.assertEqual(completed.returncode, 2, completed.stderr)
        self.assertIn("runs only under fleet-job's supervisor", completed.stderr)
        self.assertFalse(started.exists())
        self.assertFalse(ended.exists())

    def test_a_keeper_whose_supervisor_is_already_gone_starts_no_job(self):
        self.run_keeper(1)  # Its parent is not PID 1.

    def test_a_keeper_run_on_its_own_starts_no_job_though_its_parent_is_the_pid_it_names(self):
        """Run on its own it would run outside the ledger and the locks: its parent must be fleet-job's
        supervisor, not merely the PID it was given."""
        self.run_keeper(os.getpid())

    def test_only_a_keeper_writes_a_dead_supervisors_ending_down(self):
        """fleet_job.py _ended, which the keeper runs once its supervisor is gone, refuses any other caller and
        leaves the record as it is."""
        record = self.started("--", "sh", "-c", f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done',
                              escapes=False)
        completed = subprocess.run([sys.executable, str(SCRIPT), "_ended", str(self.fleet.root / "alpha"),
                                    record["job"]], capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
        self.assertIn("only a job's keeper writes its ending down", completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["state"], "started")

    def test_the_keeper_imports_only_the_standard_library(self):
        names = set()
        for node in ast.walk(ast.parse(KEEPER.read_text())):
            if isinstance(node, ast.Import):
                names |= {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0, "a relative import")
                names.add(node.module.split(".")[0])
        self.assertTrue(names)
        self.assertEqual(sorted(names - sys.stdlib_module_names), [])
        self.assertFalse({name for name in names if name.startswith("fleet")})

    def test_the_leftover_check_catches_a_keeper_left_running(self):
        """The keeper is stopped (SIGSTOP), then its supervisor killed: the keeper alone is left, and the suite's
        leftover check must name it. SIGCONT lets it take its death signal and sweep, so nothing is left."""
        record = self.started(*self.escapes(f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done'))
        supervisor = flock_holder(self.job_lock(record))
        children = Path(f"/proc/{supervisor}/task/{supervisor}/children").read_text().split()
        keeper = next(int(pid) for pid in children
                      if os.fsencode(str(KEEPER)) in Path(f"/proc/{pid}/cmdline").read_bytes())
        os.kill(keeper, signal.SIGSTOP)
        self.addCleanup(resume, keeper)
        os.kill(supervisor, signal.SIGKILL)
        wait_for(lambda: not Path(f"/proc/{supervisor}").exists()
                 or Path(f"/proc/{supervisor}/stat").read_text().split()[2] == "Z", message="the supervisor to die")
        wait_for(lambda: fleet_processes() == [keeper], message="the keeper alone to be left")
        with self.assertRaisesRegex(AssertionError, f"outlived the tests: \\[{keeper}\\]"):
            no_leftover_processes(timeout=0.5)
        os.kill(keeper, signal.SIGCONT)
        wait_for(lambda: not fleet_processes(), timeout=60, message="the keeper to sweep and exit")
        self.assertEqual(marked(self.marker), [])


if __name__ == "__main__":
    unittest.main()
