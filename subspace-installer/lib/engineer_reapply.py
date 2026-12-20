#!/usr/bin/python3
"""The Chief Engineer's installer reapply, as its transient unit runs it as root: engineer_reapply.py TREE CONFIG.

It takes subspace-setup's lock and the installer's own, checks TREE against the installed payload with both held,
then runs TREE's install.sh, handing it the installer lock on descriptor 9. No other installer can change the tree or
the payload between the check and the run, and the run is the tree that was checked. The check runs nothing from the
tree: the installed payload parser reads its payload list as data. Exit BUSY means another installer held a lock and
nothing was done; ERRORS names the other refusals (engineer_model.py)."""

import fcntl
import hashlib
import os
from pathlib import Path
import stat
import sys

from engineer_model import BUSY, INSTALL_LOCK, MANIFEST, MISMATCH, SETUP_LOCK, UNPROTECTED
from payload import payload_entries  # The installed copy, beside this file: never the tree's.

LOCK_FD = 9  # install.sh keeps an installer lock it finds already open on this descriptor.
ROOT = 0


def lock(path):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_CLOEXEC, 0o644)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(BUSY)
    return descriptor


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
    setup, install = lock(SETUP_LOCK), lock(INSTALL_LOCK)
    tree = Path(tree)
    installer = tree / "subspace-installer"
    if not protected(tree):
        return UNPROTECTED
    if not matches(installer):
        return MISMATCH
    os.set_inheritable(setup, True)  # Held by install.sh, as flock(1) held it before, until it exits.
    os.dup2(install, LOCK_FD)
    os.execv(installer / "install.sh", ["install.sh", "upgrade", "--no-wait", "--config", config])


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
