"""Exercise fleet-job (lib/fleet_job.py) runs, locks, the ledger and its readers with two officers' ledgers and a
fleet lock in temporary directories: no root, no real users. Each officer is named through the test overrides,
which the installed command drops. The pushes are in fleet_job_push_test.py."""

import fcntl
import io
import json
import os
from pathlib import Path
import signal
import stat
import sys
import tempfile
import time
import unittest
from unittest import mock

from fleet_job_support import (Fleet, OFFICERS, SCRIPT, fleet_job, flock_holder, no_leftover_processes,
                               stop_fleet_processes, wait_for)

tearDownModule = no_leftover_processes


def stopped(pid):
    """Whether pid has exited: gone, or a zombie; a process can disappear between any two reads of /proc."""
    try:
        return Path(f"/proc/{pid}/stat").read_text().split()[2] == "Z"
    except (FileNotFoundError, ProcessLookupError):
        return True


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
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), self.fleet.officer_mode)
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
        wait_for(lambda: stopped(job), message="the job to stop with its supervisor")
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

    def test_the_launcher_copies_output_written_just_before_the_supervisor_exits(self):
        log = self.base / "job.log"
        log.write_bytes(b"first line\n")
        record = self.fleet.root / "alpha" / "20261221T000000Z-0000abcd.json"
        record.write_text(json.dumps({"job": record.stem, "state": "finished", "exitStatus": 0}))

        class Supervisor:
            """Exited by the first look, having written the job's last line just before it; never writes again."""
            polls = 0

            def poll(self):
                self.polls += 1
                if self.polls == 1:
                    with open(log, "ab") as output:
                        output.write(b"final child output\n")
                return 0

        stdout = io.TextIOWrapper(io.BytesIO())
        with mock.patch.object(fleet_job.sys, "stdout", stdout):
            self.assertEqual(fleet_job.follow(Supervisor(), record, log), 0)
            stdout.flush()
            copied = stdout.buffer.getvalue()
        self.assertEqual(copied, b"first line\nfinal child output\n")

    def logs(self):
        return self.base / "home-alpha" / ".local" / "state" / "subspace" / "fleet-jobs"

    def test_the_log_directory_is_made_exactly_0700(self):
        logs = self.logs()
        for mode in (0o750, 0o2700):
            with self.subTest(mode=oct(mode)):
                logs.mkdir(parents=True, exist_ok=True)
                try:
                    logs.chmod(mode)
                except PermissionError:
                    self.skipTest(f"this file system refuses mode {oct(mode)}")
                if stat.S_IMODE(logs.stat().st_mode) != mode:
                    self.skipTest(f"this file system does not keep mode {oct(mode)}")
                completed = self.fleet.run("alpha", "run", "--label", "check:demo", "--", "true")
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                self.assertEqual(stat.S_IMODE(logs.stat().st_mode), 0o700)

    def test_a_log_directory_that_is_a_symbolic_link_is_left_alone(self):
        target = self.base / "elsewhere"
        target.mkdir()
        target.chmod(0o750)
        logs = self.logs()
        logs.parent.mkdir(parents=True)
        logs.symlink_to(target)
        completed = self.fleet.run("alpha", "run", "--label", "check:demo", "--", "true")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((logs.is_symlink(), stat.S_IMODE(target.stat().st_mode)), (True, 0o750))

    def test_a_log_directory_whose_descriptor_will_not_close_is_still_made_0700(self):
        logs = self.base / "logs"
        logs.mkdir()
        logs.chmod(0o750)
        real_close, closes = os.close, []

        def failing_close(fd):
            closes.append(fd)
            real_close(fd)
            raise OSError(5, "Input/output error")

        with mock.patch.object(fleet_job.os, "close", failing_close):
            fleet_job.private_directory(logs)
        self.assertEqual(len(closes), 1)
        self.assertEqual(stat.S_IMODE(logs.stat().st_mode), 0o700)

    def test_the_fixture_makes_the_installers_ledger_whatever_the_umask(self):
        (self.base / "under-umask-077").mkdir()
        previous = os.umask(0o077)
        try:
            fleet = Fleet(self.base / "under-umask-077")
        finally:
            os.umask(previous)
        self.assertEqual(os.umask(previous), previous)  # Restored.
        self.assertIn(fleet.officer_mode, (0o2750, 0o750))
        self.assertEqual(stat.S_IMODE(fleet.root.stat().st_mode), 0o750)
        for officer in OFFICERS:
            self.assertEqual(stat.S_IMODE((fleet.root / officer).stat().st_mode), fleet.officer_mode)

    def test_status_shows_finished_and_failed_jobs_with_their_exit_status(self):
        finished = self.fleet.run("alpha", "run", "--label", "check:api", "--", "true")
        failed = self.fleet.run("alpha", "run", "--label", "build:desktop", "--", "sh", "-c", "exit 3")
        self.assertEqual((finished.returncode, failed.returncode), (0, 3))
        jobs = {record["label"]: record["job"] for record in self.fleet.records("alpha")}
        text = self.fleet.run("beta", "status").stdout
        self.assertIn(f"{jobs['check:api']}  alpha  check:api  finished  exit 0\n", text)
        self.assertIn(f"{jobs['build:desktop']}  alpha  build:desktop  failed (exit-status)  exit 3\n", text)
        ended = {entry["label"]: entry for entry in self.fleet.status("beta")["ended"]}
        self.assertEqual({label: (entry["state"], entry["exitStatus"]) for label, entry in ended.items()},
                         {"check:api": ("finished", 0), "build:desktop": ("failed", 3)})

    def ended(self, number, hours_ago, queued_hours_ago=None, state="finished", **extra):
        """A job written straight into alpha's ledger: queued queued_hours_ago (by default when it ended), ended
        hours_ago, its ID from its queue time and number."""
        def stamp(hours, form="%Y-%m-%dT%H:%M:%SZ"):
            return time.strftime(form, time.gmtime(time.time() - hours * 3600))
        queued = hours_ago if queued_hours_ago is None else queued_hours_ago
        job = stamp(queued, "%Y%m%dT%H%M%SZ") + f"-{number:08x}"
        fleet_job.write_record(self.fleet.root / "alpha", {
            "version": 1, "job": job, "kind": "run", "officer": "alpha", "label": f"check:job{number}",
            "state": state, "queuedAt": stamp(queued), "startedAt": stamp(queued), "endedAt": stamp(hours_ago),
            "exitStatus": 0, **extra})
        return job

    def ended_section(self):
        text = self.fleet.run("beta", "status").stdout
        return text[text.index("Ended, the most recent last:\n"):].splitlines()[1:]

    def test_status_leaves_out_jobs_that_ended_before_the_window(self):
        # Queued recently but ended long ago: only its end puts it out of the window.
        recent, old = self.ended(1, 1), self.ended(2, 30, queued_hours_ago=0.5)
        self.assertEqual([entry["job"] for entry in self.fleet.status()["ended"]], [recent])
        self.assertNotIn(old, self.fleet.run("beta", "status").stdout)
        wider = json.loads(self.fleet.run("beta", "status", "--json", "--since", "48").stdout)
        self.assertEqual([entry["job"] for entry in wider["ended"]], [old, recent])

    def test_status_orders_endings_by_when_they_ended(self):
        # Queue times and IDs run the other way from the end times.
        late = self.ended(1, 1, queued_hours_ago=5)
        early = self.ended(2, 3, queued_hours_ago=2)
        middle = self.ended(3, 2, queued_hours_ago=4)
        expected = [early, middle, late]
        self.assertEqual([entry["job"] for entry in self.fleet.status()["ended"]], expected)
        self.assertEqual([line.split()[0] for line in self.ended_section()], expected)

    def test_an_ending_derived_now_counts_as_the_most_recent(self):
        """A job whose supervisor is gone, queued long ago, with no recorded end: readers derive it ended now, so it
        is listed last, among the ten most recent, not left out."""
        newer = [self.ended(number, 2 - number * 0.1) for number in range(10)]
        job = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - 20 * 3600)) + "-0000dead"
        queued = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 20 * 3600))
        fleet_job.write_record(self.fleet.root / "alpha", {  # No lock file: no supervisor holds it.
            "version": 1, "job": job, "kind": "run", "officer": "alpha", "label": "build:desktop",
            "state": "started", "queuedAt": queued, "startedAt": queued, "step": "build-a"})
        ended = self.fleet.status()["ended"]
        self.assertEqual([entry["job"] for entry in ended], [*newer, job])
        self.assertIsNone(ended[-1]["endedAt"])
        section = self.ended_section()
        self.assertEqual(section[0], "  1 earlier one left out; --json lists every one")
        self.assertEqual(section[-1], f"  {job}  alpha  build:desktop  interrupted (supervisor-gone)  at step build-a")

    def test_status_text_shows_the_ten_most_recent_endings_and_json_every_one(self):
        self.assertEqual(self.ended_section(), ["  none"])
        jobs = [self.ended(number, 12 - number) for number in range(12)]  # Oldest first.
        section = self.ended_section()
        self.assertEqual(section[0], "  2 earlier ones left out; --json lists every one")
        self.assertEqual([line.split()[0] for line in section[1:]], jobs[2:])
        self.assertEqual([entry["job"] for entry in self.fleet.status()["ended"]], jobs)

    def test_status_text_lists_exactly_ten_and_says_when_one_is_left_out(self):
        jobs = [self.ended(number, 11 - number) for number in range(10)]
        self.assertEqual([line.split()[0] for line in self.ended_section()], jobs)
        jobs.append(self.ended(10, 0.5))
        section = self.ended_section()
        self.assertEqual(section[0], "  1 earlier one left out; --json lists every one")
        self.assertEqual([line.split()[0] for line in section[1:]], jobs[1:])

    def test_status_text_shows_no_exit_or_remote_it_cannot_read(self):
        bad_sha = self.ended(1, 2, remoteSha=7)
        bad_exit = self.ended(2, 1, exitStatus="ok", remoteSha="not-a-sha")
        boolean = self.ended(3, 0.5, exitStatus=True)
        section = self.ended_section()
        self.assertEqual(section, [f"  {bad_sha}  alpha  check:job1  finished  exit 0",
                                   f"  {bad_exit}  alpha  check:job2  finished",
                                   f"  {boolean}  alpha  check:job3  finished"])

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


if __name__ == "__main__":
    unittest.main()
