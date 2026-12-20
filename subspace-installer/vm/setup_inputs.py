"""subspace-setup's hold on the fleet's inputs: one run at a time, and a real run's candidate inputs, published only
once the installer has accepted them."""

import contextlib
import fcntl
import hashlib
import io
import os
from pathlib import Path
import shutil
import stat
import tarfile
import tempfile

# Whether this process holds the lock: a run inside another (rename-officers' switch) takes it again freely.
LOCKED = False
INHERITED_LOCK = None  # The verified launcher's descriptor stays held until the process exits.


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


def adopt_inherited_lock(path):
    """Verify the launcher's descriptor once and retain the lock for this process's life."""
    try:
        descriptor = int(os.environ.pop("SUBSPACE_SETUP_LOCK_FD"))
        opened = os.fstat(descriptor)
        current = os.stat(path, follow_symlinks=False)
        if not (stat.S_ISREG(current.st_mode) and os.path.samestat(opened, current) and opened.st_uid == os.getuid()):
            raise ValueError("the inherited descriptor is not this account's setup lock")
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.set_inheritable(descriptor, False)
    except (OSError, ValueError, OverflowError) as error:
        raise Refused(f"Could not use the inherited subspace-setup lock {path} ({error}).") from None
    return descriptor


@contextlib.contextmanager
def lock(path, waiting):
    """Hold path's exclusive lock for the block, calling waiting() first if another process holds it."""
    global LOCKED, INHERITED_LOCK
    if not LOCKED and INHERITED_LOCK is None and "SUBSPACE_SETUP_LOCK_FD" in os.environ:
        INHERITED_LOCK = adopt_inherited_lock(path)
    if LOCKED or INHERITED_LOCK is not None:
        yield
        return
    # The running account's alone (root's, in a folder only root writes): another account could hold it forever.
    try:
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    except OSError as error:
        raise Refused(f"Could not take subspace-setup's lock {path} ({error.strerror}): run it as root (sudo).") \
            from None
    try:
        if os.fstat(descriptor).st_uid != os.getuid():
            raise Refused(f"subspace-setup's lock {path} belongs to another account: remove it, then run setup again.")
        os.fchmod(descriptor, 0o600)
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


def write_results(upload, files):
    """Publish a private archive of this run's results, only after every member is ready."""
    if INHERITED_LOCK is None:
        raise Refused("Setup results require the inherited upload lock.")
    with tempfile.NamedTemporaryFile(dir=upload, delete=False) as output:
        path = Path(output.name)
        try:
            with tarfile.open(fileobj=output, mode="w:gz") as archive:
                for name, text in files.items():
                    data = text.encode("utf-8")
                    member = tarfile.TarInfo(name)
                    member.size, member.mode = len(data), 0o600
                    archive.addfile(member, io.BytesIO(data))
            output.close()
            path.replace(upload / "result.tgz")
        finally:
            path.unlink(missing_ok=True)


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

    def __init__(self, live, scratch, publishing):
        """publishing: a real run's, which may publish (and so clears what an interrupted publish left)."""
        self.live, self.scratch, self.area = live, scratch, area(live)
        if found := [live] if live.is_symlink() else links(live) if live.is_dir() else []:
            raise Refused(f"{found[0]} is a symbolic link: setup keeps the fleet's inputs in {live} as plain files and "
                          "folders. Replace it with what it points to, then run setup again.")
        if publishing and self.area.exists():
            if not (self.area / AREA_MARKER).is_file() or self.area.is_symlink():
                raise Refused(f"{self.area} is not subspace-setup's: move it away, then run setup again.")
            # What an interrupted publish left.
            shutil.rmtree(self.area)
        self.before = tree(live)
        if live.is_dir():
            shutil.copytree(live, scratch)

    def publish(self):
        """Copy what the run changed into the live inputs: first prepare every file and every folder it made (whole)
        in setup's area, then make sure the live inputs are still as the run read them, and only then replace and
        rename. A change found (an operator's edit) stops it with Changed before anything is replaced."""
        self.require_unchanged()
        if found := links(self.scratch):
            raise Refused(f"Setup made a symbolic link in its copy of the inputs, {found[0]}, so it publishes none.")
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
        # Folders the run removed, innermost first, now that their files are gone.
        for folder in sorted(self.before[1].keys() - folders.keys(), reverse=True):
            with contextlib.suppress(FileNotFoundError):
                (self.live / folder).rmdir()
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

    def verify_copy(self, folder, names):
        """The copy in folder of the watched inputs names is exactly what the guard holds (contents, modes and
        entries); then the live inputs once more."""
        found = self.watching(tree(folder), names)
        expected = {relative: value for relative, value in self.expected.items()
                    if covered(relative.rstrip("/"), names)}
        if found != expected:
            raise Changed(self.changed(sorted(set(found.items()) ^ set(expected.items()))[0][0]))
        self.check()

    def check(self):
        found = self.watching(tree(self.root))
        if found != self.expected:
            raise Changed(self.changed(sorted(set(found.items()) ^ set(self.expected.items()))[0][0]))

    def changed(self, relative):
        return (f"{self.root / relative} changed after setup checked the fleet's inputs (it installs only what the "
                "fleet installer accepted): run setup again, and leave them alone while it runs.")
