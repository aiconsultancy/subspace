"""Read the fleet installer's payload list, snapshot its manifest and check the installed files."""

import hashlib
import os
from pathlib import Path, PurePosixPath
import stat
import sys

import installer_io
from payload_manifest import ABSENT_PREFIX, MANIFEST_HEADER, parse_manifest

PAYLOAD_MODES = {"-", "0644", "0755"}
# The installer's own directory, subspace-installer/, which every source is relative to.
PACKAGE = Path(__file__).resolve().parents[1]
MANIFEST = "installer-payload.sha256"
ROWS = "payload.rows"
# The directories install.sh makes under the application directory beside the payload's own: its tools, its source
# checkouts and their shared files.
INSTALLER_DIRECTORIES = ("bin", "src", "lib", "share")


def payload_text(text, base):
    """The payload list: text if given, otherwise base's lib/payload.list."""
    return (base / "lib/payload.list").read_text() if text is None else text


def normal(path, *, sibling=False):
    """Whether path is relative and already normalised (os.path.normpath gives it back), with one leading ../ allowed
    for a sibling source (sibling), such as ../agent-skills/: then nothing it names leaves its tree or the
    application directory."""
    inner = path.removeprefix("../") if sibling else path
    return os.path.normpath(path) == path and not os.path.isabs(path) and not inner.startswith("..")


def parse(text):
    """(source, installed path, mode, optional) for each entry, skipping blank lines and comments as install.sh's
    read would. Every path is normal(), a source sibling or not."""
    entries = []
    for number, line in enumerate(text.splitlines(), 1):
        words = line.split()
        if not words or words[0].startswith("#"):
            continue
        if (len(words) not in (3, 4) or words[2] not in PAYLOAD_MODES or (words[1] == "-") != (words[2] == "-")
                or words[3:] not in ([], ["optional"])):
            raise ValueError(f"lib/payload.list line {number}: expected <source> <installed path> <mode> [optional], "
                             "with a mode of 0644 or 0755, or - - for a file the installer reads where it is.")
        if not normal(words[0], sibling=True) or words[1] != "-" and not normal(words[1]):
            raise ValueError(f"lib/payload.list line {number}: a source or installed path is not normalised or "
                             "leaves its tree.")
        entries.append((*words[:3], len(words) == 4))
    return entries


def managed_paths(entries):
    """Every file the installer writes under the application directory: each entry's installed path, present or
    absent, and the manifest it generates (lib/installer-payload.sha256). Refused: two at one path, and a file where
    a directory is needed: an installer directory (INSTALLER_DIRECTORIES) or the parent of another managed path. The
    one set the snapshot and the destination check use."""
    paths = [path for _, path, _, _ in entries if path != "-"] + [f"lib/{MANIFEST}"]
    if repeated := sorted({path for path in paths if paths.count(path) > 1}):
        raise ValueError(f"The installer payload installs more than one entry at {', '.join(repeated)}.")
    directories = {*INSTALLER_DIRECTORIES, *(str(parent) for path in paths for parent in PurePosixPath(path).parents)}
    if conflicts := sorted(directories.intersection(paths)):
        raise ValueError(f"The installer payload installs a file where it needs a directory: {', '.join(conflicts)}.")
    return paths


def payload_entries(text=None, *, optional=True, base=PACKAGE):
    """(source, installed path, mode) rows to install: every required entry, refused if it is not a file under base,
    and with optional, each optional one present."""
    return present_entries(parse(payload_text(text, base)), optional, base)


def present_entries(entries, optional, base):
    missing = [source for source, _, _, maybe in entries if not maybe and not (base / source).is_file()]
    if missing:
        raise ValueError(f"The installer payload is incomplete: {', '.join(missing)} missing from {base}.")
    return [(source, path, mode) for source, path, mode, maybe in entries
            if not maybe or optional and (base / source).is_file()]


def read_source(path):
    """path's bytes, or None when it is absent: through one descriptor opened without blocking and checked with fstat
    as a regular file, so a FIFO or directory there is refused before a byte is read. The one reader of payload.list
    and each payload source (snapshot), whose absence is decided by this open alone."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError(f"Installer payload source is not a regular file: {path}.")
        return stream.read()


def snapshot(base=PACKAGE, *, tree):
    """(the payload plan, its manifest): each distinct source read once (read_source), then, only once every required
    one is there, staged into tree with exactly the bytes hashed. The installer runs, checks and publishes the staged
    tree alone. The plan's managed paths (managed_paths) are checked before anything is read or staged."""
    listing = read_source(base / "lib/payload.list")
    if listing is None:
        raise ValueError(f"The installer payload is incomplete: lib/payload.list missing from {base}.")
    entries = parse(listing.decode())
    managed_paths(entries)
    sources = {source: listing if source == "lib/payload.list" else read_source(base / source)
               for source in dict.fromkeys(source for source, *_ in entries)}
    if missing := [source for source, _, _, optional in entries if not optional and sources[source] is None]:
        raise ValueError(f"The installer payload is incomplete: {', '.join(missing)} missing from {base}.")
    if "lib/payload.list" not in sources:
        raise ValueError("The installer payload list must list itself.")
    lines = [MANIFEST_HEADER + "\n"]
    for source, data in sources.items():
        if data is None:
            lines.append(f"{ABSENT_PREFIX}{source}\n")
            continue
        # A sibling source (parse allows one leading ../) is staged beside the tree, as it lies beside the installer.
        staged = Path(os.path.normpath(tree / source))
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(data)
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {source}\n")
    rows = [(source, path, mode, "absent" if sources[source] is None else "present")
            for source, path, mode, _ in entries]
    return rows, "".join(lines)


