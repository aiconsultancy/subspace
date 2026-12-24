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

    def test_a_derived_ending_that_cannot_be_written_down_never_fails_the_readers_own_command(self):
        """Writing a derived ending down is advisory: one published but not synced (NotSynced), or not written at all
        (a full disk), leaves the reader's status to run as usual; reading the records still fails loudly."""
        directory = self.fleet.root / "alpha"
        job = "20261221T150000Z-89abcdef"
        (directory / f"{job}.lock").touch(mode=0o640)
        fleet_job.write_record(directory, {"version": 1, "job": job, "officer": "alpha", "label": "check:a",
                                           "state": "started", "queuedAt": "2026-12-21T15:00:00Z",
                                           "startedAt": "2026-12-21T15:00:01Z"})
        config = fleet_job.settings(self.fleet.env("alpha"))
        for failure in ("sync_directory", "share"):  # After the rename (NotSynced), and before it.
            with self.subTest(failure), mock.patch.object(fleet_job, failure, side_effect=OSError(28, "No space")):
                fleet_job.persist_derived(config)
                self.assertEqual(fleet_job.status(config, 24)["ended"][0]["state"], "interrupted")
        with mock.patch.object(fleet_job, "read_records", side_effect=OSError(13, "Permission denied")), \
                self.assertRaises(OSError):
            fleet_job.persist_derived(config)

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

    # --- Writing the ledger (whole, durable records; advisory steps; the stop latch) -------------------------------

    def supervisor(self, **record):
        return fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None,
            "record": {"job": "20261221T000000Z-0123abcd", "officer": "alpha", "log": str(self.base / "job.log"),
                       **record}})

    def started(self):
        supervisor = self.supervisor(startedAt="2026-12-21T00:00:00Z")
        supervisor.save(state="started")
        return supervisor

    def short_writes(self, fail_after=None):
        """os.write for the writer, taking at most half the bytes given, and failing once fail_after writes are
        done."""
        real, writes = os.write, []

        def write(fd, data):
            if fail_after is not None and len(writes) >= fail_after:
                raise OSError(28, "No space left on device")
            writes.append(len(data))
            return real(fd, bytes(memoryview(data)[:max(1, len(data) // 2)]))

        return mock.patch.object(fleet_job.os, "write", write), writes

    def test_a_record_written_in_short_writes_is_whole(self):
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "started", "step": "x" * 4000}
        writes_patch, writes = self.short_writes()
        with writes_patch:
            fleet_job.write_record(directory, record)
        self.assertGreater(len(writes), 1)
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)
        self.assertEqual(stat.S_IMODE((directory / f"{record['job']}.json").stat().st_mode), 0o640)

    def test_a_record_is_json_with_no_trailing_line_feed_and_every_reader_takes_it(self):
        """No optional byte after the JSON: a write that fits the record is the whole write, and read_records,
        settle, status and follow all parse it."""
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "officer": "alpha", "label": "check:demo", "state": "finished",
                  "exitStatus": 0, "queuedAt": fleet_job.now(), "endedAt": fleet_job.now()}
        fleet_job.write_record(directory, record)
        path = directory / f"{record['job']}.json"
        self.assertEqual(path.read_bytes(), json.dumps(record, sort_keys=True).encode())
        self.assertEqual([found for found, _ in fleet_job.read_records(self.fleet.root, "alpha")], [record])
        self.assertEqual([entry["job"] for entry in self.fleet.status()["ended"]], [record["job"]])
        log = self.base / "job.log"
        log.touch()
        self.assertEqual(fleet_job.follow(mock.Mock(poll=mock.Mock(return_value=0)), path, log), 0)
        fleet_job.write_record(directory, {**record, "state": "started", "startedAt": fleet_job.now(),
                                           "endedAt": None, "exitStatus": None})
        (directory / f"{record['job']}.lock").touch()  # No holder: settle writes the derived ending down.
        fleet_job.settle(directory, record["job"])
        self.assertEqual(json.loads(path.read_text())["state"], "interrupted")

    def test_a_write_that_fills_the_last_bytes_of_a_size_limit_still_publishes_the_ending(self):
        """The file-size limit fits the JSON exactly. With no line feed to write
        after it, the record is published and a finished job reads finished."""
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "finished", "exitStatus": 0}
        size, real, calls = len(json.dumps(record, sort_keys=True).encode()), os.write, []

        def limited(fd, data):
            calls.append(len(data))
            if sum(calls[:-1]) >= size:
                raise OSError(27, "File too large")
            return real(fd, bytes(memoryview(data)[:size - sum(calls[:-1])]))

        with mock.patch.object(fleet_job.os, "write", limited):
            fleet_job.write_record(directory, record)
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)

    def test_a_write_that_fails_part_way_leaves_the_previous_record(self):
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "started", "step": None}
        fleet_job.write_record(directory, record)
        writes_patch, writes = self.short_writes(fail_after=1)
        with writes_patch, self.assertRaises(OSError):
            fleet_job.write_record(directory, {**record, "step": "x" * 4000})
        self.assertEqual(len(writes), 1)  # One partial write, then the failure.
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)
        self.assertEqual(list(directory.glob(".*.tmp")), [], "the failed write left its temporary file")

    def test_a_write_that_makes_no_progress_fails_and_leaves_the_previous_record(self):
        directory = self.fleet.root / "alpha"
        record = {"job": "20261221T000000Z-0123abcd", "state": "started", "step": None}
        fleet_job.write_record(directory, record)
        with mock.patch.object(fleet_job.os, "write", return_value=0), self.assertRaises(OSError) as raised:
            fleet_job.write_record(directory, {**record, "step": "check:a"})
        self.assertIn("made no progress", str(raised.exception))
        self.assertEqual(json.loads((directory / f"{record['job']}.json").read_text()), record)
        self.assertEqual(list(directory.glob(".*.tmp")), [], "the failed write left its temporary file")

    def test_every_save_syncs_the_record_and_its_directory_a_steps_too(self):
        supervisor = self.supervisor()
        events = self.base / "job.events"
        events.write_text("check:a\n")
        real, synced = os.fsync, []

        def fsync(fd):
            synced.append("directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "record")
            real(fd)

        with mock.patch.object(fleet_job.os, "fsync", fsync):
            supervisor.save(state="started")
            supervisor.follow_step(events)
            supervisor.end("finished")
        self.assertEqual(synced, ["record", "directory"] * 3)
        self.assertEqual(self.fleet.record("alpha")["step"], "check:a")

    def test_a_record_published_without_its_directory_sync_is_kept_and_no_fallback_overwrites_it(self):
        """The directory's sync fails after the rename of a finished ending: the ending is published, noted in
        the log, and run() returns it; the supervisor-error fallback never replaces it."""
        supervisor = self.started()
        real, calls = fleet_job.sync_directory, []

        def fails_once(directory):
            calls.append(directory)
            if len(calls) == 1:
                raise OSError(5, "Input/output error")
            real(directory)

        with mock.patch.object(fleet_job, "sync_directory", fails_once), \
                mock.patch.object(supervisor, "supervise", lambda: supervisor.end("finished")), \
                redirect_stderr(io.StringIO()) as said:
            self.assertEqual(supervisor.run(), 0)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["exitStatus"], record["reason"]), ("finished", 0, None))
        self.assertIn("its directory was not synced", said.getvalue())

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
        self.assertNotIsInstance(raised.exception, fleet_job.NotSynced)
        self.assertEqual(self.fleet.record("alpha"), before)
        self.assertEqual(supervisor.record["remoteSha"], "a" * 40)
        supervisor.end("failed", "supervisor-error")
        self.assertEqual(self.fleet.record("alpha")["remoteSha"], "a" * 40)

    @unittest.skipIf(os.geteuid() == 0, "root writes to a read-only directory")
    def test_a_step_the_ledger_cannot_take_leaves_the_job_running(self):
        """Only the step is advisory: the ledger refuses a step's save (a read-only directory, as
        a full disk would), the job runs on to its end, and the record keeps its last step. The same event is not
        tried again, but the next one is, though it names the same step."""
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

    def test_a_step_event_is_tried_once_by_its_line_and_text_and_a_last_unterminated_one_counts_at_the_end(self):
        supervisor = self.started()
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
                output.write("check:d")  # Not a whole line yet: the job may still be writing it.
            supervisor.follow_step(events)
            self.assertEqual((tried, supervisor.record.get("step")), (["check:a", "check:a", "check:c"], "check:c"))
            supervisor.follow_step(events, final=True)  # The job has ended: its last line is whole.
        self.assertEqual((tried, supervisor.record.get("step")),
                         (["check:a", "check:a", "check:c", "check:d"], "check:d"))
        self.assertEqual(said.getvalue().count("the step check:a was not recorded"), 1)

    def test_a_step_is_the_last_step_name_among_the_words_of_a_line_as_on_main(self):
        supervisor = self.started()
        events = self.base / "job.events"
        events.write_text("now at check:a\ncheck:b (retrying)\n")
        supervisor.follow_step(events)
        self.assertEqual(self.fleet.record("alpha")["step"], "check:b")

    def test_a_jobs_last_step_counts_once_it_has_ended_though_no_line_feed_follows_it(self):
        completed = self.fleet.run("alpha", "run", "--label", "check:demo", "--", "sh", "-c",
                                   'printf "check:a\\ncheck:z" >> "$FLEET_JOB_EVENTS"')
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.fleet.record("alpha")["state"], self.fleet.record("alpha")["step"]),
                         ("finished", "check:z"))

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
        with mock.patch.object(fleet_job, "sync_directory", side_effect=OSError(5, "I/O error")), \
                redirect_stderr(io.StringIO()) as said:
            supervisor.follow_step(events)  # Renamed into place; only the directory's sync failed.
        self.assertEqual((supervisor.record["step"], self.fleet.record("alpha")["step"]), ("check:b", "check:b"))
        self.assertNotIn("was not recorded", said.getvalue())

    def test_a_stop_during_a_step_save_waits_for_it_then_exits_even_when_recording_the_stop_fails(self):
        """A real SIGTERM lands during a step's save: held until the save is done, so the step is published; then
        the stop's ending fails to save, and the supervisor still exits as stopped."""
        supervisor = self.started()
        self.deliver_stops(supervisor)
        events = self.base / "job.events"
        events.write_text("check:a\n")
        real, calls = fleet_job.write_record, []

        def stopped_during_the_step(directory, record):
            calls.append(record["state"])
            if len(calls) == 1:  # The step's save: the stop signal lands in it.
                os.kill(os.getpid(), signal.SIGTERM)
            if len(calls) == 2:  # Recording the stop fails, once.
                raise OSError(28, "No space left on device")
            real(directory, record)

        with mock.patch.object(fleet_job, "write_record", stopped_during_the_step), \
                redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit) as exited:
            supervisor.follow_step(events)
        self.assertEqual(exited.exception.code, 128 + signal.SIGTERM)
        self.assertEqual(calls, ["started", "interrupted"])
        record = self.fleet.record("alpha")  # The step, published before the stop; never finished, readers derive it.
        self.assertEqual((record["state"], record["step"]), ("started", "check:a"))
        self.assertNotIn("was not recorded", said.getvalue())

    def stop_in_share(self, supervisor):
        """A real SIGTERM lands in the writer's share() of the save under way, and closing that save's temporary
        file then fails once. The stop waits until that save has failed, then records its ending."""
        self.deliver_stops(supervisor)
        real_share, real_close, interrupted, failed = fleet_job.share, os.close, [], []

        def share(fd, directory):
            real_share(fd, directory)
            if supervisor.stopping is None and not interrupted:
                interrupted.append(fd)
                os.kill(os.getpid(), signal.SIGTERM)

        def close(fd):
            real_close(fd)
            if interrupted and fd == interrupted[0] and not failed:
                failed.append(fd)
                raise OSError(5, "Input/output error")

        return mock.patch.multiple(fleet_job, share=share), mock.patch.object(fleet_job.os, "close", close), failed

    def test_a_stop_during_a_save_that_fails_replaces_its_error_and_records_the_ending(self):
        """The stop lands inside the real writer during a step's save, which then fails: once it has, the stop
        records the ending and its SystemExit replaces the save's OSError, so the step is never taken for
        failing. run() then takes the same exit, writing nothing."""
        supervisor = self.started()
        events = self.base / "job.events"
        events.write_text("check:a\n")
        share_patch, close_patch, failed = self.stop_in_share(supervisor)
        with share_patch, close_patch, redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit) as exited:
            supervisor.follow_step(events)
        self.assertEqual((exited.exception.code, len(failed)), (143, 1))
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")
        self.assertEqual(list((self.fleet.root / "alpha").glob(".*.tmp")), [])
        self.assertNotIn("was not recorded", said.getvalue())
        with self.assertRaises(SystemExit) as exited:
            with mock.patch.object(supervisor, "supervise", side_effect=OSError(5, "Input/output error")):
                supervisor.run()
        self.assertEqual((exited.exception.code, self.fleet.record("alpha")["state"]), (143, "interrupted"))

    @staticmethod
    def exit_of(call):
        """call's exit status, whether returned or raised as SystemExit."""
        try:
            return call()
        except SystemExit as exited:
            return exited.code

    def deliver_stops(self, supervisor):
        """The stop signals delivered to supervisor.stop, as supervise() installs it, until the test ends."""
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            self.addCleanup(signal.signal, signum, signal.signal(signum, supervisor.stop))

    def test_a_stop_signal_while_an_ending_is_published_never_overwrites_or_cuts_it_short(self):
        """A real SIGTERM lands right after the ending's rename, before it is latched, or during its directory's
        sync: either way the stop waits until the ending is published, latched and synced, then the supervisor
        exits as stopped, the ending as it was."""
        real_replace, real_sync = os.replace, fleet_job.sync_directory
        for place in ("replace", "sync"):
            with self.subTest(place):
                supervisor, synced = self.started(), []
                self.deliver_stops(supervisor)

                def replace(source, target, place=place, supervisor=supervisor):
                    real_replace(source, target)
                    if place == "replace" and supervisor.stopping is None:
                        os.kill(os.getpid(), signal.SIGTERM)

                def sync(directory, place=place, supervisor=supervisor, synced=synced):
                    if place == "sync" and supervisor.stopping is None:
                        os.kill(os.getpid(), signal.SIGTERM)
                    real_sync(directory)
                    synced.append(directory)

                ending = mock.patch.object(supervisor, "supervise", lambda s=supervisor: s.end("finished"))
                with mock.patch.object(fleet_job.os, "replace", replace), \
                        mock.patch.object(fleet_job, "sync_directory", sync), ending, redirect_stderr(io.StringIO()):
                    code = self.exit_of(supervisor.run)
                self.assertEqual((code, self.fleet.record("alpha")["state"]), (143, "finished"))
                self.assertTrue(synced, "the ending's directory sync was cut short")

    def test_a_stop_during_another_save_records_its_change_just_after_the_write(self):
        """A real SIGTERM lands in the remoteSha save, before its rename or during its directory's sync: the save
        is done first, then the stop's ending, which keeps the remoteSha."""
        for name in ("share", "sync_directory"):
            with self.subTest(name):
                supervisor, real, seen = self.started(), getattr(fleet_job, name), []
                self.deliver_stops(supervisor)

                def stop_in(*args, real=real, supervisor=supervisor, seen=seen, name=name):
                    if supervisor.stopping is None:
                        os.kill(os.getpid(), signal.SIGTERM)
                    real(*args)
                    seen.append(self.fleet.record("alpha").get("state") if name == "sync_directory" else None)

                with mock.patch.object(fleet_job, name, stop_in), self.assertRaises(SystemExit) as exited:
                    supervisor.save(remoteSha="a" * 40)
                record = self.fleet.record("alpha")
                self.assertEqual((exited.exception.code, record["state"], record.get("remoteSha")),
                                 (143, "interrupted", "a" * 40))
                self.assertNotIn("interrupted", seen[:1], "the stop ran inside the save")

    def test_a_stop_pending_when_stops_are_held_leaves_no_mask_behind(self):
        """A stop already pending runs its handler inside the first pthread_sigmask call that holding_stops()
        makes. That call only reads the mask, so the stop's exit leaves no stop blocked."""
        real, calls = signal.pthread_sigmask, []
        self.addCleanup(real, signal.SIG_UNBLOCK, fleet_job.STOPS)

        def sigmask(how, mask):
            result = real(how, mask)
            if not calls:
                calls.append(how)
                raise SystemExit(143)  # The pending stop's handler, run as the call returns.
            return result

        with mock.patch.object(fleet_job.signal, "pthread_sigmask", sigmask), self.assertRaises(SystemExit):
            with fleet_job.holding_stops():
                self.fail("the held block ran")
        self.assertFalse(set(fleet_job.STOPS) & real(signal.SIG_BLOCK, []), "a stop was left blocked")

    def test_the_first_stop_is_the_first_the_handler_sees_once_the_held_stops_are_let_in(self):
        """TERM, TERM, INT and HUP all come while a save holds the stops: the kernel merges the two TERMs and the
        handler sees them in signal order, so HUP, though sent last, is the first stop. Its status is the exit,
        and one ending is written."""
        supervisor = self.started()
        self.deliver_stops(supervisor)
        real, endings = fleet_job.write_record, []

        def held(directory, record):
            endings.append(record["state"])
            if len(endings) == 1:
                for signum in (signal.SIGTERM, signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                    os.kill(os.getpid(), signum)
            real(directory, record)

        with mock.patch.object(fleet_job, "write_record", held), self.assertRaises(SystemExit) as exited:
            supervisor.save(step="check:a")
        self.assertEqual((exited.exception.code, supervisor.stopping), (128 + signal.SIGHUP, signal.SIGHUP))
        self.assertEqual(endings, ["started", "interrupted"])
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")

    def test_a_caller_gets_the_published_status_when_a_late_stop_ends_its_supervisor(self):
        """The ending is published and latched, then a stop comes: the supervisor exits 128+signal, and the
        foreground caller (follow()) returns the job's published status, not that."""
        supervisor = self.started()
        self.deliver_stops(supervisor)
        real = fleet_job.sync_directory

        def late(directory):
            real(directory)
            if supervisor.stopping is None:
                os.kill(os.getpid(), signal.SIGTERM)  # Held: it lands once the ending is latched.

        with mock.patch.object(fleet_job, "sync_directory", late), \
                mock.patch.object(supervisor, "supervise", lambda: supervisor.end("finished")), \
                redirect_stderr(io.StringIO()):
            code = self.exit_of(supervisor.run)
        log = self.base / "job.log"
        log.touch()
        path = self.fleet.root / "alpha" / "20261221T000000Z-0123abcd.json"
        with mock.patch.object(fleet_job.sys, "stdout", io.TextIOWrapper(io.BytesIO())):
            followed = fleet_job.follow(mock.Mock(**{"poll.return_value": code}), path, log)
        self.assertEqual((code, followed), (128 + signal.SIGTERM, 0))

    def test_a_published_ending_stands_though_its_log_line_fails(self):
        """The ending is renamed into place, then the log (the job's, which its output may have filled) refuses the
        line that says so: end() still returns the job's status, and an error after it leaves the ending as it is,
        never the supervisor-error fallback."""
        supervisor = self.started()
        full = OSError(27, "File too large")
        with mock.patch.object(supervisor, "say", side_effect=full):
            self.assertEqual(supervisor.end("finished"), 0)
        self.assertEqual(self.fleet.record("alpha")["state"], "finished")
        supervisor = self.started()

        def supervise():
            supervisor.end("finished")
            raise full  # As from anything after the ending: the fallback must not write over it.

        with mock.patch.object(supervisor, "supervise", supervise), redirect_stderr(io.StringIO()):
            self.assertEqual(supervisor.run(), 0)
        self.assertEqual((self.fleet.record("alpha")["state"], self.fleet.record("alpha")["reason"]),
                         ("finished", None))

    def test_a_stop_whose_terminate_fails_still_records_the_ending(self):
        supervisor = self.started()
        supervisor.child = object()
        with mock.patch.object(fleet_job, "terminate", side_effect=OSError(1, "Operation not permitted")), \
                self.assertRaises(SystemExit) as exited:
            supervisor.stop(signal.SIGTERM, None)
        self.assertEqual((exited.exception.code, self.fleet.record("alpha")["state"]), (143, "interrupted"))

    def test_a_cleanup_that_fails_after_a_stop_keeps_the_stops_exit_status(self):
        """The stop lands while the job runs and exits 143; run()'s cleanup then fails, in stopping what is left and
        in removing the redirect rules: neither error replaces the stop's exit status."""
        supervisor = self.started()
        supervisor.child = object()
        supervisor.redirect_rules = mock.Mock(**{"unlink.side_effect": OSError(13, "Permission denied")})
        with mock.patch.object(supervisor, "supervise", side_effect=lambda: supervisor.stop(signal.SIGTERM, None)), \
                mock.patch.object(fleet_job, "terminate", side_effect=OSError(1, "Operation not permitted")), \
                self.assertRaises(SystemExit) as exited:
            supervisor.run()
        self.assertEqual((exited.exception.code, self.fleet.record("alpha")["state"]), (143, "interrupted"))
        supervisor.redirect_rules.unlink.assert_called_once_with(missing_ok=True)  # Though terminate failed first.
        with mock.patch.object(supervisor, "supervise", return_value=0), self.assertRaises(OSError):
            supervisor.stopping, supervisor.child = None, None  # Without a stop, a failed cleanup is still an error.
            supervisor.run()

    def test_a_second_signal_during_a_stop_starts_no_second_ending(self):
        supervisor = self.started()
        real_share, real_write, nested, endings = fleet_job.share, fleet_job.write_record, [], []

        self.deliver_stops(supervisor)

        def share(fd, directory):
            real_share(fd, directory)
            if not nested:  # The stop's own save: a second signal lands in it, held until it is done.
                nested.append(True)
                os.kill(os.getpid(), signal.SIGINT)

        def write_record(directory, record):
            endings.append(record["state"])
            real_write(directory, record)

        with mock.patch.object(fleet_job, "share", share), mock.patch.object(fleet_job, "write_record", write_record), \
                self.assertRaises(SystemExit) as exited:
            supervisor.stop(signal.SIGTERM, None)
        self.assertEqual((exited.exception.code, endings), (143, ["interrupted"]))
        self.assertEqual(self.fleet.record("alpha")["state"], "interrupted")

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
