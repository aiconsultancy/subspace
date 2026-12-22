"""Exercise fleet-job (lib/fleet_job.py) runs, locks, the ledger and its readers with two officers' ledgers and a
fleet lock in temporary directories: no root, no real users. Each officer is named through the test overrides,
which the installed command drops. The pushes are in fleet_job_push_test.py."""

from contextlib import redirect_stderr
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

    @unittest.skipIf(os.geteuid() == 0, "root writes to a read-only directory")
    def test_a_step_the_ledger_cannot_take_leaves_the_job_running(self):
        """Only the step is advisory: the ledger refuses a step's save (here a read-only directory, as a full disk
        would), the job runs on to its end, and the record keeps its last step. The same event is not tried again,
        but the next one is, though it names the same step."""
        def at(gate):
            return f'while [ ! -e "{self.base}/{gate}" ]; do sleep 0.05; done'
        script = (f'{at("a")}; echo check:a >> "$FLEET_JOB_EVENTS"; {at("a-again")}; '
                  f'echo check:a >> "$FLEET_JOB_EVENTS"; {at("go")}')
        self.fleet.run("alpha", "run", "--label", "build:desktop", "--detach", "--", "sh", "-c", script)
        record = wait_for(lambda: self.fleet.record("alpha", "started"), message="the job to start")
        ledger = self.fleet.root / "alpha"
        ledger.chmod(0o550)
        self.addCleanup(ledger.chmod, self.fleet.officer_mode)
        (self.base / "a").touch()
        log, job_lock = Path(record["log"]), ledger / f"{record['job']}.lock"
        wait_for(lambda: "the step check:a was not recorded" in log.read_text() or fleet_job.lock_free(job_lock),
                 message="the note in the log, or the supervisor's end")
        ledger.chmod(self.fleet.officer_mode)
        self.assertFalse(fleet_job.lock_free(job_lock), f"the supervisor ended:\n{log.read_text()}")
        (self.base / "a-again").touch()
        wait_for(lambda: self.fleet.record("alpha")["step"] == "check:a", message="the same step, reported again")
        (self.base / "go").touch()
        ended = wait_for(lambda: self.fleet.record("alpha", "finished"), message="the job to finish")
        self.assertEqual((ended["exitStatus"], ended["step"], ended["reason"]), (0, "check:a", None))
        self.assertEqual(log.read_text().count("was not recorded"), 1)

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

    def test_the_log_directory_is_made_exactly_0700(self):
        logs = self.base / "home-alpha" / ".local" / "state" / "subspace" / "fleet-jobs"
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
        logs = self.base / "home-alpha" / ".local" / "state" / "subspace" / "fleet-jobs"
        logs.parent.mkdir(parents=True)
        logs.symlink_to(target)
        completed = self.fleet.run("alpha", "run", "--label", "check:demo", "--", "true")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((logs.is_symlink(), stat.S_IMODE(target.stat().st_mode)), (True, 0o750))

    def supervisor(self, **record):
        return fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None,
            "record": {"job": "20261221T000000Z-0123abcd", "officer": "alpha", "log": str(self.base / "job.log"),
                       **record}})

    def short_files(self, fail_after=None):
        """durable_file's temporary file, through a raw file whose writes take at most half the bytes given, and
        that fails once fail_after writes are done."""
        writes = []

        class Short(io.FileIO):
            def write(self, data):
                if fail_after is not None and len(writes) >= fail_after:
                    raise OSError(28, "No space left on device")
                writes.append(len(data))
                return super().write(bytes(memoryview(data)[:max(1, len(data) // 2)]))

        def temporary(mode, dir, delete, encoding):
            fd, name = tempfile.mkstemp(dir=dir)
            os.close(fd)
            return io.TextIOWrapper(io.BufferedWriter(Short(name, "w")), encoding=encoding)

        return mock.patch.object(fleet_job.durable_file.tempfile, "NamedTemporaryFile", temporary), writes

    def test_a_record_written_in_short_writes_is_whole(self):
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "started", "step": "x" * 4000}
        files, writes = self.short_files()
        with files:
            fleet_job.write_record(directory, record)
        self.assertGreater(len(writes), 1)
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)
        self.assertEqual(stat.S_IMODE((directory / f"{record['job']}.json").stat().st_mode), 0o640)

    def test_a_write_that_fails_part_way_leaves_the_previous_record_and_no_temporary_file(self):
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "started", "step": None}
        fleet_job.write_record(directory, record)
        files, writes = self.short_files(fail_after=1)
        with files, self.assertRaises(OSError):
            fleet_job.write_record(directory, {**record, "step": "x" * 4000})
        self.assertEqual(writes, [len(writes) and writes[0]])  # One partial write, then the failure.
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)
        self.assertEqual(sorted(path.name for path in directory.iterdir()), [f"{record['job']}.json"])

    def test_every_save_syncs_the_record_and_its_directory_a_steps_too(self):
        supervisor = self.supervisor()
        events = self.base / "job.events"
        events.write_text("check:a\n")
        with mock.patch.object(fleet_job.durable_file.os, "fsync", wraps=os.fsync) as fsync:
            supervisor.save(state="started")
            supervisor.follow_step(events)
            supervisor.end("finished")
        self.assertEqual(fsync.call_count, 6)  # The record and its directory, for each of three saves.
        self.assertEqual(self.fleet.record("alpha")["step"], "check:a")

    def test_a_step_event_is_tried_once_by_its_line_and_text(self):
        supervisor = self.supervisor()
        supervisor.save(state="started")
        events = self.base / "job.events"
        real, tried = fleet_job.write_record, []

        def failing_once(directory, record):
            tried.append(record["step"])
            if len(tried) == 1:
                raise OSError(28, "No space left on device")
            real(directory, record)

        with mock.patch.object(fleet_job, "write_record", failing_once), redirect_stderr(io.StringIO()) as said:
            events.write_text("check:a\n")
            supervisor.follow_step(events)  # Fails: noted, the record keeps its step.
            supervisor.follow_step(events)  # The same event: not tried again.
            self.assertEqual((tried, supervisor.record.get("step")), (["check:a"], None))
            with events.open("a") as output:
                output.write("check:a\n")  # The same name, a new event.
            supervisor.follow_step(events)
            self.assertEqual((tried, supervisor.record.get("step")), (["check:a", "check:a"], "check:a"))
            events.write_text("check:b\ncheck:c\n")  # The second line again, other text: a new event.
            supervisor.follow_step(events)
            with events.open("a") as output:
                output.write("check:d")  # Not a whole line yet.
            supervisor.follow_step(events)
        self.assertEqual((tried, supervisor.record.get("step")), (["check:a", "check:a", "check:c"], "check:c"))
        self.assertEqual(said.getvalue().count("the step check:a was not recorded"), 1)

    def test_a_stop_during_a_step_save_exits_even_when_recording_the_stop_fails(self):
        supervisor = self.supervisor(startedAt="2026-12-21T00:00:00Z")
        supervisor.save(state="started")
        events = self.base / "job.events"
        events.write_text("check:a\n")
        real, calls = fleet_job.write_record, []

        def stopped_during_the_step(directory, record):
            calls.append(record["state"])
            if len(calls) == 1:  # The step's save: the stop signal lands in it.
                supervisor.stop(signal.SIGTERM, None)
            if len(calls) == 2:  # Recording the stop fails, once.
                raise OSError(28, "No space left on device")
            real(directory, record)

        with mock.patch.object(fleet_job, "write_record", stopped_during_the_step), \
                redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit) as exited:
            supervisor.follow_step(events)
        self.assertEqual(exited.exception.code, 128 + signal.SIGTERM)
        self.assertEqual(calls, ["started", "interrupted"])
        self.assertEqual(self.fleet.record("alpha")["state"], "started")  # Never finished; readers derive it.
        self.assertNotIn("was not recorded", said.getvalue())

    def test_a_stop_survives_an_error_the_real_writer_raises_while_it_unwinds(self):
        """The stop lands inside the real writer during a step's save (here in its prepare callback); the stop's
        own save records the ending; then the writer's cleanup, removing the step's temporary file, fails once,
        and that OSError replaces the stop's SystemExit. The supervisor still exits as stopped."""
        supervisor = self.supervisor(startedAt="2026-12-21T00:00:00Z")
        supervisor.save(state="started")
        events = self.base / "job.events"
        events.write_text("check:a\n")
        real_share, real_unlink, failed = fleet_job.share, Path.unlink, []

        def share_then_stop(fd, directory):
            real_share(fd, directory)
            if supervisor.stopping is None:
                supervisor.stop(signal.SIGTERM, None)

        def unlink(path, missing_ok=False):
            if supervisor.stopping and path.exists() and not failed:  # The step's own temporary file.
                failed.append(path)
                raise OSError(5, "Input/output error")
            return real_unlink(path, missing_ok=missing_ok)

        with mock.patch.object(fleet_job, "share", share_then_stop), mock.patch.object(Path, "unlink", unlink), \
                redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit) as exited:
            supervisor.follow_step(events)
        self.assertEqual(exited.exception.code, 143)
        self.assertEqual(len(failed), 1)
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")
        self.assertNotIn("was not recorded", said.getvalue())
        with self.assertRaises(SystemExit) as exited:  # run()'s failure path takes the same exit, writing nothing.
            with mock.patch.object(supervisor, "supervise", side_effect=OSError(5, "Input/output error")):
                supervisor.run()
        self.assertEqual((exited.exception.code, self.fleet.record("alpha")["state"]), (143, "interrupted"))

    def started(self):
        supervisor = self.supervisor(startedAt="2026-12-21T00:00:00Z")
        supervisor.save(state="started")
        return supervisor

    def test_a_save_that_fails_after_publishing_keeps_what_it_published(self):
        """NotSynced: the directory's sync fails after the rename; the record keeps the new remoteSha, and run()'s
        fallback ending carries it."""
        supervisor = self.started()
        real, calls = fleet_job.durable_file.sync_directory, []

        def fails_once(path):
            calls.append(path)
            if len(calls) == 1:
                raise OSError(5, "Input/output error")
            real(path)

        def supervise():
            supervisor.save(remoteSha="a" * 40)

        with mock.patch.object(fleet_job.durable_file, "sync_directory", fails_once), \
                mock.patch.object(supervisor, "supervise", supervise):
            self.assertEqual(supervisor.run(), 1)
        self.assertEqual(supervisor.record["remoteSha"], "a" * 40)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "supervisor-error", "a" * 40))

    def test_a_save_that_fails_before_the_rename_keeps_the_change_for_the_ending(self):
        """As on main: the ledger keeps its old record, but the change stays in memory, so the ending written next
        (run()'s fallback) carries the remoteSha the push observed."""
        supervisor = self.started()
        before, real_share, refusals = self.fleet.record("alpha"), fleet_job.share, []

        def refused_once(fd, directory):
            if not refusals:
                refusals.append(fd)
                raise OSError(28, "No space left on device")
            real_share(fd, directory)

        with mock.patch.object(fleet_job, "share", refused_once), self.assertRaises(OSError) as raised:
            supervisor.save(remoteSha="a" * 40)
        self.assertNotIsInstance(raised.exception, fleet_job.durable_file.NotSynced)
        self.assertEqual(self.fleet.record("alpha"), before)
        self.assertEqual(supervisor.record["remoteSha"], "a" * 40)
        supervisor.end("failed", "supervisor-error")
        self.assertEqual(self.fleet.record("alpha")["remoteSha"], "a" * 40)

    def test_a_failed_step_save_puts_back_only_the_step_and_a_published_one_stays(self):
        supervisor = self.started()
        events = self.base / "job.events"
        events.write_text("check:a\n")
        with mock.patch.object(fleet_job, "write_record", side_effect=OSError(28, "No space left on device")), \
                redirect_stderr(io.StringIO()) as said:
            supervisor.follow_step(events)
        self.assertIsNone(supervisor.record.get("step"))
        self.assertIn("the step check:a was not recorded", said.getvalue())
        with events.open("a") as output:
            output.write("check:b\n")
        with mock.patch.object(fleet_job.durable_file, "sync_directory", side_effect=OSError(5, "I/O error")), \
                redirect_stderr(io.StringIO()) as said:
            supervisor.follow_step(events)  # Renamed into place; only the directory's sync failed.
        self.assertEqual((supervisor.record["step"], self.fleet.record("alpha")["step"]), ("check:b", "check:b"))
        self.assertEqual(said.getvalue(), "")

    def test_the_writer_never_removes_a_name_after_its_rename(self):
        directory = self.fleet.root / "alpha"
        target = directory / "20261221T000000Z-0123abcd.json"
        real_unlink, unlinked = Path.unlink, []

        def unlink(path, missing_ok=False):
            unlinked.append(path)
            return real_unlink(path, missing_ok=missing_ok)

        with mock.patch.object(Path, "unlink", unlink):
            fleet_job.durable_file.write_durable(target, "{}\n", 0o640)
            with mock.patch.object(fleet_job.durable_file, "sync_directory", side_effect=OSError(5, "I/O error")), \
                    self.assertRaises(fleet_job.durable_file.NotSynced):
                fleet_job.durable_file.write_durable(target, "[]\n", 0o640)
        self.assertEqual((unlinked, target.read_text()), ([], "[]\n"))

    def test_a_stop_after_the_rename_records_the_published_change(self):
        """The stop lands in the directory's sync of the remoteSha save, after the rename: its ending keeps the
        remoteSha the ledger already has."""
        supervisor = self.started()
        real = fleet_job.durable_file.sync_directory

        def stop_in_sync(path):
            if supervisor.stopping is None:
                supervisor.stop(signal.SIGTERM, None)
            real(path)

        with mock.patch.object(fleet_job.durable_file, "sync_directory", stop_in_sync), \
                self.assertRaises(SystemExit) as exited:
            supervisor.save(remoteSha="a" * 40)
        record = self.fleet.record("alpha")
        self.assertEqual((exited.exception.code, record["state"], record.get("remoteSha")),
                         (143, "interrupted", "a" * 40))

    def test_a_stop_whose_terminate_fails_still_records_the_ending(self):
        supervisor = self.started()
        supervisor.child = object()
        with mock.patch.object(fleet_job, "terminate", side_effect=OSError(1, "Operation not permitted")), \
                self.assertRaises(SystemExit) as exited:
            supervisor.stop(signal.SIGTERM, None)
        self.assertEqual((exited.exception.code, self.fleet.record("alpha")["state"]), (143, "interrupted"))

    def test_a_second_signal_during_a_stop_starts_no_second_ending(self):
        supervisor = self.started()
        real_share, real_write, nested, endings = fleet_job.share, fleet_job.write_record, [], []

        def share(fd, directory):
            real_share(fd, directory)
            if not nested:  # The stop's own save: a second signal lands in it.
                nested.append(True)
                supervisor.stop(signal.SIGINT, None)

        def write_record(directory, record):
            endings.append(record["state"])
            real_write(directory, record)

        with mock.patch.object(fleet_job, "share", share), mock.patch.object(fleet_job, "write_record", write_record), \
                self.assertRaises(SystemExit) as exited:
            supervisor.stop(signal.SIGTERM, None)
        self.assertEqual((exited.exception.code, endings), (143, ["interrupted"]))
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")

    def test_a_stop_during_the_fallback_ending_exits_as_stopped(self):
        """supervise() fails; run()'s fallback ending is under way, in the real writer, when the stop lands; the stop
        records its ending; the writer's cleanup then fails, replacing the stop's exit. run() still exits 143."""
        supervisor = self.started()
        real_share, real_unlink, failed = fleet_job.share, Path.unlink, []

        def share(fd, directory):
            real_share(fd, directory)
            if supervisor.stopping is None:
                supervisor.stop(signal.SIGTERM, None)

        def unlink(path, missing_ok=False):
            if supervisor.stopping and path.exists() and not failed:  # The fallback ending's temporary file.
                failed.append(path)
                raise OSError(5, "Input/output error")
            return real_unlink(path, missing_ok=missing_ok)

        with mock.patch.object(supervisor, "supervise", side_effect=OSError(5, "Input/output error")), \
                mock.patch.object(fleet_job, "share", share), mock.patch.object(Path, "unlink", unlink), \
                self.assertRaises(SystemExit) as exited:
            supervisor.run()
        self.assertEqual((exited.exception.code, len(failed)), (143, 1))
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")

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
