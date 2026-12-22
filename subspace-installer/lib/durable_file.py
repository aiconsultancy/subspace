"""Atomic file replacement with the contents and the rename on disk."""

import os
from pathlib import Path
import stat
import tempfile


class NotSynced(OSError):
    """write_durable replaced the file, but syncing its directory failed: the new contents are in place, though
    perhaps not yet on disk. An OSError, so every caller that handles one still does."""


def open_regular(path, mode):
    """Open an existing or new regular file, never through a symbolic link or into a FIFO or device."""
    def opener(name, flags):
        fd = os.open(name, flags | os.O_NONBLOCK | os.O_NOFOLLOW, 0o600)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise ValueError("Not a regular file")
        return fd

    return open(path, mode, opener=opener)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_durable(path, text, mode, prepare=None):
    """Replace path with text: a temporary file beside it with mode, written whole, synced and renamed over it,
    then the directory synced. The temporary file is removed if anything fails before the rename, and never after
    it, when its name may already belong to another writer's file; a failure of the directory's sync, once the
    file is replaced, raises NotSynced. prepare, if given, is called with the temporary file's descriptor once
    its mode is set and before anything is written."""
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as stream:
        temporary, replaced = Path(stream.name), False
        try:
            os.fchmod(stream.fileno(), mode)
            if prepare is not None:
                prepare(stream.fileno())
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            os.replace(temporary, path)
            replaced = True
        finally:
            if not replaced:
                temporary.unlink(missing_ok=True)
    try:
        sync_directory(path.parent)
    except OSError as error:
        raise NotSynced(error.errno, f"{path} was replaced, but its directory was not synced: {error}") from error
