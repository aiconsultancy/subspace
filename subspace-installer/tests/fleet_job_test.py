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


SCRIPT = Path(__file__).resolve().parents[1] / "lib" / "fleet_job.py"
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

    def env(self, officer, policy="flock"):
        return {**os.environ, "FLEET_JOB_STATE": str(self.root), "FLEET_JOB_OFFICER": officer,
                "FLEET_JOB_FLEET_LOCK": str(self.fleet_lock), "HOME": str(self.base / f"home-{officer}"),
                "FLEET_JOB_POLICY": policy}

    def run(self, officer, *args, policy="flock", cwd=None, timeout=60):
        return subprocess.run([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy), cwd=cwd or self.base,
                              capture_output=True, text=True, timeout=timeout)

    def start(self, officer, *args, policy="flock", cwd=None):
        return subprocess.Popen([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy),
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
        self.remote = self.base / "remote.git"
        self.git(self.base, "init", "--quiet", "--bare", "--initial-branch=main", str(self.remote))
        self.work = self.base / "work"
        self.git(self.base, "clone", "--quiet", str(self.remote), str(self.work))
        self.git(self.work, "switch", "--quiet", "-c", "feature")

    def git(self, cwd, *args):
        env = {**os.environ, "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.com",
               "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.com",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
        return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True,
                               text=True).stdout.strip()

    def commit(self, message):
        self.git(self.work, "commit", "--quiet", "--allow-empty", "-m", message)
        return self.git(self.work, "rev-parse", "HEAD")

    def remote_head(self):
        return self.git(self.base, "ls-remote", str(self.remote), "refs/heads/feature").split("\t")[0] or None

    def push(self, head):
        return self.fleet.run("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head,
                              cwd=self.work)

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
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("refused", "remote-diverged", moved))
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
