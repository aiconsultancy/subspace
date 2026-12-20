#!/usr/bin/python3
"""The Chief Engineer's installer reapply, as its transient unit runs it as root: engineer_reapply.py TREE CONFIG.

It takes subspace-setup's lock, then the installer's own, giving up at the first one held. With both held, it copies
the payload TREE's list names into a private staging tree under a root-only directory, checks that copy against the
installed payload, and runs the copy's install.sh with the installed bash as a child, which gets the installer lock
on descriptor 9. What runs is
exactly what was checked, and nothing from TREE runs before: the installed payload parser reads its list as data.
It exits BUSY if another installer held a lock and nothing was done, with a refusal in ERRORS (engineer_model.py),
or with install.sh's own status, where any status that would read as one of those is 1."""

from contextlib import contextmanager
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

from engineer_model import BUSY, INSTALL_LOCK, MANIFEST, MISMATCH, SETUP_LOCK, UNPROTECTED
from payload import payload_entries  # The installed copy, beside this file: never the tree's.

LOCK_FD = 9  # install.sh keeps an installer lock it finds already open on this descriptor.
ROOT = 0
BASH = "/bin/bash"  # As lib/dispatch.py runs install.sh: nothing is executed from the staging tree itself.
STAGING = Path("/run/subspace-fleet-reapply")  # Root's alone, not a shared temporary directory.


@contextmanager
def locked(path):
    """A descriptor holding path's lock for the block, or None if another installer holds it."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_CLOEXEC, 0o644)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
        else:
            yield descriptor
    finally:
        os.close(descriptor)


def run_install(argv, install):
    """install.sh's exit status, run as argv in a child that gets the installer lock install as descriptor
    LOCK_FD, which the child alone opens: every other descriptor of this process stays close-on-exec."""
    if install == LOCK_FD:  # dup2 onto itself would leave it close-on-exec.
        os.set_inheritable(install, True)
    pid = os.posix_spawn(argv[0], argv, os.environ, file_actions=[(os.POSIX_SPAWN_DUP2, install, LOCK_FD)])
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


def safe(path, directory):
    info = os.lstat(path)
    kind = stat.S_ISDIR(info.st_mode) or not directory and stat.S_ISREG(info.st_mode)
    return info.st_uid == ROOT and kind and not info.st_mode & 0o022


def protected(tree):
    """Whether root alone can change tree: it and every directory above it are root's and writable by nobody else,
    and everything under it is root's, writable by nobody else and a directory or regular file."""
    try:
        if not all(safe(path, True) for path in (*reversed(tree.parents), tree)):
            return False
        pending = [tree]
        while pending:
            with os.scandir(pending.pop()) as entries:
                for entry in entries:
                    if not safe(entry.path, False):
                        return False
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(entry.path)
        return True
    except OSError:
        return False


def stage(installer, private):
    """Copy each file installer's payload list names into private, keeping their layout, and return the copy's
    subspace-installer directory."""
    staged = private / "subspace-installer"
    for source, _, _ in payload_entries(base=installer):
        target = Path(os.path.normpath(staged / source))
        if not target.is_relative_to(private):
            raise ValueError("A payload source leaves the checkout")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(installer / source, target)
    return staged


def matches(installer):
    """Whether the manifest install.sh would write for installer's payload, every file its list names, optional ones
    that are present included, is the installed manifest byte for byte."""
    try:
        sources = [source for source, _, _ in payload_entries(base=installer)]
        manifest = "".join(f"{hashlib.sha256((installer / source).read_bytes()).hexdigest()}  {source}\n"
                           for source in sources)
        return manifest.encode() == MANIFEST.read_bytes()
    except (OSError, ValueError):
        return False


def main(tree, config):
    with locked(SETUP_LOCK) as setup:
        if setup is None:
            return BUSY
        with locked(INSTALL_LOCK) as install:
            return BUSY if install is None else reapply(Path(tree), install, config)


def reapply(tree, install, config):
    """With both locks held: check tree, stage its payload, check the copy and run it."""
    if not protected(tree):
        return UNPROTECTED
    STAGING.mkdir(mode=0o700, exist_ok=True)
    os.chmod(STAGING, 0o700)
    with tempfile.TemporaryDirectory(prefix="reapply-", dir=STAGING) as private:
        try:
            staged = stage(tree / "subspace-installer", Path(private))
        except (OSError, ValueError):
            return MISMATCH
        if not matches(staged):
            return MISMATCH
        code = run_install([BASH, str(staged / "install.sh"), "upgrade", "--no-wait", "--config", config], install)
    return 1 if code < 0 or code in {BUSY, UNPROTECTED, MISMATCH} else code


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
