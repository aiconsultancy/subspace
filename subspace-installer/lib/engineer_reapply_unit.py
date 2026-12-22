#!/usr/bin/python3
"""The Chief Engineer's root helper, always run as root:

    engineer_reapply_unit.py UNIT           the installer reapply, as its transient unit UNIT runs it
    engineer_reapply_unit.py --lease        the lease broker: both installer locks, sent on the socket at stdin
    engineer_reapply_unit.py --sweep [UNIT] unload finished orphan units and sweep their staging; SWEEP_INCOMPLETE
                                            if discovery, unloading or staging cleanup is not confirmed

Any other arguments exit UNCONFIGURED.

The reapply:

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

from array import array
from contextlib import contextmanager, suppress
import errno
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import subprocess
import sys
import time

from engineer_model import (BOOTSTRAP_CHECKOUT, BUSY, ENGINEER_CONFIG, ENGINEER_PATH, ERRORS, INSTALL_LOCK,
                            LEASE_GRANTED, LEASE_REFUSED, MANIFEST, MISMATCH, OVERSIZED, PROPERTIES, REAPPLY,
                            REAPPLY_UNIT, SETUP_LOCK, SWEEP_INCOMPLETE, SYSTEMCTL, UNCONFIGURED, UNPROTECTED,
                            UNRECORDED, UNSTAGED, reapply_paths, receipt_path)
from fleet_validate import mapping
from payload import manifest_text, parse, read_payload  # The installed copy, beside this file: never the tree's.
from systemd_show import absent, main_exit, queued_job, show_blocks

LOCK_FD = 9  # install.sh keeps an installer lock it finds already open on this descriptor.
ROOT = 0
BASH = "/bin/bash"  # As lib/dispatch.py runs install.sh: nothing is executed from the staging tree itself.
# Root's alone, not a shared temporary directory: each run stages in STAGING/UNIT, named for its transient unit, so
# one left by a killed run is found and removed (--sweep) once its unit is absent.
STAGING = Path("/run/subspace-fleet-reapply")
SWEEP_TIMEOUT = 5  # One systemd budget for the sweep, below the Engineer's eight-second command deadline.
RECEIPT = re.compile(REAPPLY_UNIT.pattern + r"\.json")
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC
LIST = "lib/payload.list"
MAX_LIST_BYTES = 256 * 1024
MAX_CONFIG_BYTES = 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_FILE_BYTES = 32 * 1024 * 1024
MAX_PAYLOAD_BYTES = 256 * 1024 * 1024
COPY_CHUNK_BYTES = 64 * 1024


def protected_parents(path):
    """Whether every directory above path is a real directory (no symlink) owned by root, and writable by nobody else
    or sticky, like /run/lock, where a root-owned entry cannot be renamed or removed by another account."""
    parent = os.path.dirname(os.path.abspath(path))
    while True:
        info = os.lstat(parent)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, ROOT)
                or info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            return False
        if parent == os.path.dirname(parent):
            return True
        parent = os.path.dirname(parent)


@contextmanager
def locked(path):
    """A descriptor holding path's lock for the block, or None if another installer holds it.

    Cooperating writers (install.sh, subspace-setup, runtime.py's maintenance and this broker) lock the same root-owned
    file at the same path, never replacing or removing it: so the lock taken is the path's file only if, once held, the
    path still names that file, under parents only root controls. That is checked here before the descriptor is used
    or sent. It cannot stop root itself replacing the file out of band, or a reboot clearing /run: the lock's lifetime
    is the boot's, among cooperating writers."""
    if not protected_parents(path):
        raise OSError("The installer lock's directory is not protected by root.")
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o644)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != ROOT or info.st_mode & 0o022:
            raise OSError("The installer lock is not a protected regular file owned by root.")
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
        else:
            named = os.stat(path, follow_symlinks=False)
            if (named.st_dev, named.st_ino) != (info.st_dev, info.st_ino):
                raise OSError("The installer lock was replaced while it was being taken.")
            yield descriptor
    finally:
        os.close(descriptor)


@contextmanager
def installer_locks():
    """Take both installer locks in order, or yield None if either is busy."""
    with locked(SETUP_LOCK) as setup:
        if setup is None:
            yield None
            return
        with locked(INSTALL_LOCK) as install:
            yield None if install is None else (setup, install)


