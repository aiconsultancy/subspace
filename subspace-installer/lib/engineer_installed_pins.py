"""Installed deployment pins for GitHub fleets that materialise only pins.json.

The current installer owns this file under the installation lock. Its caller supplies
the verified merged commit and pins read from that commit, together with independent
observations of both installed components. This records neither a fetched default
branch nor evidence of files outside pins.json. Never use for a settings change.
A receipt does not establish health or authorise an update. The collector still
needs fresh component observations on the same request.

The record also holds the Subspace manifest digest: the SHA-256 of the installer's
manifest text (payload.manifest_text) for the version installed. A commit names the
source, the digest the files, and several commits can share one digest, so both are
kept. The deploy works the digest out from the commit's Git tree (tree_digest) and
freezes both; install() and installed_subspace() take saved values only.

What a Subspace version check proves (install, installed_subspace): the files its
manifest names, each at its installed path with the root owner, its mode and its
hash, from the version's own payload list, accepted only through that manifest.
install.sh writes each file to a temporary name (the path and a random suffix, which
is no managed path and changes no answer) and renames it, file by file, without
flushing it: an interrupted update leaves a mixed tree, and a power cut may leave a
damaged file, which is unknown when the captured version lists it. It
does not cover the links install.sh makes (bin/subspace-github and
/usr/local/bin/subspace-fleetctl), the downloaded release binaries and their
records, or share/impeccable: those are the restore unit's. Matching files do not
prove that an installation finished, since install.sh renders settings and restarts
services afterwards: never skip the installer run, or call a restore complete, on
this alone. Files only another version listed may remain, as the installer never
removes what its list no longer names.
"""

from enum import Enum
import hashlib
import json
import os
from pathlib import Path
import stat
from types import MappingProxyType
from typing import NamedTuple

from durable_file import sync_directory, write_durable
from engineer_declare import State, pins
from engineer_model import APP, ETC
from engineer_trust import INSTALLER_OWNERS, read_trusted
from fleet_validate import COMMIT_SHA
from git_source import remote_key
from github_policy import github_repository_key
import installer_io
import payload

INSTALLED = ETC / "engineer" / "installed-deployment.json"
COMPONENTS = ("stargate", "subspace")
DIGEST_LENGTH = 64
MANIFEST_LIMIT = 1024 * 1024  # bytes of an installed manifest (engineer_reapply_unit.MAX_MANIFEST_BYTES)


class LocalPins(NamedTuple):
    repository: str
    commit: str
    components: MappingProxyType  # read-only {name: (canonical origin, commit)} of each installed pin
    manifest: str  # the Subspace manifest digest (the module docstring)


class SubspaceVersion(NamedTuple):
    """A saved Subspace version, as the recovery point keeps it: its manifest digest, the manifest's text and the
    bytes of its lib/payload.list, each accepted only through the one before it."""
    digest: str
    manifest: str
    listing: bytes


class Installed(Enum):
    """Which saved Subspace version is on disk (installed_subspace)."""
    CAPTURED = "captured"
    APPLIED = "applied"
    MIXED = "mixed"  # file by file, each one version's or the other's: for a restore only
    INDISTINCT = "indistinct"  # the two saved versions have one digest, and the disk holds it
    UNKNOWN = "unknown"


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate deployment field")
    return result


def digest_text(value):
    return type(value) is str and len(value) == DIGEST_LENGTH and all(c in "0123456789abcdef" for c in value)


def selection(repository, commit, entries, manifest):
    origin = remote_key(repository)
    if (origin is None or not github_repository_key(origin) or type(commit) is not str or not COMMIT_SHA.fullmatch(commit)
            or type(entries) is not dict or set(entries) != set(COMPONENTS) or not digest_text(manifest)):
        raise ValueError("Unrecognised deployment selection")
    components = {}
    for name in COMPONENTS:
        pin = pins(name, entries)
        if pin.state is not State.PIN or not pin.repo or not (key := remote_key(pin.repo)):
            raise ValueError("Invalid deployment pin")
        components[name] = (key, pin.commit)
    return LocalPins(origin, commit, MappingProxyType(components), manifest)


