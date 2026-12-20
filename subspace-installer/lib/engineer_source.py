"""Whether an installer tree may be reapplied: root's alone, its install.sh executable, and the payload file for file.

The installer checks the bootstrap against the payload it is about to install before it changes anything; the Chief
Engineer checks it against the installed payload before a reapply. Both pass run, which runs a command as root and
takes the keywords of run() below: the installer runs as root itself, the Engineer through sudo. Standard library only.
"""

from pathlib import Path
import re
import stat
import subprocess

UNPROTECTED = "installer checkout is not a protected root-owned tree"
NOT_EXECUTABLE = "installer checkout's install.sh is not executable"
MISMATCH = "installer checkout does not match the installed payload"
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


def run(*args, timeout=8, capture=False, input=None):
    """Run a command directly; launch failures and timeouts are exit status 125."""
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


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


def repair_source_problem(tree, manifest, run, *, detail=False):
    """Why tree cannot be reapplied against manifest, a sha256sum listing of the payload relative to
    subspace-installer/, or None. With detail, a mismatch names the first file that failed; the Engineer's reports
    leave it out."""
    if not root_owned_tree(tree, run):
        return UNPROTECTED
    installer = Path(tree) / "subspace-installer"
    entry = modes((installer / "install.sh",), run)
    if entry is None or not stat.S_ISREG(entry[0][1]) or not entry[0][1] & 0o100:
        return NOT_EXECUTABLE
    listing = run("/usr/bin/cat", "--", manifest, capture=True)
    if listing.returncode:
        return MISMATCH
    try:
        _, absent = parse_manifest(listing.stdout or "")
    except ValueError:
        return MISMATCH
    for source in sorted(absent):
        if run("/usr/bin/test", "!", "-e", installer / source).returncode:
            return f"{MISMATCH}: unexpected {source}" if detail else MISMATCH
    result = run("/usr/bin/env", "-C", installer, "/usr/bin/sha256sum", "--check", "--strict",
                 "--quiet" if detail else "--status", "-", timeout=30, capture=detail, input=listing.stdout)
    if not result.returncode:
        return None
    failed = re.search(r"^(.+): FAILED", result.stdout or "", re.M) if detail else None
    return f"{MISMATCH}: {failed.group(1)} differs" if failed else MISMATCH
