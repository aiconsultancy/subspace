"""subspace-setup's hold on the fleet's inputs: one run at a time, and a real run's candidate inputs, published only
once the installer has accepted them."""

import contextlib
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import stat

# A run inside another (rename-officers' switch) can re-enter locks it already holds.
HELD = set()
# The verified launcher's descriptor, counted in HELD for its path only, stays held until process exit.
INHERITED_LOCK = None


class Refused(Exception):
    """The inputs cannot be staged or published as they are."""


class Changed(Refused):
    """The live inputs changed while the run worked on its copy."""


# Setup's own area beside the inputs, on their filesystem, where a publish prepares everything before it replaces
# anything; the marker file says the folder is setup's.
AREA_MARKER = ".subspace-setup"


def area(live):
    """Where a publish of the inputs in live prepares its files: /root/.fleet.setup for /root/fleet."""
    return live.with_name(f".{live.name}.setup")


def protected_parents(path):
    """Whether every directory above path is a real directory owned by root (or this account: setup runs as root)
    that nobody else may write, or is sticky so another account cannot rename or remove its root-owned entry. The
    setup and installer locks' cooperating writers lock one file at one path for the boot and never replace it; this
    and is_path_file() catch a lock that is not that file, not a privileged writer replacing it out of band."""
    parent = Path(os.path.abspath(path)).parent
    for folder in (parent, *parent.parents):
        info = os.lstat(folder)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid())
                or info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            return False
    return True


def is_path_file(descriptor, path):
    """Whether descriptor holds path's own file now: a regular file of this account's that only it may use (0600, as
    the launcher and receiver leave it), path no symbolic link."""
    opened, current = os.fstat(descriptor), os.stat(path, follow_symlinks=False)
    return (stat.S_ISREG(current.st_mode) and os.path.samestat(opened, current) and opened.st_uid == os.getuid()
            and not opened.st_mode & 0o077)


def adopt_inherited_lock(path):
    """Verify the launcher's descriptor once and retain the lock for this process's life."""
    try:
        descriptor = int(os.environ.pop("SUBSPACE_SETUP_LOCK_FD"))
        if not protected_parents(path) or not is_path_file(descriptor, path):
            raise ValueError("the inherited descriptor is not this account's setup lock")
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not is_path_file(descriptor, path):
            raise ValueError("the setup lock was replaced while it was adopted")
        os.set_inheritable(descriptor, False)
    except (OSError, ValueError, OverflowError) as error:
        raise Refused(f"Could not use the inherited subspace-setup lock {path} ({error}).") from None
    return descriptor