def send_lease(channel):
    """Transfer the same locked file descriptions; closing our copies does not release the receiver's locks."""
    if os.geteuid() != ROOT:
        raise PermissionError("Run the Engineer lease broker as root.")
    with installer_locks() as locks:
        if locks is not None:
            channel.sendmsg([LEASE_GRANTED], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array("i", locks))])
            return
    channel.sendall(LEASE_REFUSED)


# The only inherited variables install.sh gets: an egress proxy (systemd's DefaultEnvironment, say), as an interactive
# root install sees it. The locale is not passed: Python coerces the C locale to UTF-8 (PEP 538), and Bash, Git and
# sort then give the plain, untranslated output install.sh and its helpers parse.
PROXY_VARIABLES = tuple(name for base in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")
                        for name in (base, base.lower()))


def run_install(argv, install):
    """install.sh's exit status, or None when no child was started. Run as argv in a child with the installer lock on
    LOCK_FD and the unit's journal streams. Use root's Git configuration, not the helper's inherited environment,
    which passes on only its proxy settings (PROXY_VARIABLES)."""
    try:
        environment = {"HOME": pwd.getpwuid(0).pw_dir, "PATH": ENGINEER_PATH,
                       **{name: os.environ[name] for name in PROXY_VARIABLES if name in os.environ}}
        if install == LOCK_FD:  # dup2 onto itself would leave it close-on-exec.
            os.set_inheritable(install, True)
        pid = os.posix_spawn(argv[0], argv, environment, file_actions=[(os.POSIX_SPAWN_DUP2, install, LOCK_FD)])
    except (OSError, KeyError):
        return None
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


class Untrusted(ValueError):
    """A file the payload list names is not a root-owned regular file."""


class Oversized(ValueError):
    """A staging byte limit was exceeded."""


@contextmanager
def open_checked(path, *, protected=False):
    """Open without following a final link or blocking, then admit only a root-owned regular descriptor."""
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
        yield stream


def read_checked(path, limit, *, protected=False):
    with open_checked(path, protected=protected) as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise Oversized
    return data


def copy_checked(source, target, limit):
    """Stream a checked descriptor, enforcing the limit even if the source grows after fstat."""
    with open_checked(source) as stream:
        if os.fstat(stream.fileno()).st_size > limit:
            raise Oversized
        copied = 0
        with target.open("xb") as output:
            while chunk := stream.read(min(COPY_CHUNK_BYTES, limit - copied + 1)):
                copied += len(chunk)
                if copied > limit:
                    raise Oversized
                output.write(chunk)
        return copied


def copy_plan(installer, staged, listed):
    """Validate the entire plan before opening payload sources or making any staged files."""
    sources, destinations, plan = set(), set(), []
    for source, destination, _, optional in parse(listed.decode()):
        path = Path(source)
        target = Path(os.path.normpath(staged / path))
        if ("\0" in source or path.is_absolute() or path.as_posix() != source or ".." in path.parts[1:]
                or not target.is_relative_to(staged.parent) or target in {staged, staged.parent} or target in sources):
            raise ValueError("Invalid or repeated payload source")
        sources.add(target)
        if destination != "-":
            dest = Path(destination)
            if ("\0" in destination or dest.is_absolute() or ".." in dest.parts or not dest.parts
                    or dest.as_posix() != destination or dest in destinations):
                raise ValueError("Invalid or repeated payload destination")
            destinations.add(dest)
        if not optional or os.path.lexists(installer / source):
            plan.append((source, target))
    if not {staged / LIST, staged / "install.sh"} <= {p for _, p in plan} or any(
            parent in targets for targets in (sources, destinations) for path in targets for parent in path.parents):
        raise ValueError("Incomplete or conflicting payload plan")
    return plan


def stage(installer, private):
    """Copy a bounded, checked payload to private and return (staged installer, manifest source names)."""
    staged = private / "subspace-installer"
    listed = read_checked(installer / LIST, MAX_LIST_BYTES)
    plan = copy_plan(installer, staged, listed)
    remaining = MAX_PAYLOAD_BYTES - len(listed)
    for source, target in plan:
        target.parent.mkdir(parents=True, exist_ok=True)
        if source == LIST:
            target.write_bytes(listed)
        else:
            remaining -= copy_checked(installer / source, target, min(MAX_FILE_BYTES, remaining))
    return staged, [source for source, _ in plan]


