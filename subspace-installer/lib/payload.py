"""Parse the fleet installer's payload list without loading the installer. Standard library only.

    python3 payload.py              the rows to install, as <source> <installed path> <mode>
    python3 payload.py --missing    the optional sources that are absent, one per line
"""

from pathlib import Path
import sys

PAYLOAD_MODES = {"-", "0644", "0755"}


# The installer's own directory, subspace-installer/, which every source is relative to.
PACKAGE = Path(__file__).resolve().parents[1]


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
    """(source, installed path, mode) rows to install: every required entry, and with optional, each optional one
    present under base."""
    text = (base / "lib/payload.list").read_text() if text is None else text
    return [(source, path, mode) for source, path, mode, maybe in parse(text)
            if not maybe or optional and (base / source).is_file()]


def missing(text=None, *, base=PACKAGE):
    text = (base / "lib/payload.list").read_text() if text is None else text
    return [source for source, _, _, maybe in parse(text) if maybe and not (base / source).is_file()]


if __name__ == "__main__":
    try:
        for row in ([name] for name in missing()) if sys.argv[1:] == ["--missing"] else payload_entries():
            print(*row)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")
