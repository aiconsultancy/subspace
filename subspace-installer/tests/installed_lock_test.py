"""The installed lock takers' ownership checks (install.sh, receive-payload.sh, setup-launcher.sh, setup_inputs.py),
run over private temporary folders: the test account stands in for root, which every installed run requires."""

import fcntl
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

INSTALLER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(INSTALLER / "vm"))
import setup_inputs  # noqa: E402

INSTALL = (INSTALLER / "install.sh").read_text()
RECEIVER = (INSTALLER / "vm/receive-payload.sh").read_text()
LAUNCHER = (INSTALLER / "vm/setup-launcher.sh").read_text()
DIE = 'die() { printf "%s\\n" "$*" >&2; exit 1; }\n'
# A cooperating writer's replacement, made at the lock's flock: the path then names another file.
REPLACING = ('flock() { if [[ -n ${REPLACE:-} ]]; then mv -- "$REPLACE" "$REPLACE.old"; : > "$REPLACE"; fi\n'
             '    command flock "$@"; }\n')


def function(script, name):
    return re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)


def inode(path):
    return os.stat(path).st_ino


class Folder(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "run"
        self.root.mkdir(mode=0o755)
        self.lock = self.root / "subspace.lock"

    def held(self):
        """The lock held by another real holder for the block."""
        handle = open(self.lock, "a")
        self.addCleanup(handle.close)
        fcntl.flock(handle, fcntl.LOCK_EX)
        return handle


class InstallLock(Folder):
    """install.sh's acquire_install_lock: normal, the reapply's inherited descriptor 9 and a prepared apply's."""

    def run_install(self, wait=True, action="install", replace=False, fds=(), env=None, before=""):
        program = (f"action={action} wait_for_install_lock={str(wait).lower()} installer_lock_busy=false\n" + DIE
                   + REPLACING + before + function(INSTALL, "safe_lock") + function(INSTALL, "acquire_install_lock")
                   + 'acquire_install_lock "$1"\n[[ /proc/self/fd/9 -ef $1 ]] && echo held\n')
        environment = {**os.environ, **(env or {}), **({"REPLACE": str(self.lock)} if replace else {})}
        return subprocess.run(["bash", "-euc", program, "install-test", str(self.lock)], capture_output=True,
                              text=True, timeout=10, pass_fds=fds, env=environment)

    def test_the_lock_is_created_or_reused_without_truncation_and_keeps_its_identity(self):
        self.assertEqual(self.run_install().stdout, "held\n")
        identity = inode(self.lock)
        self.lock.write_text("kept\n")
        self.assertEqual(self.run_install().stdout, "held\n")
        self.assertEqual((inode(self.lock), self.lock.read_text()), (identity, "kept\n"), "never replaced or truncated")

    def test_an_existing_entry_is_checked_before_it_is_opened_and_a_missing_one_never_replaces_another(self):
        os.mkfifo(self.lock, 0o600)  # A pipe: opening it for writing would wait for a reader for ever.
        fifo = self.run_install()
        self.assertEqual((fifo.returncode, fifo.stdout), (1, ""))
        self.lock.unlink()
        self.lock.touch(mode=0o644)
        self.lock.chmod(0o664)  # Writable by its group.
        self.assertEqual(self.run_install().returncode, 1)
        self.lock.unlink()
        # Another writer creates the lock between the check and the link: its file is kept, not replaced.
        other = self.root / "other"
        racing = f'ln() {{ : > {other}; command ln -T -- {other} "${{@: -1}}"; command ln "$@"; }}\n'
        made = self.run_install(before=racing)
        self.assertEqual(made.stdout, "held\n", made.stderr)
        self.assertEqual(inode(self.lock), inode(other), "the other writer's file, kept")
        self.assertEqual([path.name for path in self.root.iterdir() if path.name.startswith(".")], [],
                         "no private file left behind")
        self.lock.unlink()
        piped = self.run_install(before='ln() { mkfifo -- "${@: -1}"; command ln "$@"; }\n')
        self.assertEqual((piped.returncode, piped.stdout), (1, ""))
        self.assertTrue(stat.S_ISFIFO(os.lstat(self.lock).st_mode), "refused, and left as it was")
        self.lock.unlink()
        # A directory, or a symbolic link to one, appears at the name: never a destination to link into.
        target = self.root / "target"
        target.mkdir()
        for appearing in ('mkdir -- "${@: -1}"', f'command ln -s -- {target} "${{@: -1}}"'):
            with self.subTest(appearing=appearing):
                raced = self.run_install(before=f'ln() {{ {appearing}; command ln "$@"; }}\n')
                self.assertEqual((raced.returncode, raced.stdout), (1, ""))
                inside = self.lock if self.lock.is_dir() and not self.lock.is_symlink() else target
                self.assertEqual(list(inside.iterdir()), [], "nothing was linked inside the directory")
                self.assertEqual([path.name for path in self.root.iterdir() if path.name.startswith(".")], [],
                                 "and the private file was removed")
                if self.lock.is_symlink():
                    self.lock.unlink()
                else:
                    self.lock.rmdir()

    def test_a_held_lock_is_contention(self):
        with self.held():
            busy = self.run_install(wait=False)
        self.assertEqual(busy.returncode, 75, busy.stderr)

    def test_a_lock_replaced_at_its_flock_or_an_unsafe_path_is_refused(self):
        self.lock.touch()
        replaced = self.run_install(replace=True)
        self.assertEqual((replaced.returncode, replaced.stdout), (1, ""))
        self.assertIn("replaced", replaced.stderr)
        self.lock.unlink()
        self.root.chmod(0o775)  # Group-writable, not sticky.
        unsafe = self.run_install()
        self.assertEqual((unsafe.returncode, unsafe.stdout), (1, ""))
        self.assertFalse(self.lock.exists(), "refused before the lock was created")
        self.root.chmod(0o755)
        target = self.root / "elsewhere"
        self.lock.symlink_to(target)
        linked = self.run_install()
        self.assertEqual((linked.returncode, target.exists()), (1, False))

    def test_an_inherited_descriptor_9_or_prepared_descriptor_is_adopted_only_while_the_path_names_it(self):
        self.lock.touch()
        identity = inode(self.lock)
        handle = os.open(self.lock, os.O_WRONLY | os.O_APPEND)
        self.addCleanup(os.close, handle)
        fcntl.flock(handle, fcntl.LOCK_EX)
        nine = os.dup2(handle, 9, inheritable=True) if handle != 9 else 9
        self.addCleanup(lambda: nine != handle and os.close(nine))
        reapply = self.run_install(wait=False, fds=(9,))  # The Engineer's reapply already holds descriptor 9.
        self.assertEqual(reapply.stdout, "held\n", reapply.stderr)
        prepared = self.run_install(wait=False, action="apply-prepared", fds=(handle,),
                                    env={"SUBSPACE_INSTALL_LOCK_FD": str(handle)})
        self.assertEqual(prepared.stdout, "held\n", prepared.stderr)
        self.assertEqual(inode(self.lock), identity)
        refused = self.run_install(wait=False, action="apply-prepared", fds=(handle,), replace=True,
                                   env={"SUBSPACE_INSTALL_LOCK_FD": str(handle)})
        self.assertEqual((refused.returncode, refused.stdout), (1, ""))
        self.assertIn("not the fleet installer lock", refused.stderr)


class SetupLock(Folder):
    """The receiver's and launcher's take_setup_lock (alike), and the launcher's adoption of descriptor 8."""

    def test_the_three_scripts_share_one_lock_check(self):
        self.assertEqual(function(INSTALL, "safe_lock"), function(RECEIVER, "safe_lock"))
        self.assertEqual(function(RECEIVER, "safe_lock"), function(LAUNCHER, "safe_lock"))
        self.assertEqual(function(RECEIVER, "take_setup_lock"), function(LAUNCHER, "take_setup_lock"))

    def run_take(self, replace=False):
        body = (function(RECEIVER, "safe_lock") + function(RECEIVER, "take_setup_lock")).replace(
            "/run/subspace-setup.lock", str(self.lock))
        program = DIE + REPLACING + body + "take_setup_lock\n[[ /proc/self/fd/8 -ef $1 ]] && echo held\n"
        return subprocess.run(["bash", "-euc", program, "setup-test", str(self.lock)], capture_output=True, text=True,
                              timeout=10, env={**os.environ, **({"REPLACE": str(self.lock)} if replace else {})})

    def run_adopt(self, descriptor, replace=False):
        block = re.search(r"(?ms)^if \[\[ -v SUBSPACE_SETUP_LOCK_FD \]\]; then\n.*?^fi\n", LAUNCHER).group(0)
        program = (DIE + REPLACING + function(LAUNCHER, "safe_lock") + function(LAUNCHER, "take_setup_lock")
                   + block + "echo adopted\n").replace("/run/subspace-setup.lock", str(self.lock))
        return subprocess.run(["bash", "-euc", program, "launcher-test"], capture_output=True, text=True, timeout=10,
                              pass_fds=(8,), env={**os.environ, "SUBSPACE_SETUP_LOCK_FD": str(descriptor),
                                                  **({"REPLACE": str(self.lock)} if replace else {})})

    def test_the_setup_lock_keeps_its_identity_and_a_replacement_or_unsafe_folder_is_refused(self):
        self.assertEqual(self.run_take().stdout, "held\n")
        identity = inode(self.lock)
        self.assertEqual(self.run_take().stdout, "held\n")
        self.assertEqual(inode(self.lock), identity)
        replaced = self.run_take(replace=True)
        self.assertEqual((replaced.returncode, replaced.stdout), (1, ""))
        self.assertIn("was replaced", replaced.stderr)
        for leftover in (self.lock, self.lock.with_name("subspace.lock.old")):
            leftover.unlink()
        self.root.chmod(0o775)
        unsafe = self.run_take()
        self.assertEqual((unsafe.returncode, self.lock.exists()), (1, False), unsafe.stderr)

    def test_a_pipe_at_the_setup_lock_is_refused_before_it_is_opened(self):
        os.mkfifo(self.lock, 0o600)
        refused = self.run_take()
        self.assertEqual((refused.returncode, refused.stdout), (1, ""))
        self.assertTrue(stat.S_ISFIFO(os.lstat(self.lock).st_mode))

    def test_the_launcher_adopts_descriptor_8_only_while_the_path_names_it(self):
        self.lock.touch(mode=0o600)
        handle = os.open(self.lock, os.O_RDWR)
        self.addCleanup(os.close, handle)
        eight = os.dup2(handle, 8, inheritable=True)
        self.addCleanup(os.close, eight)
        fcntl.flock(eight, fcntl.LOCK_EX)
        self.assertEqual(self.run_adopt(8).stdout, "adopted\n")
        refused = self.run_adopt(8, replace=True)
        self.assertEqual((refused.returncode, refused.stdout), (1, ""))
        self.assertIn("Invalid inherited setup lock", refused.stderr)


class SetupInputsLock(Folder):
    """setup_inputs.lock (taken, after any wait) and adopt_inherited_lock (the launcher's descriptor 8)."""

    def setUp(self):
        super().setUp()
        setup_inputs.HELD.clear()
        patcher = patch.object(setup_inputs, "INHERITED_LOCK", None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def replacing(self):
        flock = fcntl.flock

        def replaced(descriptor, operation):
            flock(descriptor, operation)
            self.lock.rename(self.lock.with_name("old.lock"))
            self.lock.touch(mode=0o600)
        return patch.object(setup_inputs.fcntl, "flock", replaced)

    def test_the_lock_keeps_its_identity_and_a_replacement_or_unsafe_folder_is_refused(self):
        with setup_inputs.lock(self.lock, None):
            identity = inode(self.lock)
        with setup_inputs.lock(self.lock, None):
            self.assertEqual(inode(self.lock), identity)
        with self.replacing(), self.assertRaisesRegex(setup_inputs.Refused, "was replaced"):
            with setup_inputs.lock(self.lock, None):
                self.fail("never entered")
        self.assertFalse(setup_inputs.HELD)
        for leftover in (self.lock, self.lock.with_name("old.lock")):
            leftover.unlink()
        self.root.chmod(0o775)
        with self.assertRaisesRegex(setup_inputs.Refused, "not in a folder protected by root"):
            with setup_inputs.lock(self.lock, None):
                self.fail("never entered")
        self.assertFalse(self.lock.exists())

    def test_an_inherited_lock_is_adopted_only_while_the_path_names_it_with_its_private_mode(self):
        self.lock.touch(mode=0o600)
        for replace in (False, True, "mode"):
            with self.subTest(replace=replace):
                descriptor = os.open(self.lock, os.O_RDWR)
                try:
                    with patch.dict(os.environ, {"SUBSPACE_SETUP_LOCK_FD": str(descriptor)}):
                        if replace == "mode":
                            self.lock.chmod(0o644)  # Readable by others: not as the launcher leaves it.
                            with self.assertRaisesRegex(setup_inputs.Refused, "not this account's setup lock"):
                                setup_inputs.adopt_inherited_lock(self.lock)
                        elif replace:
                            with self.replacing(), self.assertRaisesRegex(setup_inputs.Refused, "replaced"):
                                setup_inputs.adopt_inherited_lock(self.lock)
                        else:
                            self.assertEqual(setup_inputs.adopt_inherited_lock(self.lock), descriptor)
                finally:
                    os.close(descriptor)


if __name__ == "__main__":
    unittest.main()
