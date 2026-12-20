"""Whether an installer tree may be reapplied: root's alone, its install.sh executable, and the payload file for file.

The installer checks the bootstrap against the payload it is about to install before it changes anything; the Chief
Engineer checks it against the installed payload before a reapply. Both pass run, which runs a command as root and
takes the keywords of installer_io.run: the installer runs as root itself, the Engineer through sudo.
"""

from pathlib import Path
import re
import stat

from payload_manifest import parse_manifest

UNPROTECTED = "installer checkout is not a protected root-owned tree"
NOT_EXECUTABLE = "installer checkout's install.sh is not executable"


class SourceProblem(str):
    """Why a tree cannot be reapplied (repair_source_problem), as its message, with the payload source it names
    (source), if any, for callers that act on which file it was rather than on the message's words."""

    def __new__(cls, message, source=None):
        problem = super().__new__(cls, message)
        problem.source = source
        return problem


INSTALLED_PAYLOAD = "installed payload"


def mismatch(label=INSTALLED_PAYLOAD):
    """The one wording of a checkout that differs from label's payload."""
    return f"installer checkout does not match the {label}"


def modes(paths, run):
    """[(owner, mode)] for paths, or None if stat cannot say."""
    result = run("/usr/bin/stat", "--format=%u %f", "--", *paths, capture=True)
    rows = (result.stdout or "").splitlines()
    if result.returncode or len(rows) != len(paths):
        return None
    found = []
    for row in rows:
        owner, _, raw_mode = row.partition(" ")
        found.append((owner, int(raw_mode, 16) if re.fullmatch(r"[0-9a-f]{1,6}", raw_mode) else 0))
    return found


def root_owned_tree(path, run):
    """Whether root alone can change path: it and every directory above it are root's and writable by nobody else,
    and nothing under it is another account's, writable by others or special. A writable ancestor could replace the
    tree."""
    found = modes((*reversed(path.parents), path), run)
    if found is None or any(owner != "0" or not stat.S_ISDIR(mode) or mode & 0o022 for owner, mode in found):
        return False
    result = run("/usr/bin/find", "-P", path, "(", "!", "-uid", "0", "-o", "-perm", "/022", "-o",
                 "!", "(", "-type", "d", "-o", "-type", "f", ")", ")", "-printf", "unsafe",
                 "-quit", timeout=30, capture=True)
    return result.returncode == 0 and not result.stdout


def repair_source_problem(tree, manifest, run, *, detail=False, label=INSTALLED_PAYLOAD):
    """Why tree cannot be reapplied against manifest, a sha256sum listing of the payload relative to
    subspace-installer/, or None, as a SourceProblem. With detail, a mismatch names the first file that failed, also
    given as its source; the Engineer's reports leave it out."""
    if not root_owned_tree(tree, run):
        return SourceProblem(UNPROTECTED)
    installer = Path(tree) / "subspace-installer"
    entry = modes((installer / "install.sh",), run)
    if entry is None or not stat.S_ISREG(entry[0][1]) or not entry[0][1] & 0o100:
        return SourceProblem(NOT_EXECUTABLE)
    differs = SourceProblem(mismatch(label))
    listing = run("/usr/bin/cat", "--", manifest, capture=True)
    if listing.returncode:
        return differs
    try:
        _, absent = parse_manifest(listing.stdout or "")
    except ValueError:
        return differs
    for source in sorted(absent):
        if run("/usr/bin/test", "!", "-e", installer / source).returncode:
            return SourceProblem(f"{differs}: unexpected {source}", source) if detail else differs
    result = run("/usr/bin/env", "-C", installer, "/usr/bin/sha256sum", "--check", "--strict",
                 "--quiet" if detail else "--status", "-", timeout=30, capture=detail, input=listing.stdout)
    if not result.returncode:
        return None
    failed = re.search(r"^(.+): FAILED", result.stdout or "", re.M) if detail else None
    return SourceProblem(f"{differs}: {failed.group(1)} differs", failed.group(1)) if failed else differs
