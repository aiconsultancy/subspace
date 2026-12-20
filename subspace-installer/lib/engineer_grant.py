"""The local Engineer request grant: root and the engineer.requestUsers an install resolved and checked, as
{UID: account name}, in its own file. The installer narrows it before other checks, and only an operator install
can widen it after success. The Engineer reads it for every connection, so a revocation applies as soon as it is
written. Root's, mode 0644: UIDs and names are not secret."""

from contextlib import ExitStack, contextmanager
import errno
import fcntl
import grp
import json
import os
from pathlib import Path
import re
import stat
import time

from engineer_model import ENGINEER_USER
from fleet_validate import LINUX_USER

FILENAME = "engineer-requests.json"
PATH = Path("/etc/subspace-fleet") / FILENAME
LIMIT = 64 * 1024  # bytes
OWNER = 0
LOCK_MODE = 0o640
MODE = 0o644
LOCK_GROUP = ENGINEER_USER
SHARED_WAIT = 0.25  # Seconds; bound the time a waiting listener holds SQLite's writer slot.
EXCLUSIVE_WAIT = 15.0


class GuardSuffixInvalid(ValueError):
    """lib/engineer-admission.guard does not hold the suffix the shell would accept."""


def guard_suffix(source=Path(__file__).with_name("engineer-admission.guard")):
    """The bootstrap shell raises the same guard before Python is available; read its first line as install.sh does."""
    line, newline, _ = source.read_text(encoding="ascii").partition("\n")
    if not newline or not re.fullmatch(r"\.[a-z]+", line):
        raise GuardSuffixInvalid(f"{source} must start with a line such as .publishing")
    return line


GUARD_SUFFIX = guard_suffix()


class LockBusy(OSError):
    pass


class LockUnavailable(OSError):
    pass


class GrantUnreadable(OSError):
    """The grant could not be inspected, so its contents cannot be classified as malformed or absent."""


def engineer_gid():
    return grp.getgrnam(LOCK_GROUP).gr_gid


def guard_path(path):
    return path.with_name(path.name + GUARD_SUFFIX)


def lock_path(path):
    return path.with_name(path.name + ".lock")


def root_protected(info, mask=0o022):
    return stat.S_ISREG(info.st_mode) and info.st_uid == OWNER and not info.st_mode & mask


@contextmanager
def lock_file(path):
    """Open the stable, protected lock without creating or changing it."""
    fd = os.open(lock_path(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not root_protected(info):
            raise LockUnavailable("The Engineer admission lock is not a protected regular file owned by root")
        if info.st_gid != engineer_gid() or stat.S_IMODE(info.st_mode) != LOCK_MODE:
            raise LockUnavailable("The Engineer admission lock is not private to root and the Engineer's group")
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


def wait_for_lock(fd, path, *, exclusive):
    """Take a bounded flock on the same inode current readers and writers use."""
    operation = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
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


@contextmanager
def admission_lock(path):
    with ExitStack() as stack:
        try:
            fd = stack.enter_context(lock_file(path))
            wait_for_lock(fd, path, exclusive=False)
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


def valid_uid(uid):
    return type(uid) is int and 0 <= uid < 2**32 - 1


def decode(text):
    """The grant file's {UID: account name}. Raises ValueError unless every key is a canonical decimal UID (at most
    10 digits, below 2**32 - 1), unique, and every name an account name."""
    def pairs(items):
        grant = {}
        for key, name in items:
            if not (isinstance(key, str) and re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and valid_uid(int(key))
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


@contextmanager
def _read_file(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        yield None, None
        return
    except OSError as error:
        if error.errno == errno.ELOOP:
            try:
                is_link = stat.S_ISLNK(path.lstat().st_mode)
            except OSError:
                is_link = False
            if is_link:
                raise ValueError("The local request grant cannot be a symbolic link") from None
        raise GrantUnreadable("Cannot open the local request grant") from error
    try:
        try:
            info = os.fstat(fd)
            if not root_protected(info):
                raise ValueError("The local request grant must be a protected regular file owned by root")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                raw = stream.read(LIMIT + 1)
            if len(raw) > LIMIT:
                raise ValueError("The local request grant is too large")
        except OSError as error:
            raise GrantUnreadable("Cannot read the local request grant") from error
        yield decode(raw.decode("utf-8")), info
    finally:
        os.close(fd)


def read_file(path):
    """Raw validated grant, or None when absent. Invalid raises ValueError; I/O failures raise GrantUnreadable."""
    with _read_file(path) as (grant, _):
        return grant


def file_matches(path, expected):
    """Whether the grant needs no change, checking contents and permissions on the same descriptor."""
    with _read_file(path) as (grant, info):
        return grant == expected and (info is None or stat.S_IMODE(info.st_mode) == MODE)


def effective(path):
    """The grant in force for the listener or status, with the same errors as read_file."""
    with _read_file(path) as (grant, info):
        if grant is None:
            return None
        if guarded(path):
            return {0: grant[0]} if 0 in grant else {}
        # Pin the inode through the guard check: a replaced provisional grant must not admit anyone.
        try:
            current = path.lstat()
        except FileNotFoundError:
            return {}  # Unlinked after it was opened: the pinned inode is no longer the current grant.
        except OSError as error:
            raise GrantUnreadable("Cannot verify the current local request grant") from error
        if not os.path.samestat(info, current):
            return {}
        return grant
