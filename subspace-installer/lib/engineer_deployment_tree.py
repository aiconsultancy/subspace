"""A deployment tree's files, as the deployment update (engineer_deploy_repo) reads, writes and copies them: only
regular files, never through a link, each read bounded, and the tree's bounds (DEPLOYMENT_FILE_BYTES,
DEPLOYMENT_TREE_BYTES)."""

from contextlib import contextmanager, nullcontext
import os
from pathlib import Path
import stat

from engineer_git import MAX_BLOB, git_mode
from engineer_paths import Absent, Obstructed, UnsafePath, check_regular_tree, create_new, open_existing

# A deployment tree's bounds. MAX_BLOB still bounds every file read as text or JSON, and every file a script writes;
# a file the update leaves untouched may be larger. The planner is the tighter bound: its MemoryMax is RAM/8 (256 MiB
# to 4 GiB, engineer_install.supervisor_memory_mib) with no swap, the tmpfs pages it writes count against it, and Git
# reads a blob whole. An update holds up to three copies of the tree in that scratch at once (a script's projection
# and the checks' export; in a repair, its export, the repair's copy and its record), so 3 x 128 MiB fits a 4 GiB
# VM's 512 MiB planner with room for its own work, and a 32 MiB file is a quarter of that tree.
DEPLOYMENT_FILE_BYTES = 32 << 20
DEPLOYMENT_TREE_BYTES = 128 << 20
COPY_CHUNK = 1 << 20


class DeployRepoError(RuntimeError):
    """The update cannot be prepared from these inputs; receipt is the failed script's CheckReceipt, if one failed,
    and cleanup what else failed meanwhile: reclaiming the scratch area (DeploymentStore.reclaiming)."""

    def __init__(self, message, receipt=None, cleanup=()):
        super().__init__(message)
        self.receipt = receipt
        self.cleanup = list(cleanup)


@contextmanager
def safely(relative):
    """Report a path engineer_paths refuses, or any other OS error on it, as a DeployRepoError."""
    try:
        yield
    except UnsafePath as error:
        raise DeployRepoError(str(error)) from None
    except OSError:
        raise DeployRepoError(f"{relative} cannot be used safely") from None


def read_opened(fd, limit=MAX_BLOB, name="a file"):
    """The bytes of the regular file open at fd (open_existing), refused above limit, and its mode; fd is closed. name
    is the file's, for the refusal."""
    with os.fdopen(fd, "rb") as stream:
        mode = git_mode(os.fstat(stream.fileno()).st_mode)
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise DeployRepoError(f"{name} is larger than {limit} bytes")
    return data, mode


def read_tree_file(root, relative, limit=MAX_BLOB):
    """(bytes, Git mode) of the regular file at relative, or None when it is absent (engineer_paths.open_existing:
    a link anywhere on the path is refused)."""
    with safely(relative):
        found = open_existing(root, relative, os.O_RDONLY)
    if isinstance(found, Obstructed):
        raise DeployRepoError(f"{relative} is not a regular file")
    return None if isinstance(found, Absent) else read_opened(found, limit, relative)


def read_tree_bytes(root, relative, limit=MAX_BLOB):
    """The bytes of the regular file at relative, or None when it is absent (read_tree_file)."""
    entry = read_tree_file(root, relative, limit)
    return None if entry is None else entry[0]


def read_required(root, relative, limit=MAX_BLOB):
    """read_tree_bytes, refusing a missing file."""
    data = read_tree_bytes(root, relative, limit)
    if data is None:
        raise DeployRepoError(f"{relative} is missing")
    return data


def write_regular(root, relative, data, mode, *, create):
    """Write data to the regular file at relative: a new one when create (engineer_paths.create_new), else the
    existing one, which must have no other hard link (engineer_paths.open_existing)."""
    with safely(relative):
        fd = create_new(root, relative, mode) if create else open_existing(root, relative, os.O_WRONLY)
    if not isinstance(fd, int):
        raise DeployRepoError(f"{relative} cannot be written: it is not an existing regular file")
    with os.fdopen(fd, "wb") as stream:
        stream.truncate()
        stream.write(data)
        os.fchmod(stream.fileno(), mode)


