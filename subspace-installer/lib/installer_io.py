"""Lightweight filesystem and process helpers shared by the installer and its checks."""

from contextlib import contextmanager
import errno
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import time

from fleet_validate import Invalid

ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
STATE = Path("/var/lib/subspace-fleet")
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SYSTEMD = Path("/etc/systemd/system")
# Guided setup's saved inputs (vm/fleet_setup.py INPUTS), which an Engineer reapply reads.
SETUP_INPUTS = Path("/root/fleet")
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
ROOT_UID = 0
ROOT_GID = 0
# The root of the paths the installer trusts by owner; only tests move it, with ROOT_UID.
ROOT_DIRECTORY = Path("/")
ACCOUNT_COLLISION = "Linux user {user} is outside this fleet. Resolve the account collision."


class Deferred(Invalid):
    """An unreadable input a non-root plan leaves to the real run."""

    def __str__(self):
        return f"The real run checks: {super().__str__()}"


def unreadable(message):
    return (Deferred if os.geteuid() != 0 else Invalid)(message)


class NotRegular(ValueError):
    """read_regular opened something other than a regular file."""


class TooLarge(ValueError):
    """read_regular found more than its limit."""


def read_regular(path, limit, *, dir_fd=None):
    """(bytes, os.stat_result) of the regular file at path (relative to dir_fd, if given), read with no link followed
    and at most limit bytes. Raises OSError when it cannot open path (ELOOP for a link), NotRegular for anything but
    a regular file (opened without blocking, so a FIFO cannot hang it) and TooLarge past limit."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise NotRegular(f"{path} is not a regular file")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise TooLarge(f"{path} is larger than {limit} bytes")
    return data, info


def installed_exactly(path, content, mode, uid, gid):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_gid == gid
            and stat.S_IMODE(info.st_mode) == mode and path.read_bytes() == content.encode())


def registration_matches(uid, home, current):
    """Compare a recorded UID and expected home to a system account."""
    return uid == str(current.pw_uid) and current.pw_dir == str(home)


def read_protected_record(path, *, uid, root=None):
    """Read a regular record through pinned directories owned and writable only by the expected owner, from root
    (ROOT_DIRECTORY by default)."""
    root = ROOT_DIRECTORY if root is None else root
    parts = path.relative_to(root).parts
    if not root.is_absolute() or not parts or ".." in parts:
        raise ValueError(f"Invalid registration path: {path}.")

    def owned(fd, file_type):
        info = os.fstat(fd)
        if not file_type(info.st_mode) or info.st_uid != uid or info.st_mode & 0o022:
            raise ValueError(f"Registration is not protected: {path}.")

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptor = os.open(root, flags)
    try:
        owned(descriptor, stat.S_ISDIR)
        for component in parts[:-1]:
            child = os.open(component, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            owned(descriptor, stat.S_ISDIR)
        # A FIFO must not make an audit or an installer wait for a writer before fstat can refuse it.
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
        try:
            owned(fd, stat.S_ISREG)
            entry = os.read(fd, 65)
            if len(entry) > 64:
                raise ValueError(f"Registration is too long: {path}.")
            return entry.decode("ascii").strip()
        finally:
            os.close(fd)
    finally:
        os.close(descriptor)


def fsync_directory(path):
    """Make a change to directory path's entries durable."""
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def publish(staged, path, *, durable):
    """Rename a complete staged file to path, in the same directory."""
    os.rename(staged, path)
    if durable:
        fsync_directory(path.parent)


# A file's POSIX access ACL, which can give a reader its mode bits do not show.
ACCESS_ACL = "system.posix_acl_access"
NO_XATTRS = {errno.ENODATA, errno.ENOTSUP, errno.EOPNOTSUPP}


@contextmanager
def status_lock(path, *, wait=False):
    """Serialise status replacement with directory changes, without creating a shared lock file."""
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        deadline = time.monotonic() + 2
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if not wait or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
        yield
    finally:
        os.close(fd)


def check_status_directory(directory, owner, group):
    info = directory.lstat()
    if (type(group) is not int or group <= 0 or info.st_uid != owner or info.st_gid != group
            or not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o2750):
        raise ValueError("Invalid status directory")
    check_status_acl(directory)


def check_status_acl(directory):
    if has_access_acl(directory):
        raise ValueError("Unexpected status access permissions")
    try:
        os.getxattr(directory, "system.posix_acl_default", follow_symlinks=False)
    except OSError as error:
        if error.errno not in NO_XATTRS:
            raise
    else:
        raise ValueError("Unexpected inherited permissions")


def has_access_acl(path):
    try:
        os.getxattr(path, ACCESS_ACL, follow_symlinks=False)
    except OSError as error:
        if error.errno in NO_XATTRS:
            return False
        raise
    return True


def install_text(path, content, mode, uid, gid, *, durable, before_publish=None, no_acl=False):
    """Stage a changed file under a dotted name, optionally act on it, then publish it atomically. With no_acl, the
    published file carries no access ACL (one a default ACL gave the staged file is removed), and an installed file
    that has one is replaced, never kept."""
    if installed_exactly(path, content, mode, uid, gid) and not (no_acl and has_access_acl(path)):
        return
    temp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=f".{path.name}.", delete=False,
                                         encoding="utf-8") as stream:
            temp = Path(stream.name)
            fd = stream.fileno()
            os.fchown(fd, uid, gid)
            if no_acl:
                # The inherited ACL is masked by mkstemp's 0600. Remove it before widening the mode or writing.
                try:
                    os.removexattr(fd, ACCESS_ACL)
                except OSError as error:
                    if error.errno not in NO_XATTRS:
                        raise
            os.fchmod(fd, mode)
            stream.write(content)
            if durable:
                stream.flush()
                os.fsync(fd)
        if before_publish is not None:
            before_publish(temp)
        publish(temp, path, durable=durable)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def snapshot_input(source, destination):
    """Copy source to destination, a new file with mode 0600, through one descriptor opened without blocking: anything
    but a regular file there, such as a FIFO swapped in, is refused before a byte is read."""
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise Invalid(f"{source} is not a regular file.")
        data = stream.read()
    with os.fdopen(os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600), "wb") as copy:
        copy.write(data)


def run(*args, timeout=8, capture=False, input=None):
    """Run a command directly; launch failures and timeouts are exit status 125."""
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def main(argv):
    if len(argv) != 3 or argv[0] != "snapshot-input":
        raise SystemExit("Usage: installer_io.py snapshot-input SOURCE DESTINATION")
    try:
        snapshot_input(*argv[1:])
    except (OSError, Invalid) as error:
        raise SystemExit(f"subspace-fleet: {error}") from None


if __name__ == "__main__":
    import sys
    main(sys.argv[1:])
