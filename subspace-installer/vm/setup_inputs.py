"""subspace-setup's hold on the fleet's inputs: one run at a time, and a real run's candidate inputs, published only
once the installer has accepted them."""

import contextlib
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import stat
import tempfile

# Whether this process holds the lock: a run inside another (rename-officers' switch) takes it again freely.
LOCKED = False


class Changed(Exception):
    """The live inputs changed while the run worked on its copy."""


@contextlib.contextmanager
def lock(path, waiting):
    """Hold path's exclusive lock for the block, calling waiting() first if another process holds it."""
    global LOCKED
    if LOCKED:
        yield
        return
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            waiting()
            fcntl.flock(descriptor, fcntl.LOCK_EX)
        LOCKED = True
        try:
            yield
        finally:
            LOCKED = False
    finally:
        os.close(descriptor)


def tree(root):
    """The inputs under root as ({file: (SHA-256, mode)}, {folder: mode}), relative to root; links are neither read
    nor followed."""
    files, folders = {}, {}
    if not root.is_dir():
        return files, folders
    for top, names, entries in os.walk(root):
        base = Path(top)
        folders[str(base.relative_to(root))] = stat.S_IMODE(base.lstat().st_mode)
        names[:] = [name for name in names if not (base / name).is_symlink()]
        for name in entries:
            info = (base / name).lstat()
            if stat.S_ISREG(info.st_mode):
                files[str((base / name).relative_to(root))] = (
                    hashlib.sha256((base / name).read_bytes()).hexdigest(), stat.S_IMODE(info.st_mode))
    return files, folders


class Staging:
    """A real run's candidate inputs: a private copy of the live ones (scratch), which the run changes until the
    installer's check has passed and then publishes. A run refused, failed or killed before that leaves the live
    inputs as they were."""

    def __init__(self, live, scratch):
        self.live, self.scratch = live, scratch
        self.before = tree(live)
        if live.is_dir():
            shutil.copytree(live, scratch, symlinks=True)

    def publish(self):
        """Copy what the run changed into the live inputs, each file atomically, unless they changed since the run
        read them (an operator's edit, say): then Changed, with nothing published."""
        if tree(self.live) != self.before:
            raise Changed(f"The fleet's inputs in {self.live} changed while setup ran, so it publishes none of this "
                          "run's: run setup again.")
        files, folders = tree(self.scratch)
        for relative, mode in sorted(folders.items()):
            folder = self.live / relative
            folder.mkdir(mode=mode, parents=True, exist_ok=True)
            if stat.S_IMODE(folder.stat().st_mode) != mode:
                os.chmod(folder, mode)
        for relative, (digest, mode) in sorted(files.items()):
            if self.before[0].get(relative) == (digest, mode):
                continue
            target = self.live / relative
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as handle:
                os.fchmod(handle.fileno(), mode)
                handle.write((self.scratch / relative).read_bytes())
            os.replace(handle.name, target)
        for relative in self.before[0].keys() - files.keys():
            (self.live / relative).unlink(missing_ok=True)
