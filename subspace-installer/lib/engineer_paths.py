"""Reach a path below a root the way a hostile tree cannot redirect: one directory descriptor held from step to step,
opened O_PATH|O_NOFOLLOW, so no link is followed, no special file is opened for reading or writing and no step is
looked up again by name from the root. parent() is the one walk; open_existing, create_new, remove and
check_regular_tree are built on it for callers that read and write such a tree.
"""

import errno
import os
from pathlib import Path, PurePosixPath
import stat
from typing import NamedTuple

class UnsafePath(OSError):
    """The path cannot be used without following a link or opening something but a regular file."""


def path_only():
    """The flags that pin an entry without opening it: O_PATH|O_NOFOLLOW|O_CLOEXEC. O_PATH is Linux only, so it is
    looked up when a walk starts: importing works everywhere (install.sh --help on macOS), and a walk refuses to run
    without it."""
    flag = getattr(os, "O_PATH", None)
    if flag is None:
        raise UnsafePath("walking a path safely needs O_PATH, which this system does not have")
    return flag | os.O_NOFOLLOW | os.O_CLOEXEC


class Absent(NamedTuple):
    """Nothing is at the path: it or a directory above it is missing."""


class Obstructed(NamedTuple):
    """Something other than a directory is at where, a step of the path (or the path itself, for a directory where a
    file goes); link says whether it is a link."""
    where: str
    link: bool


class Parent(NamedTuple):
    """The held directory above the path's final name, and that directory's path; close it by leaving the with
    block."""
    fd: int
    name: str
    path: Path

    def __enter__(self):
        return self

    def __exit__(self, *_):
        os.close(self.fd)


def parent(root, relative, *, check=None, make=None):
    """Walk the directories above relative under root: Parent(fd, name), Absent when a directory is missing (made
    with mode make instead, when given), or Obstructed at the first step that is not a directory. check(where, info)
    sees the root's and each step's fstat before it is used. A path leaving root, or a link at root, is UnsafePath."""
    parts = PurePosixPath(relative).parts if isinstance(relative, (str, PurePosixPath)) else ()
    if not parts or PurePosixPath(relative).is_absolute() or any(part in (".", "..") for part in parts):
        raise UnsafePath(f"{relative} is not a path inside {Path(root).name}")
    pinned = path_only()
    try:
        directory = os.open(root, pinned | os.O_DIRECTORY)
    except OSError:
        if os.path.islink(root):
            raise UnsafePath(f"{relative} passes through a link at {Path(root).name}") from None
        raise
    try:
        if check:
            check(Path(root), os.fstat(directory))
        for depth, part in enumerate(parts[:-1], 1):
            try:
                following = os.open(part, pinned, dir_fd=directory)
            except FileNotFoundError:
                if make is None:
                    return Absent()
                os.mkdir(part, make, dir_fd=directory)
                following = os.open(part, pinned, dir_fd=directory)
            os.close(directory)
            directory, info = following, os.fstat(following)
            if check:
                check(Path(root, *parts[:depth]), info)
            if not stat.S_ISDIR(info.st_mode):
                return Obstructed("/".join(parts[:depth]), stat.S_ISLNK(info.st_mode))
        held, directory = Parent(directory, parts[-1], Path(root, *parts[:-1])), None
        return held
    finally:
        if directory is not None:
            os.close(directory)


def _refuse_link(relative, found):
    if isinstance(found, Obstructed) and found.link:
        raise UnsafePath(f"{relative} passes through a link at {found.where}")
    return found


def open_existing(root, relative, flags):
    """The regular file at relative reopened from its pinned inode with flags (non-blocking): an fd, Absent, or
    Obstructed (a directory is where the file is, or a file where a directory is). A link anywhere on the path, a
    special file, or, to write, a file with another hard link (which could be outside the tree) is UnsafePath."""
    found = _refuse_link(relative, parent(root, relative))
    if not isinstance(found, Parent):
        return found
    with found:
        try:
            entry = os.open(found.name, path_only(), dir_fd=found.fd)
        except FileNotFoundError:
            return Absent()
    try:
        info = os.fstat(entry)
        if stat.S_ISLNK(info.st_mode):
            raise UnsafePath(f"{relative} passes through a link at {relative}")
        if stat.S_ISDIR(info.st_mode):
            return Obstructed(str(relative), False)
        if not stat.S_ISREG(info.st_mode):
            raise UnsafePath(f"{relative} is not a regular file")
        if flags & (os.O_WRONLY | os.O_RDWR) and info.st_nlink > 1:
            raise UnsafePath(f"{relative} has another hard link, which could be outside the tree")
        return os.open(f"/proc/self/fd/{entry}", flags | os.O_NONBLOCK | os.O_CLOEXEC)
    finally:
        os.close(entry)


def create_new(root, relative, mode):
    """A new regular file at relative, opened to write: missing directories are made, and anything already there is
    refused (O_EXCL, never following a link or blocking on a pipe)."""
    found = _refuse_link(relative, parent(root, relative, make=0o755))
    if isinstance(found, Obstructed):
        raise UnsafePath(f"{relative} cannot be created: {found.where} is not a directory")
    with found:
        try:
            return os.open(found.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK
                           | os.O_CLOEXEC, mode, dir_fd=found.fd)
        except FileExistsError:
            raise UnsafePath(f"{relative} already exists, so it cannot be created as a new file") from None


def remove(root, relative):
    """Remove the regular file at relative, unlinked through its held parent, never by name from root."""
    found = _refuse_link(relative, parent(root, relative))
    if not isinstance(found, Parent):
        raise UnsafePath(f"{relative} is not a file that can be removed")
    with found:
        if not stat.S_ISREG(os.stat(found.name, dir_fd=found.fd, follow_symlinks=False).st_mode):
            raise UnsafePath(f"{relative} is not a regular file")
        os.unlink(found.name, dir_fd=found.fd)


def remove_directory(root, relative):
    """Remove the directory at relative through its held parent if it is empty: True when removed, False when it
    holds anything or is absent. A link or file there is UnsafePath."""
    found = _refuse_link(relative, parent(root, relative))
    if not isinstance(found, Parent):
        return False
    with found:
        try:
            os.rmdir(found.name, dir_fd=found.fd)
        except FileNotFoundError:
            return False
        except NotADirectoryError:
            raise UnsafePath(f"{relative} is not a directory") from None
        except OSError as error:
            if error.errno in (errno.ENOTEMPTY, errno.EEXIST):
                return False
            raise
    return True


def share_tree(tree):
    """Let every user read and write tree, a fresh copy for one other user's work (its directories 0777, its files
    0666, or 0777 when executable): after check_regular_tree, so no mode change can pass through a link to anything
    outside tree. Keep tree itself where only its holder can find it."""
    check_regular_tree(tree)
    for folder, _, files in os.walk(tree):
        os.chmod(folder, 0o777)
        for name in files:
            path = os.path.join(folder, name)
            os.chmod(path, 0o777 if os.lstat(path).st_mode & stat.S_IXUSR else 0o666)


def check_regular_tree(tree):
    """Refuse anything under tree but directories and regular files, and any file with another hard link, which
    could have been linked in from outside the tree."""
    for folder, directories, files in os.walk(tree):
        for name in (*directories, *files):
            info = os.lstat(os.path.join(folder, name))
            relative = os.path.relpath(os.path.join(folder, name), tree)
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise UnsafePath(f"{relative} is not a regular file")
            if stat.S_ISREG(info.st_mode) and info.st_nlink > 1:
                raise UnsafePath(f"{relative} has another hard link, which could be outside the tree")
