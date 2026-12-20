"""Parse the fleet installer's payload list without loading the installer. Standard library only. Run as a program,
it prints the rows to install or the manifest; --verify-installed checks the installed bytes before publication."""

import hashlib
from pathlib import Path
import sys

PAYLOAD_MODES = {"-", "0644", "0755"}
# The installer's own directory, subspace-installer/, which every source is relative to.
PACKAGE = Path(__file__).resolve().parents[1]


def payload_text(text, base):
    """The payload list: text if given, otherwise base's lib/payload.list."""
    return (base / "lib/payload.list").read_text() if text is None else text


def parse(text):
    """(source, installed path, mode, optional) for each entry, skipping blank lines and comments as install.sh's
    read would."""
    entries = []
    for number, line in enumerate(text.splitlines(), 1):
        words = line.split()
        if not words or words[0].startswith("#"):
            continue
        if (len(words) not in (3, 4) or words[2] not in PAYLOAD_MODES or (words[1] == "-") != (words[2] == "-")
                or words[3:] not in ([], ["optional"])):
            raise ValueError(f"lib/payload.list line {number}: expected <source> <installed path> <mode> [optional], "
                             "with a mode of 0644 or 0755, or - - for a file the installer reads where it is.")
        entries.append((*words[:3], len(words) == 4))
    return entries


def payload_entries(text=None, *, optional=True, base=PACKAGE):
    """(source, installed path, mode) rows to install: every required entry, refused if it is not a file under base,
    and with optional, each optional one present."""
    entries = parse(payload_text(text, base))
    missing = [source for source, _, _, maybe in entries if not maybe and not (base / source).is_file()]
    if missing:
        raise ValueError(f"The installer payload is incomplete: {', '.join(missing)} missing from {base}.")
    return [(source, path, mode) for source, path, mode, maybe in entries
            if not maybe or optional and (base / source).is_file()]


def candidate_manifest(base=PACKAGE):
    text = payload_text(None, base)
    present = {source for source, _, _ in payload_entries(text, base=base)}
    return "# installer-payload v1\n" + "".join(
        f"{hashlib.sha256((base / source).read_bytes()).hexdigest()}  {source}\n" if source in present
        else f"# absent {source}\n" for source, *_ in parse(text))


def verify_installed(manifest, destination, copied, base=PACKAGE):
    lines = manifest.read_text().splitlines()
    if not lines or lines[0] != "# installer-payload v1":
        raise ValueError("Invalid candidate installer manifest.")
    hashes = {source: digest for digest, source in (line.split("  ", 1) for line in lines[1:] if not line.startswith("#"))}
    listing = (base / "lib/payload.list").read_bytes()
    if hashes.get("lib/payload.list") != hashlib.sha256(listing).hexdigest():
        raise ValueError("The installer payload list changed during installation.")
    copied_sources = {line.split()[0] for line in copied.splitlines() if line.strip()}
    for source, path, _, optional in parse(listing.decode()):
        if path == "-" or optional and source not in copied_sources and f"# absent {source}" in lines:
            continue  # This payload did not install the optional file or source-only input.
        installed = destination / path
        if not installed.is_file() or hashlib.sha256(installed.read_bytes()).hexdigest() != hashes.get(source):
            raise ValueError(f"Installed payload differs from the candidate manifest: {path}. Re-run from an unchanged source.")


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--manifest"]:
            print(candidate_manifest(), end="")
        elif len(sys.argv) == 4 and sys.argv[1] == "--verify-installed":
            verify_installed(Path(sys.argv[2]), Path(sys.argv[3]), sys.stdin.read())
        else:
            for row in payload_entries():
                print(*row)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")
