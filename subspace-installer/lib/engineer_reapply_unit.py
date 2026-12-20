#!/usr/bin/python3
"""The Chief Engineer's installer reapply, as its transient unit runs it as root: engineer_reapply_unit.py UNIT.

It takes subspace-setup's lock, then the installer's own, giving up at the first one held. With both held, it reads
the paths from the installed engineer.json for the source, fleet config and receipt. It copies each file the
source's payload list names into a private staging tree under a root-only directory, opening each without
following a link and only if it is a root-owned regular file, checks the copy against the installed payload byte for
byte, and runs the copy's install.sh with the installed bash as a child, which gets the installer lock on descriptor
9. What runs is exactly what was checked, and nothing from TREE runs before: the installed payload parser reads its
list as data. Before install.sh starts it writes RECEIPT, a record of the run that survives a reboot, and adds the
exit status once install.sh has one, or records that no installer could be spawned (engineer_reapplier.py reads it).
It exits BUSY if another installer held a lock
and nothing was done, with a refusal in ERRORS (engineer_model.py), or with install.sh's own status, where any status
that would read as one of those is 1."""

from contextlib import contextmanager
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

from engineer_model import (BOOTSTRAP_CHECKOUT, BUSY, ENGINEER_CONFIG, ERRORS, INSTALL_LOCK, MANIFEST, MISMATCH,
                            REAPPLY_UNIT, SETUP_LOCK, UNPROTECTED, UNRECORDED, UNSTAGED, reapply_paths, receipt_path)
from fleet_validate import mapping
from payload import parse, payload_entries, selected  # The installed copy, beside this file: never the tree's.

LOCK_FD = 9  # install.sh keeps an installer lock it finds already open on this descriptor.
ROOT = 0
BASH = "/bin/bash"  # As lib/dispatch.py runs install.sh: nothing is executed from the staging tree itself.
SHA256SUM = "/usr/bin/sha256sum"  # As install_payload_manifest runs it.
STAGING = Path("/run/subspace-fleet-reapply")  # Root's alone, not a shared temporary directory.
RECEIPT = re.compile(REAPPLY_UNIT.pattern + r"\.json")
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC
LIST = "lib/payload.list"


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
    """install.sh's exit status, or None when no child was started. Run as argv in a child with the installer lock on
    LOCK_FD, which the child alone opens: every other descriptor of this process stays close-on-exec."""
    try:
        if install == LOCK_FD:  # dup2 onto itself would leave it close-on-exec.
            os.set_inheritable(install, True)
        pid = os.posix_spawn(argv[0], argv, os.environ, file_actions=[(os.POSIX_SPAWN_DUP2, install, LOCK_FD)])
    except OSError:
        return None
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


class Untrusted(ValueError):
    """A file the payload list names is not a root-owned regular file."""