def parse(text):
    try:
        return json.loads(text, object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise ValueError("Invalid deployment JSON") from None


def record(local):
    return {"repository": local.repository, "commit": local.commit, "manifest": local.manifest,
            "pins": {name: {"repository": github_repository_key(repo), "commit": commit}
                     for name, (repo, commit) in local.components.items()}}


def tree_digest(tree):
    """The Subspace manifest digest of a commit, for the deploy side: from tree, a directory holding that commit's
    exact Git tree, which the caller proves is the commit's. Read-only."""
    sources = payload.read_payload(Path(tree) / "subspace-installer", optional=True)
    return hashlib.sha256(payload.manifest_text(sources).encode()).hexdigest()


def install(repository, commit, pins_text, observed, *, manifest, listing, app=APP, path=INSTALLED):
    """Inside the installer's exclusive section, after verifying the installed pair. manifest is the digest the
    deploy's intent froze and listing that version's lib/payload.list: the record is written only when the installed
    manifest has exactly that digest and every file it names is installed as it says (the module docstring), one
    whole version, never a mixed tree, and both observed components match the pins. Only the first read of the
    installed manifest can raise OSError; any difference after it, an unreadable payload file included, raises
    ValueError. Nothing is written."""
    local = selection(repository, commit, parse(pins_text), manifest)
    verify_components(local, observed)
    text, _ = installed_manifest(app)
    if hashlib.sha256(text.encode()).hexdigest() != manifest:
        raise ValueError("The installed manifest is another version")
    if installed_subspace(*(SubspaceVersion(manifest, text, listing),) * 2, app=app) is not Installed.INDISTINCT:
        raise ValueError("The installed payload is not that version")
    persist(path, local)


def installed_manifest(app):
    """The installed manifest's text, read through one descriptor of a root-owned 0644 regular file in a protected
    directory, with the identity it was read from."""
    path = Path(app) / "lib" / payload.MANIFEST
    payload.protected_directory(path.parent)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != installer_io.ROOT_UID
                or stat.S_IMODE(info.st_mode) != 0o644 or info.st_size > MANIFEST_LIMIT):
            raise ValueError("Untrusted installed manifest")
        return stream.read(MANIFEST_LIMIT + 1).decode(), signature(info)


