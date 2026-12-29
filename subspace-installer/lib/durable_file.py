"""Atomic file replacement with the contents and the rename on disk."""

import os
from pathlib import Path
import stat
import tempfile


def open_regular(path, mode):
    """Open an existing or new regular file, never through a symbolic link or into a FIFO or device."""
    def opener(name, flags):
        fd = os.open(name, flags | os.O_NONBLOCK | os.O_NOFOLLOW, 0o600)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise ValueError("Not a regular file")
        return fd

    return open(path, mode, opener=opener)


def sync_directory(path, *, dir_fd=None):
    """Flush the directory at path to disk; with dir_fd, path is relative to that descriptor and never a link."""
    flags = os.O_RDONLY | os.O_DIRECTORY | (os.O_NOFOLLOW | os.O_CLOEXEC if dir_fd is not None else 0)
    fd = os.open(path, flags, dir_fd=dir_fd)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_durable(path, text, mode):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as stream:
        temporary = Path(stream.name)
        try:
            os.fchmod(stream.fileno(), mode)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
    sync_directory(path.parent)
