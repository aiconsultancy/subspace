"""engineer_reapply_unit.py, the reapply unit's helper, in a temporary tree with its locks and the installed
manifest, made by install.sh's own install_payload_manifest."""

from contextlib import contextmanager, redirect_stderr
import fcntl
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import payload  # noqa: E402
import engineer_model as model  # noqa: E402
import engineer_reapply_unit as reapply  # noqa: E402

INSTALLER = Path(__file__).resolve().parents[1]


def installer_manifest(installer, app):
    """Make the expected manifest with the installer snapshot implementation."""
    (app / "lib").mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as work:
        _, manifest = payload.snapshot(installer, tree=Path(work) / "installer")
    path = app / "lib/installer-payload.sha256"
    path.write_text(manifest)
    return path



class ReapplyUnitTest(unittest.TestCase):
    """engineer_reapply_unit.py in a temporary tree, with its locks and the installed manifest there too."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.tree = self.path / "checkout"
        self.installer = self.tree / "subspace-installer"
        (self.installer / "lib").mkdir(parents=True)
        # The tree's own parser would leave a mark if anything imported it: the check must use the installed one.
        self.marker = self.path / "candidate-code-ran"
        (self.installer / "lib/payload.py").write_text(f"open({str(self.marker)!r}, 'w').close()\n")
        (self.installer / "lib/payload.list").write_text(
            "install.sh - -\nlib/payload.list - -\nlib/payload.py lib/payload.py 0644\n"
            "lib/extra.js lib/extra.js 0644 optional\n")
        (self.installer / "install.sh").write_text("#!/bin/sh\n")
        manifest = installer_manifest(self.installer, self.path / "app")
        self.receipt = self.path / "state/reapply" / f"{model.REAPPLY}-1-1000.service.json"
        self.receipt.parent.parent.mkdir()
        self.settings = self.path / "engineer.json"
        self.config = {"components": {"subspace": {"checkout": str(self.tree)}}, "fleetConfig": "/etc/example/fleet.json",
                       "stateDir": str(self.receipt.parent.parent)}
        self.settings.write_text(json.dumps(self.config))
        for name, value in (("MANIFEST", manifest), ("SETUP_LOCK", str(self.path / "setup.lock")),
                            ("STAGING", self.path / "staging"),
                            ("INSTALL_LOCK", str(self.path / "install.lock")), ("ROOT", os.getuid()),
                            ("ENGINEER_CONFIG", self.settings)):
            patcher = patch.object(reapply, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_only_root_owned_regular_files_are_staged_and_the_copy_is_checked(self):
        staging = self.path / "private"
        staging.mkdir()
        staged, _ = reapply.stage(self.installer, staging)
        self.assertEqual(sorted(path.name for path in staged.rglob("*")),
                         ["install.sh", "lib", "payload.list", "payload.py"])
        self.assertFalse(self.marker.exists(), "nothing from the tree ran")
        with patch.object(reapply, "ROOT", os.getuid() + 1), self.assertRaises(reapply.Untrusted):
            reapply.stage(self.installer, self.path / "other")
        (self.installer / "install.sh").rename(self.path / "install.sh")
        (self.installer / "install.sh").symlink_to(self.path / "install.sh")
        with self.assertRaises(reapply.Untrusted):
            reapply.stage(self.installer, self.path / "linked")

    def test_a_fifo_or_missing_file_is_refused_without_blocking(self):
        (self.installer / "install.sh").unlink()
        os.mkfifo(self.installer / "install.sh")  # No writer: a blocking open would wait for ever.
        with self.assertRaises(reapply.Untrusted):
            reapply.stage(self.installer, self.path / "fifo")
        self.assertEqual(self.main(), model.UNPROTECTED)
        (self.installer / "install.sh").unlink()
        self.assertEqual(self.main(), model.UNSTAGED, "a missing file is not a mismatch")
        self.assertIsNone(self.receipt_record())

    def test_the_exit_is_recorded_before_the_staging_copy_is_removed_and_staging_failures_are_unstaged(self):
        with patch.object(reapply, "remove_staging", side_effect=OSError("no space")):
            self.assertEqual(self.main(), model.UNSTAGED)
        stderr, staged = io.StringIO(), []

        def install(argv, _lock):
            staged.append(Path(argv[1]).parent)
            return 0
        with patch.object(reapply, "run_install", side_effect=install), redirect_stderr(stderr), \
                patch.object(reapply, "remove_tree", side_effect=OSError("busy")):
            self.assertEqual(self.main(), 0)
        self.assertEqual(self.receipt_record(), {"started": True, "exit": 0})
        self.assertIn("could not remove the staging copy", stderr.getvalue())
        # Each run stages in a directory named for its transient unit, so a leftover is found by name.
        self.assertEqual(staged, [reapply.STAGING / self.receipt.stem / "subspace-installer"])
        self.assertTrue((reapply.STAGING / self.receipt.stem).is_dir())

    def test_sweep_starts_from_staging_but_only_removes_confirmed_absent_units(self):
        reapply.STAGING.mkdir()
        names = [f"{model.REAPPLY}-{index}-1000.service" for index in range(1, 7)]
        absent, queued, running, unreadable, incomplete, linked = names
        for name in (*names[:-1], "unrelated.service"):
            (reapply.STAGING / name).mkdir()
        (reapply.STAGING / linked).symlink_to(self.path, target_is_directory=True)
        output = (f"Id={running}\nLoadState=loaded\nActiveState=active\nJob=0\n\n"
                  f"Id={absent}\nLoadState=not-found\nActiveState=inactive\nJob=0\n\n"
                  f"Id={queued}\nLoadState=not-found\nActiveState=inactive\nJob=42\n\n"
                  f"Id={incomplete}\nLoadState=not-found\nActiveState=inactive\n\n"
                  f"Id={unreadable}\nLoadState=\n\n"
                  f"Id={linked}\nLoadState=not-found\nActiveState=inactive\nJob=0\n")
        def systemctl(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, "") if args[1] == "list-units" else (
                subprocess.CompletedProcess(args, 1, output))

        with patch.object(reapply.subprocess, "run", side_effect=systemctl):
            # An entry that is not a run's directory refuses the sweep before anything is removed.
            self.assertEqual(reapply.main(["--sweep"]), model.UNPROTECTED)
        self.assertEqual(len(list(reapply.STAGING.iterdir())), len(names) + 1, "nothing removed")
        (reapply.STAGING / "unrelated.service").rmdir()
        with patch.object(reapply.subprocess, "run", side_effect=systemctl):
            self.assertEqual(reapply.main(["--sweep"]), model.UNPROTECTED, "nor a link named for a run")
        (reapply.STAGING / linked).unlink()
        with patch.object(reapply.subprocess, "run", side_effect=systemctl) as command:
            for lock in (reapply.SETUP_LOCK, reapply.INSTALL_LOCK):
                with open(lock, "a") as holder:
                    fcntl.flock(holder, fcntl.LOCK_EX)
                    self.assertEqual(reapply.main(["--sweep"]), reapply.BUSY)
            self.assertTrue(all(call.args[0][1] == "list-units" for call in command.call_args_list))
            self.assertEqual(reapply.main(["--sweep"]), model.SWEEP_INCOMPLETE)
        args, kwargs = command.call_args
        self.assertEqual(set(args[0][args[0].index("--") + 1:]), set(names[:-1]))
        self.assertLess(kwargs["timeout"], 8)
        self.assertEqual({path.name for path in reapply.STAGING.iterdir()}, set(names[1:-1]))
        self.assertTrue((reapply.STAGING / unreadable).is_dir())

    def test_the_reapply_and_the_sweep_share_one_staging_opener_that_refuses_an_untrusted_root(self):
        name = self.receipt.stem
        elsewhere = self.path / "elsewhere"
        elsewhere.mkdir()
        elsewhere.chmod(0o755)  # Whatever the umask: a mode the reapply would change to 0700 if it got that far.
        (elsewhere / name).mkdir()
        listed = subprocess.CompletedProcess([], 0, "")

        @contextmanager
        def held():
            yield (None, None)  # Both locks, as the real ones refuse a lock file this test's owner would not own.

        def reapply_once():
            with patch.object(reapply, "run_install", side_effect=AssertionError("nothing may run")):
                return reapply.reapply(self.tree, None, "/etc/example/fleet.json", self.receipt, name)

        for case in ("a link", "not root's", "an unexpected entry"):
            with self.subTest(case):
                owner = os.getuid()
                if case == "a link":
                    reapply.STAGING.symlink_to(elsewhere, target_is_directory=True)
                else:
                    reapply.STAGING.mkdir()
                    reapply.STAGING.chmod(0o755)
                    if case == "not root's":
                        owner += 1
                    else:
                        (reapply.STAGING / "unrelated").mkdir()
                with patch.object(reapply, "ROOT", owner), patch.object(reapply, "installer_locks", held):
                    self.assertEqual(reapply_once(), model.UNSTAGED)
                    with patch.object(reapply.subprocess, "run", return_value=listed):
                        self.assertEqual(reapply.main(["--sweep"]), model.UNPROTECTED)
                # Refused before anything changed: no mode, entry or receipt, here or through the link.
                self.assertEqual(stat.S_IMODE(elsewhere.stat().st_mode), 0o755)
                self.assertEqual([path.name for path in elsewhere.iterdir()], [name])
                if not reapply.STAGING.is_symlink():
                    self.assertEqual(stat.S_IMODE(reapply.STAGING.stat().st_mode), 0o755)
                    self.assertEqual(sorted(path.name for path in reapply.STAGING.iterdir()),
                                     ["unrelated"] if case == "an unexpected entry" else [])
                self.assertIsNone(self.receipt_record())
                if reapply.STAGING.is_symlink():
                    reapply.STAGING.unlink()
                else:
                    shutil.rmtree(reapply.STAGING)

    def test_a_reply_that_omits_a_requested_unit_removes_nothing(self):
        reapply.STAGING.mkdir()
        absent, omitted = (f"{model.REAPPLY}-{index}-1000.service" for index in (1, 2))
        for name in (absent, omitted):
            (reapply.STAGING / name).mkdir()
        # systemctl's not-found status, with a block for one unit only: the other is not proven absent.
        output = f"Id={absent}\nLoadState=not-found\nActiveState=inactive\nJob=0\n"
        with patch.object(reapply.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0, ""),
                                                                 subprocess.CompletedProcess([], 4, output)]):
            self.assertEqual(reapply.main(["--sweep"]), model.SWEEP_INCOMPLETE)
        self.assertEqual({path.name for path in reapply.STAGING.iterdir()}, {absent, omitted}, "nothing removed")

    def test_a_timed_out_batch_keeps_every_staging_directory(self):
        name = self.receipt.stem
        leftover = reapply.STAGING / name
        leftover.mkdir(parents=True)
        output = f"Id={name}\nLoadState=not-found\nActiveState=inactive\nJob=0\n".encode()
        with patch.object(reapply.subprocess, "run", side_effect=subprocess.TimeoutExpired([], 5, output=output)) as run:
            self.assertEqual(reapply.main(["--sweep"]), model.SWEEP_INCOMPLETE, "an unfinished discovery is not empty")
        self.assertEqual(run.call_args.args[0][1], "list-units")
        run.assert_called_once()
        self.assertTrue(leftover.is_dir())
        with patch.object(reapply.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0, ""),
                                                                 subprocess.TimeoutExpired([], 5, output=output)]):
            self.assertEqual(reapply.main(["--sweep"]), model.SWEEP_INCOMPLETE, "nor is a timed-out staging sample")
        self.assertTrue(leftover.is_dir())
        with patch.object(reapply.subprocess, "run", return_value=subprocess.CompletedProcess([], 3, "")):
            self.assertEqual(reapply.main(["--sweep"]), model.SWEEP_INCOMPLETE, "nor is a systemd failure")
        self.assertTrue(leftover.is_dir())

    def test_sweep_discovers_a_finished_transient_even_without_a_staging_tree(self):
        name = self.receipt.stem
        loaded = f"Id={name}\nTransient=yes\nLoadState=loaded\nActiveState=failed\nJob=0\n"
        gone = f"Id={name}\nLoadState=not-found\nActiveState=inactive\nJob=0\n"
        # reset-failed runs whatever stop said: absence is checked next either way.
        commands = ["list-units", "show", "stop", "reset-failed", "show"]
        for stop_code, final, expected_code in ((0, gone, 0), (1, gone, 0), (1, loaded, model.SWEEP_INCOMPLETE)):
            replies = iter([subprocess.CompletedProcess([], 0, f"{name} loaded failed failed\n"),
                            subprocess.CompletedProcess([], 0, loaded), subprocess.CompletedProcess([], stop_code, ""),
                            subprocess.CompletedProcess([], 1, ""), subprocess.CompletedProcess([], 0, final)])
            with self.subTest(stop=stop_code, expected=expected_code), \
                    patch.object(reapply.subprocess, "run", side_effect=replies) as run:
                self.assertFalse(reapply.STAGING.exists())
                self.assertEqual(reapply.main(["--sweep"]), expected_code)
                self.assertEqual([call.args[0][1] for call in run.call_args_list], commands)

    def test_the_payload_must_match_file_for_file_including_optional_files(self):
        self.assertTrue(self.matches())
        self.assertFalse(self.marker.exists(), "nothing from the tree ran")
        (self.installer / "lib/extra.js").write_text("present here, not installed")
        self.assertFalse(self.matches())
        (self.installer / "lib/extra.js").unlink()
        (self.installer / "install.sh").write_text("#!/bin/sh\necho changed\n")
        self.assertFalse(self.matches())
        (self.installer / "install.sh").write_text("#!/bin/sh\n")
        self.assertTrue(self.matches())
        reapply.MANIFEST.write_text(reapply.MANIFEST.read_text().splitlines(keepends=True)[0])
        self.assertFalse(self.matches(), "the whole manifest is compared")

    def matches(self):
        with TemporaryDirectory(dir=self.path) as work:
            return reapply.matches(*reapply.stage(self.installer, Path(work)))

    def test_a_name_with_a_backslash_matches_as_the_installer_wrote_it(self):
        name = "lib/back\\slash.js"
        listed = (self.installer / "lib/payload.list").read_text()
        (self.installer / "lib/payload.list").write_text(listed + f"{name} {name} 0644\n")
        (self.installer / name).write_text("escaped\n")
        manifest = installer_manifest(self.installer, self.path / "app").read_text()
        self.assertTrue(manifest.splitlines()[-1].endswith(name))
        self.assertTrue(self.matches())
        (self.installer / name).write_text("changed\n")
        self.assertFalse(self.matches())

    def test_an_optional_path_is_chosen_alike_by_the_installer_and_the_staging(self):
        (self.installer / "lib/extra.js").mkdir()  # A directory where an optional file may be: no payload file.
        with self.assertRaises((OSError, ValueError)):
            installer_manifest(self.installer, self.path / "app")
        with self.assertRaises((ValueError, OSError)):
            reapply.stage(self.installer, self.path / "private")
        (self.installer / "lib/extra.js").rmdir()
        (self.installer / "lib/extra.js").write_text("optional\n")
        installer_manifest(self.installer, self.path / "app")  # Now an installed file, which the copy must match.
        self.assertIn("lib/extra.js", reapply.MANIFEST.read_text())
        self.assertTrue(reapply.matches(*reapply.stage(self.installer, self.path / "again")))

    def main(self):
        return reapply.main([self.receipt.stem])

    def test_invalid_installed_settings_refuse_before_a_payload_or_receipt_is_touched(self):
        with patch.object(reapply, "stage") as stage:
            self.settings.chmod(0o666)
            self.assertEqual(self.main(), model.UNCONFIGURED)
            self.settings.chmod(0o600)
            self.settings.write_text("not JSON")
            self.assertEqual(self.main(), model.UNCONFIGURED)
            self.settings.unlink()
            self.assertEqual(self.main(), model.UNCONFIGURED)
            stage.assert_not_called()
        self.assertIsNone(self.receipt_record())

    def test_bad_rows_refuse_before_copying_earlier_payload_files(self):
        listed = self.installer / reapply.LIST
        initial = listed.read_text()
        for row in ("../../outside - -", "lib/payload.py - -", "lib/new ../../installed 0644"):
            with self.subTest(row=row), patch.object(reapply, "copy_checked") as copy:
                listed.write_text(initial + row + "\n")
                self.assertEqual(self.main(), model.MISMATCH)
                copy.assert_not_called()
        self.assertIsNone(self.receipt_record())

    def test_list_file_and_total_limits_refuse_before_manifest_or_installer(self):
        (self.installer / "lib/extra.js").write_bytes(b"x" * 512)
        total = sum(file.stat().st_size for file in self.installer.rglob("*") if file.is_file())
        for limit, value in (("MAX_LIST_BYTES", 16), ("MAX_FILE_BYTES", 256), ("MAX_PAYLOAD_BYTES", total - 1)):
            with self.subTest(limit=limit), patch.object(reapply, limit, value), \
                    patch.object(reapply, "matches") as manifest, patch.object(reapply, "run_install") as install:
                self.assertEqual(self.main(), model.OVERSIZED)
                manifest.assert_not_called()
                install.assert_not_called()
        self.assertIsNone(self.receipt_record())

    def receipt_record(self):
        return json.loads(self.receipt.read_text()) if self.receipt.exists() else None

    def test_retry_after_interrupted_directory_creation_syncs_state_before_launch(self):
        state = self.receipt.parent.parent.stat()
        sync = os.fsync
        synced = []

        def interrupted(fd):
            self.assertTrue(os.path.samestat(state, os.fstat(fd)))
            raise OSError("fixture interrupted before the state directory was synced")

        def retry_sync(fd):
            sync(fd)
            if os.path.samestat(state, os.fstat(fd)):
                synced.append("state")

        def launch(*_):
            self.assertEqual(synced, ["state"])
            self.assertEqual(self.receipt_record(), {"started": True})
            return 0

        with patch.object(os, "fsync", side_effect=interrupted), patch.object(reapply, "run_install") as never:
            self.assertEqual(self.main(), model.UNRECORDED)
        never.assert_not_called()
        self.assertTrue(self.receipt.parent.is_dir())
        self.assertIsNone(self.receipt_record())
        with patch.object(os, "fsync", side_effect=retry_sync), patch.object(reapply, "run_install", side_effect=launch):
            self.assertEqual(self.main(), 0)
        self.assertEqual(self.receipt_record(), {"started": True, "exit": 0})

    def test_an_invalid_unit_name_never_takes_the_locks(self):
        with patch.object(reapply, "locked") as locked:
            self.assertEqual(reapply.main(["not-a-reapply.service"]), model.UNCONFIGURED)
            for argv in ([], [self.receipt.stem, "extra"], ["--clean"], ["--clean", self.receipt.stem],
                         ["--lease", "extra"]):
                with self.subTest(argv=argv):
                    self.assertEqual(reapply.main(argv), model.UNCONFIGURED, "a wrong argument count is unconfigured")
        locked.assert_not_called()

    def test_spawn_refusal_records_no_child_or_keeps_the_start_only_receipt(self):
        write = reapply.write_receipt
        for fail_record in (False, True):
            def record(path, value, **kwargs):
                if fail_record and value == {"started": False}:
                    raise OSError("fixture cannot write completion")
                return write(path, value, **kwargs)

            with self.subTest(fail_record=fail_record), \
                    patch.object(reapply, "matches", return_value=True), \
                    patch.object(os, "posix_spawn", side_effect=OSError("fixture spawn refused")) as spawn, \
                    patch.object(os, "waitpid") as wait, patch.object(reapply, "write_receipt", side_effect=record):
                self.assertEqual(self.main(), 1)
                spawn.assert_called_once()
                wait.assert_not_called()
                self.assertEqual(self.receipt_record(), {"started": fail_record})

    def test_spawn_uses_root_home_and_passes_on_only_the_proxy(self):
        home = str(self.path / "root-home")
        argv = [reapply.BASH, "fixture.sh"]
        proxy = {name: f"http://proxy.example.com:3128/{name}" for name in reapply.PROXY_VARIABLES}
        dropped = {"HOME": "/wrong-home", "PATH": "/wrong-bin", "BASH_ENV": "/wrong-startup", "ENV": "/wrong-env",
                   "GIT_CONFIG_GLOBAL": "/wrong-gitconfig", "PYTHONPATH": "/wrong-python", "LD_PRELOAD": "/wrong.so",
                   "LANG": "C.UTF-8", "USER": "fixture-operator"}
        self.assertEqual(len(proxy), 8, "upper and lower case")
        for parent, passed in (({}, {}), (dropped, {}), ({**dropped, **proxy}, proxy)):
            with self.subTest(parent=sorted(parent)), patch.dict(os.environ, parent, clear=True), \
                    patch.object(reapply.pwd, "getpwuid", return_value=SimpleNamespace(pw_dir=home)) as passwd, \
                    patch.object(os, "posix_spawn", return_value=100) as spawn, \
                    patch.object(os, "waitpid", return_value=(100, 0)):
                self.assertEqual(reapply.run_install(argv, 17), 0)
                passwd.assert_called_once_with(0)
                spawn.assert_called_once_with(argv[0], argv, {"HOME": home, "PATH": model.ENGINEER_PATH, **passed},
                                              file_actions=[(os.POSIX_SPAWN_DUP2, 17, reapply.LOCK_FD)])

    def test_reapply_git_reads_the_credential_helper_from_root_home(self):
        home = self.path / "root-home"
        home.mkdir(mode=0o700)
        (home / ".gitconfig").write_text("[credential]\n\thelper = store\n")
        output = self.path / "git-output"
        # Bounded: the reapply waits for install.sh, so the fixture's own command carries the time limit.
        argv = [reapply.BASH, "-c", 'timeout 10 git config --global --get credential.helper >"$1"', "fixture",
                str(output)]
        bare = subprocess.run(argv, env={"PATH": model.ENGINEER_PATH}, timeout=15)
        self.assertNotEqual(bare.returncode, 0, "without a home Git has no credential helper")
        with open(self.path / "lock", "w") as lock, patch.dict(os.environ, {"HOME": str(self.path)}, clear=True), \
                patch.object(reapply.pwd, "getpwuid", return_value=SimpleNamespace(pw_dir=str(home))):
            self.assertEqual(reapply.run_install(argv, lock.fileno()), 0)
        self.assertEqual(output.read_text(), "store\n")

    def test_only_explicit_pruning_removes_other_receipts(self):
        reapply.write_receipt(self.receipt, {"started": True})
        old = self.receipt.with_name(f"{model.REAPPLY}-2-1000.service.json")
        old.touch()
        stale = old.with_suffix(".json.new")
        stale.touch()
        unrelated = self.receipt.with_name("operator-notes.json.new")
        unrelated.write_text("keep this file\n")
        reapply.write_receipt(self.receipt, {"started": True})
        self.assertTrue(old.exists())
        reapply.write_receipt(self.receipt, {"started": True}, prune=True)
        self.assertFalse(old.exists())
        self.assertFalse(stale.exists())
        self.assertEqual(unrelated.read_text(), "keep this file\n")

    @contextmanager
    def held(self, path):
        with open(path, "w") as other:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def test_a_held_lock_refuses_before_checking_and_setup_contention_tries_no_further(self):
        for lock in (reapply.SETUP_LOCK, reapply.INSTALL_LOCK):
            with self.subTest(lock=lock), self.held(lock), patch.object(reapply, "stage") as checked:
                self.assertEqual(self.main(), reapply.BUSY)
                if lock == reapply.SETUP_LOCK:
                    self.assertFalse(Path(reapply.INSTALL_LOCK).exists(), "the installer lock is not even opened")
            checked.assert_not_called()
        self.assertIsNone(self.receipt_record(), "nothing ran, so nothing is recorded")

    def test_an_upgrade_racing_the_check_waits_and_only_the_checked_copy_runs(self):
        (self.installer / "lib/unlisted.sh").write_text("#!/bin/sh\n")  # In the checkout, not in its list.
        raced, real = [], reapply.matches

        def upgrade_during_check(staged, sources):
            # An operator's install.sh upgrade arriving now cannot take the installer lock or change the payload.
            raced.append(subprocess.run(["flock", "-n", "-E", "75", reapply.INSTALL_LOCK, "true"]).returncode)
            return real(staged, sources)

        def run_install(argv, install):
            self.assertEqual(argv[0], reapply.BASH, "nothing is executed from the staging tree itself")
            self.assertEqual(self.receipt_record(), {"started": True}, "recorded before the installer starts")
            staged = Path(argv[1]).parent
            still_held = subprocess.run(["flock", "-n", "-E", "75", reapply.INSTALL_LOCK, "true"]).returncode
            raced.append((staged.is_relative_to(self.tree), sorted(path.name for path in staged.rglob("*")),
                          argv[2:], os.path.samefile(f"/proc/self/fd/{install}", reapply.INSTALL_LOCK), still_held))
            return self.child

        for self.child, expected in ((0, 0), (2, 2), (4, 1), (75, 1), (-9, 1)):
            raced.clear()
            with self.subTest(child=self.child), patch.object(reapply, "matches", upgrade_during_check), \
                    patch.object(reapply, "run_install", run_install):
                self.assertEqual(self.main(), expected, "an installer's own status never reads as a refusal")
                self.assertEqual(raced, [75, (False, ["install.sh", "lib", "payload.list", "payload.py"],
                                              ["upgrade", "--reapply", "--no-wait", "--config", "/etc/example/fleet.json"],
                                              True, 75)])
                self.assertEqual(self.receipt_record(), {"started": True, "exit": self.child})
        self.receipt.unlink()
        for code, check, effect in ((reapply.UNPROTECTED, "stage", reapply.Untrusted("install.sh")),
                                    (reapply.MISMATCH, "matches", None)):
            with self.subTest(code=code), patch.object(reapply, check, side_effect=effect, return_value=False):
                self.assertEqual(self.main(), code)
                self.assertIsNone(self.receipt_record(), "a refusal runs nothing, so records nothing")
        self.receipt.parent.chmod(0o777)
        self.assertEqual(self.main(), reapply.UNRECORDED, "a receipts directory not root's alone is refused")

    def test_the_helper_as_a_child_hands_install_sh_its_lock_on_descriptor_9_which_the_real_lock_function_keeps(self):
        # The staged install.sh runs install.sh's own acquire_install_lock: given descriptor 9 already on the lock it
        # keeps it, so it can take it at once; had it reopened the lock, the helper's hold would refuse it (75).
        (self.installer / "install.sh").write_text(
            f'eval "$(sed -n \'/^acquire_install_lock() {{/,/^}}/p\' {INSTALLER / "install.sh"})"\n'
            f"wait_for_install_lock=false\nacquire_install_lock {reapply.INSTALL_LOCK}\n"
            'flock -n 9 && [[ $1 == upgrade && $2 == --reapply && $4 == --config ]] && echo handed > "$5"\n')  # Not executable: bash runs it.
        installer_manifest(self.installer, self.path / "app")
        marker = self.path / "child-${HOME}-%n"
        self.settings.write_text(json.dumps({**self.config, "fleetConfig": str(marker)}))
        child = (f"import sys; sys.path.insert(0, {str(INSTALLER / 'lib')!r}); from pathlib import Path; "
                 f"import engineer_reapply_unit as r; r.MANIFEST = Path({str(reapply.MANIFEST)!r}); "
                 f"r.SETUP_LOCK, r.INSTALL_LOCK = {reapply.SETUP_LOCK!r}, {reapply.INSTALL_LOCK!r}; "
                 f"r.STAGING = Path({str(reapply.STAGING)!r}); r.ROOT = {os.getuid()}; "
                 f"r.ENGINEER_CONFIG = Path({str(self.settings)!r}); sys.exit(r.main([{self.receipt.stem!r}]))")
        self.assertEqual(subprocess.run([sys.executable, "-B", "-c", child]).returncode, 0)
        self.assertEqual(marker.read_text(), "handed\n")
        self.assertEqual(stat.S_IMODE(reapply.STAGING.stat().st_mode), 0o700)
        self.assertEqual(list(reapply.STAGING.iterdir()), [], "the staging copy is removed")
        self.assertEqual(self.receipt_record(), {"started": True, "exit": 0})


class LockOwnership(unittest.TestCase):
    """The broker's locked(): the lock taken is the path's own file, under parents only root controls (here the test
    account stands in for root, in a private temporary root)."""

    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "run"
        self.root.mkdir(mode=0o755)
        self.lock = self.root / "lock" / "subspace-fleet.lock"
        self.lock.parent.mkdir(mode=0o755)
        patcher = patch.object(reapply, "ROOT", os.geteuid())
        patcher.start()
        self.addCleanup(patcher.stop)

    def contend(self):
        """Whether a real other process could take the lock now."""
        with open(self.lock, "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            return True

    def test_the_lock_is_created_held_and_keeps_its_identity_across_holders(self):
        with reapply.locked(self.lock) as first:
            identity = os.fstat(first).st_ino
            self.assertEqual(os.stat(self.lock).st_ino, identity)
            self.assertFalse(self.contend(), "a competing holder is excluded")
        with reapply.locked(self.lock) as second:
            self.assertEqual(os.fstat(second).st_ino, identity, "the same file, never replaced")
        self.lock.parent.chmod(0o1777)  # Sticky and owned by root, as /run/lock is.
        with reapply.locked(self.lock) as third:
            self.assertIsNotNone(third)

    def test_a_lock_replaced_while_being_taken_is_refused_and_released(self):
        flock = fcntl.flock

        def replacing(descriptor, operation):
            flock(descriptor, operation)
            self.lock.rename(self.lock.with_name("old.lock"))
            self.lock.touch(mode=0o644)  # The path now names a file nobody holds.
        with patch.object(reapply.fcntl, "flock", replacing), self.assertRaises(OSError):
            with reapply.locked(self.lock):
                self.fail("never yielded")
        with open(self.lock.with_name("old.lock"), "a") as old:
            fcntl.flock(old, fcntl.LOCK_EX | fcntl.LOCK_NB)  # The refused description was closed: free again.

    def test_an_unprotected_or_symlinked_parent_is_refused_before_anything_is_created(self):
        for unsafe in ("writable", "symlinked"):
            with self.subTest(unsafe=unsafe):
                if unsafe == "writable":
                    self.lock.parent.chmod(0o775)  # Group-writable and not sticky.
                    path = self.lock
                else:
                    self.lock.parent.chmod(0o755)
                    (self.root / "linked").symlink_to(self.lock.parent)
                    path = self.root / "linked" / "subspace-fleet.lock"
                with self.assertRaises(OSError), reapply.locked(path):
                    self.fail("never yielded")
                self.assertFalse(self.lock.exists(), "refused before the lock file was created")


if __name__ == "__main__":
    unittest.main()