def read_checked(path, *, protected=False):
    """The bytes of path, opened without following a link or blocking (a FIFO is never waited on), and read only if
    the open descriptor is a root-owned regular file. Raises Untrusted or OSError."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW)
    except OSError as error:
        if error.errno == errno.ELOOP:  # a link
            raise Untrusted(path) from None
        raise
    with open(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_uid != ROOT or not stat.S_ISREG(info.st_mode) or protected and info.st_mode & 0o022:
            raise Untrusted(path)
        return stream.read()


def stage(installer, private):
    """Copy the payload list of installer, and each file it names, into private, keeping their layout, each read
    with read_checked, and return the copy's subspace-installer directory. Raises Untrusted, ValueError for a list
    that does not parse or a source that leaves the checkout, or OSError."""
    staged = private / "subspace-installer"
    listed = read_checked(installer / LIST)
    for source, _, _, optional in parse(listed.decode()):
        if not selected(installer, source, optional):
            continue  # As the installer chooses; a required file that is missing fails to copy (OSError).
        target = Path(os.path.normpath(staged / source))
        if not target.is_relative_to(private):
            raise ValueError("A payload source leaves the checkout")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(listed if source == LIST else read_checked(installer / source))
    return staged


def matches(installer):
    """Whether the manifest install.sh would write for installer's payload, every file its list names, optional ones
    that are present included, is the installed manifest byte for byte: made as install_payload_manifest makes it,
    by sha256sum in installer on the same sources in the same order, so its escaping of unusual names is the same."""
    try:
        sources = [source for source, _, _ in payload_entries(base=installer)]
        made = subprocess.run([SHA256SUM, "--", *sources], cwd=installer, capture_output=True, timeout=120,
                              env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, check=False)
        return made.returncode == 0 and made.stdout == MANIFEST.read_bytes()
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False


def write_receipt(path, record, *, prune=False):
    """Write record as the receipt at path, in the receipts directory beside the Engineer's state, made here if
    missing. Refuse linked directories and require the opened receipts directory to be root-owned and not writable
    by group or others. These checks protect the helper's writes, not the authenticity of receipts subsequently
    read from the Engineer's state directory. With prune, remove only old receipts and receipt temporary files.
    Raises OSError or ValueError."""
    if not RECEIPT.fullmatch(path.name):
        raise ValueError("not a reapply receipt")
    state = os.open(path.parent.parent, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        try:
            os.mkdir(path.parent.name, 0o755, dir_fd=state)
        except FileExistsError:
            pass
        # A previous invocation may have been interrupted between mkdir and fsync.
        os.fsync(state)
        receipts = os.open(path.parent.name, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=state)
    finally:
        os.close(state)
    try:
        info = os.fstat(receipts)
        if info.st_uid != ROOT or info.st_mode & 0o022:
            raise ValueError("the receipts directory is not root's alone")
        if prune:
            for other in os.listdir(receipts):
                if other != path.name and RECEIPT.fullmatch(other.removesuffix(".new")):
                    os.unlink(other, dir_fd=receipts)
        with open(os.open(path.name + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC | NOFOLLOW, 0o644,
                          dir_fd=receipts), "w", encoding="utf-8") as stream:
            json.dump(record, stream)
            stream.flush()
            os.fsync(stream.fileno())  # Its contents, then the rename, are on disk before install.sh starts.
        os.replace(path.name + ".new", path.name, src_dir_fd=receipts, dst_dir_fd=receipts)
        os.fsync(receipts)
    finally:
        os.close(receipts)


def main(name):
    if not REAPPLY_UNIT.fullmatch(name):
        return UNRECORDED
    with locked(SETUP_LOCK) as setup:
        if setup is None:
            return BUSY
        with locked(INSTALL_LOCK) as install:
            if install is None:
                return BUSY
            try:
                data = mapping(json.loads(read_checked(ENGINEER_CONFIG, protected=True)), "Engineer configuration")
                state, config, tree = reapply_paths(data)
            except (OSError, ValueError, RecursionError):
                return UNRECORDED
            return reapply(tree or BOOTSTRAP_CHECKOUT, install, config, receipt_path(state, name))


def reapply(tree, install, config, receipt):
    """With both locks held: stage tree's payload in a private directory, check the copy, record the run and run it.
    The directory is removed last, after the exit is recorded; a failure to remove it is logged, not the run's."""
    try:
        STAGING.mkdir(mode=0o700, exist_ok=True)
        os.chmod(STAGING, 0o700)
        private = Path(tempfile.mkdtemp(prefix="reapply-", dir=STAGING))
    except OSError:
        return UNSTAGED
    try:
        return run_staged(tree, private, install, config, receipt)
    finally:
        try:
            shutil.rmtree(private)
        except OSError as error:
            print(f"engineer_reapply_unit: could not remove the staging copy: {error}", file=sys.stderr)


def run_staged(tree, private, install, config, receipt):
    try:
        staged = stage(tree / "subspace-installer", private)
    except Untrusted:
        return UNPROTECTED
    except ValueError:
        return MISMATCH
    except OSError:  # a missing file, or no space to copy it
        return UNSTAGED
    if not matches(staged):
        return MISMATCH
    try:
        write_receipt(receipt, {"started": True}, prune=True)
    except (OSError, ValueError):
        return UNRECORDED
    code = run_install([BASH, str(staged / "install.sh"), "upgrade", "--no-wait", "--config", config], install)
    try:
        write_receipt(receipt, {"started": False} if code is None else {"started": True, "exit": code})
    except (OSError, ValueError):
        pass  # The start receipt and the unit's normal zero exit can still prove success.
    return 1 if code is None or code < 0 or code == BUSY or code in ERRORS else code


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
