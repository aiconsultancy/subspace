#!/usr/bin/python3
"""The Chief Engineer's installer reapply, as its transient unit runs it as root: engineer_reapply.py TREE CONFIG.

It takes subspace-setup's lock and the installer's own, checks TREE against the installed payload with both held,
then runs TREE's install.sh, handing it the installer lock on descriptor 9. No other installer can change the tree or
the payload between the check and the run, and the run is the tree that was checked. Exit 75 means another installer
held a lock and nothing was done; ERRORS names the other refusals."""

import fcntl
import hashlib
import importlib.util
import os
from pathlib import Path
import stat
import sys

BUSY, UNPROTECTED, MISMATCH = 75, 3, 4
ERRORS = {UNPROTECTED: "installer checkout is not a protected root-owned tree",
          MISMATCH: "installer checkout does not match the installed payload"}
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (acquire_install_lock), which runtime.py maintain() also holds for the maintenance timers' work.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
MANIFEST = Path("/opt/subspace-fleet/lib/installer-payload.sha256")
LOCK_FD = 9  # install.sh keeps an installer lock it is handed on this descriptor (SUBSPACE_INSTALL_LOCK_FD).
ROOT = 0


def lock(path):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_CLOEXEC, 0o644)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(BUSY)
    return descriptor


def fail(error):
    raise error


def protected(tree):
    """Whether root alone can change tree: it and every directory above it are root's and writable by nobody else,
    and everything under it is root's, writable by nobody else and a directory or regular file."""
    for path in (*reversed(tree.parents), tree):
        info = os.lstat(path)
        if info.st_uid != ROOT or not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022:
            return False
    for top, directories, files in os.walk(tree, onerror=fail):
        for name in directories + files:
            info = os.lstat(os.path.join(top, name))
            if (info.st_uid != ROOT or info.st_mode & 0o022
                    or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))):
                return False
    return True


def matches(installer):
    """Whether installer's payload is the installed one: every file the manifest lists, with its contents, and no
    other, so an optional file present here but not installed (or the reverse) is a mismatch too."""
    listed = dict(reversed(line.split("  ", 1)) for line in MANIFEST.read_text().splitlines())
    if any(hashlib.sha256((installer / name).read_bytes()).hexdigest() != digest for name, digest in listed.items()):
        return False
    # lib/payload.py and lib/payload.list are in the manifest, so they were checked above.
    spec = importlib.util.spec_from_file_location("checked_payload", installer / "lib/payload.py")
    payload = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(payload)
    return {source for source, _, _ in payload.payload_entries(base=installer)} == set(listed)


def main(tree, config):
    setup, install = lock(SETUP_LOCK), lock(INSTALL_LOCK)
    tree = Path(tree)
    try:
        if not protected(tree):
            return UNPROTECTED
    except OSError:
        return UNPROTECTED
    installer = tree / "subspace-installer"
    try:
        if not matches(installer):
            return MISMATCH
    except (OSError, ValueError):
        return MISMATCH
    os.set_inheritable(setup, True)  # Held by install.sh, as flock(1) held it before, until it exits.
    os.dup2(install, LOCK_FD)
    os.execve(installer / "install.sh", ["install.sh", "upgrade", "--no-wait", "--config", config],
              {**os.environ, "SUBSPACE_INSTALL_LOCK_FD": str(LOCK_FD)})


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