def inode(path):
    """Whether path is a directory, and its device and inode, without following a link."""
    info = os.lstat(path)
    return stat.S_ISDIR(info.st_mode), info.st_dev, info.st_ino


def open_tree_file(root, relative):
    """(stream, size, Git mode) of the regular file at relative, or None when it is absent (engineer_paths.open_existing:
    a link anywhere on the path is refused)."""
    with safely(relative):
        found = open_existing(root, relative, os.O_RDONLY)
    if isinstance(found, Obstructed):
        raise DeployRepoError(f"{relative} is not a regular file")
    if isinstance(found, Absent):
        return None
    stream = os.fdopen(found, "rb")
    info = os.fstat(stream.fileno())
    return stream, info.st_size, git_mode(info.st_mode)


def same_bytes(left, right):
    """Whether two streams, read from their start, hold the same bytes; both are left at their start."""
    try:
        while True:
            chunk = left.read(COPY_CHUNK)
            if chunk != right.read(COPY_CHUNK):
                return False
            if not chunk:
                return True
    finally:
        left.seek(0)
        right.seek(0)


def copy_regular_tree(source, target, limit=DEPLOYMENT_FILE_BYTES, *, original=None):
    """Copy source's directories and regular files into the new directory target, reading each file without
    following a link and refusing anything else (check_regular_tree); the copies are the caller's own, with only
    the owner's execute bit kept. Each file is at most limit bytes, and all of them DEPLOYMENT_TREE_BYTES.

    With original, the tree source was projected from (a script's result taken back): a file over limit is taken
    only when it is original's own file at that path, byte for byte with the same mode, and then from original."""
    with safely(source.name):
        check_regular_tree(source)
    target.mkdir(mode=0o700)
    def unreadable(error):
        raise DeployRepoError("cannot read the full deployment tree") from error

    total = 0
    for folder, directories, files in os.walk(source, onerror=unreadable):
        relative = Path(folder).relative_to(source)
        for name in directories:
            (target / relative / name).mkdir(mode=0o700)
        for name in files:
            path = (relative / name).as_posix()
            entry = open_tree_file(source, path)
            if entry is None:
                raise DeployRepoError(f"{path} is not a regular file")
            stream, size, mode = entry
            with stream:
                if size > limit:
                    kept = open_tree_file(original, path) if original is not None else None
                    with kept[0] if kept else nullcontext():
                        if kept is None or kept[1:] != (size, mode) or not same_bytes(stream, kept[0]):
                            whose = "a file a script writes" if original is not None else "a deployment file"
                            raise DeployRepoError(f"{path} is {size} bytes, over the {limit}-byte limit for {whose}")
                        total += copy_stream(kept[0], target, path, mode, size)
                else:
                    total += copy_stream(stream, target, path, mode, limit)
            if total > DEPLOYMENT_TREE_BYTES:
                raise DeployRepoError(f"the deployment tree is over the {DEPLOYMENT_TREE_BYTES}-byte limit")


def copy_stream(stream, target, path, mode, limit):
    """Write stream's bytes, at most limit of them, to a new file at target/path with only the owner's execute bit
    kept: the bytes written."""
    with safely(path):
        fd = create_new(target, path, 0o750 if mode == "100755" else 0o640)
    if not isinstance(fd, int):
        raise DeployRepoError(f"{path} cannot be written: it is not an existing regular file")
    written = 0
    with os.fdopen(fd, "wb") as out:
        while chunk := stream.read(COPY_CHUNK):
            written += len(chunk)
            if written > limit:
                raise DeployRepoError(f"{path} grew past the {limit}-byte limit while it was copied")
            out.write(chunk)
    return written
