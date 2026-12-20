"""Read the fleet installer's payload list, snapshot its manifest and check the installed files."""

import hashlib
import os
from pathlib import Path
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
    """Every path the installer writes under the application directory, normalised: each entry's installed path,
    present or absent, and the manifest it generates (lib/installer-payload.sha256), which no entry may take. Two at
    one path are refused. The one set the snapshot and the destination preflight (check_destination) use."""
    paths = [os.path.normpath(path) for _, path, _, _ in entries if path != "-"] + [f"lib/{MANIFEST}"]
    if repeated := sorted({path for path in paths if paths.count(path) > 1}):
        raise ValueError(f"The installer payload installs more than one entry at {', '.join(repeated)}.")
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


def snapshot(base=PACKAGE, *, tree):
    """(the payload plan, its manifest), staging into tree each distinct present source's bytes exactly as they are
    hashed: read once, staged, hashed. The installer runs, checks and publishes the staged tree alone. Two entries
    at one managed path (managed_paths), the generated manifest's included, are refused before anything is staged."""
    listing = (base / "lib/payload.list").read_bytes()
    entries = parse(listing.decode())
    managed_paths(entries)
    present = {source for source, _, _ in present_entries(entries, True, base)}
    if "lib/payload.list" not in present:
        raise ValueError("The installer payload list must list itself.")
    lines = [MANIFEST_HEADER + "\n"]
    for source in dict.fromkeys(source for source, *_ in entries):
        if source not in present:
            lines.append(f"{ABSENT_PREFIX}{source}\n")
            continue
        data = listing if source == "lib/payload.list" else (base / source).read_bytes()
        # A sibling source (parse allows one leading ../) is staged beside the tree, as it lies beside the installer.
        staged = Path(os.path.normpath(tree / source))
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(data)
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {source}\n")
    rows = [(source, path, mode, "present" if source in present else "absent") for source, path, mode, _ in entries]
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


def targets(stage, destination):
    for row in (stage / ROWS).read_text().splitlines():
        entry, presence = row.rsplit(maxsplit=1)
        if presence not in {"present", "absent"}:
            raise ValueError("Invalid staged payload presence state.")
        (source, path, mode, _), = parse(entry)
        if path != "-":
            yield source, destination / path, int(mode, 8), presence == "present"


def check_destination(stage, destination):
    """Refuse an application directory, payload directory or installer-made directory (INSTALLER_DIRECTORIES) that
    is not a protected directory, or a real directory at a managed file path (every payload file, present or absent,
    and the manifest), before anything is installed. A symlink there is replaced or removed, never followed."""
    protected_directory(destination, missing_ok=True)
    for name in INSTALLER_DIRECTORIES:
        protected_directory(destination / name, missing_ok=True)
    entries = [parse(row.rsplit(maxsplit=1)[0])[0] for row in (stage / ROWS).read_text().splitlines()]
    managed = [destination / path for path in managed_paths(entries)]
    for installed in managed:
        protected_directory(installed.parent, missing_ok=True)
    for installed in managed:
        try:
            directory = stat.S_ISDIR(installed.lstat().st_mode)
        except FileNotFoundError:
            continue
        if directory:
            raise ValueError(f"A directory is in the way of an installer payload file: {installed}.")


def preflight_destination(stage, destination):
    """check_destination, where a dry run without root leaves a path it cannot read to the real run."""
    try:
        check_destination(stage, destination)
    except PermissionError as error:
        raise installer_io.unreadable("Cannot check the installer payload destination: cannot read "
                                      f"{error.filename}.") from None


def verify_installed(stage, destination):
    hashes, absent = parse_manifest((stage / MANIFEST).read_text())
    for source, installed, mode, present in targets(stage, destination):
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
            preflight_destination(stage, Path(argv[2]))
        elif len(argv) == 3 and argv[0] == "--check-destination":
            preflight_destination(Path(argv[1]), Path(argv[2]))
        elif len(argv) == 3 and argv[0] == "--verify-installed":
            verify_installed(Path(argv[1]), Path(argv[2]))
        else:
            raise ValueError("Usage: payload.py [--snapshot STAGE APP | --check-destination STAGE APP | "
                             "--verify-installed STAGE APP]")
    except installer_io.Deferred as deferred:
        print(deferred)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")


if __name__ == "__main__":
    main(sys.argv[1:])
