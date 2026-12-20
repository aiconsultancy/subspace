"""The local Engineer request grant: root and the engineer.requestUsers an install resolved and checked, as
{UID: account name}, in its own file. Only an install writes it, narrowing it by name before anything else changes
and publishing the full grant once the install succeeds; the Engineer reads it for every connection, so a revocation
applies as soon as it is written. Root's, mode 0644: UIDs and names are not secret. Standard library and
fleet_validate only."""

import json
import os
from pathlib import Path
import re
import stat

from fleet_validate import LINUX_USER

PATH = Path("/etc/subspace-fleet/engineer-requests.json")
LIMIT = 64 * 1024  # bytes
OWNER = 0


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


def load(path=None):
    """The checked grant at path (PATH by default), or None if there is none. An invalid or unreadable file raises
    ValueError."""
    path = PATH if path is None else path
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("Cannot open the local request grant") from error
    with os.fdopen(fd, "rb") as stream:
        try:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER or info.st_mode & 0o022:
                raise ValueError("The local request grant must be a protected regular file owned by root")
            raw = stream.read(LIMIT + 1)
        except OSError as error:
            raise ValueError("Cannot read the local request grant") from error
    if len(raw) > LIMIT:
        raise ValueError("The local request grant is too large")
    return decode(raw.decode("utf-8"))


def publish(grant, write, remove):
    """Write grant, {UID: name}, as the grant file with write (runtime.write's signature), or remove it with remove
    when it grants nobody."""
    if grant:
        write(PATH, encode(grant), 0o644, pending=False, durable=True)
    else:
        remove(PATH)


def narrow(users, write, remove):
    """Revoke by name alone, so a deleted account cannot stop it: keep only root and the names still in users, or
    nobody with the Engineer off (users None). A grant that cannot be read is narrowed to nobody."""
    try:
        old = load()
    except ValueError:
        old = {}
    if old is not None:
        publish({uid: name for uid, name in old.items() if users is not None and (uid == 0 or name in users)},
                write, remove)
