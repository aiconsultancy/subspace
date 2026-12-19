"""Parse the fleet installer's payload list without loading the installer. Standard library only."""

from pathlib import Path
import sys

PAYLOAD_MODES = {"-", "0644", "0755"}


def payload_entries(text=None):
    """(source, installed path, mode) rows, skipping blank lines and comments as install.sh does."""
    text = Path(__file__).with_name("payload.list").read_text() if text is None else text
    entries = []
    for number, line in enumerate(text.splitlines(), 1):
        words = line.split()
        if not words or words[0].startswith("#"):
            continue
        if len(words) != 3 or words[2] not in PAYLOAD_MODES or (words[1] == "-") != (words[2] == "-"):
            raise ValueError(f"lib/payload.list line {number}: expected <source> <installed path> <mode>, with a mode "
                             "of 0644 or 0755, or - - for a file the installer reads where it is.")
        entries.append(tuple(words))
    return entries


if __name__ == "__main__":
    try:
        for row in payload_entries():
            print(*row)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")
