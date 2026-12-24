"""Read the fleet installer's payload list, snapshot its manifest and check the installed files."""

import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys

import installer_io
from payload_manifest import ABSENT_PREFIX, MANIFEST_HEADER, parse_manifest

PAYLOAD_MODES = {"-", "0644", "0755"}
# The installer's own directory, subspace-installer/, which every source is relative to.
PACKAGE = Path(__file__).resolve().parents[1]
MANIFEST = "installer-payload.sha256"
LIST = "lib/payload.list"
ROWS = "payload.rows"
# The directories install.sh makes under the application directory beside the payload's own: its tools, its source
# checkouts and their shared files.
INSTALLER_DIRECTORIES = ("bin", "src", "lib", "share")


def list_lines(text):
    """The host payload list grammar: LF, one optional trailing CR, no controls, and column-zero comments."""
    if text.startswith("\ufeff"):
        raise ValueError("Byte-order mark in payload list")
    for number, line in enumerate(text.split("\n"), 1):
        line = line.removesuffix("\r")
        if re.search(r"[\x00-\x1f\x7f-\x9f]", line):
            raise ValueError(f"line {number}: control character in payload list")
        if line and not line.startswith("#"):
            yield number, line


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
    for number, line in list_lines(text):
        words = re.findall(r"[^ ]+", line)
        if (len(words) not in (3, 4) or words[2] not in PAYLOAD_MODES
                or (words[1] == "-") != (words[2] == "-")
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


def read_source(path):
    """path's bytes, or None when it is absent: through one descriptor opened without blocking and checked with fstat
    as a regular file, so a FIFO or directory there is refused before a byte is read. The one reader of payload.list
    and each payload source, whose absence is decided by this open alone."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError(f"Installer payload source is not a regular file: {path}.")
        return stream.read()


def read_payload(base, *, optional):
    """Check the plan and return each distinct source's bytes, or None for an absent optional source.

    With optional=False, omit optional-only sources, as the SSH bundle does for the externally installed skills.
    """
    name = "lib/payload.list"
    listing = read_source(base / name)
    if listing is None:
        raise ValueError(f"The installer payload is incomplete: {name} missing from {base}.")
    entries = parse(listing.decode())
    managed_paths(entries)
    if not any(source == name and not maybe for source, _, _, maybe in entries):
        raise ValueError("The installer payload list must list itself.")
    required = dict.fromkeys(source for source, _, _, maybe in entries if not maybe)
    selected = dict.fromkeys(source for source, _, _, _ in entries if optional or source in required)
    sources = {source: listing if source == name else read_source(base / source) for source in selected}
    if missing := [source for source in required if sources[source] is None]:
        raise ValueError(f"The installer payload is incomplete: {', '.join(missing)} missing from {base}.")
    return sources


def snapshot(base=PACKAGE, *, tree):
    """(The payload plan, its manifest), staging exactly the checked bytes the installer will run and publish."""
    sources = read_payload(base, optional=True)
    entries = parse(sources["lib/payload.list"].decode())
    for source, data in sources.items():
        if data is None:
            continue
        staged = Path(os.path.normpath(tree / source))
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(data)
    rows = [(source, path, mode, "absent" if sources[source] is None else "present")
            for source, path, mode, _ in entries]
    return rows, manifest_text(sources)


def manifest_text(sources):
    """The installer and the reapply helper compare the same ordered record, including absent sources."""
    lines = [MANIFEST_HEADER + "\n"]
    for source, data in sources.items():
        if data is None:
            lines.append(f"{ABSENT_PREFIX}{source}\n")
        else:
            lines.append(f"{hashlib.sha256(data).hexdigest()}  {source}\n")
    return "".join(lines)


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


def listed_rows(listing, manifest):
    """(rows, hashes, absent) for one version: its payload list's bytes, accepted only when their SHA-256 is that
    version's manifest text's own lib/payload.list entry, and when the list names exactly the manifest's sources,
    an absent one only if optional. rows are (source, installed path, mode, present), as staged_rows gives them."""
    hashes, absent = parse_manifest(manifest)
    if hashlib.sha256(listing).hexdigest() != hashes.get(LIST):
        raise ValueError("The payload list does not belong to this manifest.")
    entries = parse(listing.decode())
    managed_paths(entries)
    if ({source for source, *_ in entries} != hashes.keys() | absent or hashes.keys() & absent
            or not all(optional for source, _, _, optional in entries if source in absent)):
        raise ValueError("The payload list does not name its manifest's sources.")
    return [(source, path, mode, source not in absent) for source, path, mode, _ in entries], hashes, absent


def verify_installed(stage, destination):
    hashes, absent = parse_manifest((stage / MANIFEST).read_text())
    verify_rows(staged_rows(stage), hashes, absent, destination)


def verify_rows(rows, hashes, absent, destination):
    """The one rule for an installed payload's files (installed_as) over rows, with the manifest's hashes and absent
    sources: a present source's file holds its hash, an absent one's path is empty. ValueError names the first
    installed path that differs."""
    for source, path, mode, present in rows:
        if path == "-":
            continue
        held = installed_as(destination, path, mode, hashes.get(source, "") if present else None)
        if not held or not present and source not in absent:
            raise ValueError(f"Installed payload differs from the candidate manifest: {path}. Re-run from an unchanged source.")


def installed_as(destination, path, mode, digest):
    """Whether destination/path, in a protected directory, is a root-owned regular file with mode (an octal string)
    whose bytes have SHA-256 digest ("" matches nothing), or with digest None, absent. A link or directory there is
    neither. The directory is checked first (protected_directory): an unprotected one raises ValueError, and a missing
    one FileNotFoundError unless digest is None."""
    installed = destination / path
    protected_directory(installed.parent, missing_ok=digest is None)
    try:
        info = installed.lstat()
    except FileNotFoundError:
        return digest is None
    return (digest is not None and stat.S_ISREG(info.st_mode) and info.st_uid == installer_io.ROOT_UID
            and stat.S_IMODE(info.st_mode) == int(mode, 8)
            and hashlib.sha256(installed.read_bytes()).hexdigest() == digest)


def main(argv):
    try:
        if len(argv) == 3 and argv[0] == "--snapshot":
            stage = Path(argv[1]).absolute()
            rows, manifest = snapshot(tree=stage / "payload/subspace-installer")
            (stage / ROWS).write_text("".join(" ".join(row) + "\n" for row in rows))
            (stage / MANIFEST).write_text(manifest)
            try:
                check_destination(rows, Path(argv[2]))
            except PermissionError as error:
                raise installer_io.unreadable("Cannot check the installer payload destination: cannot read "
                                              f"{error.filename}.") from None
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