def signature(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode, info.st_uid


def snapshot(paths, app):
    """Each installed path's lstat signature, None when absent: a change between two is a change while reading."""
    found = {}
    for path in paths:
        try:
            found[path] = signature((Path(app) / path).lstat())
        except FileNotFoundError:
            found[path] = None
    return found


def files(version):
    """{installed path: (mode, digest or None for absent)} of a SubspaceVersion whose manifest and list belong to
    its digest (payload.listed_rows); ValueError otherwise."""
    if hashlib.sha256(version.manifest.encode()).hexdigest() != version.digest:
        raise ValueError("The saved manifest does not belong to its digest")
    rows, hashes, _ = payload.listed_rows(version.listing, version.manifest)
    return {path: (mode, hashes[source] if present else None) for source, path, mode, present in rows if path != "-"}


def holds(app, path, mode, digest):
    """payload.installed_as, with a missing directory on the way meaning this path does not hold that file."""
    try:
        return payload.installed_as(Path(app), path, mode, digest)
    except FileNotFoundError:
        return False


def installed_subspace(captured, applied, app=APP):
    """Which saved SubspaceVersion is on disk, file by file, through payload.installed_as:
    - CAPTURED (APPLIED): the manifest file and every path that version installs are that version's;
    - INDISTINCT: the two share a digest (and so a manifest and list) and the disk holds it;
    - MIXED: the manifest file is either version's, and every path the captured version installs is, on its own,
      exactly the captured or the applied one (content, mode and owner), or absent where the applied version has
      none: an update interrupted between files. Only a restore may accept it; install() and a capture baseline need
      one version;
    - UNKNOWN: anything else, even one file the captured version lists: unreadable, a foreign byte, mode or owner, a
      link or directory in its place, a saved manifest or list that does not belong to its digest, or a change while
      reading.
    A path only the other version installs is not checked for a whole version, and a path only the applied version
    installs is not checked for MIXED: the installer never removes what its list does not name, so a rollback can
    leave a file there, and a leftover, damaged or linked file at such a path changes no answer. A restore never
    writes it; the restore unit deals with it. It reads the installed files only, never Git, the network, settings
    or the installed record, and writes nothing."""
    try:
        versions = (files(captured), files(applied))
        paths = sorted({*versions[0], *versions[1]})
        before = snapshot(paths, app), installed_manifest(app)
        on_disk = [version.manifest == before[1][0] for version in (captured, applied)]
        matches = [{path for path, (mode, digest) in found.items() if holds(app, path, mode, digest)}
                   for found in versions]
        if snapshot(paths, app) != before[0] or installed_manifest(app) != before[1]:
            return Installed.UNKNOWN  # Changed while it was read.
    except (OSError, ValueError):
        return Installed.UNKNOWN
    whole = [on_disk[index] and matches[index] == versions[index].keys() for index in (0, 1)]
    if captured.digest == applied.digest:
        return Installed.INDISTINCT if whole[0] and whole[1] else Installed.UNKNOWN
    if whole[0] or whole[1]:
        return Installed.CAPTURED if whole[0] else Installed.APPLIED
    absent = {path for path in paths if before[0][path] is None}
    if any(on_disk) and all(path in matches[0] or path in matches[1]
                            or path in absent and not (path in versions[0] and path in versions[1])
                            for path in versions[0]):
        return Installed.MIXED
    return Installed.UNKNOWN


def verify_components(local, observed):
    if any(observed.get(name) != pair for name, pair in local.components.items()):
        raise ValueError("Installed components do not match deployment pins")


def persist(path, local: LocalPins):
    # Only canonical public-format repository names and commits, no credentials.
    # The Engineer needs read access through its protected parent directory.
    write_durable(path, json.dumps(record(local), sort_keys=True) + "\n", 0o644)


def decode(row):
    local = selection(row["repository"], row["commit"], row["pins"], row["manifest"])
    if record(local) != row:
        raise ValueError("Non-canonical deployment receipt")
    return local


def capture(*, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Strict, for a restore: None only for a proved absence (a missing leaf in an existing trusted installation);
    an unreadable, untrusted or malformed receipt raises ValueError."""
    return load(path, owners, require_parent=True)


def load(path, owners, *, require_parent):
    text, why = read_trusted(path, owners, require_parent=require_parent)
    if why:
        raise ValueError(f"Cannot establish deployment receipt: {why}")
    if text is None:
        return None
    try:
        return decode(parse(text))
    except (ValueError, KeyError, TypeError):
        raise ValueError("Invalid deployment receipt") from None


def read(*, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Tolerant, for display only: None for an absent receipt and for every failure, so never evidence for a restore.
    Reading the local receipt does not prove that the fleet runs those pins."""
    try:
        return load(path, owners, require_parent=False)
    except ValueError:
        return None


def restore(repository, before, applied, observed, *, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Under exclusive installation locks, after restoring and probing both components.

    before and applied are from the bound recovery point and write intent respectively, each
    with its manifest digest: a restore uses only these saved values. Only the installer's
    pins receipt is materialised here. Never touch a Git checkout. An absent before holds no
    pins to check the components against: for absence the caller proves the components'
    rollback separately, and this only removes the receipt.
    Retrying a lost reply must also flush the directory before reporting success.
    """
    try:
        for local in (applied,) if before is None else (before, applied):
            if (type(local) is not LocalPins or local.repository != remote_key(repository)
                    or decode(record(local)) != local):
                raise ValueError("Unrecognised deployment origin or pins")
    except (AttributeError, KeyError, TypeError):
        raise ValueError("Invalid recovery pins") from None
    if before is not None:
        verify_components(before, observed)
    current = capture(path=path, owners=owners)
    if current == before:
        sync_directory(path.parent)
    elif current != applied:
        raise ValueError("Unexpected deployment during recovery")
    elif before is None:
        path.unlink()
        sync_directory(path.parent)
    else:
        persist(path, before)
    if capture(path=path, owners=owners) != before:
        raise ValueError("Cannot confirm restored deployment")
