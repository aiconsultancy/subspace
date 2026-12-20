"""Parse the fleet installer's payload list without loading the installer. Standard library only. Run as a program,
it prints the rows to install, as <source> <installed path> <mode>."""

from pathlib import Path
import re
import sys

PAYLOAD_MODES = {"-", "0644", "0755"}
# The installer's own directory, subspace-installer/, which every source is relative to.
PACKAGE = Path(__file__).resolve().parents[1]


def payload_text(text, base):
    """The payload list: text if given, otherwise base's lib/payload.list."""
    return (base / "lib/payload.list").read_bytes().decode("utf-8") if text is None else text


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


def parse(text):
    """(source, installed path, mode, optional) for each entry, skipping blank lines and comments as install.sh's
    read would."""
    entries = []
    for number, line in list_lines(text):
        words = re.findall(r"[^ ]+", line)
        if (len(words) not in (3, 4) or words[2] not in PAYLOAD_MODES
                or (words[1] == "-") != (words[2] == "-")
                or words[3:] not in ([], ["optional"])):
            raise ValueError(f"lib/payload.list line {number}: expected <source> <installed path> <mode> [optional], "
                             "with a mode of 0644 or 0755, or - - for a file the installer reads where it is.")
        entries.append((*words[:3], len(words) == 4))
    return entries


def payload_entries(text=None, *, optional=True, base=PACKAGE):
    """(source, installed path, mode) rows to install: every required entry, and with optional, each optional one
    present under base."""
    return [(source, path, mode) for source, path, mode, maybe in parse(payload_text(text, base))
            if not maybe or optional and (base / source).is_file()]


if __name__ == "__main__":
    try:
        for row in payload_entries():
            print(*row)
    except (OSError, ValueError) as error:
        sys.exit(f"subspace-fleet: {error}")