def matches(installer, sources):
    """Compare the private copy, never the original checkout, with the installed manifest."""
    try:
        staged = read_payload(installer, optional=True)
        return ([name for name, data in staged.items() if data is not None] == sources
                and manifest_text(staged).encode() == read_checked(MANIFEST, MAX_MANIFEST_BYTES, protected=True))
    except (OSError, ValueError):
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


def main(argv):
    """The exit status of the helper run with argv (the module docstring's usage)."""
    if argv == ["--lease"]:
        with socket.socket(fileno=0) as channel:
            send_lease(channel)
        return 0
    if argv[:1] == ["--sweep"]:
        if len(argv) == 1:
            return sweep()
        return sweep(argv[1]) if len(argv) == 2 and REAPPLY_UNIT.fullmatch(argv[1]) else UNCONFIGURED
    if len(argv) != 1 or not REAPPLY_UNIT.fullmatch(argv[0]):
        return UNCONFIGURED
    name = argv[0]
    with installer_locks() as locks:
        if locks is None:
            return BUSY
        _, install = locks
        try:
            data = mapping(json.loads(read_checked(ENGINEER_CONFIG, MAX_CONFIG_BYTES, protected=True)),
                           "Engineer configuration")
            paths = reapply_paths(data)
        except (OSError, ValueError, RecursionError):
            return UNCONFIGURED
        return reapply(paths.checkout or BOOTSTRAP_CHECKOUT, install, paths.config, receipt_path(paths.state, name), name)


@contextmanager
def staging_root(*, create):
    """The one opener of STAGING, for the reapply (create, which makes it if missing) and the sweep: a descriptor on
    it, opened without following a link, admitted only if root owns it and no one else can write to it, and only if
    every entry is a root-owned run directory named for a reapply unit, all checked before anything changes; then
    root's alone (0700). None if it is missing and not to be made. Children are made and removed relative to the
    descriptor (remove_staging). Raises Untrusted or OSError."""
    if create:
        with suppress(FileExistsError):
            os.mkdir(STAGING, 0o700)
    try:
        descriptor = os.open(STAGING, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    except FileNotFoundError:
        if create:
            raise
        yield None
        return
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):  # a link, or not a directory
            raise Untrusted(STAGING) from None
        raise
    try:
        info = os.fstat(descriptor)
        if info.st_uid != ROOT or info.st_mode & 0o022:
            raise Untrusted(STAGING)
        for name in os.listdir(descriptor):
            entry = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
            if not REAPPLY_UNIT.fullmatch(name) or not stat.S_ISDIR(entry.st_mode) or entry.st_uid != ROOT:
                raise Untrusted(STAGING / name)
        if stat.S_IMODE(info.st_mode) != 0o700:
            os.fchmod(descriptor, 0o700)
        yield descriptor
    finally:
        os.close(descriptor)


def remove_staging(root, name):
    """Remove root's entry name (root a staging_root descriptor) and everything in it, if it is there, never
    following a link. Raises OSError, or Untrusted for anything at that name but a root-owned directory."""
    try:
        info = os.stat(name, dir_fd=root, follow_symlinks=False)
    except FileNotFoundError:
        return
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != ROOT:
        raise Untrusted(STAGING / name)
    remove_tree(root, name)


def remove_tree(parent, name):
    """Remove parent's entry name (parent a directory descriptor), a directory's contents first, never following a
    link: each directory is opened relative to its parent's descriptor."""
    if not stat.S_ISDIR(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
        os.unlink(name, dir_fd=parent)
        return
    directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=parent)
    try:
        for entry in os.listdir(directory):
            remove_tree(directory, entry)
    finally:
        os.close(directory)
    os.rmdir(name, dir_fd=parent)


def unit_properties(run, names):
    """Properties for every requested unit, or None. Even a not-found exit proves nothing about an omitted unit."""
    if not names:
        return {}
    shown = run("show", "--all", "--property=Id," + PROPERTIES, "--", *sorted(names))
    if shown is None or shown.returncode not in {0, 1, 4}:
        return None
    blocks = show_blocks(shown.stdout)
    return {name: blocks[name] for name in names} if names <= blocks.keys() else None


def finished(props):
    if (props.get("LoadState"), props.get("Transient")) != ("loaded", "yes") or "Job" not in props or queued_job(props):
        return False
    return (props.get("ActiveState") in {"failed", "inactive"}
            or (props.get("ActiveState"), props.get("SubState"), props.get("Result"), main_exit(props))
            == ("active", "exited", "success", 0))


