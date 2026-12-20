"""The shared installer payload manifest format."""

MANIFEST_HEADER = "# installer-payload v1"
ABSENT_PREFIX = "# absent "


def parse_manifest(text):
    header, _, entries = text.partition("\n")
    if header != MANIFEST_HEADER:
        raise ValueError("Invalid candidate installer manifest.")
    hashes, absent = {}, set()
    for line in entries.splitlines():
        if line.startswith(ABSENT_PREFIX):
            absent.add(line.removeprefix(ABSENT_PREFIX))
        else:
            digest, source = line.split("  ", 1)
            hashes[source] = digest
    return hashes, absent
