"""Read paths that other accounts own without trusting anything those accounts could change.

The Chief Engineer is root-equivalent. A file or directory it reads, and every directory above it, must belong
to root or a trusted account. It may be writable by its owner only; a directory above it may be writable by its
owner only, or be sticky (/tmp). No component may be a symbolic link; paths are checked as given, never resolved.
walk() opens a path from / one component at a time with O_NOFOLLOW, checking each directory and the last component
on its open descriptor, so no component can be swapped between the check and the read. A file is read only up to a
size limit. Standard library and fleet_validate only; engineer_git.py reads repositories on top of it.
"""

import errno
import os
from pathlib import Path
import pwd
import stat

from fleet_validate import plain_absolute

# Size limits on what other accounts' files may make the Engineer read: HEAD, refs and other one-line files, and
# JSON inputs.
MAX_LINE_FILE = 4096
MAX_JSON = 1024 * 1024
FILE, DIRECTORY = "file", "directory"
# Who alone may be able to change what a running gateway is attributed to, its checkout, entrypoint and Bun: the
# installer. Only tests add their own account.
INSTALLER_OWNERS = frozenset({0})


def trusted_uids():
    """The accounts trusted even before any configuration is read."""
    return {0, os.geteuid()}


def named_uids(names):
    """Resolve configured account names, retaining None for any missing account."""
    uids = {}
    for name in names:
        try:
            uids[name] = pwd.getpwnam(name).pw_uid
        except KeyError:
            uids[name] = None
    return uids


def account(uid):
    try:
        return pwd.getpwuid(uid).pw_name
    except KeyError:
        return f"uid {uid}"


def refusal(path, info, trusted, ancestor, link=False):
    """Why path, as info (from its open descriptor, or lstat) shows it, could be changed by an untrusted account:
    a symbolic link unless link allows one (a checkout's tracked link, whose own mode means nothing), another owner,
    or write access for its group or others (a sticky ancestor directory excepted)."""
    if stat.S_ISLNK(info.st_mode) and not link:
        return f"{path} is a symbolic link"
    if info.st_uid not in trusted:
        return f"{path} belongs to {account(info.st_uid)}, which is not a trusted account"
    if info.st_mode & 0o022 and not stat.S_ISLNK(info.st_mode) and not (ancestor and info.st_mode & stat.S_ISVTX):
        return f"{path} is writable by its group or by others"
    return None


def walk(path, trusted, kind=FILE, *, require_parent=False):
    """(descriptor, None) for a trusted path whose last component is a regular file (kind FILE, opened to read) or
    a directory (kind DIRECTORY, an O_PATH descriptor); (None, None) if it is absent; or (None, why) if it is
    refused. With require_parent, a missing or writable (even sticky) immediate parent is refused, the root
    directory included when it is that parent; without it, a sticky ancestor such as /tmp is accepted.
    The caller closes the descriptor."""
    path = Path(path)
    if not plain_absolute(path):
        return None, f"{path} is not a plain absolute path"
    held, target = [], Path("/")
    directory = os.O_PATH | os.O_NOFOLLOW | os.O_DIRECTORY | os.O_CLOEXEC
    try:
        held.append(os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC))
        # The root directory is an ancestor like any other, unless it is itself the immediate parent.
        why = refusal(target, os.fstat(held[-1]), trusted, not (require_parent and path.parent == target))
        for part in path.parts[1:-1]:
            if why:
                return None, why
            target = target / part
            held.append(os.open(part, directory, dir_fd=held[-1]))
            why = refusal(target, os.fstat(held[-1]), trusted, not (require_parent and target == path.parent))
        if why:
            return None, why
        target = path
        flags = directory if kind == DIRECTORY else os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
        descriptor = os.open(path.name, flags, dir_fd=held[-1])
    except FileNotFoundError:
        if require_parent and target != path:
            return None, f"{target} is missing"
        return None, None
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            last = target == path and kind == FILE
            return None, f"{target} is a symbolic link" + ("" if last else " or not a directory")
        return None, f"{target} cannot be inspected: {error.strerror or type(error).__name__}"
    finally:
        for handle in held:
            os.close(handle)
    info = os.fstat(descriptor)
    expected = stat.S_ISDIR(info.st_mode) if kind == DIRECTORY else stat.S_ISREG(info.st_mode)
    why = refusal(path, info, trusted, False) if expected else f"{path} is not a regular {kind}"
    if why:
        os.close(descriptor)
        return None, why
    return descriptor, None


def untrusted_path(path, trusted, kind=DIRECTORY):
    """Why path, or a directory above it, must not be read (an absent path among them), or None."""
    descriptor, why = walk(path, trusted, kind)
    if descriptor is None:
        return why or f"{path} cannot be inspected: No such file or directory"
    os.close(descriptor)
    return None


def untrusted_directory(directory, trusted, depth):
    """Why the directory, or any entry under it that depth(name) allows (None skips one), could be changed by an
    untrusted account, or None. Checked relative to one descriptor for directory, and each subdirectory's own, so no
    component is swapped meanwhile."""
    handle, why = walk(directory, trusted, DIRECTORY)
    if handle is None:
        return why or f"{directory} cannot be inspected: No such file or directory"
    try:
        listing = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=handle)
        try:
            for entry in os.listdir(listing):
                if depth(entry) is not None and (why := untrusted_tree(directory / entry, entry, listing, trusted,
                                                                         depth(entry))):
                    return why
        finally:
            os.close(listing)
    except OSError as error:
        return f"{directory} cannot be inspected: {error.strerror or type(error).__name__}"
    finally:
        os.close(handle)
    return None


def untrusted_tree(path, name, parent, trusted, depth):
    """Why the entry name under parent's descriptor (at path), or anything below it, could be changed by an untrusted
    account, or None. One rule for every entry: a directory is allowed only while depth > 0, and anything else must
    be a regular file, so symbolic links are refused, never followed. OSError reaches the caller."""
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    why = refusal(path, info, trusted, False)
    if not why and not (stat.S_ISREG(info.st_mode) or depth and stat.S_ISDIR(info.st_mode)):
        why = f"{path} is not a regular file"
    if why or not stat.S_ISDIR(info.st_mode):
        return why
    directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    try:
        for child in os.listdir(directory):
            why = untrusted_tree(path / child, child, directory, trusted, depth - 1)
            if why:
                return why
    finally:
        os.close(directory)
    return None


def read_trusted(path, trusted, max_bytes=MAX_JSON, *, require_parent=False):
    """(text, None) of a trusted regular file, (None, None) if it is absent, or (None, why) if it is refused,
    unreadable or larger than max_bytes, judged by its size first and then by reading at most max_bytes + 1 bytes
    (it may grow meanwhile)."""
    descriptor, why = walk(path, trusted, require_parent=require_parent)
    if descriptor is None:
        return None, why
    try:
        with os.fdopen(descriptor, "rb") as stream:
            too_large = os.fstat(stream.fileno()).st_size > max_bytes
            data = b"" if too_large else stream.read(max_bytes + 1)
        if too_large or len(data) > max_bytes:
            return None, f"{path} is larger than {max_bytes} bytes"
    except OSError as error:
        return None, f"{path} cannot be read: {error.strerror or type(error).__name__}"
    try:
        return data.decode("utf-8"), None
    except UnicodeDecodeError:
        return None, f"{path} is not UTF-8 text"
