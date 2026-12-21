"""Fetch-cache and remote selection policy using local source inventory fixtures."""

import errno
import fcntl
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import time
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_declare as declare  # noqa: E402
import engineer_git as git_reader  # noqa: E402
import engineer_inventory as inv  # noqa: E402
from engineer_inventory_fixture import (InventoryTestCase, Runner, fetch, git, inventory, url)  # noqa: E402
import engineer_observe as observe  # noqa: E402
from engineer_repository_lease import intent_path, record_quarantine
from engineer_source_cache import OSS_REF, PIN_REF, SourceCache  # noqa: E402


def live(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1][0] not in {"Z", "X"}
    except (FileNotFoundError, ProcessLookupError):
        return False  # The process can disappear either before or after open().


class InventoryFetchTests(InventoryTestCase):
    def test_sigterm_inside_popen_is_deferred_until_the_child_can_be_cleaned_up(self):
        already_spawned = []
        real = subprocess.Popen

        def during_spawn(*args, **kwargs):
            child = real(*args, **kwargs)
            already_spawned.append(child)
            signal.raise_signal(signal.SIGTERM)
            return child

        try:
            with patch.object(subprocess, "Popen", side_effect=during_spawn), \
                    self.assertRaises(git_reader.Terminated) as stopped:
                git_reader.run([sys.executable, "-c", "import time; time.sleep(60)"], grouped=True)
            self.assertEqual(stopped.exception.code, 143)
            child, = already_spawned
            self.assertEqual(child.returncode, -signal.SIGKILL, "the group leader was killed and reaped")
        finally:
            for child in already_spawned:
                if child.poll() is None:
                    child.kill()
                    child.wait()
                child.stdout.close()
                child.stderr.close()

        def failed_spawn(*args, **kwargs):
            signal.raise_signal(signal.SIGTERM)
            raise FileNotFoundError("fixture")

        with patch.object(subprocess, "Popen", side_effect=failed_spawn), self.assertRaises(git_reader.Terminated):
            git_reader.run(["fixture"], grouped=True)

    def test_sigterm_during_cache_initialisation_keeps_the_lock_through_cleanup(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        root = fx.root / "spawn-lock"
        root.mkdir(mode=0o700)
        children = []
        real_popen, real_kill = subprocess.Popen, os.killpg

        def during_init(args, env=None, **options):
            if "init" in args and not children:
                self.assertTrue(options.get("grouped"))
                args = [sys.executable, "-c", "import time; time.sleep(60)"]
            return git_reader.run(args, env, **options)

        cache = SourceCache(root, during_init, schemes=("file",))

        def spawn(*args, **kwargs):
            child = real_popen(*args, **kwargs)
            children.append(child)
            signal.raise_signal(signal.SIGTERM)
            return child

        def still_locked(pid, signum):
            with self.assertRaisesRegex(inv.FetchError, "cache .* is busy"), cache.locked(oss):
                self.fail("init outlived its cache lock")
            real_kill(pid, signum)

        try:
            with patch.object(subprocess, "Popen", side_effect=spawn), \
                    patch.object(os, "killpg", side_effect=still_locked) as killed, \
                    self.assertRaises(git_reader.Terminated):
                cache.merge_base(oss, fx.u2, oss)
            child, = children
            self.assertEqual(killed.call_args_list[0].args, (child.pid, signal.SIGKILL))
            self.assertIn(call(child.pid, 0), killed.call_args_list)
            self.assertEqual(child.returncode, -signal.SIGKILL)
            with cache.locked(oss):
                pass  # The cancelled init's lock can now be taken again.
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                    child.wait()
                child.stdout.close()
                child.stderr.close()

    def test_timed_out_fetch_stops_its_transport_before_the_lock_or_proof_directory_is_released(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        program = """
import os, subprocess, sys
subprocess.Popen([sys.executable, '-c', '''import os, sys, time
from pathlib import Path
Path(sys.argv[1]).write_text(f"{os.getpid()} {os.getpgrp()} {sys.argv[2]}")
time.sleep(60)
''', sys.argv[1], str(os.getpid())])
"""  # Git exits, but a transport child in its group still holds its output pipes.

        for filter_flag in ("--filter=tree:0", "--filter=blob:none"):
            root = fx.root / filter_flag.rpartition("=")[2]
            root.mkdir(mode=0o700)
            marker = root / "transport.pid"
            timed_out = []

            def runner(args, env=None, **options):
                if "fetch" not in args or filter_flag not in args:
                    return git_reader.run(args, env, **options)
                self.assertTrue(options.get("grouped"))
                repository = Path(args[2].removeprefix("--git-dir="))
                result = git_reader.run([sys.executable, "-c", program, str(marker)], env, **{**options, "timeout": 1.5})
                child, group, leader = map(int, marker.read_text().split())
                self.assertEqual(group, leader)
                self.assertNotEqual(group, os.getpgrp())
                until = time.monotonic() + 1
                while live(child) and time.monotonic() < until:
                    time.sleep(.01)
                self.assertFalse(live(child), "the transport survived the fetch timeout")
                self.assertFalse(live(leader), "the fetch process was not reaped")
                self.assertTrue(repository.is_dir(), "cleanup must finish before the repository is removed")
                with self.assertRaisesRegex(inv.FetchError, "cache .* is busy"), cache.locked(oss):
                    self.fail("the lock was released before the fetch finished")
                timed_out.append(repository)
                return result

            cache = SourceCache(root, runner, schemes=("file",))
            with self.subTest(filter=filter_flag):
                try:
                    with self.assertRaisesRegex(inv.FetchError, "Git exit 124"):
                        cache.merge_base(oss, fx.u2, oss)
                    repo, = timed_out
                    self.assertEqual(repo.exists(), filter_flag == "--filter=blob:none")
                    with cache.locked(oss):
                        pass  # The failed fetch released the lock on return.
                finally:
                    if marker.exists():
                        child, group, _ = map(int, marker.read_text().split())
                        if live(child) and os.getpgid(child) == group:
                            os.kill(child, signal.SIGKILL)

    def test_terminating_the_inventory_mid_fetch_stops_the_fetch_group_before_the_lock_is_released(self):
        self.assert_termination_stops_cache_group("fetch")

    def test_a_helper_with_closed_pipes_cannot_outlive_the_lock_or_proof_directory(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        root = fx.root / "closed-pipes"
        root.mkdir(mode=0o700)
        marker = root / "helper.pid"
        program = """
import subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL)
Path(sys.argv[1]).write_text(str(child.pid))
"""  # Git itself returns immediately; its sleeping helper has no copy of either pipe.
        proof = None
        signalled = False
        waited = []
        real_kill = os.killpg

        def runner(args, env=None, **options):
            nonlocal proof
            if "--filter=tree:0" in args:
                proof = Path(args[2].removeprefix("--git-dir="))
                result = git_reader.run([sys.executable, "-c", program, str(marker)], env, **{**options, "timeout": 1.5})
                self.assertEqual(result.returncode, 0)
                return git_reader.Result(1)  # Stop this synthetic fetch before any history can be accepted.
            return git_reader.run(args, env, **options)

        cache = SourceCache(root, runner, schemes=("file",))

        def killpg(group, signum):
            nonlocal signalled
            if proof is not None and signum == signal.SIGKILL:
                self.assertTrue(live(int(marker.read_text())), "the helper was alive after Git closed both pipes")
                signalled = True
            elif proof is not None and signum == 0 and signalled:
                self.assertTrue(proof.is_dir())
                with self.assertRaisesRegex(inv.FetchError, "cache .* is busy"), cache.locked(oss):
                    self.fail("the helper outlived the cache lock")
                waited.append(group)
                if len(waited) == 1:
                    return  # Simulate a first presence check before the kernel has fully reaped it.
            return real_kill(group, signum)

        with patch.object(os, "killpg", side_effect=killpg), self.assertRaisesRegex(inv.FetchError, "Git exit 1"):
            cache.merge_base(oss, fx.u2, oss)
        self.assertGreaterEqual(len(waited), 2)
        self.assertFalse(proof.exists())

    def test_an_unconfirmed_group_quarantines_its_cache_and_proof(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        root = fx.root / "quarantine"
        root.mkdir(mode=0o700)
        pgid = 123456
        proof = None

        def stuck(args, env=None, **options):
            nonlocal proof
            if "--filter=tree:0" in args:
                proof = Path(args[2].removeprefix("--git-dir="))
                raise git_reader.GroupUncertain(pgid)
            return git_reader.run(args, env, **options)

        cache = SourceCache(root, stuck, schemes=("file",))
        with self.assertRaisesRegex(inv.FetchError, "Git process group did not stop"):
            cache.merge_base(oss, fx.u2, oss)
        self.assertTrue(proof.is_dir())
        with patch("engineer_repository_lease.group_exists", return_value=True) as alive:
            with self.assertRaisesRegex(inv.FetchError, "cache is quarantined"), cache.locked(oss):
                self.fail("a previous process may still write the cache")
            alive.assert_called_once_with(pgid)
        with patch("engineer_repository_lease.group_exists", return_value=False), cache.locked(oss):
            self.assertFalse(proof.exists())

    def test_sigterm_during_quarantine_publication_waits_for_the_stamp_and_the_lock_release(self):
        oss = url(self.fx.subspace_oss)
        root = self.fx.root / "publishing"
        root.mkdir(mode=0o700)
        previous, real_fsync, synced = signal.getsignal(signal.SIGTERM), os.fsync, []

        def stuck(args, env=None, **options):
            if "--filter=tree:0" in args:
                raise git_reader.GroupUncertain(123456)
            return git_reader.run(args, env, **options)

        def fsync(fd):
            signal.raise_signal(signal.SIGTERM)  # Between the stamp's write and its sync.
            real_fsync(fd)
            synced.append(fd)

        def stamp(*args):
            with patch("engineer_repository_lease.os.fsync", side_effect=fsync):
                record_quarantine(*args)

        cache = SourceCache(root, stuck, schemes=("file",))
        with patch("engineer_repository_lease.record_quarantine", side_effect=stamp), \
                self.assertRaises(git_reader.Terminated) as stopped:
            cache.merge_base(oss, self.fx.u2, oss)
        self.assertEqual((stopped.exception.code, len(synced)), (143, 2), "sync the stamp and its directory entry")
        self.assertIs(signal.getsignal(signal.SIGTERM), previous)
        lock, = root.glob("*.git.lock")
        self.assertTrue(lock.read_text().startswith("123456 pin-proof-"))
        with patch("engineer_repository_lease.group_exists", return_value=True), \
                self.assertRaisesRegex(inv.FetchError, "cache is quarantined"), cache.locked(oss):
            self.fail("the next run must not reuse the cache")

    def test_a_sigterm_recorded_between_commands_starts_no_further_git(self):
        # Between grouped commands only locked()'s handler runs: what it records stops the next command from starting.
        oss = url(self.fx.subspace_oss)
        for step in ("check_quarantine", "prepare_repository"):
            with self.subTest(step=step):
                root = self.fx.root / f"between-{step}"
                root.mkdir(mode=0o700)
                previous, started = signal.getsignal(signal.SIGTERM), []

                def runner(args, env=None, **options):
                    started.append(args)
                    return git_reader.run(args, env, **options)

                cache = SourceCache(root, runner, schemes=("file",))
                real = getattr(SourceCache, step)

                def terminated(*args, real=real, **kwargs):
                    result = real(cache, *args, **kwargs)
                    signal.raise_signal(signal.SIGTERM)
                    return result

                with patch.object(cache, step, side_effect=terminated), \
                        self.assertRaises(git_reader.Terminated) as stopped:
                    cache.merge_base(oss, self.fx.u2, oss)
                self.assertEqual(stopped.exception.code, 143)
                self.assertFalse(any("fetch" in args for args in started), started)
                self.assertIs(signal.getsignal(signal.SIGTERM), previous)
                with SourceCache(root, Runner(), schemes=("file",)).locked(oss):
                    pass  # The lock was released.

    def test_a_failed_quarantine_write_with_pending_sigterm_retains_the_intent_and_terminates(self):
        oss = url(self.fx.subspace_oss)
        root = self.fx.root / "unrecorded"
        root.mkdir(mode=0o700)

        def stuck(args, env=None, **options):
            if "--filter=tree:0" in args:
                raise git_reader.GroupUncertain(123456)
            return git_reader.run(args, env, **options)

        def full(*_args):
            signal.raise_signal(signal.SIGTERM)
            raise OSError(errno.ENOSPC, "No space left on device")

        cache = SourceCache(root, stuck, schemes=("file",))
        with patch("engineer_source_cache.os.pwrite", side_effect=full), \
                self.assertRaises(git_reader.Terminated) as stopped:
            cache.merge_base(oss, self.fx.u2, oss)
        self.assertEqual(stopped.exception.code, 143)
        self.assertEqual(stopped.exception.__cause__.errno, errno.ENOSPC)
        self.assertTrue(intent_path(cache.store_path(oss)).exists())
        with self.assertRaisesRegex(inv.FetchError, "truncate that lock file"), cache.locked(oss):
            self.fail("an empty quarantine stamp must not admit a new writer")

    def test_sigterm_with_an_unconfirmed_group_syncs_quarantine_and_exits_143(self):
        root = self.fx.root / "signal-quarantine"
        root.mkdir(mode=0o700)
        oss = url(self.fx.subspace_oss)
        program = "import os, signal; os.kill(os.getppid(), signal.SIGTERM)"
        script = "\n".join((
            "import sys",
            "from pathlib import Path",
            "from unittest.mock import patch",
            f"sys.path.insert(0, {str(Path(git_reader.__file__).parent)!r})",
            "import engineer_git as reader",
            "from engineer_source_cache import SourceCache",
            "def runner(args, env=None, **options):",
            "    if '--filter=tree:0' in args:",
            "        with patch.object(reader, 'group_exists', return_value=True), patch.object(reader, 'GROUP_STOP_SECONDS', 0):",
            f"            return reader.run([sys.executable, '-c', {program!r}], env, **options)",
            "    return reader.run(args, env, **options)",
            f"SourceCache(Path({str(root)!r}), runner, schemes=('file',)).merge_base({oss!r}, {self.fx.u2!r}, {oss!r})",
        ))
        result = subprocess.run([sys.executable, "-B", "-c", script], capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 143, result.stderr)
        lock, = root.glob("*.git.lock")
        group, scratch = lock.read_text().split()
        self.assertGreater(int(group), 0)
        self.assertTrue((root / scratch).is_dir())
        cache = SourceCache(root, Runner(), schemes=("file",))
        with patch("engineer_repository_lease.group_exists", return_value=True), \
                self.assertRaisesRegex(inv.FetchError, "cache is quarantined"), cache.locked(oss):
            self.fail("the quarantine must survive termination and release of the flock")

    def test_terminating_merge_base_stops_its_group_before_the_lock_is_released(self):
        self.assert_termination_stops_cache_group("merge-base")

    def assert_termination_stops_cache_group(self, command):
        fx = self.fx
        oss = url(fx.subspace_oss)
        root = fx.root / "terminated"
        root.mkdir(mode=0o700)
        marker = root / "transport.pid"
        # A Git stand-in whose child sleeps in the command's group.
        transport = ("import os, sys, time; from pathlib import Path; "
                     "Path(sys.argv[1]).write_text(f'{os.getpid()} {os.getpgrp()}'); time.sleep(60)")
        program = f"import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', {transport!r}, " \
                        f"sys.argv[1]]); time.sleep(60)"
        # The inventory process, fetching through the source cache.
        inventory_process = "\n".join((
            "import sys",
            f"sys.path.insert(0, {str(Path(git_reader.__file__).parent)!r})",
            "import engineer_git as git_reader",
            "from pathlib import Path",
            "from engineer_source_cache import SourceCache",
            "def runner(args, env=None, **options):",
            f"    if {command!r} in args:",
            "        assert options.get('grouped')",
            f"        args = [sys.executable, '-c', {program!r}, {str(marker)!r}]",
            "    return git_reader.run(args, env, **options)",
            f"SourceCache(Path({str(root)!r}), runner, schemes=('file',)).merge_base({oss!r}, {fx.u2!r}, {oss!r})",
        ))

        process = subprocess.Popen([sys.executable, "-c", inventory_process], stderr=subprocess.PIPE, text=True)
        child = None
        try:
            until = time.monotonic() + 20
            while not (marker.exists() and marker.read_text().strip()) and time.monotonic() < until:
                if process.poll() is not None:
                    self.fail(f"the inventory exited before {command}: {process.stderr.read()}")
                time.sleep(.02)
            child, group = map(int, marker.read_text().split())
            self.assertNotEqual(group, os.getpgrp())
            cache = SourceCache(root, Runner(), schemes=("file",))
            with self.assertRaisesRegex(inv.FetchError, "cache .* is busy"), cache.locked(oss):
                self.fail(f"the inventory does not hold the lock during {command}")
            process.terminate()
            self.assertEqual(process.wait(timeout=20), 128 + signal.SIGTERM, process.stderr.read())
            self.assertFalse(live(child), f"a {command} helper outlived the inventory and its lock")
            with cache.locked(oss):
                pass
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stderr.close()
            if child and live(child):
                os.kill(child, signal.SIGKILL)

    def test_fetches_start_no_detached_maintenance_and_compaction_runs_in_the_foreground(self):
        oss = url(self.fx.subspace_oss)
        calls = []

        def runner(args, env=None, **options):
            calls.append((args, options.get("grouped", False)))
            return git_reader.run(args, env, **options)

        cache = SourceCache(self.fx.root / "cache", runner, schemes=("file",))
        cache.root.mkdir(mode=0o700)
        self.assertEqual(cache.merge_base(oss, self.fx.u2, oss), self.fx.u2)
        commands = [(next(arg for arg in args[1:] if arg in ("fetch", "gc", "init", "config", "rev-parse",
                                                              "merge-base", "update-ref")), args, grouped)
                    for args, grouped in calls]
        self.assertTrue(all(grouped for _, _, grouped in commands))
        self.assertIn("rev-parse", [name for name, *_ in commands])
        self.assertNotIn("config", [name for name, *_ in commands], "no separate writer for a remote URL")
        for name, args, _ in commands:
            if name == "fetch":
                self.assertIn("--no-auto-maintenance", args)
        _, gc, _ = next(command for command in commands if command[0] == "gc")
        self.assertIn("gc.autoDetach=false", gc)
        self.assertIn("maintenance.autoDetach=false", gc)
        self.assertEqual([name for name, *_ in commands][-2:], ["gc", "merge-base"],
                         "under the lock, after the fetches")

    def test_sigterm_while_draining_a_timed_out_command_takes_precedence_after_reaping(self):
        real = subprocess.Popen
        previous = signal.getsignal(signal.SIGTERM)
        drained = []

        class TerminatingDrain(real):
            def communicate(self, input=None, timeout=None):
                if timeout == 5:
                    signal.raise_signal(signal.SIGTERM)
                    output = super().communicate(input, timeout)
                    drained.append(self.returncode)
                    return output
                return super().communicate(input, timeout)

        with patch.object(subprocess, "Popen", TerminatingDrain), self.assertRaises(git_reader.Terminated) as stopped:
            git_reader.run([sys.executable, "-c", "import time; time.sleep(60)"], timeout=0.1, grouped=True)
        self.assertEqual((stopped.exception.code, drained), (143, [-signal.SIGKILL]))
        self.assertIs(signal.getsignal(signal.SIGTERM), previous)

    def test_a_failed_compaction_fails_the_fetch_under_the_lock(self):
        oss = url(self.fx.subspace_oss)
        cache = None

        def runner(args, env=None, **options):
            if "gc" in args:
                with self.assertRaisesRegex(inv.FetchError, "cache .* is busy"), cache.locked(oss):
                    self.fail("compaction ran outside the lock")
                return git_reader.Result(128, "", "fatal: gc is already running\nmore detail\n")
            return git_reader.run(args, env, **options)

        cache = SourceCache(self.fx.root / "cache", runner, schemes=("file",))
        cache.root.mkdir(mode=0o700)
        with self.assertRaisesRegex(inv.FetchError, "^could not compact the cache: Git exit 128$"):
            cache.merge_base(oss, self.fx.u2, oss)
        with cache.locked(oss):
            pass

    def test_only_https_remotes_are_fetched(self):
        dest = self.fx.root / "cache"
        for remote in ("git@github.com:example-org/subspace.git", "ssh://git@git.example.com/a.git",
                       "http://git.example.com/a.git", url(self.fx.fork), "/srv/a.git",
                       "https://user:token@git.example.com/a.git", "ext::sh -c touch% /tmp/x"):
            with self.subTest(remote):
                runner = Runner()
                with self.assertRaisesRegex(inv.FetchError, "not an allowed remote"):
                    fetch(remote, self.fx.private, dest, runner, schemes=("https",))
                self.assertFalse([call for call in runner.calls if remote in " ".join(call)])

    def test_fork_with_private_commit_is_fetched_from_the_organisation_remote(self):
        fx = self.fx
        sub = fx.checkout("subspace", fx.fork, fx.private)
        (sub / "README.md").write_text("patched on the VM\n")
        self.deployed(fx.fork, fx.private, local_changes=True)
        repo = fx.deployment({"subspace": {"repository": "example-org/subspace", "release": "", "commit": fx.private}})
        runner = Runner()
        config = fx.config({"subspace": {"checkout": str(sub)}}, deployment=repo)
        report = inventory(config, runner)["components"]["subspace"]
        self.assertEqual(report["sourceModel"], "private-fork")
        self.assertEqual(report["organisationRepository"], url(fx.fork))
        self.assertEqual(report["incorporatedUpstream"], fx.u1, "the fork took upstream only up to u1")
        self.assertEqual(report["deployedSource"]["commit"], fx.private)
        self.assertEqual(report["status"], "drift", "local modifications on the VM are drift to reconcile")
        self.assertTrue(any("local modifications" in line for line in report["evidence"]))
        proof, history = [call for call in runner.fetches() if call[-1] == f"+{fx.private}:{PIN_REF}"]
        self.assertNotEqual(proof[2], history[2])
        self.assertFalse(Path(proof[2].removeprefix("--git-dir=")).exists(), "proof repository was removed")
        self.assertEqual(proof[-2], url(fx.fork))
        self.assertIn("--depth=1", proof)
        self.assertIn("--filter=tree:0", proof)
        self.assertEqual(history[-2], url(fx.fork))
        self.assertIn("--filter=blob:none", history)
        self.assertNotIn("--refetch", history)
        self.assertFalse(any("remote.engineer-source.url" in call for call in runner.calls))
        self.assertIn(f"subspace: confirmed {fx.private[:12]} at {url(fx.fork)}", report["evidence"])

    def test_failed_private_fetch_never_falls_back_to_oss(self):
        fx = self.fx
        missing = url(fx.root / "example-org/missing.git")
        repo = fx.deployment({"subspace": {"repository": "example-org/missing", "commit": fx.private}})
        runner = Runner()
        report = inventory(fx.config(deployment=repo), runner)["components"]["subspace"]
        self.assertIsNone(report["incorporatedUpstream"])
        self.assertEqual(report["sourceModel"], "private-fork")
        self.assertTrue(any("could not fetch" in line and missing in line for line in report["evidence"]))
        self.assertNotIn(str(fx.subspace_oss), runner.git_paths())
        dest = fx.root / "cache"
        with self.assertRaisesRegex(inv.FetchError, "could not fetch .* from .*missing.git"):
            fetch(missing, fx.private, dest, runner, url(fx.subspace_oss))
        with self.assertRaisesRegex(inv.FetchError, "not a full"):
            fetch(url(fx.fork), "main", dest, runner)
        with self.assertRaisesRegex(inv.FetchError, "no remote"):
            fetch("", fx.private, dest, runner)
        oss = url(fx.subspace_oss)
        self.assertEqual(fetch(url(fx.fork), fx.private, dest, runner, oss), fx.u1)
        repository, = dest.glob("*.git")
        # A warm cache already contains the private commit; the wrong remote still cannot prove it.
        with self.assertRaises(inv.FetchError) as failed:
            fetch(oss, fx.private, dest, runner, oss)
        self.assertRegex(str(failed.exception), f"^could not fetch {fx.private[:12]} from {oss}: Git exit [0-9]+$")
        self.assertEqual(git("--git-dir", str(repository), "rev-parse", PIN_REF), fx.private)
        self.assertEqual(repository.stat().st_mode & 0o777, 0o700)
        # The cache is checked before every reuse: one that something else could change is built again.
        for loosened in (repository, repository / "objects/pack"):
            loosened.chmod(0o770)
            self.assertEqual(fetch(url(fx.fork), fx.private, dest, runner, oss), fx.u1)
            self.assertEqual((repository.stat().st_mode & 0o777, (repository / "objects/pack").stat().st_mode & 0o022),
                             (0o700, 0))
        shutil.rmtree(repository)
        repository.symlink_to(fx.root)  # Never followed, nor removed through.
        with self.assertRaisesRegex(inv.FetchError, "refused the cache"):
            fetch(url(fx.fork), fx.private, dest, runner, oss)

    def test_custom_component_without_oss_origin_is_unknown_and_not_fetched(self):
        fx = self.fx
        config = fx.config({"example-service": {"repo": url(fx.fork), "ref": fx.private}})
        runner = Runner()
        report = inventory(config, runner)["components"]["example-service"]
        self.assertEqual(report["sourceModel"], "unknown")
        self.assertEqual(report["desiredPin"]["commit"], fx.private)
        self.assertIsNone(report["incorporatedUpstream"])
        self.assertIn("example-service: no OSS origin is declared; incorporated upstream unknown, not fetched",
                      report["evidence"])
        self.assertFalse(runner.fetches())

    def test_cache_writes_are_private_and_reusable_with_a_group_writable_caller_umask(self):
        fx = self.fx
        cache = fx.root / "cache"
        runner = Runner()
        previous = os.umask(0o002)
        try:
            oss = url(fx.subspace_oss)
            self.assertEqual(fetch(url(fx.fork), fx.private, cache, runner, oss), fx.u1)
            repository, = cache.glob("*.git")
            self.assertEqual(stat.S_IMODE(repository.stat().st_mode), 0o700)
            self.assertFalse([path for path in repository.rglob("*") if path.stat().st_mode & 0o022])
            runner.calls.clear()
            self.assertEqual(fetch(url(fx.fork), fx.private, cache, runner, oss), fx.u1)
            self.assertFalse(any(f"--git-dir={repository}" in call and "init" in call for call in runner.calls),
                             "warm reuse must not rebuild a cache for permissions widened by Git")
            self.assertFalse([path for path in repository.rglob("*") if path.stat().st_mode & 0o022])
        finally:
            self.assertEqual(os.umask(previous), 0o002, "the process mask was never changed by the fetch")

    def test_warm_cache_cannot_reuse_an_upstream_ref_from_an_earlier_attempt(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        config = fx.config({"subspace": {"ref": fx.u2, "repo": oss}})
        self.deployed(fx.subspace_oss, fx.u2)

        class NoUpstreamUpdate(Runner):
            refuse = False

            def __call__(self, args, env=None, **options):
                if self.refuse and "fetch" in args and args[-1] == f"+HEAD:{OSS_REF}":
                    # The transport may return zero without storing the ref (e.g. a rejected shallow update).
                    return git_reader.Result(0, "", "warning: rejected upstream ref update")
                return super().__call__(args, env, **options)

        runner = NoUpstreamUpdate()
        self.assertEqual(inventory(config, runner)["components"]["subspace"]["incorporatedUpstream"], fx.u2)
        runner.refuse = True
        report = inventory(config, runner)["components"]["subspace"]
        self.assertEqual((report["status"], report["incorporatedUpstream"]), ("match", None))
        self.assertTrue(any("fetch did not supply the expected commit for the OSS remote" in line
                            for line in report["evidence"]))

    def test_shallow_cache_does_not_certify_an_ancestry_result(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        runner = Runner()
        host = inv.host_for(fx.config(), runner, schemes=("file",))
        cache = host.cache
        self.assertEqual(cache.merge_base(oss, fx.u2, oss), fx.u2)
        with cache.locked(oss) as repo:
            (repo / "shallow").write_text(fx.u1 + "\n")
        with self.assertRaisesRegex(inv.FetchError, "history is shallow"):
            cache.merge_base(oss, fx.u2, oss)

    def test_fetch_reports_a_fixed_reason_and_never_uses_transport_stderr(self):
        fx = self.fx
        config = fx.config({"subspace": {"repo": url(fx.subspace_oss), "ref": fx.u2}})
        simple = "https://example.invalid/repo"
        for remote, secret in ((simple + "?token=left'right", "left'right"),
                               ("https://synthetic-userinfo" + "x" * 320 + "@example.invalid/repo", "synthetic-userinfo"),
                               (simple + "/https://synthetic-nested" + "x" * 320 + "@example.com", "synthetic-nested"),
                               (simple + "/synthetic-path:placeholder@example.com/repo", "synthetic-path"),
                               ("https://user:fixture\t@host/repo", "fixture\t")):
            class Failed(Runner):
                def __call__(self, args, env=None, **options):
                    if "fetch" in args:
                        return git_reader.Result(1, "", f"fatal: interrupted at {remote}\nsynthetic password without URL")
                    return super().__call__(args, env, **options)

            with self.subTest(secret=secret):
                report = inventory(config, Failed())["components"]["subspace"]
                self.assertIsNone(report["incorporatedUpstream"])
                evidence = "\n".join(report["evidence"])
                self.assertIn("Git exit 1; incorporated upstream unknown", evidence)
                self.assertNotIn(secret, evidence)
                self.assertNotIn("interrupted at", evidence)
                self.assertNotIn("password without URL", evidence)

    def test_abandoned_git_locks_are_cleared_before_the_first_git_command(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        root = fx.root / "abandoned-locks"
        root.mkdir(mode=0o700)
        cache = SourceCache(root, Runner(), schemes=("file",))
        self.assertEqual(cache.merge_base(oss, fx.u2, oss), fx.u2)
        with cache.locked(oss) as repo:
            locks = [repo / name for name in ("refs/engineer/pin.lock", "packed-refs.lock", "shallow.lock", "index.lock",
                                              "gc.pid.lock")]
            for lock in locks:
                lock.write_text("unfinished\n")
        Path(f"{repo}.lock").write_text("123456 \n")
        with patch("engineer_repository_lease.group_exists", return_value=True), \
                self.assertRaisesRegex(inv.FetchError, "cache is quarantined"):
            cache.merge_base(oss, fx.u2, oss)
        self.assertTrue(all(path.exists() for path in locks))
        visited = []

        def runner(args, env=None, **options):
            if f"--git-dir={repo}" in args:
                self.assertFalse(any(path.exists() for path in locks))
                visited.append(args)
                if "gc" in args:
                    args = [arg for arg in args if arg != "--auto"]  # Force Git to compact instead of doing nothing.
            return git_reader.run(args, env, **options)

        cache.runner = runner
        with patch("engineer_repository_lease.group_exists", return_value=False):
            self.assertEqual(cache.merge_base(oss, fx.u2, oss), fx.u2)
        self.assertTrue(any("gc" in args for args in visited))
        # A separate interrupted write left a broken config, which cannot be repaired by removing locks alone.
        (repo / "config").write_text("[unterminated\n")
        self.assertEqual(cache.merge_base(oss, fx.u2, oss), fx.u2)

    def test_a_busy_source_cache_does_not_change_the_local_assessment(self):
        fx = self.fx
        oss = url(fx.subspace_oss)
        self.deployed(fx.subspace_oss, fx.u2)
        config = fx.config({"subspace": {"ref": fx.u2, "repo": oss}})
        runner = Runner()
        host = inv.host_for(config, runner, schemes=("file",))
        real_flock = fcntl.flock

        def nonblocking(handle, flags):
            self.assertEqual(flags, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return real_flock(handle, flags)

        with host.cache.locked(oss), patch.object(fcntl, "flock", side_effect=nonblocking):
            runner.calls.clear()
            report = inv.inventory(config, host)["components"]["subspace"]
            fetches = runner.fetches()
        self.assertEqual(fetches, [], "a busy cache starts no fetch, not even the pin's proof")
        self.assertEqual((report["status"], report["desiredPin"]["commit"], report["incorporatedUpstream"]),
                         ("match", fx.u2, None))
        self.assertIn(f"subspace: the source cache for {oss} is busy; incorporated upstream unknown", report["evidence"])
        self.assertEqual(inv.inventory(config, host)["components"]["subspace"]["incorporatedUpstream"], fx.u2)

    def test_one_checkout_scratch_failure_does_not_interrupt_other_components(self):
        fx = self.fx
        sub = fx.checkout("subspace", fx.subspace_oss, fx.u2)
        other = fx.checkout("example-service", fx.fork, fx.private)
        self.deployed(fx.subspace_oss, fx.u2)
        config = fx.config({"subspace": {"checkout": str(sub), "ref": fx.u2, "repo": url(fx.subspace_oss)},
                            "example-service": {"checkout": str(other), "ref": fx.private, "repo": url(fx.fork),
                                                "oss": url(fx.subspace_oss), "containers": ["example-one"]}})
        directory = git_reader.tempfile.TemporaryDirectory
        for enabled in (False, True):
            failed = False

            def no_space(*args, **kwargs):
                nonlocal failed
                if not failed and kwargs.get("prefix") == "engineer-git-":
                    failed = True
                    raise OSError(errno.ENOSPC, "no scratch space")
                return directory(*args, **kwargs)

            runner = Runner(containers={"example-one": f"running|one|{fx.private}"})
            with self.subTest(fetch=enabled), patch.object(git_reader.tempfile, "TemporaryDirectory", side_effect=no_space):
                reports = inventory(config, runner, fetch_upstream=enabled)["components"]
            self.assertTrue(failed)
            self.assertIsNone(reports["subspace"]["checkout"]["revision"])
            self.assertIn(f"checkout {sub}: cannot use Git scratch directory: no scratch space",
                          reports["subspace"]["evidence"])
            found = reports["example-service"]
            self.assertEqual((found["status"], found["checkout"]["revision"], found["incorporatedUpstream"]),
                             ("match", fx.private, fx.u1 if enabled else None))

    def test_criss_cross_history_has_no_unique_incorporated_upstream(self):
        fx = self.fx
        repo = fx.subspace_oss
        tree = git("rev-parse", f"{fx.u1}^{{tree}}", cwd=repo)
        left, right = (git("commit-tree", tree, "-p", fx.u1, "-m", side, cwd=repo) for side in ("left", "right"))
        pin = git("commit-tree", tree, "-p", left, "-p", right, "-m", "pin merge", cwd=repo)
        tip = git("commit-tree", tree, "-p", right, "-p", left, "-m", "upstream merge", cwd=repo)
        git("update-ref", "refs/heads/main", tip, cwd=repo)
        git("update-ref", "refs/heads/example-pin", pin, cwd=repo)
        self.assertEqual(set(git("merge-base", "--all", pin, tip, cwd=repo).splitlines()), {left, right})
        config = fx.config({"subspace": {"ref": pin, "repo": url(repo)}})
        report = inventory(config, Runner())["components"]["subspace"]
        self.assertIsNone(report["incorporatedUpstream"])
        self.assertIn("subspace: the upstream merge base is ambiguous; incorporated upstream unknown", report["evidence"])

    def test_an_invalid_oss_origin_is_refused_before_any_fetch(self):
        runner = Runner()
        with self.assertRaisesRegex(inv.FetchError, "not an allowed remote"):
            fetch(url(self.fx.fork), self.fx.private, self.fx.root / "cache", runner, "ssh://git.example.com/repo")
        self.assertFalse(runner.calls)

    def test_all_local_evidence_is_collected_before_any_upstream_fetch(self):
        fx = self.fx
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        config = fx.config({"subspace": {"ref": fx.u1, "repo": url(fx.subspace_oss)},
                            "example-local": {"ref": None, "checkout": str(checkout), "containers": ["example-one"]}})
        runner = Runner(containers={"example-one": f"running|one|{fx.st2}"})
        report = inventory(config, runner)["components"]
        self.assertEqual(report["subspace"]["incorporatedUpstream"], fx.u1)
        self.assertEqual(report["example-local"]["runningRevision"]["commit"], fx.st2)
        first_fetch = runner.calls.index(runner.fetches()[0])
        local_reads = [index for index, call in enumerate(runner.calls)
                       if call[0] == observe.DOCKER or ("--full-tree" in call and fx.st2 in call)]
        self.assertEqual(len(local_reads), 3, "the later checkout, container and image were all inspected")
        self.assertTrue(all(index < first_fetch for index in local_reads))

    def test_symlinked_inputs_and_a_refused_cache_are_reported(self):
        fx = self.fx
        real = fx.fleet({"stargate": {"ref": fx.st2}})
        link = fx.root / "etc/linked.json"
        link.symlink_to(real)
        config = fx.config(fleet=link)
        (fx.root / "state").chmod(0o775)
        try:
            runner = Runner()
            result = inventory(config, runner)
        finally:
            (fx.root / "state").chmod(0o755)
        self.assertIsNone(result["components"]["stargate"]["desiredPin"])
        evidence = " ".join(result["evidence"])
        self.assertIn("symbolic link", evidence)
        self.assertIn("fetch cache refused", evidence)
        self.assertFalse(runner.fetches())
        self.assertFalse((fx.root / "state/sources").exists(), "nothing is made in a refused state directory")
        (fx.root / "state").rmdir()
        result = inventory(config, Runner())
        self.assertIn(f"fetch cache refused: {fx.root / 'state'} cannot be inspected: No such file or directory",
                      " ".join(result["evidence"]))
        self.assertFalse((fx.root / "state").exists(), "the state directory is the installer's to make")

    def test_disabled_fetch_is_one_note(self):
        host = inv.host_for(self.fx.config(), Runner(), fetch=False)
        self.assertIsNone(host.cache)
        self.assertEqual(host.notes, ["fetch disabled by --no-fetch; incorporated upstream unknown"])
        pin = declare.Declaration("fixture", "engineer", url(self.fx.stargate_oss), self.fx.st1)
        evidence = []
        self.assertIsNone(inv.incorporated("stargate", pin, url(self.fx.stargate_oss), host, evidence))
        self.assertEqual(evidence, [], "the host's one note covers every component")


if __name__ == "__main__":
    unittest.main()
