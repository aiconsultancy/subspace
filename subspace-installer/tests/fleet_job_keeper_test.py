"""Exercise fleet-job's keeper (lib/fleet_job_keeper.py): every process a job leaves, whatever its process group
or session, is stopped when the job ends, when it is stopped and when its supervisor is killed; the locks stay held
until then; the keeper signals only its own children, through pidfds; and each ending records what was stopped.
The keeper imports only the standard library, runs only under fleet-job's supervisor, and the suite's leftover check
catches a keeper left running. Each test's escaping processes carry a marker of their own, and its cleanup kills any
that is left."""

import ast
import contextlib
import fcntl
import io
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
from unittest import mock
import uuid

from fleet_job_support import (KEEPER, SCRIPT, Fleet, fleet_job, fleet_processes, flock_holder, kill_marked, marked,
                               no_leftover_processes, stop_fleet_processes, wait_for)
import fleet_job_keeper  # noqa: E402 (fleet_job_support puts lib/ on the path)

tearDownModule = no_leftover_processes

# A process that marks itself ready, then sleeps: argv[1] the file it creates, argv[2] the test's marker.
SLEEPER = "import os, sys, time; {setup}open(sys.argv[1], 'w').close(); time.sleep(300)"


def resume(pid):
    """Cleanup: SIGCONT a process the test stopped, if it is still there."""
    with contextlib.suppress(ProcessLookupError):
        os.kill(pid, signal.SIGCONT)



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

    def started(self, *script, escapes=True, options=()):
        self.fleet.run("alpha", "run", "--label", "build:demo", *options, "--detach", *script)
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
        """A grandchild ignores SIGTERM, so the sweep lasts its grace: the job's, ship's and fleet's locks stay held
        all that time, by the keeper, after the supervisor is killed, and are free only once nothing is left. (A
        push's checkout lock: fleet_job_push_test.)"""
        fds = self.base / "fds"
        record = self.started(*self.escapes(f'for f in /proc/$$/fd/*; do readlink "$f"; done > "{fds}"; '
                                            f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done', ignore_term=True),
                              options=("--ship-lock", "bun-job"))
        locks = (self.job_lock(record), self.fleet.root / "alpha" / "locks" / "bun-job.lock", self.fleet.fleet_lock)
        self.assertFalse({str(lock) for lock in locks} & set(fds.read_text().split()), "the job inherited a lock")
        supervisor = flock_holder(self.job_lock(record))
        os.kill(supervisor, signal.SIGKILL)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:  # Well inside KEEP_GRACE: the SIGTERM-proof grandchild is still there.
            # /proc/locks still names the dead supervisor, which took them: probe that they are really held.
            for lock in locks:
                self.assertFalse(fleet_job.lock_free(lock), f"{lock} was released while the sweep went on")
            time.sleep(0.2)
        self.assertTrue(marked(self.marker))
        shown = self.fleet.record("alpha")  # The supervisor is gone: the keeper's own command shows the sweep.
        self.assertEqual(shown["state"], "started")
        self.assertTrue(shown.get("sweeping"), shown)
        wait_for(lambda: fleet_job.lock_free(self.fleet.fleet_lock), timeout=60, message="the fleet lock")
        self.assertEqual(marked(self.marker), [])
        self.assertTrue(all(fleet_job.lock_free(lock) for lock in locks))
        ended = wait_for(lambda: self.fleet.record("alpha", "interrupted"), message="the keeper's ending")
        self.assertNotIn("sweeping", ended)

    def assert_held_while_swept(self, record, seconds=5):
        """For seconds, inside KEEP_GRACE: the SIGTERM-proof grandchild is there, and the job's and fleet's locks
        are held."""
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.assertTrue(marked(self.marker), "the SIGTERM-proof grandchild went early")
            for lock in (self.job_lock(record), self.fleet.fleet_lock):
                self.assertFalse(fleet_job.lock_free(lock), f"{lock} was released while the sweep went on")
            time.sleep(0.2)

    def test_a_stopped_jobs_locks_stay_held_until_its_sweep_has_reaped_everything_and_the_record_shows_it(self):
        """A grandchild ignores SIGTERM, so the sweep after a stop lasts KEEP_GRACE. The supervisor waits for its
        keeper however long that takes and never kills it (as it did after 40 s, a window this test's revert check
        shortens): the locks stay held, and the record shows the sweep, until the grandchild has been reaped."""
        runner = self.fleet.start("alpha", "run", "--label", "build:demo",
                                  *self.escapes(f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done',
                                                ignore_term=True))
        self.addCleanup(runner.stdout.close)
        record = wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        self.ready()
        os.kill(flock_holder(self.job_lock(record)), signal.SIGTERM)
        wait_for(lambda: self.fleet.record("alpha").get("sweeping"), timeout=5, message="the record to show the sweep")
        self.assertIn("sweeping what it left", self.fleet.run("alpha", "status").stdout)
        self.assert_held_while_swept(record)
        self.assertEqual(runner.wait(timeout=60), 1)
        self.assertEqual(marked(self.marker), [])
        self.assertTrue(fleet_job.lock_free(self.fleet.fleet_lock))
        ended = self.fleet.record("alpha")
        self.assertEqual((ended["state"], ended["reason"]), ("interrupted", "stopped"))
        self.assertNotIn("sweeping", ended)
        self.assertGreaterEqual(ended["swept"]["count"], 3)

    def test_a_finished_job_whose_leftovers_are_still_being_swept_shows_it_and_keeps_its_locks(self):
        runner = self.fleet.start("alpha", "run", "--label", "build:demo", *self.escapes("exit 0", ignore_term=True))
        self.addCleanup(runner.stdout.close)
        record = wait_for(lambda: (found := self.fleet.record("alpha")) and found.get("sweeping") and found,
                          timeout=15, message="the record to show the sweep")
        self.assertEqual(record["state"], "started")  # Its job is done; what it left keeps its locks.
        self.assert_held_while_swept(record, seconds=3)
        self.assertEqual(runner.wait(timeout=60), 0)
        ended = self.fleet.record("alpha")
        self.assertEqual((ended["state"], ended["swept"]["count"]), ("finished", 2))
        self.assertNotIn("sweeping", ended)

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

    def keeper_script(self, body, timeout=60):
        """Run body in a fresh Python process with a Keeper of its own (`keeper`) and fleet_job_keeper imported."""
        code = textwrap.dedent(f"""
            import os, signal, subprocess, sys, time
            from unittest import mock
            sys.path.insert(0, {str(KEEPER.parent)!r})
            import fleet_job_keeper
            keeper = fleet_job_keeper.Keeper({{"locks": [], "jobLock": -1, "swept": {str(self.base / "swept")!r},
                                               "marker": {str(self.base / "marker")!r}}}, os.getpid())
        """) + textwrap.dedent(body)
        return subprocess.run([sys.executable, "-c", code, self.marker], capture_output=True, text=True,
                              timeout=timeout)

    def test_the_sweep_ends_only_when_wait_reports_no_child_not_when_a_scan_is_empty(self):
        completed = self.keeper_script("""
            child = subprocess.Popen(["sleep", "1"])
            started = time.monotonic()
            with mock.patch.object(keeper, "children", return_value=[]):
                keeper.wait(sweeping=True)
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
                keeper.wait(sweeping=True)
            print("swept", sorted(set(keeper.killed)))
            os.kill(grandchild, signal.SIGKILL)  # Not the keeper's to stop: this test's own cleanup.
        """)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.splitlines()[:2], ["grandchild None", "alive True"])
        self.assertIn("swept ['sh']", completed.stdout)

    def test_a_child_whose_name_is_not_utf8_is_still_signalled_and_named(self):
        """A process names itself (PR_SET_NAME): here a name truncated inside a multibyte character. Its stat is
        read as bytes, so the sweep still finds its parent, signals it and records the name, with replacement."""
        named = self.base / "named.py"
        named.write_text("import ctypes, sys, time\n"
                         "ctypes.CDLL(None).prctl(15, b'job\\xe2\\x82', 0, 0, 0)\n"
                         "open(sys.argv[1], 'w').close()\ntime.sleep(300)\n")
        completed = self.keeper_script(f"""
            fleet_job_keeper.KEEP_GRACE = 1
            child = subprocess.Popen([sys.executable, {str(named)!r}, {str(self.base / "named.ready")!r}, sys.argv[1]])
            while not os.path.exists({str(self.base / "named.ready")!r}):
                time.sleep(0.05)
            keeper.wait(sweeping=True)
            print(ascii(keeper.killed))
        """, timeout=30)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.strip(), ascii(["job\ufffd"]))

    def test_a_pid_reused_after_a_reap_is_signalled_afresh(self):
        """sent is keyed by PID: once a child is reaped its entry goes, so a process that takes the PID next gets
        the same signal again, and the sweep cannot wait for it forever, holding the locks."""
        keeper = fleet_job_keeper.Keeper({"locks": [], "jobLock": -1, "swept": str(self.base / "swept"),
                                          "marker": str(self.base / "marker")}, os.getpid())
        waits = iter([(0, 0), (4242, 0), (0, 0)])  # 4242 reaped between the two scans, then no child left.

        def waitpid(pid, flags):
            try:
                return next(waits)
            except StopIteration:
                raise ChildProcessError(10, "No child processes") from None

        signalled = []

        def send(pid, signum):
            signalled.append((pid, signum))
            return f"process{len(signalled)}"

        with mock.patch.object(fleet_job_keeper.os, "waitpid", waitpid), \
                mock.patch.object(keeper, "children", return_value=[4242]), mock.patch.object(keeper, "signal", send):
            keeper.wait(sweeping=True)
        self.assertEqual(signalled, [(4242, signal.SIGTERM), (4242, signal.SIGTERM)])
        self.assertEqual(keeper.killed, ["process1", "process2"])

    # --- What a keeper writes down once its supervisor is gone (fleet_job.py _sweeping and _ended) --------------------

    def ledger_record(self, officer="alpha", job="20261222T000000Z-0123abcd", **fields):
        """A job record in officer's ledger, its log beside a sweep report the keeper wrote."""
        log = self.base / f"{officer}.log"
        swept_path = log.with_suffix(".swept")
        swept_path.write_text(json.dumps({"count": 2, "commands": ["python3", "sh"]}))
        record = {"job": job, "officer": officer, "label": "build:demo", "log": str(log), "step": "build-a",
                  "queuedAt": "2026-12-22T00:00:00Z", "startedAt": "2026-12-22T00:00:00Z", **fields}
        fleet_job.write_record(self.fleet.root / officer, record)
        return record, self.fleet.root / officer / f"{job}.json"

    def hold(self, path):
        """A descriptor on path holding its lock, as the keeper's on the job's lock does."""
        fd = os.open(path, os.O_RDONLY | os.O_CREAT, 0o640)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd

    def keeper_writes(self, record, change, keeper=True, fd=None):
        """fleet_job.keeper_writes() as alpha's keeper calls it: alpha's configuration, and the job's lock held."""
        if fd is None:
            fd = self.hold(self.fleet.root / "alpha" / f"{record['job']}.lock")
        with mock.patch.dict(os.environ, self.fleet.env("alpha")), \
                mock.patch.object(fleet_job, "called_by_keeper", return_value=keeper), \
                contextlib.redirect_stderr(io.StringIO()) as said:
            return fleet_job.keeper_writes(record["job"], fd, change), said.getvalue()

    def test_a_keepers_ending_abandons_an_active_record_with_its_sweep_report(self):
        record, path = self.ledger_record(state="started", sweeping="2026-12-22T00:01:00Z")
        self.assertEqual(self.keeper_writes(record, fleet_job.ended)[0], 0)
        ended = json.loads(path.read_text())
        self.assertEqual((ended["state"], ended["reason"], ended["step"]),
                         ("interrupted", "supervisor-gone", "build-a"))
        self.assertEqual(ended["swept"], {"count": 2, "commands": ["python3", "sh"]})
        self.assertIn("endedAt", ended)
        self.assertNotIn("sweeping", ended)

    def test_a_keepers_ending_leaves_an_ended_record_as_it_is(self):
        """The supervisor wrote its ending, then went before the keeper did: the ending stands, nothing added."""
        record, path = self.ledger_record(state="finished", exitStatus=0, reason=None, endedAt="2026-12-22T00:02:00Z")
        before = path.read_bytes()
        self.assertEqual(self.keeper_writes(record, fleet_job.ended)[0], 0)
        self.assertEqual(path.read_bytes(), before)

    def test_a_keepers_sweep_shows_on_an_active_record_only(self):
        active, active_path = self.ledger_record(state="started")
        self.assertEqual(self.keeper_writes(active, fleet_job.sweeping)[0], 0)
        self.assertTrue(json.loads(active_path.read_text())["sweeping"])
        ended, ended_path = self.ledger_record(job="20261222T000000Z-4567cdef", state="finished",
                                               endedAt="2026-12-22T00:02:00Z")
        self.assertEqual(self.keeper_writes(ended, fleet_job.sweeping)[0], 0)
        self.assertNotIn("sweeping", json.loads(ended_path.read_text()))

    def test_a_non_keeper_caller_is_refused_and_writes_nothing(self):
        record, path = self.ledger_record(state="started")
        before = path.read_bytes()
        status, said = self.keeper_writes(record, fleet_job.ended, keeper=False)
        self.assertEqual(status, 2)
        self.assertIn("only a job's keeper", said)
        self.assertEqual(path.read_bytes(), before)

    def test_a_keeper_writes_only_with_the_job_lock_it_holds_in_its_own_ledger(self):
        """The ledger is the caller's own, from its configuration; the descriptor must be the job's lock there,
        and lockable by its holder: another lock, a second descriptor while the keeper holds it, or another
        officer's lock of a job with the same ID, is refused, and nothing is written."""
        record, path = self.ledger_record(state="started")
        theirs, their_path = self.ledger_record(officer="beta", state="started")
        before, their_before = path.read_bytes(), their_path.read_bytes()
        job_lock = self.fleet.root / "alpha" / f"{record['job']}.lock"
        self.hold(job_lock)  # The keeper's hold.
        for name, fd in (("the fleet lock", os.open(self.fleet.fleet_lock, os.O_RDONLY)),
                         ("a second descriptor", os.open(job_lock, os.O_RDONLY)),
                         ("beta's lock", self.hold(self.fleet.root / "beta" / f"{theirs['job']}.lock"))):
            with self.subTest(name):
                status, said = self.keeper_writes(record, fleet_job.ended, fd=fd)
                self.assertEqual(status, 2)
                self.assertIn("only the holder of the job's lock", said)
                self.assertEqual((path.read_bytes(), their_path.read_bytes()), (before, their_before))

    def test_a_derived_ending_takes_the_keepers_sweep_report(self):
        """The supervisor died after the keeper checked it was there, so the keeper left the report for the
        supervisor, which never took it: the owner's settle writes it into the derived ending."""
        record, path = self.ledger_record(state="started")
        (self.fleet.root / "alpha" / f"{record['job']}.lock").touch()  # Free: no supervisor or keeper holds it.
        fleet_job.settle(self.fleet.root / "alpha", record["job"])
        ended = json.loads(path.read_text())
        self.assertEqual((ended["state"], ended["reason"]), ("interrupted", "supervisor-gone"))
        self.assertEqual(ended["swept"], {"count": 2, "commands": ["python3", "sh"]})

    def test_the_job_starts_with_no_signal_blocked(self):
        """The keeper blocks its stop signals; the job it starts must not inherit that, or it could not be stopped
        until SIGKILL. (grep itself, as sh would clear its own mask and hide it.)"""
        completed = self.fleet.run("alpha", "run", "--label", "check:mask", "--", "grep", "SigBlk", "/proc/self/status")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertIn("SigBlk:\t" + "0" * 16, completed.stdout)

    def run_in_keeper(self, body):
        """keeper.run() in a fresh process, as though under its supervisor; body comes first and may change the
        spec. Prints the run's status and whether the job started."""
        started = self.base / "started"
        return self.keeper_script(f"""
            keeper.spec["command"] = ["sh", "-c", 'touch "{started}"']
            fleet_job_keeper.supervised_by = lambda supervisor: True
            {textwrap.indent(textwrap.dedent(body), "            ").strip()}
            status = keeper.run()
            print("status", status, "started", os.path.exists({str(started)!r}))
        """)

    def test_without_pidfds_the_keeper_starts_no_job_and_says_why(self):
        for error in ("AttributeError", "OSError(38, 'Function not implemented')"):
            with self.subTest(error):
                completed = self.run_in_keeper(f"fleet_job_keeper.os.pidfd_open = mock.Mock(side_effect={error})")
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(completed.stdout.split(), ["status", "127", "started", "False"])
                self.assertIn("the job did not start: this system gives the keeper no pidfds", completed.stderr)

    def test_a_stop_that_comes_before_the_job_starts_means_it_never_does(self):
        completed = self.run_in_keeper("""
            signal.pthread_sigmask(signal.SIG_BLOCK, fleet_job_keeper.STOPS)
            os.kill(os.getpid(), signal.SIGTERM)  # Pending, as a supervisor's stop would be.
        """)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.split(), ["status", "127", "started", "False"])

    def test_a_job_killed_by_a_signal_is_passed_on_with_no_core_dump(self):
        completed = self.keeper_script("""
            import resource
            soft, hard = resource.getrlimit(resource.RLIMIT_CORE)
            if hard == 0:
                print("skip")
            else:
                resource.setrlimit(resource.RLIMIT_CORE, (hard, hard))
                keeper.status = signal.SIGABRT  # As waitpid reports a job SIGABRT ended.
                with mock.patch.object(fleet_job_keeper.os, "kill",
                                       lambda pid, signum: print("core", resource.getrlimit(resource.RLIMIT_CORE)[0])):
                    print("status", keeper.exit_status())
        """)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        if completed.stdout.strip() == "skip":
            self.skipTest("core dumps are off here, hard limit 0")
        self.assertEqual(completed.stdout.split(), ["core", "0", "status", str(128 + signal.SIGABRT)])

    def test_a_sweep_report_the_keeper_did_not_write_is_ignored(self):
        report = self.base / "report.swept"
        for text in ('{"count": "2", "commands": []}', '{"count": [2], "commands": []}',
                     '{"count": true, "commands": []}', '{"count": -1, "commands": []}',
                     '{"count": 2, "commands": "sh"}', '{"count": 2, "commands": [1]}', '{"count": 2}', '[]', 'null',
                     'not json'):
            with self.subTest(text):
                report.write_text(text)
                self.assertIsNone(fleet_job_keeper.read_sweep(report))
        report.write_text('{"count": 2, "commands": ["python3", "sh"]}')
        self.assertEqual(fleet_job_keeper.read_sweep(report), {"count": 2, "commands": ["python3", "sh"]})

    def run_keeper(self, supervisor):
        """Run the keeper on its own, naming supervisor: it must start no job and write no ending."""
        started, ended = self.base / "started", self.base / "ended"
        spec = {"command": ["sh", "-c", f'touch "{started}"'], "locks": [], "swept": str(self.base / "swept"),
                "marker": str(self.base / "marker"), "sweeping": ["sh", "-c", f'touch "{ended}"'],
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
        """fleet_job.py _ended and _sweeping, which the keeper runs once its supervisor is gone, refuse any other
        caller, run as the officer itself, and leave the record as it is."""
        record = self.started("--", "sh", "-c", f'while [ ! -e "{self.base}/go" ]; do sleep 0.05; done',
                              escapes=False)
        path = self.fleet.root / "alpha" / f"{record['job']}.json"
        before = path.read_bytes()
        for entry in ("_ended", "_sweeping"):
            completed = subprocess.run([sys.executable, str(SCRIPT), entry, record["job"], "0"],
                                       env=self.fleet.env("alpha"), capture_output=True, text=True, timeout=60)
            self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
            self.assertIn("only a job's keeper writes its ending down", completed.stderr)
            self.assertEqual(path.read_bytes(), before)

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
        own = self.fleet.root  # This test's own processes only, whatever else of the suite runs meanwhile:
        other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", str(KEEPER)],
                                 env={**os.environ, "FLEET_JOB_STATE": str(self.base / "another-ledger")})
        self.addCleanup(other.wait)
        self.addCleanup(other.kill)  # A keeper of another ledger's, as a parallel run of the suite would have.
        wait_for(lambda: fleet_processes(own, scripts_only=True) == [keeper], message="the keeper alone to be left")
        with self.assertRaisesRegex(AssertionError, f"outlived the tests: \\[{keeper}\\]"):
            no_leftover_processes(own, timeout=0.5)
        os.kill(keeper, signal.SIGCONT)
        wait_for(lambda: not fleet_processes(own, scripts_only=True), timeout=60,
                 message="the keeper to sweep and exit")
        self.assertEqual(marked(self.marker), [])


if __name__ == "__main__":
    unittest.main()
