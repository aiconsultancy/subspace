"""The local Engineer request grant: root and the engineer.requestUsers an install resolved and checked, as
{UID: account name}, in its own file. The installer narrows it before other checks, and only an operator install
can widen it after success. The Engineer reads it for every connection, so a revocation applies as soon as it is
written. Root's, mode 0644: UIDs and names are not secret."""

from contextlib import ExitStack, contextmanager
import fcntl
import grp
import json
import os
from pathlib import Path
import re
import stat
import time

from fleet_validate import LINUX_USER

FILENAME = "engineer-requests.json"
PATH = Path("/etc/subspace-fleet") / FILENAME
LIMIT = 64 * 1024  # bytes
OWNER = 0
LOCK_MODE = 0o640
SHARED_WAIT = 0.25  # Seconds; bound the time a waiting listener holds SQLite's writer slot.
EXCLUSIVE_WAIT = 15.0


class LockBusy(OSError):
    pass


class LockUnavailable(OSError):
    pass


def engineer_gid():
    return grp.getgrnam("ss-fleet-engineer").gr_gid


def guard_path(path):
    return path.with_name(path.name + ".publishing")


def lock_path(path):
    return path.with_name(path.name + ".lock")


@contextmanager
def lock_file(path, *, exclusive=False):
    """Open the stable root-owned inode; older installer locks are tightened in place, never replaced."""
    access = os.O_RDWR | os.O_CREAT if exclusive else os.O_RDONLY
    fd = os.open(lock_path(path), access | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER or info.st_mode & 0o022:
            raise LockUnavailable("The Engineer admission lock is not a protected regular file owned by root")
        gid = engineer_gid()
        if info.st_gid != gid or stat.S_IMODE(info.st_mode) != LOCK_MODE:
            if not exclusive:
                raise LockUnavailable("The Engineer admission lock is not private to root and the Engineer's group")
            os.fchmod(fd, 0o600)
            os.fchown(fd, OWNER, gid)
            os.fchmod(fd, LOCK_MODE)
            os.fsync(fd)
        yield fd
    finally:
        os.close(fd)


def lock_health(path):
    try:
        with lock_file(path):
            return "ready"
    except FileNotFoundError:
        return "missing"
    except (OSError, KeyError):
        return "unavailable"


@contextmanager
def admission_lock(path, *, exclusive=False):
    """Bound acquisition; never remove this inode when revoking the grant."""
    operation = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
    with ExitStack() as stack:
        try:
            fd = stack.enter_context(lock_file(path, exclusive=exclusive))
            deadline = time.monotonic() + (EXCLUSIVE_WAIT if exclusive else SHARED_WAIT)
            while True:
                try:
                    fcntl.flock(fd, operation | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise LockBusy("The Engineer admission lock is held") from None
                    time.sleep(min(0.01, remaining))
            if not os.path.samestat(os.fstat(fd), lock_path(path).lstat()):
                raise LockUnavailable("The Engineer admission lock was replaced")
        except (LockBusy, LockUnavailable):
            raise
        except (OSError, KeyError) as error:
            raise LockUnavailable("The Engineer admission lock is unavailable") from error
        yield


def guarded(path):
    """Any entry at the guard path, or inability to check it, restricts admission to root."""
    try:
        guard_path(path).lstat()
    except FileNotFoundError:
        return False
    except OSError:
        pass
    return True


def encode(grant):
    """The grant file's text for {UID: account name}, UIDs in order: the one encoder, which raises ValueError unless
    the text fits LIMIT and reads back as exactly that grant."""
    text = json.dumps({str(uid): grant[uid] for uid in sorted(grant)}, indent=2) + "\n"
    if len(text.encode("utf-8")) > LIMIT or decode(text) != grant:
        raise ValueError("Malformed local request grant")
    return text


def decode(text):
    """The grant file's {UID: account name}. Raises ValueError unless every key is a canonical decimal UID (at most
    10 digits, below 2**32 - 1), unique, and every name an account name."""
    def pairs(items):
        grant = {}
        for key, name in items:
            if not (isinstance(key, str) and re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 2**32 - 1
                    and int(key) not in grant and isinstance(name, str) and LINUX_USER.fullmatch(name)):
                raise ValueError("Malformed local request grant")
            grant[int(key)] = name
        return grant
    try:
        grant = json.loads(text, object_pairs_hook=pairs)
    except RecursionError:
        raise ValueError("Malformed local request grant") from None
    if not isinstance(grant, dict):
        raise ValueError("Malformed local request grant")
    return grant


def load(path):
    """The grant in effect at path, or None if there is none. An invalid or unreadable file, a directory included,
    raises ValueError. The descriptor's metadata is checked before anything is read, and it is closed on every
    path."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("Cannot open the local request grant") from error
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER or info.st_mode & 0o022:
            raise ValueError("The local request grant must be a protected regular file owned by root")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise ValueError("The local request grant is too large")
        grant = decode(raw.decode("utf-8"))
        if guarded(path):
            return {0: grant[0]} if 0 in grant else {}
        # Check after reading and checking the guard, with the original inode still open. Another install may
        # have replaced a provisional grant and lowered its guard while this reader held the earlier file.
        if not os.path.samestat(info, path.lstat()):
            return {}
        return grant
    except OSError as error:
        raise ValueError("Cannot read the local request grant") from error
    finally:
        os.close(fd)


def effective(path):
    """An absent or invalid grant admits nobody. Use load for diagnostics."""
    try:
        return load(path) or {}
    except ValueError:
        return {}
