"""Exercise fleet-job (lib/fleet_job.py) with two officers' ledgers, a fleet lock and git remotes in temporary
directories: no root, no real users. Each officer is named through the test overrides, which the installed command
drops."""

import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


SCRIPT = Path(__file__).resolve().parents[1] / "lib" / "fleet_job.py"
sys.path.insert(0, str(SCRIPT.parent))
import fleet_job  # noqa: E402
OFFICERS = ("alpha", "beta")


def wait_for(condition, timeout=30, message="condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := condition():
            return result
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {message}")


def flock_holder(path):
    """The PID /proc/locks names for an flock on path: here the supervisor, our own process."""
    inode = os.stat(path).st_ino
    for line in Path("/proc/locks").read_text().splitlines():
        fields = line.split()
        if "->" not in line and "FLOCK" in fields and fields[5].endswith(f":{inode}"):
            return int(fields[4])
    return None


def fleet_processes(root=None):
    """The PIDs of this suite's fleet-job processes, launchers, supervisors and their jobs: every process whose
    environment names a test ledger (FLEET_JOB_STATE, under root if given) and that runs this checkout's script,
    or whose parent chain does."""
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        try:
            environ = (entry / "environ").read_bytes().split(b"\0")
            cmdline = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        state = next((item[len(b"FLEET_JOB_STATE="):] for item in environ if item.startswith(b"FLEET_JOB_STATE=")),
                     None)
        if state is None or (root is not None and state != os.fsencode(str(root))):
            continue
        if root is not None or os.fsencode(str(SCRIPT)) in cmdline:
            found.append(int(entry.name))
    return found


def stop_fleet_processes(root):
    """tearDown: SIGTERM the supervisors left under root (each stops its job's group), then SIGKILL the rest."""
    for signum, grace in ((signal.SIGTERM, 15), (signal.SIGKILL, 5)):
        for pid in fleet_processes(root):
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + grace
        while fleet_processes(root) and time.monotonic() < deadline:
            time.sleep(0.05)
        if not fleet_processes(root):
            return


def tearDownModule():
    """No fleet_job.py process of this suite outlives it."""
    deadline = time.monotonic() + 15
    while (left := fleet_processes()) and time.monotonic() < deadline:
        time.sleep(0.1)
    if left:
        raise AssertionError(f"fleet_job.py processes outlived the tests: {left}")


class Fleet:
    def __init__(self, base):
        self.base = Path(base)
        self.root = self.base / "jobs"
        self.root.mkdir(mode=0o750)
        for officer in OFFICERS:
            (self.root / officer).mkdir(mode=0o750)
            (self.base / f"home-{officer}").mkdir()
        self.fleet_lock = self.base / "fleet"
        self.fleet_lock.mkdir()
        self.held = None

    def env(self, officer, policy="flock", extra=None):
        return {**os.environ, "FLEET_JOB_STATE": str(self.root), "FLEET_JOB_OFFICER": officer,
                "FLEET_JOB_FLEET_LOCK": str(self.fleet_lock), "HOME": str(self.base / f"home-{officer}"),
                "FLEET_JOB_POLICY": policy, **(extra or {})}

    def run(self, officer, *args, policy="flock", cwd=None, timeout=60, extra=None):
        return subprocess.run([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy, extra),
                              cwd=cwd or self.base, capture_output=True, text=True, timeout=timeout)

    def start(self, officer, *args, policy="flock", cwd=None, extra=None):
        return subprocess.Popen([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy, extra),
                                cwd=cwd or self.base, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def records(self, officer):
        return [json.loads(path.read_text()) for path in sorted((self.root / officer).glob("*.json"))]

    def record(self, officer, state=None):
        records = [record for record in self.records(officer) if state is None or record["state"] == state]
        return records[-1] if records else None

    def status(self, officer="beta"):
        completed = self.run(officer, "status", "--json")
        assert completed.returncode == 0, completed.stderr
        return json.loads(completed.stdout)

    def hold(self):
        self.held = os.open(self.fleet_lock, os.O_RDONLY)
        fcntl.flock(self.held, fcntl.LOCK_EX)

    def release(self):
        os.close(self.held)
        self.held = None


def gate(base, name):
    """A job that reports a step, then waits for base/name to appear."""
    return ["--", "sh", "-c", f'echo build-a >> "$FLEET_JOB_EVENTS"; echo $$ > "{base}/{name}.pid"; '
                              f'while [ ! -e "{base}/{name}" ]; do sleep 0.05; done; echo secret-output-marker']


class FleetJobTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base = Path(self.directory.name)
        self.fleet = Fleet(self.base)
        self.addCleanup(stop_fleet_processes, self.fleet.root)
        self.addCleanup(self.open_gates)

    def open_gates(self):
        for name in ("go", "go-a", "go-b"):
            (self.base / name).touch()
        if self.fleet.held is not None:
            self.fleet.release()

    def test_two_officers_record_shared_read_only_jobs_without_command_lines_or_output(self):
        for officer in OFFICERS:
            completed = self.fleet.run(officer, "run", "--label", f"check:{officer}", "--crew", "claude-1", "--",
                                       "sh", "-c", "echo step-one >> \"$FLEET_JOB_EVENTS\"; echo secret-output-marker")
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("secret-output-marker", completed.stdout)
            directory = self.fleet.root / officer
            [record] = self.fleet.records(officer)
            self.assertEqual((record["officer"], record["crew"], record["label"], record["state"], record["step"]),
                             (officer, "claude-1", f"check:{officer}", "finished", "step-one"))
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o750)
            for path in directory.iterdir():
                info = path.stat()
                self.assertEqual((stat.S_IMODE(info.st_mode), info.st_gid), (0o640, directory.stat().st_gid), path)
                self.assertNotIn("secret-output-marker", path.read_text())
                self.assertNotIn("echo", path.read_text())
            log = Path(record["log"])
            self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(log.parent.stat().st_mode), 0o700)
            self.assertTrue(str(log).startswith(str(self.base / f"home-{officer}")))
            self.assertIn("secret-output-marker", log.read_text())

    def test_a_ship_lock_is_taken_first_in_the_officers_own_directory(self):
        completed = self.fleet.run("alpha", "run", "--label", "suite:installer", "--ship-lock", "bun-job", "--", "true")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        locks = self.fleet.root / "alpha" / "locks"
        self.assertEqual(stat.S_IMODE(locks.stat().st_mode), 0o750)
        self.assertEqual(stat.S_IMODE((locks / "bun-job.lock").stat().st_mode), 0o640)
        self.assertEqual(self.fleet.record("alpha")["holding"], ["ship:bun-job", "fleet"])

    def test_a_waiting_job_is_queued_and_never_shown_running(self):
        self.fleet.hold()
        launched = self.fleet.run("alpha", "run", "--label", "check:api", "--detach", *gate(self.base, "go"))
        self.assertEqual(launched.returncode, 0, launched.stderr)
        job = launched.stdout.strip()
        report = wait_for(lambda: (r := self.fleet.status()) and r["waiting"] and r["waiting"][0]["waitingOn"] and r,
                          message="a job waiting on a lock")
        self.assertEqual([entry["job"] for entry in report["waiting"]], [job])
        self.assertEqual(report["waiting"][0]["waitingOn"], "fleet")
        self.assertEqual(report["running"], [])
        self.assertEqual((self.fleet.record("alpha")["state"], self.fleet.record("alpha").get("startedAt")),
                         ("queued", None))
        self.assertIs(report["unrecordedHolder"], True)
        self.fleet.release()
        report = wait_for(lambda: (r := self.fleet.status()) and r["running"] and r["running"][0]["step"] and r,
                          message="the job to start and report its step")
        self.assertEqual(([entry["job"] for entry in report["running"]], report["waiting"]), ([job], []))
        self.assertEqual(report["running"][0]["step"], "build-a")
        (self.base / "go").touch()
        wait_for(lambda: self.fleet.record("alpha", "finished"), message="the job to finish")

    def test_no_wait_refuses_and_names_the_running_holder(self):
        holder = self.fleet.run("alpha", "run", "--label", "check:api", "--detach", *gate(self.base, "go"))
        holder_job = holder.stdout.strip()
        wait_for(lambda: self.fleet.record("alpha", "started"), message="the holder to start")
        refused = self.fleet.run("beta", "run", "--label", "build:desktop", "--", "true", policy="coordinated")
        self.assertEqual(refused.returncode, 75, refused.stdout + refused.stderr)
        self.assertIn(holder_job, refused.stdout)
        record = self.fleet.record("beta")
        self.assertEqual((record["state"], record["reason"], record["holder"]["job"], record["holder"]["officer"]),
                         ("refused", "lock-busy", holder_job, "alpha"))
        self.assertNotIn("startedAt", record)
        [ended] = self.fleet.status("alpha")["ended"]
        self.assertEqual((ended["state"], ended["holder"]["job"]), ("refused", holder_job))
        (self.base / "go").touch()
        wait_for(lambda: self.fleet.record("alpha", "finished"), message="the holder to finish")

    def test_a_waiter_that_times_out_leaves_the_queue(self):
        self.fleet.hold()
        completed = self.fleet.run("alpha", "run", "--label", "check:api", "--timeout", "0.5", "--", "true")
        self.assertEqual(completed.returncode, 75, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("left-queue", "timed-out"))
        self.assertNotIn("startedAt", record)
        self.assertEqual([entry["state"] for entry in self.fleet.status()["ended"]], ["left-queue"])

    def test_a_ship_waiting_for_its_own_lock_holds_no_fleet_lock_so_another_ship_finishes(self):
        # Alpha's local worker holds alpha's ship lock outside fleet-job: a job queued behind it must not hold the
        # fleet lock meanwhile, which once stalled every other ship.
        locks = self.fleet.root / "alpha" / "locks"
        locks.mkdir(mode=0o750)
        worker = os.open(locks / "bun-job.lock", os.O_RDONLY | os.O_CREAT, 0o640)
        self.addCleanup(os.close, worker)
        fcntl.flock(worker, fcntl.LOCK_EX)
        self.fleet.run("alpha", "run", "--label", "check:api", "--ship-lock", "bun-job", "--detach", "--", "true")
        waiting = wait_for(lambda: (r := self.fleet.record("alpha", "queued")) and r.get("waitingOn") and r,
                           message="alpha's job to queue on its ship lock")
        self.assertEqual((waiting["waitingOn"], waiting["holding"]), ("ship:bun-job", []))
        self.assertIsNone(flock_holder(self.fleet.fleet_lock))
        finished = self.fleet.run("beta", "run", "--label", "build:desktop", "--", "true")
        self.assertEqual(finished.returncode, 0, finished.stdout + finished.stderr)
        self.assertEqual((self.fleet.record("beta")["state"], self.fleet.record("beta")["holding"]),
                         ("finished", ["fleet"]))
        self.assertEqual([entry["officer"] for entry in self.fleet.status()["waiting"]], ["alpha"])
        fcntl.flock(worker, fcntl.LOCK_UN)
        record = wait_for(lambda: self.fleet.record("alpha", "finished"), message="alpha's job to finish")
        self.assertEqual(record["holding"], ["ship:bun-job", "fleet"])

    def test_a_waiter_that_times_out_releases_its_ship_lock_too(self):
        self.fleet.hold()
        completed = self.fleet.run("alpha", "run", "--label", "check:api", "--ship-lock", "bun-job", "--timeout", "0.5",
                                   "--", "true")
        self.assertEqual(completed.returncode, 75, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["holding"]), ("left-queue", ["ship:bun-job"]))
        ship = os.open(self.fleet.root / "alpha" / "locks" / "bun-job.lock", os.O_RDONLY)
        try:
            self.assertTrue(self.try_lock(ship))
        finally:
            os.close(ship)
        self.assertEqual(flock_holder(self.fleet.fleet_lock), os.getpid())

    def test_a_killed_launcher_leaves_its_job_running_to_completion(self):
        launcher = self.fleet.start("alpha", "run", "--label", "build:desktop", *gate(self.base, "go"))
        wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        launcher.kill()
        launcher.wait()
        launcher.stdout.close()
        (self.base / "go").touch()
        record = wait_for(lambda: self.fleet.record("alpha", "finished"), message="the job to finish")
        self.assertEqual(record["exitStatus"], 0)
        self.assertIn("secret-output-marker", Path(record["log"]).read_text())

    def test_a_killed_supervisor_frees_the_lock_and_is_derived_interrupted_then_persisted_by_its_owner(self):
        self.fleet.run("alpha", "run", "--label", "build:desktop", "--detach", *gate(self.base, "go"))
        record = wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        wait_for(lambda: self.fleet.status()["running"] and self.fleet.status()["running"][0]["step"] == "build-a",
                 message="the step")
        supervisor = flock_holder(self.fleet.root / "alpha" / f"{record['job']}.lock")
        os.kill(supervisor, signal.SIGKILL)
        job = int(wait_for(lambda: (self.base / "go.pid").read_text().strip(), message="the job's pid"))
        wait_for(lambda: not Path(f"/proc/{job}").exists() or "Z" in Path(f"/proc/{job}/stat").read_text().split()[2],
                 message="the job to stop with its supervisor")
        probe = os.open(self.fleet.fleet_lock, os.O_RDONLY)
        try:
            wait_for(lambda: self.try_lock(probe), message="the fleet lock to be released")
        finally:
            os.close(probe)
        report = self.fleet.status("beta")  # Another officer derives the ending but cannot write it.
        [ended] = report["ended"]
        self.assertEqual((ended["job"], ended["state"], ended["step"], ended["reason"]),
                         (record["job"], "interrupted", "build-a", "supervisor-gone"))
        self.assertEqual(report["running"], [])
        self.assertEqual(self.fleet.record("alpha")["state"], "started")
        self.fleet.status("alpha")  # The owner's next call writes it down.
        persisted = self.fleet.record("alpha")
        self.assertEqual((persisted["state"], persisted["step"]), ("interrupted", "build-a"))
        self.assertIn("endedAt", persisted)
        self.assertNotIn("derived", persisted)

    def test_a_killed_waiter_is_derived_as_having_left_the_queue(self):
        self.fleet.hold()
        self.fleet.run("alpha", "run", "--label", "check:api", "--detach", "--", "true")
        record = wait_for(lambda: self.fleet.record("alpha", "queued"), message="the job to queue")
        wait_for(lambda: self.fleet.status()["waiting"], message="the job to wait")
        os.kill(flock_holder(self.fleet.root / "alpha" / f"{record['job']}.lock"), signal.SIGKILL)
        ended = wait_for(lambda: self.fleet.status()["ended"], message="a derived ending")
        self.assertEqual([entry["state"] for entry in ended], ["left-queue"])

    def test_a_stopped_waiter_records_that_it_left_the_queue(self):
        self.fleet.hold()
        self.fleet.run("alpha", "run", "--label", "check:api", "--detach", "--", "true")
        record = wait_for(lambda: (r := self.fleet.record("alpha", "queued")) and r.get("waitingOn") and r,
                          message="the job to wait")
        os.kill(flock_holder(self.fleet.root / "alpha" / f"{record['job']}.lock"), signal.SIGTERM)
        stopped = wait_for(lambda: self.fleet.record("alpha", "left-queue"), message="the recorded ending")
        self.assertEqual((stopped["reason"], stopped["exitStatus"]), ("stopped", 75))

    def test_a_reader_never_overwrites_an_ending_recorded_after_its_first_look(self):
        directory = self.fleet.root / "alpha"
        job = "20261221T150000Z-0123abcd"
        (directory / f"{job}.lock").touch(mode=0o640)
        started = {"version": 1, "job": job, "officer": "alpha", "state": "started", "queuedAt": "2026-12-21T15:00:00Z",
                   "startedAt": "2026-12-21T15:00:01Z", "step": "lint"}
        finished = {**started, "state": "finished", "exitStatus": 0, "endedAt": "2026-12-21T15:00:09Z"}
        fleet_job.write_record(directory, finished)
        config = fleet_job.settings(self.fleet.env("alpha"))
        # The reader saw the job running with its lock free; the job recorded its end before the write.
        stale = [(fleet_job.derive(started, directory), directory)]
        original = fleet_job.read_records
        fleet_job.read_records = lambda *_: stale
        try:
            fleet_job.persist_derived(config)
        finally:
            fleet_job.read_records = original
        self.assertEqual(self.fleet.record("alpha"), finished)
        # With the record still active, the same call writes the derived ending down.
        fleet_job.write_record(directory, started)
        fleet_job.persist_derived(config)
        self.assertEqual((self.fleet.record("alpha")["state"], self.fleet.record("alpha")["step"]),
                         ("interrupted", "lint"))

    def test_a_reader_leaves_a_job_whose_supervisor_holds_its_lock(self):
        directory = self.fleet.root / "alpha"
        job = "20261221T150000Z-4567cdef"
        lock = os.open(directory / f"{job}.lock", os.O_RDONLY | os.O_CREAT, 0o640)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX)
        record = {"version": 1, "job": job, "officer": "alpha", "state": "started",
                  "queuedAt": "2026-12-21T15:00:00Z", "startedAt": "2026-12-21T15:00:01Z"}
        fleet_job.write_record(directory, record)
        fleet_job.settle(directory, job)
        self.assertEqual(self.fleet.record("alpha"), record)

    def test_a_nested_fleet_job_is_refused_at_once_and_the_outer_job_finishes(self):
        job = f'"{sys.executable}" "{SCRIPT}"'
        inner = (f'{job} run --label check:inner -- true; echo $? > "{self.base}/inner-status"; '
                 f'{job} push --repo demo --branch b --head {"a" * 40} 2> "{self.base}/inner-push"; '
                 f'echo $? >> "{self.base}/inner-status"')
        started = time.monotonic()
        completed = self.fleet.run("alpha", "run", "--label", "check:outer", "--", "sh", "-c", inner, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertLess(time.monotonic() - started, 30)
        self.assertEqual((self.base / "inner-status").read_text().split(), ["2", "2"])
        self.assertIn("refused inside fleet job", completed.stdout)
        self.assertIn("refused inside fleet job", (self.base / "inner-push").read_text())
        [record] = self.fleet.records("alpha")
        self.assertEqual((record["label"], record["state"]), ("check:outer", "finished"))

    def test_a_job_that_ends_leaves_nothing_of_its_group_running(self):
        pid = self.base / "background.pid"
        completed = self.fleet.run("alpha", "run", "--label", "check:demo", "--", "sh", "-c",
                                   f'sleep 300 & echo $! > "{pid}"')
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        # The supervisor has exited, so its locks are free: by then the job's background process is gone.
        self.assertFalse(Path(f"/proc/{pid.read_text().strip()}").exists())
        self.assertIsNone(flock_holder(self.fleet.fleet_lock))

    def test_a_stopped_job_leaves_nothing_of_its_group_running(self):
        pid = self.base / "background.pid"
        runner = self.fleet.start("alpha", "run", "--label", "check:demo", "--", "sh", "-c",
                                  f'sleep 300 & echo $! > "{pid}"; wait')
        self.addCleanup(runner.stdout.close)
        wait_for(lambda: pid.exists() and pid.read_text().strip(), message="the background process")
        [record] = self.fleet.records("alpha")
        supervisor = flock_holder(self.fleet.root / "alpha" / f"{record['job']}.lock")
        os.kill(supervisor, signal.SIGTERM)
        self.assertEqual(runner.wait(timeout=60), 1)
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")
        self.assertFalse(Path(f"/proc/{pid.read_text().strip()}").exists())
        self.assertIsNone(flock_holder(self.fleet.fleet_lock))

    def test_a_label_outside_the_pattern_is_refused(self):
        for label in ("check:Desktop", "deploy:api", "check:api --token=x", "check:", "check:a/b", "push:a b"):
            completed = self.fleet.run("alpha", "run", "--label", label, "--", "true")
            self.assertEqual(completed.returncode, 2, label)
            self.assertIn("invalid label", completed.stderr)
        self.assertEqual(self.fleet.records("alpha"), [])
        self.assertEqual(list((self.fleet.root / "alpha").iterdir()), [])

    @staticmethod
    def try_lock(fd):
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        fcntl.flock(fd, fcntl.LOCK_UN)
        return True


class FleetJobPushTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base = Path(self.directory.name)
        self.fleet = Fleet(self.base)
        self.addCleanup(stop_fleet_processes, self.fleet.root)
        self.remote = self.base / "remote.git"
        self.git(self.base, "init", "--quiet", "--bare", "--initial-branch=main", str(self.remote))
        self.work = self.base / "work"
        self.git(self.base, "clone", "--quiet", str(self.remote), str(self.work))
        self.git(self.work, "switch", "--quiet", "-c", "feature")

    def git(self, cwd, *args, check=True, git_dir=None):
        if git_dir is not None:
            args = ("--git-dir", str(git_dir), *args)
        env = {**os.environ, "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.com",
               "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.com",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
        return subprocess.run(["git", *args], cwd=cwd, env=env, check=check, capture_output=True,
                               text=True).stdout.strip()

    def commit(self, message):
        self.git(self.work, "commit", "--quiet", "--allow-empty", "-m", message)
        return self.git(self.work, "rev-parse", "HEAD")

    def remote_head(self):
        return self.git(self.base, "ls-remote", str(self.remote), "refs/heads/feature").split("\t")[0] or None

    def push(self, head, *options, extra=None):
        return self.fleet.run("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head, *options,
                              cwd=self.work, extra=extra)

    def bare(self, name):
        path = self.base / f"{name}.git"
        self.git(self.base, "init", "--quiet", "--bare", "--initial-branch=main", str(path))
        return path

    def head_of_main(self, remote):
        return self.git(self.base, "ls-remote", str(remote), "refs/heads/main").split("\t")[0] or None

    def head_of(self, remote):
        return self.git(self.base, "ls-remote", str(remote), "refs/heads/feature").split("\t")[0] or None

    def test_the_branch_moving_while_the_push_waits_refuses_the_push(self):
        head = self.commit("checked")
        self.fleet.hold()
        self.addCleanup(lambda: self.fleet.held is not None and self.fleet.release())
        pusher = self.fleet.start("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head,
                                  cwd=self.work)
        self.addCleanup(lambda: pusher.stdout.close())
        wait_for(lambda: (r := self.fleet.record("alpha", "queued")) and r.get("waitingOn"), message="the queued push")
        moved = self.commit("moved meanwhile")
        self.fleet.release()
        self.assertEqual(pusher.wait(timeout=60), 1)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "checkout-mismatch"))
        self.assertNotIn(self.remote_head(), (head, moved))

    def test_the_skip_check_push_and_check_after_use_the_push_url(self):
        head = self.commit("one")
        for setting in ("pushurl", "pushInsteadOf"):
            with self.subTest(setting=setting):
                fetch, push = self.bare(f"fetch-{setting}"), self.bare(f"push-{setting}")
                self.git(self.work, "push", "--quiet", str(fetch), "feature")  # Already there: no skip from it.
                self.git(self.work, "remote", "set-url", "origin", str(fetch))
                if setting == "pushurl":
                    self.git(self.work, "config", "remote.origin.pushurl", str(push))
                else:
                    self.git(self.work, "config", f"url.{push}.pushInsteadOf", str(fetch))
                completed = self.push(head)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                record = self.fleet.record("alpha")
                self.assertEqual((record["state"], record["remoteSha"]), ("finished", head))
                self.assertEqual(self.head_of(push), head)
                if setting == "pushurl":
                    self.git(self.work, "config", "--unset-all", "remote.origin.pushurl")
                else:
                    self.git(self.work, "config", "--unset-all", f"url.{push}.pushInsteadOf")

    def test_several_push_urls_are_refused(self):
        head = self.commit("one")
        first, second = self.bare("first"), self.bare("second")
        self.git(self.work, "config", "remote.origin.pushurl", str(first))
        self.git(self.work, "config", "--add", "remote.origin.pushurl", str(second))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "push-destination-ambiguous"))
        self.assertEqual((self.head_of(first), self.head_of(second), self.remote_head()), (None, None, None))

    def test_a_signed_push_is_refused_before_anything_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        adapter = stubs / "subspace-github-officer"
        adapter.write_text(f'#!/bin/sh\ntouch "{self.base}/adapter-ran"\n')
        adapter.chmod(0o755)
        self.fleet.hold()  # A push that reached the lock would wait or be refused there, not here.
        self.addCleanup(lambda: self.fleet.held is not None and self.fleet.release())
        completed = self.push(head, "--signed", extra={"PATH": f"{stubs}:{os.environ['PATH']}"})
        self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
        self.assertIn("signed pushes need a Stargate adapter that accepts an expected head", completed.stderr)
        self.assertIn("subspace-github-officer push directly", completed.stderr)
        self.assertEqual(list((self.fleet.root / "alpha").iterdir()), [])
        self.assertFalse((self.base / "adapter-ran").exists())
        self.assertFalse((self.base / "home-alpha" / ".local").exists())
        self.assertIsNone(self.remote_head())

    def test_git_pushes_the_checked_sha_itself(self):
        head = "a" * 40
        supervisor = fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None, "remote": "origin", "cwd": str(self.work),
            "record": {"officer": "alpha", "branch": "feature", "head": head, "repository": "demo"}})
        command = supervisor.push_command(Path("/hooks"))
        self.assertEqual(command[command.index("push"):],
                         ["push", "--no-follow-tags", "--recurse-submodules=no", "--no-signed",
                          "--receive-pack=git-receive-pack", "--end-of-options", "origin",
                          f"{head}^{{commit}}:refs/heads/feature"])
        self.assertEqual(command[:command.index("push")],
                         ["git", "-c", "http.followRedirects=false", "-c", "core.hooksPath=/hooks",
                          "-c", "push.pushOption=", "-c", "remote.origin.mirror=false"])

    def slow_hook(self):
        """A pre-push hook that says it started, then waits for the test to release it; returns the head of a
        commit with a tracked file."""
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(f"""#!/bin/sh
echo started >> "{self.base}/hook-runs"
while [ ! -e "{self.base}/release" ]; do sleep 0.05; done
echo ended >> "{self.base}/hook-runs"
""")
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        return self.tracked()

    def tracked(self):
        (self.work / "tracked.txt").write_text("checked\n")
        self.git(self.work, "add", "tracked.txt")
        return self.commit("tracked")

    def hook_runs(self):
        path = self.base / "hook-runs"
        return path.read_text().split() if path.exists() else []

    def start_push(self, head, *options):
        pusher = self.fleet.start("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head, *options,
                                  cwd=self.work)
        self.addCleanup(pusher.stdout.close)
        self.addCleanup(pusher.wait, timeout=60)
        self.addCleanup(lambda: (self.base / "release").touch())
        return pusher

    def test_a_checkout_changed_while_the_hooks_run_fails_the_push_and_keeps_the_remote_sha(self):
        head = self.slow_hook()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.work / "tracked.txt").write_text("changed while the hooks ran\n")
        (self.work / "new.txt").write_text("untracked\n")
        (self.base / "release").touch()
        output = pusher.communicate(timeout=60)[0]
        self.assertEqual(pusher.returncode, 1, output)
        self.assertIn("failed (checkout-changed-during-push)", output)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "checkout-changed-during-push", head))
        self.assertEqual(self.remote_head(), head)

    def test_a_checkout_left_alone_while_the_hooks_run_pushes_as_before(self):
        head = self.slow_hook()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.base / "release").touch()
        output = pusher.communicate(timeout=60)[0]
        self.assertEqual(pusher.returncode, 0, output)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("finished", None, head))

    def test_two_pushes_from_one_checkout_never_overlap(self):
        head = self.slow_hook()
        first = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the first hook")
        [running] = self.fleet.records("alpha")
        checkout = next(lock for lock in running["holding"] if lock.startswith("checkout:"))
        self.assertEqual(running["holding"], [checkout, "fleet"])
        # Refused at once without waiting, by the checkout's lock, which comes before the fleet lock.
        refused = self.push(head, "--no-wait")
        self.assertEqual(refused.returncode, 75, refused.stdout + refused.stderr)
        self.assertIn(f"the {checkout} lock is held by job {running['job']}", refused.stdout + refused.stderr)
        # Waiting, it queues on the checkout and runs no hook until the first push has ended.
        second = self.start_push(head, "--wait")
        wait_for(lambda: any(record.get("waitingOn") == checkout for record in self.fleet.records("alpha")),
                 message="the second push queued on the checkout")
        self.assertEqual(self.hook_runs(), ["started"])
        (self.base / "release").touch()
        self.assertEqual(first.wait(timeout=60), 0)
        self.assertEqual(second.wait(timeout=60), 0)
        self.assertEqual(self.hook_runs(), ["started", "ended"])
        states = sorted((record["state"], record.get("reason")) for record in self.fleet.records("alpha"))
        self.assertEqual(states, [("finished", None), ("refused", "lock-busy"), ("skipped", "already-landed")])

    def stub_git(self, trigger, action, *, after=False):
        """A git on PATH that runs Python action once, before (or after) the real git, on the first call whose
        arguments include trigger; returns the environment that puts it first."""
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git").write_text(f"""#!{sys.executable}
import os, subprocess, sys
from pathlib import Path
mark = Path({str(self.base / "stub-ran")!r})
hit = {trigger!r} in sys.argv[1:] and not mark.exists()
def act():
    mark.touch()
    {action}
