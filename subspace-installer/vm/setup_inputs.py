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


class Refused(Exception):
    """The inputs cannot be staged or published as they are."""


class Changed(Refused):
    """The live inputs changed while the run worked on its copy."""


# A folder being published, beside its place, until it is renamed there whole.
PUBLISHING = ".publishing-"


@contextlib.contextmanager
def lock(path, waiting):
    """Hold path's exclusive lock for the block, calling waiting() first if another process holds it."""
    global LOCKED
    if LOCKED:
        yield
        return
    # Read-only and readable by all, so a dry run as another user can take it too; it holds nothing.
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_CREAT | os.O_CLOEXEC, 0o644)
    except OSError as error:
        raise Refused(f"Could not take subspace-setup's lock {path} ({error.strerror}): run it as root (sudo).") \
            from None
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


def links(root):
    """The symbolic links under root."""
    found = []
    for top, names, entries in os.walk(root):
        found += [Path(top) / name for name in (*names, *entries) if (Path(top) / name).is_symlink()]
    return found


def inside(relative, folder):
    """Whether relative (to the inputs) is inside folder, the inputs' root being "."."""
    return relative != folder and (folder == "." or relative.startswith(f"{folder}/"))


def state(path):
    """A file's (SHA-256, mode) as tree() gives it; None when absent, False when not a regular file."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return False
    return hashlib.sha256(path.read_bytes()).hexdigest(), stat.S_IMODE(info.st_mode)


def unchanged(path, expected):
    """Whether path is still the file expected, (SHA-256, mode), or still absent with None."""
    return state(path) == expected


class Staging:
    """A real run's candidate inputs: a private copy of the live ones (scratch), which the run changes until the
    installer's check has passed and then publishes. A run refused, failed or killed before that leaves the live
    inputs as they were."""

    def __init__(self, live, scratch, publishing):
        """publishing: a real run's, which may publish (and so clears what an interrupted publish left)."""
        self.live, self.scratch = live, scratch
        if live.is_dir():
            if found := links(live):
                raise Refused(f"{found[0]} is a symbolic link: setup keeps the fleet's inputs in {live} as plain "
                              "files and folders. Replace it with what it points to, then run setup again.")
        if publishing and live.is_dir():
            # A folder an interrupted publish left beside its place.
            for top, names, _ in os.walk(live):
                for name in [name for name in names if name.startswith(PUBLISHING)]:
                    shutil.rmtree(Path(top) / name)
                    names.remove(name)
        self.before = tree(live)
        if live.is_dir():
            shutil.copytree(live, scratch)

    def publish(self):
        """Copy what the run changed into the live inputs: a folder it made whole (renamed into place), each other
        file atomically, each only while it is still as the run read it. A change made meanwhile (an operator's
        edit, say) stops it with Changed; up front, with nothing published."""
        if tree(self.live) != self.before:
            raise Changed(f"The fleet's inputs in {self.live} changed while setup ran, so it publishes none of this "
                          "run's: run setup again.")
        if found := links(self.scratch):
            raise Refused(f"Setup made a symbolic link in its copy of the inputs, {found[0]}, so it publishes none.")
        files, folders = tree(self.scratch)
        # What the installer checked: the inputs the install must still be built from (Guard).
        self.published = files
        # Each new folder that is not inside another (a first run's whole inputs, ".", included) is published whole.
        made = {folder for folder in folders if folder not in self.before[1]}
        whole = sorted(folder for folder in made if not any(inside(folder, other) for other in made))
        for folder in whole:
            target = self.live / folder
            staged = Path(tempfile.mkdtemp(prefix=PUBLISHING, dir=target.parent))
            shutil.copytree(self.scratch / folder, staged, dirs_exist_ok=True)
            os.chmod(staged, folders[folder])
            os.rename(staged, target)
        for folder, mode in sorted(folders.items()):
            if folder not in made and stat.S_IMODE((self.live / folder).stat().st_mode) != mode:
                os.chmod(self.live / folder, mode)
        for relative, (digest, mode) in sorted(files.items()):
            before = self.before[0].get(relative)
            if before == (digest, mode) or any(inside(relative, folder) for folder in whole):
                continue
            target = self.live / relative
            self.require_unchanged(target, before)
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as handle:
                os.fchmod(handle.fileno(), mode)
                handle.write((self.scratch / relative).read_bytes())
            os.replace(handle.name, target)
        for relative in self.before[0].keys() - files.keys():
            self.require_unchanged(self.live / relative, self.before[0][relative])
            (self.live / relative).unlink(missing_ok=True)

    def require_unchanged(self, path, before):
        if not unchanged(path, before):
            raise Changed(f"{path} changed while setup published the fleet's inputs: run setup again, and leave them "
                          "alone while it runs.")


class Guard:
    """The inputs under root that the install is built from (names: files or folders), as the installer checked them
    or setup last wrote them. Setup's reader and writer call verify() and wrote() for each path, and check() before
    the install: a change setup did not make (a hand edit while it runs) is refused before anything uses it."""

    def __init__(self, root, names, checked):
        """checked: the files, as tree() gives them, that the installer accepted (Staging.published)."""
        self.root, self.names = root, tuple(names)
        self.expected = {relative: value for relative, value in checked.items() if self.watched(relative)}

    def watched(self, relative):
        return relative is not None and any(relative == name or inside(relative, name) for name in self.names)

    def relative(self, path):
        try:
            return str(Path(path).relative_to(self.root))
        except ValueError:
            return None

    def verify(self, path):
        """Before setup reads or replaces path: it is still as checked or as setup wrote it."""
        relative = self.relative(path)
        if self.watched(relative) and not unchanged(self.root / relative, self.expected.get(relative)):
            raise Changed(self.changed(relative))

    def wrote(self, path):
        """After setup wrote path."""
        relative = self.relative(path)
        if self.watched(relative):
            self.expected[relative] = state(self.root / relative)

    def check(self):
        files = {relative: value for relative, value in tree(self.root)[0].items() if self.watched(relative)}
        if files != self.expected:
            changed = sorted(set(files.items()) ^ set(self.expected.items()))[0][0]
            raise Changed(self.changed(changed))

    def changed(self, relative):
        return (f"{self.root / relative} changed after setup checked the fleet's inputs (it installs only what the "
                "fleet installer accepted): run setup again, and leave them alone while it runs.")