def sweep_units(run, keep):
    """Discover and unload finished orphan units, then verify absence even after a command fails.

    None means discovery failed. False means some discovered transient units are still loaded or unconfirmed.
    """
    listed = run("list-units", "--all", "--plain", "--no-legend", "--full", REAPPLY + "-*.service")
    if listed is None or listed.returncode != 0:
        return None
    names = {line.split()[0] for line in listed.stdout.splitlines() if line.strip()}
    names = {name for name in names if name != keep and REAPPLY_UNIT.fullmatch(name)}
    before = unit_properties(run, names)
    if before is None:
        return None
    unloading = {name for name, props in before.items() if finished(props)}
    if unloading:
        run("stop", "--", *sorted(unloading))
        run("reset-failed", "--", *sorted(unloading))  # Whatever stop said: absence is checked next.
        after = unit_properties(run, unloading)
        if after is None or not all(absent(props) for props in after.values()):
            return False
    # A persistent unit with a generated-looking name is not ours. A still-running orphan may finish before the
    # next pass, so leave the sweep due until it too can be unloaded.
    return all(name in unloading or absent(props) or props.get("Transient") == "no" for name, props in before.items())


def sweep_staging(run, keep):
    """With both locks held, remove staging only for proven-absent units. Complete when no orphan staging remains."""
    with staging_root(create=False) as root:
        if root is None:
            return True
        names = {name for name in os.listdir(root) if name != keep}
        blocks = unit_properties(run, names)
        if blocks is None:
            return False
        removable = {name for name, props in blocks.items() if absent(props)}
        for name in sorted(removable):
            remove_staging(root, name)
        return removable == names


def sweep(keep=None):
    """Unload finished orphan units, then clean their staging under both installer locks."""
    deadline = time.monotonic() + SWEEP_TIMEOUT

    def run(*args):
        left = deadline - time.monotonic()
        if left <= 0:
            return None
        try:
            return subprocess.run([SYSTEMCTL, *args], capture_output=True, text=True, timeout=left, check=False)
        except (OSError, UnicodeError, subprocess.TimeoutExpired):
            return None

    unloaded = sweep_units(run, keep)
    if unloaded is None:
        return SWEEP_INCOMPLETE
    with installer_locks() as locks:
        if locks is None:
            return BUSY
        try:
            cleaned = sweep_staging(run, keep)
        except Untrusted:
            return UNPROTECTED
        except OSError:
            return UNSTAGED
    return 0 if unloaded and cleaned else SWEEP_INCOMPLETE


def reapply(tree, install, config, receipt, name):
    """With both locks held: stage tree's payload in STAGING/name, check the copy, record the run and run it. The
    directory is removed last, after the exit is recorded; a failure to remove it is logged, not the run's, and the
    Engineer sweeps it once the unit is absent."""
    try:
        with staging_root(create=True) as root:
            try:
                remove_staging(root, name)
                os.mkdir(name, 0o700, dir_fd=root)
            except (OSError, Untrusted):
                return UNSTAGED
            try:
                return run_staged(tree, STAGING / name, install, config, receipt)
            finally:
                try:
                    remove_staging(root, name)
                except (OSError, Untrusted) as error:
                    print(f"engineer_reapply_unit: could not remove the staging copy: {error!r}", file=sys.stderr)
    except (OSError, Untrusted):
        return UNSTAGED


def run_staged(tree, private, install, config, receipt):
    try:
        staged, sources = stage(tree / "subspace-installer", private)
    except Untrusted:
        return UNPROTECTED
    except Oversized:
        return OVERSIZED
    except ValueError:
        return MISMATCH
    except OSError:  # a missing file, or no space to copy it
        return UNSTAGED
    if not matches(staged, sources):
        return MISMATCH
    try:
        write_receipt(receipt, {"started": True}, prune=True)
    except (OSError, ValueError):
        return UNRECORDED
    code = run_install([BASH, str(staged / "install.sh"), "upgrade", "--reapply", "--no-wait", "--config", config], install)
    try:
        write_receipt(receipt, {"started": False} if code is None else {"started": True, "exit": code})
    except (OSError, ValueError):
        pass  # The start receipt and the unit's normal zero exit can still prove success.
    return 1 if code is None or code < 0 or code == BUSY or code in ERRORS else code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