@contextlib.contextmanager
def lock(path, waiting):
    """Hold path's lock, calling waiting() on contention; a launcher lock only covers its own path."""
    global INHERITED_LOCK
    path = Path(path)
    if path not in HELD and INHERITED_LOCK is None and "SUBSPACE_SETUP_LOCK_FD" in os.environ:
        INHERITED_LOCK = adopt_inherited_lock(path)
        HELD.add(path)
    if path in HELD:
        yield
        return
    # The running account's alone (root's, in a folder only root writes): another account could hold it forever.
    if not protected_parents(path):
        raise Refused(f"The lock {path} is not in a folder protected by root.")
    try:
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    except OSError as error:
        raise Refused(f"Could not take lock {path} ({error.strerror}): run as root (sudo).") \
            from None
    try:
        if os.fstat(descriptor).st_uid != os.getuid():
            raise Refused(f"The lock {path} belongs to another account: remove it, then run setup again.")
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise Refused(f"The lock {path} is not a regular file.")
        os.fchmod(descriptor, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            waiting()
            fcntl.flock(descriptor, fcntl.LOCK_EX)
        if not is_path_file(descriptor, path):  # After any wait, before any work: still the path's own file.
            raise Refused(f"The lock {path} was replaced while it was being taken; run setup again.")
        HELD.add(path)
        try:
            yield
        finally:
            HELD.remove(path)
    finally:
        os.close(descriptor)


def tree(root):
    """The inputs under root as ({file: (SHA-256, mode)}, {folder: mode}), relative to root: the one scanner every
    snapshot and check uses. Setup keeps the inputs as plain files and folders, so anything else, a symbolic link
    (root itself included), a socket, pipe or device, is refused (Refused) and never read or followed."""
    files, folders = {}, {}
    try:
        info = root.lstat()
    except FileNotFoundError:
        return files, folders  # Only an absent root is absent inputs.
    if not stat.S_ISDIR(unsupported(root, info).st_mode):
        raise Refused(f"{root} is not a folder: setup keeps the fleet's inputs there as plain files and folders. "
                      "Move it away, then run setup again.")
    for top, names, entries in os.walk(root):
        base = Path(top)
        folders[str(base.relative_to(root))] = stat.S_IMODE(base.lstat().st_mode)
        for name in (*names, *entries):
            info = unsupported(root, (base / name).lstat(), base / name)
            if stat.S_ISREG(info.st_mode):
                files[str((base / name).relative_to(root))] = (
                    hashlib.sha256((base / name).read_bytes()).hexdigest(), stat.S_IMODE(info.st_mode))
    return files, folders


def unsupported(root, info, path=None):
    """info, the lstat of path (root unless given) under the inputs in root, unless it is not a plain file or
    folder, which is refused."""
    path = root if path is None else path
    if stat.S_ISLNK(info.st_mode):
        raise Refused(f"{path} is a symbolic link: setup keeps the fleet's inputs in {root} as plain files and "
                      "folders. Replace it with what it points to, then run setup again.")
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        raise Refused(f"{path} is not a plain file or folder: setup keeps the fleet's inputs in {root} as plain files "
                      "and folders. Move it away, then run setup again.")
    return info


def inside(relative, folder):
    """Whether relative (to the inputs) is inside folder, the inputs' root being "."."""
    return relative != folder and (folder == "." or relative.startswith(f"{folder}/"))


def covered(relative, names):
    """Whether relative (to the inputs) is one of names, files or folders, or inside one."""
    return relative is not None and any(relative == name or inside(relative, name) for name in names)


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

    def __init__(self, live, scratch, publishing, before=None):
        """publishing: a real run's, which may publish (and so clears what an interrupted publish left). before: the
        inputs as an earlier step of the same run read and wrote them (tree()), which live must still be."""
        self.live, self.scratch, self.area = live, scratch, area(live)
        found = tree(live)  # Refuses anything but plain files and folders before anything is copied.
        if publishing and self.area.exists():
            if not (self.area / AREA_MARKER).is_file() or self.area.is_symlink():
                raise Refused(f"{self.area} is not subspace-setup's: move it away, then run setup again.")
            # What an interrupted publish left.
            shutil.rmtree(self.area)
        self.before = found if before is None else before
        self.require_unchanged()
        if live.is_dir():
            shutil.copytree(live, scratch)

    def publish(self):
        """Copy what the run changed into the live inputs: first prepare every file and every folder it made (whole)
        in setup's area, then make sure the live inputs are still as the run read them, and only then replace and
        rename. A change found (an operator's edit) stops it with Changed before anything is replaced."""
        self.require_unchanged()
        files, folders = tree(self.scratch)
        # What the installer checked: the inputs the install must still be built from (Guard).
        self.published = files, folders
        self.area.mkdir(mode=0o700)
        (self.area / AREA_MARKER).touch(mode=0o600)
        moves, removals = [], [self.live / relative for relative in self.before[0].keys() - files.keys()]
        # Each new folder that is not inside another (a first run's whole inputs, ".", included) is published whole.
        made = {folder for folder in folders if folder not in self.before[1]}
        whole = sorted(folder for folder in made if not any(inside(folder, other) for other in made))
        for number, folder in enumerate(whole):
            # A first run's whole inputs are folder ".": self.live / "." is the inputs' folder itself.
            staged = self.area / f"folder-{number}"
            shutil.copytree(self.scratch / folder, staged)
            os.chmod(staged, folders[folder])
            moves.append((staged, self.live / folder))
        for number, (relative, (digest, mode)) in enumerate(sorted(files.items())):
            if self.before[0].get(relative) == (digest, mode) or any(inside(relative, folder) for folder in whole):
                continue
            staged = self.area / f"file-{number}"
            with staged.open("wb") as handle:
                os.fchmod(handle.fileno(), mode)
                handle.write((self.scratch / relative).read_bytes())
            moves.append((staged, self.live / relative))
        modes = [(self.live / folder, mode) for folder, mode in sorted(folders.items())
                 if folder not in made and self.before[1].get(folder) != mode]
        # Everything is ready: the last look, then the changes, none of them refused from here.
        self.require_unchanged()
        for staged, target in moves:
            os.replace(staged, target)
        for target in removals:
            target.unlink(missing_ok=True)
        for folder, mode in modes:
            os.chmod(folder, mode)
        shutil.rmtree(self.area)

    def require_unchanged(self):
        if tree(self.live) != self.before:
            raise Changed(f"The fleet's inputs in {self.live} changed while setup ran, so it publishes none of this "
                          "run's (it refuses rather than overwrites): run setup again, and leave them alone while it "
                          "runs.")


class Guard:
    """The inputs under root that the install is built from (names: files or folders), as the installer checked them
    or setup last wrote them. Setup's reader and writer call verify() and wrote() for each path, and check() before
    the install: a change setup did not make (a hand edit while it runs) is refused before anything uses it."""

    def __init__(self, root, names, checked):
        """checked: the (files, folders), as tree() gives them, that the installer accepted (Staging.published)."""
        self.root, self.names = root, tuple(names)
        self.expected = self.watching(checked)

    def watching(self, found, names=None):
        """The files and folder modes of a tree() result under names (the watched ones unless given), keyed by
        relative path, a folder's with a trailing slash."""
        names = names or self.names
        files, folders = found
        return {**{relative: value for relative, value in files.items() if covered(relative, names)},
                **{f"{relative}/": mode for relative, mode in folders.items() if covered(relative, names)}}

    def watched(self, relative):
        return covered(relative, self.names)

    def relative(self, path):
        try:
            return str(Path(path).relative_to(self.root))
        except ValueError:
            return None

    def verify(self, path):
        """Before setup reads, replaces or sets the mode of path: it is still as checked or as setup wrote it. A
        folder's mode is compared once recorded; a folder setup makes is new to the record, its files are not."""
        relative = self.relative(path)
        if not self.watched(relative):
            return
        if (self.root / relative).is_dir():
            recorded = self.expected.get(f"{relative}/")
            if recorded is not None and stat.S_IMODE((self.root / relative).stat().st_mode) != recorded:
                raise Changed(self.changed(f"{relative}/"))
        elif not unchanged(self.root / relative, self.expected.get(relative)):
            raise Changed(self.changed(relative))

    def wrote(self, path):
        """After setup wrote path, or set its mode (a folder's too), and made or set the folders above it."""
        relative = self.relative(path)
        if self.watched(relative) and (self.root / relative).is_dir():
            self.expected[f"{relative}/"] = stat.S_IMODE((self.root / relative).stat().st_mode)
        elif self.watched(relative):
            self.expected[relative] = state(self.root / relative)
            for folder in Path(relative).parents:
                if self.watched(str(folder)):
                    self.expected[f"{folder}/"] = stat.S_IMODE((self.root / folder).stat().st_mode)

    def snapshot(self):
        """The record as tree() gives it: what the inputs must be now."""
        files = {relative: value for relative, value in self.expected.items()
                 if not relative.endswith("/") and value is not None}
        return files, {relative[:-1]: mode for relative, mode in self.expected.items() if relative.endswith("/")}

    def check(self):
        found = self.watching(tree(self.root))
        if found != self.expected:
            raise Changed(self.changed(sorted(set(found.items()) ^ set(self.expected.items()))[0][0]))

    def changed(self, relative):
        return (f"{self.root / relative} changed after setup checked the fleet's inputs (it installs only what the "
                "fleet installer accepted): run setup again, and leave them alone while it runs.")