def protected_directory(path, *, missing_ok=False):
    """Never install through a symlink or a directory another account can replace or modify."""
    if not path.is_absolute():
        raise ValueError(f"Installer payload directory must be absolute: {path}.")
    for parent in reversed((path, *path.parents)):
        if not parent.is_relative_to(installer_io.ROOT_DIRECTORY):
            continue
        try:
            info = parent.lstat()
        except FileNotFoundError:
            if missing_ok:
                return
            raise
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != installer_io.ROOT_UID or info.st_mode & 0o022:
            raise ValueError(f"Installer payload directory is not protected: {parent}.")


def staged_rows(stage):
    """The plan snapshot wrote to stage (ROWS): (source, installed path, mode, present) for each row."""
    rows = []
    for row in (stage / ROWS).read_text().splitlines():
        entry, presence = row.rsplit(maxsplit=1)
        if presence not in {"present", "absent"}:
            raise ValueError("Invalid staged payload presence state.")
        (source, path, mode, _), = parse(entry)
        rows.append((source, path, mode, presence == "present"))
    return rows


def check_destination(rows, destination):
    """Refuse an application directory, payload directory or installer-made directory (INSTALLER_DIRECTORIES) that
    is not a protected directory, or a real directory at a managed file path (every payload file of rows, the plan,
    present or absent, and the manifest), before anything is installed. A symlink there is replaced or removed, never
    followed."""
    protected_directory(destination, missing_ok=True)
    for name in INSTALLER_DIRECTORIES:
        protected_directory(destination / name, missing_ok=True)
    managed = [destination / path for path in managed_paths(rows)]
    for installed in managed:
        protected_directory(installed.parent, missing_ok=True)
    for installed in managed:
        try:
            directory = stat.S_ISDIR(installed.lstat().st_mode)
        except FileNotFoundError:
            continue
        if directory:
            raise ValueError(f"A directory is in the way of an installer payload file: {installed}.")


def preflight_destination(rows, destination):
    """check_destination, where a dry run without root leaves a path it cannot read to the real run."""
    try:
        check_destination(rows, destination)
    except PermissionError as error:
        raise installer_io.unreadable("Cannot check the installer payload destination: cannot read "
                                      f"{error.filename}.") from None


def verify_installed(stage, destination):
    hashes, absent = parse_manifest((stage / MANIFEST).read_text())
    for source, path, mode, present in staged_rows(stage):
        if path == "-":
            continue
        installed, mode = destination / path, int(mode, 8)
        protected_directory(installed.parent, missing_ok=not present)
        try:
            info = installed.lstat()
        except FileNotFoundError:
            if not present and source in absent:
                continue
        else:
            if (present and stat.S_ISREG(info.st_mode) and info.st_uid == installer_io.ROOT_UID
                    and stat.S_IMODE(info.st_mode) == mode
                    and hashlib.sha256(installed.read_bytes()).hexdigest() == hashes.get(source)):
                continue
        path = installed.relative_to(destination)
        raise ValueError(f"Installed payload differs from the candidate manifest: {path}. Re-run from an unchanged source.")


def main(argv):
    try:
        if len(argv) == 3 and argv[0] == "--snapshot":
            stage = Path(argv[1]).absolute()
            rows, manifest = snapshot(tree=stage / "payload/subspace-installer")
            (stage / ROWS).write_text("".join(" ".join(row) + "\n" for row in rows))
            (stage / MANIFEST).write_text(manifest)
            preflight_destination(rows, Path(argv[2]))
        elif len(argv) == 3 and argv[0] == "--verify-installed":
            verify_installed(Path(argv[1]), Path(argv[2]))
        else:
            raise ValueError("Usage: payload.py [--snapshot STAGE APP | --verify-installed STAGE APP]")
    except installer_io.Deferred as deferred:
        print(deferred)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")


if __name__ == "__main__":
    main(sys.argv[1:])