if hit and not {after!r}:
    act()
status = subprocess.run(["/usr/bin/git", *sys.argv[1:]]).returncode
if hit and {after!r}:
    act()
sys.exit(status)
""")
        (stubs / "git").chmod(0o755)
        return {"PATH": f"{stubs}:{os.environ['PATH']}"}

    def configure(self, *args):
        return f"subprocess.run(['/usr/bin/git', '-C', {str(self.work)!r}, 'config', *{list(args)!r}], check=True)"

    def test_a_change_right_after_the_snapshot_is_caught_when_the_push_ends(self):
        head = self.tracked()
        # Once the snapshot's last read has returned, before any check of it: nothing in between is missed.
        extra = self.stub_git("--porcelain=v2", f"Path({str(self.work / 'tracked.txt')!r}).write_text('late')",
                              after=True)
        completed = self.push(head, extra=extra)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "checkout-changed-during-push", head))

    def test_a_destination_changed_at_launch_is_refused_before_anything_is_sent(self):
        head = self.commit("one")
        other = self.bare("other")
        completed = self.push(head, extra=self.stub_git("push", self.configure("remote.origin.pushurl", str(other))))
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertIn("refused a push to a URL other than the checked one", completed.stdout)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("failed", "push-destination-changed"))
        self.assertEqual((self.remote_head(), self.head_of(other)), (None, None))

    def test_a_push_url_added_at_launch_receives_nothing(self):
        head = self.commit("one")
        other = self.bare("other")
        self.git(self.work, "config", "remote.origin.pushurl", str(self.remote))
        completed = self.push(head, extra=self.stub_git("push", self.configure("--add", "remote.origin.pushurl",
                                                                               str(other))))
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "push-destination-changed", head))
        self.assertEqual((self.remote_head(), self.head_of(other)), (head, None))

    def test_a_destination_that_rewriting_would_change_again_is_refused(self):
        head = self.commit("one")
        middle, final = self.bare("middle"), self.bare("final")
        # origin's URL becomes middle in one pass, as git push applies it; middle read directly becomes final.
        self.git(self.work, "config", f"url.{middle}.insteadOf", str(self.remote))
        self.git(self.work, "config", f"url.{final}.insteadOf", str(middle))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "push-destination-rewritten"))
        self.assertEqual((self.remote_head(), self.head_of(middle), self.head_of(final)), (None, None, None))

    def test_the_hooks_see_the_remote_name_and_the_checked_url(self):
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(f'#!/bin/sh\necho "$1|$2|$PRE_COMMIT_REMOTE_NAME" > "{self.base}/seen"\n')
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        head = self.commit("one")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.base / "seen").read_text(), f"origin|{self.remote}|\n")

    def test_untracked_files_count_even_when_the_configuration_hides_them(self):
        head = self.slow_hook()
        self.git(self.work, "config", "status.showUntrackedFiles", "no")
        (self.work / "before.txt").write_text("untracked\n")
        refused = self.push(head)
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        [first] = self.fleet.records("alpha")
        self.assertEqual(first["reason"], "worktree-dirty")
        (self.work / "before.txt").unlink()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.work / "during.txt").write_text("untracked\n")
        (self.base / "release").touch()
        self.assertEqual(pusher.wait(timeout=60), 1)
        [second] = [record for record in self.fleet.records("alpha") if record["job"] != first["job"]]
        self.assertEqual(second["reason"], "checkout-changed-during-push")

    def test_a_path_that_is_not_utf8_is_read_without_breaking_the_supervisor(self):
        head = self.slow_hook()
        name = os.path.join(os.fsencode(str(self.work)), b"caf\xe9.txt")
        with open(name, "wb") as untracked:
            untracked.write(b"x")
        refused = self.push(head)
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        [first] = self.fleet.records("alpha")
        self.assertEqual(first["reason"], "worktree-dirty")
        os.unlink(name)
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        with open(name, "wb") as untracked:
            untracked.write(b"x")
        (self.base / "release").touch()
        self.assertEqual(pusher.wait(timeout=60), 1)
        [second] = [record for record in self.fleet.records("alpha") if record["job"] != first["job"]]
        self.assertEqual(second["reason"], "checkout-changed-during-push")

    def test_a_remote_path_with_spaces_works(self):
        head = self.commit("one")
        spaced = self.bare("a remote with spaces")
        self.git(self.work, "remote", "set-url", "origin", str(spaced))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.fleet.record("alpha")["remoteSha"], self.head_of(spaced)), (head, head))

    def remote_refs(self, remote=None):
        out = self.git(self.base, "for-each-ref", "--format=%(refname)", git_dir=remote or self.remote)
        return out.split()

    def assert_only_the_branch(self, completed, head, also=()):
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["state"], "finished")
        self.assertEqual(self.remote_refs(), sorted(["refs/heads/feature", *also]))
        self.assertEqual(self.head_of(self.remote), head)

    def published_main(self):
        """A main branch on the remote and its remote-tracking ref, which git compares a push's commits with when
        it looks for submodule commits to push or check, and negotiates from."""
        self.commit("base")
        self.git(self.work, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.git(self.work, "fetch", "--quiet", "origin")

    def test_a_reachable_annotated_tag_does_not_follow_the_branch(self):
        head = self.commit("one")
        self.git(self.work, "tag", "--annotate", "--message", "release", "v1.0")
        self.git(self.work, "config", "push.followTags", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_a_submodule_commit_is_not_pushed_or_checked(self):
        library = self.bare("library")
        published = self.base / "library"
        self.git(self.base, "clone", "--quiet", str(library), str(published))
        self.git(published, "commit", "--quiet", "--allow-empty", "-m", "published")
        self.git(published, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.published_main()
        self.git(self.work, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", str(library), "library")
        self.git(self.work / "library", "commit", "--quiet", "--allow-empty", "-m", "only here")
        self.git(self.work, "add", "library")
        head = self.commit("library moved")
        for setting in (("push.recurseSubmodules", "on-demand"), ("push.recurseSubmodules", "check"),
                        ("submodule.recurse", "true")):
            with self.subTest(setting=setting):
                self.git(self.work, "config", *setting)
                self.git(self.base, "update-ref", "-d", "refs/heads/feature", git_dir=self.remote, check=False)
                self.assert_only_the_branch(self.push(head), head, also=["refs/heads/main"])
                self.assertEqual(self.head_of_main(library), self.git(published, "rev-parse", "HEAD"))
                self.git(self.work, "config", "--unset", setting[0])

    def test_a_signed_push_configured_for_every_push_is_not_signed(self):
        head = self.commit("one")
        # This remote cannot take a signed push: with push.gpgSign=true alone, git refuses to push.
        self.git(self.work, "config", "push.gpgSign", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_configured_push_options_are_not_sent(self):
        head = self.commit("one")
        self.git(self.base, "config", "receive.advertisePushOptions", "true", git_dir=self.remote)
        hook = self.remote / "hooks" / "pre-receive"
        hook.write_text(f'#!/bin/sh\necho "${{GIT_PUSH_OPTION_COUNT:-none}}" > "{self.base}/options"\n')
        hook.chmod(0o755)
        self.git(self.work, "config", "push.pushOption", "ci.skip")
        self.assert_only_the_branch(self.push(head), head)
        self.assertEqual((self.base / "options").read_text(), "0\n")

    def test_a_mirror_remote_and_its_push_refspecs_push_only_the_branch(self):
        head = self.commit("one")
        self.git(self.work, "branch", "other")
        self.git(self.work, "tag", "--annotate", "--message", "release", "v1.0")
        self.git(self.work, "config", "remote.origin.push", "+refs/*:refs/*")
        self.assert_only_the_branch(self.push(head), head)
        for ref in self.remote_refs():
            self.git(self.base, "update-ref", "-d", ref, git_dir=self.remote)
        self.git(self.work, "config", "remote.origin.mirror", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_a_configured_receive_pack_command_never_runs(self):
        head = self.commit("one")
        self.git(self.work, "config", "remote.origin.receivepack", f'touch "{self.base}/ran"; git-receive-pack')
        self.assert_only_the_branch(self.push(head), head)
        self.assertFalse((self.base / "ran").exists())

    def test_a_remote_helper_is_refused_and_never_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-fake").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-fake").chmod(0o755)
        extra = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        for setting in (("remote.origin.vcs", "fake"), ("remote.origin.url", f"fake::{self.remote}")):
            with self.subTest(setting=setting[0]):
                previous = self.git(self.work, "config", setting[0], check=False)
                self.git(self.work, "config", *setting)
                completed = self.push(head, extra=extra)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-helper")
                self.assertFalse((self.base / "ran").exists())
                if previous:
                    self.git(self.work, "config", setting[0], previous)
                else:
                    self.git(self.work, "config", "--unset", setting[0])
        self.assertEqual(self.remote_refs(), [])

    def supervisor(self, destination=None):
        supervisor = fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None, "remote": "origin", "cwd": str(self.work), "env": {},
            "record": {"officer": "alpha", "branch": "feature", "head": "a" * 40, "repository": "demo",
                       "job": "20261221T000000Z-0000abcd", "log": str(self.base / "job.log")}})
        supervisor.destination = destination
        return supervisor

    def test_plain_http_is_refused_whatever_the_protocol_configuration_allows(self):
        head = self.commit("one")
        self.git(self.work, "config", "protocol.http.allow", "always")
        self.git(self.work, "remote", "set-url", "origin", "http://127.0.0.1:9/demo.git")
        for inherited in ({}, {"GIT_ALLOW_PROTOCOL": "http:https"}):
            with self.subTest(inherited=inherited):
                completed = self.push(head, extra=inherited)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-transport")
        # Every git command it runs refuses the transport too, an inherited GIT_ALLOW_PROTOCOL notwithstanding.
        with mock.patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "http:https"}):
            refused = self.supervisor().git("ls-remote", "http://127.0.0.1:9/demo.git", check=False)
        self.assertIn(b"transport 'http' not allowed", refused.stderr)

    def test_a_scheme_served_by_a_remote_helper_is_refused_and_the_helper_never_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-name").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-name").chmod(0o755)
        self.git(self.work, "config", "protocol.name.allow", "always")
        self.git(self.work, "remote", "set-url", "origin", "name://example/demo")
        path = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        completed = self.push(head, extra=path)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-transport")
        with mock.patch.dict(os.environ, path):
            refused = self.supervisor().git("ls-remote", "name://example/demo", check=False)
        self.assertIn(b"transport 'name' not allowed", refused.stderr)
        self.assertFalse((self.base / "ran").exists())

    def test_a_helper_named_like_an_allowed_transport_is_refused_whatever_git_config_is_pointed_at(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-ssh").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-ssh").chmod(0o755)
        self.git(self.work, "config", "remote.origin.vcs", "ssh")
        empty = self.base / "empty.gitconfig"
        empty.touch()
        path = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        for inherited in ({}, {"GIT_CONFIG": str(empty)}):
            with self.subTest(inherited=inherited):
                completed = self.push(head, extra={**path, **inherited})
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-helper")
        self.assertFalse((self.base / "ran").exists())
        self.assertEqual(self.remote_refs(), [])

    def test_a_configuration_probe_that_fails_is_refused(self):
        supervisor = self.supervisor()
        real = supervisor.git

        def failing(*args, **options):
            if args[0] == "config":
                return subprocess.CompletedProcess(args, 128, b"", b"fatal: bad config")
            return real(*args, **options)

        supervisor.git = failing
        self.assertEqual(supervisor.push_destination(), (None, "push-config-unreadable"))

    def test_the_checkouts_own_hook_sees_the_callers_allowlist_or_none(self):
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(
            f'#!/bin/sh\necho "${{GIT_ALLOW_PROTOCOL-unset}}|${{FLEET_JOB_CALLER_ALLOW_PROTOCOL-unset}}" '
            f'>> "{self.base}/seen"\n')
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        for inherited in ({}, {"GIT_ALLOW_PROTOCOL": "file:https:ssh:git"}, {"GIT_ALLOW_PROTOCOL": ""}):
            with self.subTest(inherited=inherited):
                head = self.commit(f"for {inherited}")
                env = {key: value for key, value in self.fleet.env("alpha", extra=inherited).items()
                       if inherited or key != "GIT_ALLOW_PROTOCOL"}
                completed = subprocess.run([sys.executable, str(SCRIPT), "push", "--repo", "demo", "--branch",
                                            "feature", "--head", head], env=env, cwd=self.work, capture_output=True,
                                           text=True, timeout=60)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.base / "seen").read_text().splitlines(),
                         ["unset|unset", "file:https:ssh:git|unset", "|unset"])

    def test_every_git_command_refuses_redirects_for_the_checked_url_too(self):
        # A URL that holds `=`, which a -c option would split there, with a URL-specific setting that would beat
        # a general one: the checked URL's own setting, an environment entry, outranks it.
        url = "https://example.com/path.git=1"
        self.git(self.work, "config", f"http.{url}.followRedirects", "true")
        self.git(self.work, "config", "http.https://example.com/.followRedirects", "true")
        supervisor = self.supervisor(url)
        self.assertEqual(supervisor.git("config", "--get-urlmatch", "http.followRedirects", url).stdout, b"false\n")
        with mock.patch.object(fleet_job.subprocess, "run",
                               return_value=subprocess.CompletedProcess([], 0, b"", b"")) as run:
            supervisor.remote_sha()
            supervisor.git("fetch", "--quiet", "--end-of-options", url)
        commands = [(call.args[0], call.kwargs["env"]) for call in run.call_args_list]
        # The push itself, run as the job, with the environment execute() gives it.
        supervisor.remote_sha = lambda: None
        supervisor.snapshot = lambda: (None, "baseline")
        with mock.patch.object(fleet_job.subprocess, "Popen", wraps=subprocess.Popen) as popen:
            supervisor.execute(["true"], {"FLEET_JOB_REFUSED": str(self.base / "refused")}, "baseline")
        commands.append((supervisor.push_command(Path("/hooks")), popen.call_args.kwargs["env"]))
        self.assertEqual(len(commands), 3)
        for argv, env in commands:
            self.assertIn("http.followRedirects=false", argv)
            self.assertFalse([arg for arg in argv if "followRedirects" in arg and url in arg], argv)
            count = int(env["GIT_CONFIG_COUNT"])
            self.assertEqual((env[f"GIT_CONFIG_KEY_{count - 1}"], env[f"GIT_CONFIG_VALUE_{count - 1}"]),
                             (f"http.{url}.followRedirects", "false"))
            self.assertEqual(env["GIT_ALLOW_PROTOCOL"], "file:https:ssh")

    def test_inherited_git_configuration_neither_breaks_nor_outranks_the_checked_urls_setting(self):
        url = "https://example.com/path.git=1"
        inherited = {"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "fixture.kept", "GIT_CONFIG_VALUE_0": "yes",
                     "GIT_CONFIG_KEY_1": f"http.{url}.followRedirects", "GIT_CONFIG_VALUE_1": "true",
                     "GIT_CONFIG_PARAMETERS": f"'http.{url}.followredirects'='true'"}
        supervisor = self.supervisor(url)
        with mock.patch.dict(os.environ, inherited):
            effective = supervisor.git("config", "--get-urlmatch", "http.followRedirects", url).stdout
            kept = supervisor.git("config", "--get", "fixture.kept").stdout
        self.assertEqual((effective, kept), (b"false\n", b"yes\n"))
        env = supervisor.git_environment(inherited)
        self.assertEqual((env["GIT_CONFIG_COUNT"], env["GIT_CONFIG_KEY_2"], env["GIT_CONFIG_VALUE_2"]),
                         ("3", f"http.{url}.followRedirects", "false"))
        self.assertNotIn("GIT_CONFIG_PARAMETERS", env)

    def test_only_a_leading_helper_prefix_counts_as_a_remote_helper(self):
        for url, expected in (("ssh://[2001:db8::1]/repo.git", "ssh"), ("/srv/repos/a::b.git", "file"),
                              ("git@github.com:example/demo.git", "ssh"), ("../demo.git", "file"),
                              ("git+ssh://example.com/demo.git", "ssh"), ("ssh+git://example.com/demo.git", "ssh"),
                              ("file:///srv/demo.git", "file"), ("https://github.com/example/demo.git", "https"),
                              ("fake::https://github.com/example/demo.git", None), ("http://example.com/x", None),
                              ("git://example.com/x", None), ("name://example/demo", None)):
            with self.subTest(url=url):
                self.assertEqual(fleet_job.transport(url), expected)
        self.git(self.work, "remote", "set-url", "origin", "ssh://[2001:db8::1]/repo.git")
        self.assertEqual(self.supervisor().push_destination(), ("ssh://[2001:db8::1]/repo.git", None))
        self.git(self.work, "remote", "set-url", "origin", "fake::https://github.com/example/demo.git")
        self.assertEqual(self.supervisor().push_destination(), (None, "push-destination-helper"))
        head = self.commit("one")
        colons = self.bare("a::b")
        self.git(self.work, "remote", "set-url", "origin", str(colons))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.head_of(colons), head)

    def test_a_branch_or_tag_named_after_the_head_does_not_change_what_is_pushed(self):
        for kind in ("branch", "tag"):
            with self.subTest(kind=kind):
                other = self.commit(f"other for {kind}")
                head = self.commit(f"head for {kind}")
                # A ref of the head's full name at another commit, which a bare SHA source would publish.
                self.git(self.work, kind, head, other)
                completed = self.push(head)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                [record] = [record for record in self.fleet.records("alpha") if record["head"] == head]
                self.assertEqual((record["state"], record["remoteSha"]), ("finished", head))
                self.assertEqual(self.remote_head(), head)

    def test_an_option_like_remote_is_refused(self):
        head = self.commit("one")
        for remote in ("--upload-pack=touch pwned", "-x", "origin;id", ""):
            with self.subTest(remote=remote):
                completed = self.push(head, f"--remote={remote}")
                self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
                self.assertIn("invalid remote name", completed.stderr)
        self.assertEqual(self.fleet.records("alpha"), [])
        self.assertFalse((self.work / "pwned").exists())

    def test_a_push_lands_and_records_the_remote_sha(self):
        head = self.commit("one")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["label"], record["remoteSha"], record["head"]),
                         ("finished", "push:demo", head, head))
        self.assertEqual(self.remote_head(), head)

    def test_a_retry_skips_a_head_that_already_landed(self):
        head = self.commit("one")
        self.git(self.work, "push", "--quiet", "origin", "feature")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("skipped", "already-landed", head))
        self.assertNotIn("startedAt", record)

    def test_a_push_is_refused_when_the_remote_has_diverged(self):
        self.commit("base")
        self.git(self.work, "push", "--quiet", "origin", "feature")
        other = self.base / "other"
        self.git(self.base, "clone", "--quiet", "--branch", "feature", str(self.remote), str(other))
        self.git(other, "commit", "--quiet", "--allow-empty", "-m", "elsewhere")
        self.git(other, "push", "--quiet", "origin", "feature")
        moved = self.remote_head()
        head = self.commit("here")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("refused", "remote-diverged", moved))
        self.assertEqual(self.remote_head(), moved)

    def test_a_push_needs_the_branch_checked_out_at_its_head(self):
        head = self.commit("one")
        self.commit("two")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["reason"], "checkout-mismatch")
        self.assertIsNone(self.remote_head())


if __name__ == "__main__":
    unittest.main()
