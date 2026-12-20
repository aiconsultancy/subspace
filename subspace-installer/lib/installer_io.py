"""Lightweight filesystem and process helpers shared by the installer and its checks."""

import json
import os
from pathlib import Path
import stat
import subprocess

from fleet_validate import Invalid

ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
STATE = Path("/var/lib/subspace-fleet")
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
ROOT_UID = 0
ACCOUNT_COLLISION = "Linux user {user} is outside this fleet. Resolve the account collision."


class Deferred(Invalid):
    """An unreadable input a non-root plan leaves to the real run."""

    def __str__(self):
        return f"The real run checks: {super().__str__()}"


def unreadable(message):
    return (Deferred if os.geteuid() != 0 else Invalid)(message)


def read_protected_cache(path, *, missing_ok=True):
    """An absent cache is empty; check visible and opened metadata before reading a protected cache."""
    def protected(info):
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != ROOT_UID
                or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)):
            raise Invalid(f"Expected a root-owned regular credential cache at {path}, with mode 0600 or 0400.")

    try:
        try:
            protected(path.lstat())
        except FileNotFoundError:
            if missing_ok:
                return {}
            raise
        flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC
        fd = os.open(path, flags)
        try:
            protected(os.fstat(fd))
            with os.fdopen(fd, encoding="utf-8", closefd=False) as stream:
                return json.load(stream)
        finally:
            os.close(fd)
    except PermissionError:
        raise unreadable(f"Cannot read the protected credential cache at {path}.") from None
    except Invalid:
        raise
    except (OSError, ValueError):
        raise Invalid(f"Cannot read the protected credential cache at {path}.") from None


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


def read_protected_record(path, *, uid, root=Path("/")):
    """Read a regular record through pinned directories owned and writable only by the expected owner."""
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


def run(*args, timeout=8, capture=False, input=None):
    """Run a command directly; launch failures and timeouts are exit status 125."""
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")
