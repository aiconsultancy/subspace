"""install.sh upgrade --restore FILE: read and check the restore file before the run changes anything.

Only the restore unit passes the option. The file is small, strict JSON:

    {"version": 1, "manifest": "<SHA-256 of the running installer's payload manifest>",
     "stargate": {"repository": "<HTTPS Git URL>", "commit": "<full commit SHA>",
                  "directory": "<the generation's directory name under the installed sources>",
                  "receipt": "<SHA-256 of that generation's build receipt, taken at capture>"}}

It must be a regular file of root's that only root can write, reached through directories of root's that only root
can write, with no link anywhere on the way, and at most LIMIT bytes. Refusals name what is wrong without quoting
the file."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

import engineer_trust
from fleet_sections import stargate_repo
from fleet_validate import COMMIT_SHA, Invalid
import installer_io
import payload
import stargate_source

VERSION = 1
LIMIT = 4096
FIELDS = frozenset({"version", "manifest", "stargate"})
STARGATE_FIELDS = frozenset({"repository", "commit", "directory", "receipt"})
DIGEST = re.compile(r"[0-9a-f]{64}")
DIRECTORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,254}")

MISSING = "The restore file is missing."
UNTRUSTED = ("The restore file is not protected: it must be a regular file of root's that only root can write, "
             "in directories of root's that only root can write, reached through no link.")
MALFORMED = "The restore file is malformed."
OTHER_VERSION = "The restore file is for another installer version."


class Refused(Exception):
    """A restore file the run must not use; str() is one of the fixed sentences above."""


def protected(fd, file_type):
    info = os.fstat(fd)
    if not file_type(info.st_mode) or info.st_uid != installer_io.ROOT_UID or info.st_mode & 0o022:
        raise Refused(UNTRUSTED)


def read(path):
    """The file's bytes, read through pinned directories from installer_io.ROOT_DIRECTORY, each opened without
    following a link and checked as root's own and writable by root alone, as the file itself is."""
    root = installer_io.ROOT_DIRECTORY
    path = Path(path)
    if not path.is_absolute() or os.path.normpath(path) != str(path) or not path.is_relative_to(root):
        raise Refused(MALFORMED)
    parts = path.relative_to(root).parts
    if not parts:
        raise Refused(MALFORMED)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        descriptor = os.open(root, flags)
    except OSError:
        raise Refused(UNTRUSTED) from None
    try:
        protected(descriptor, stat.S_ISDIR)
        for component in parts[:-1]:
            try:
                child = os.open(component, flags, dir_fd=descriptor)
            except FileNotFoundError:
                raise Refused(MISSING) from None
            except OSError:  # ELOOP or ENOTDIR for a link or a file on the way, or no access.
                raise Refused(UNTRUSTED) from None
            os.close(descriptor)
            descriptor = child
            protected(descriptor, stat.S_ISDIR)
        try:
            data, info = installer_io.read_regular(parts[-1], LIMIT, dir_fd=descriptor)
        except FileNotFoundError:
            raise Refused(MISSING) from None
        except installer_io.TooLarge:
            raise Refused(MALFORMED) from None
        except (OSError, installer_io.NotRegular):
            raise Refused(UNTRUSTED) from None
        if info.st_uid != installer_io.ROOT_UID or info.st_mode & 0o022:
            raise Refused(UNTRUSTED)
        return data
    finally:
        os.close(descriptor)


def unique(pairs):
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError("duplicate key")
    return dict(pairs)


def refuse_constant(_name):
    raise ValueError("not JSON")


def parse(data):
    """The checked record: {"manifest": ..., "stargate": {...}}, or Refused(MALFORMED)."""
    try:
        record = json.loads(data.decode("utf-8"), object_pairs_hook=unique, parse_constant=refuse_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Refused(MALFORMED) from None
    if not isinstance(record, dict) or set(record) != FIELDS:
        raise Refused(MALFORMED)
    version, manifest, build = record["version"], record["manifest"], record["stargate"]
    if (type(version) is not int or version != VERSION or not isinstance(manifest, str)
            or not DIGEST.fullmatch(manifest)):
        raise Refused(MALFORMED)
    if (not isinstance(build, dict) or set(build) != STARGATE_FIELDS
            or not all(isinstance(value, str) for value in build.values())):
        raise Refused(MALFORMED)
    repository, commit, directory = build["repository"], build["commit"], build["directory"]
    try:
        canonical = stargate_repo(repository, "Restore Stargate") == repository
    except Invalid:
        canonical = False
    if not canonical or not COMMIT_SHA.fullmatch(commit):
        raise Refused(MALFORMED)
    # A generation of that repository and commit (runtime.PreparedInstall.generation_of), named alone.
    generation = stargate_source.checkout_path(Path("/"), repository, commit).name + "-"
    if (not DIRECTORY.fullmatch(directory) or not directory.startswith(generation)
            or len(directory) == len(generation) or not DIGEST.fullmatch(build["receipt"])):
        raise Refused(MALFORMED)
    return {"manifest": manifest, "stargate": dict(build)}


def running_manifest():
    """The SHA-256 of the manifest install.sh would snapshot from the payload this module was loaded from."""
    sources = payload.read_payload(payload.PACKAGE, optional=True)
    return hashlib.sha256(payload.manifest_text(sources).encode()).hexdigest()


def check(path, manifest):
    record = parse(read(path))
    if record["manifest"] != manifest:
        raise Refused(OTHER_VERSION)
    return record


def build_path(app, build):
    return app / "src" / build["directory"]


def verify_build(app, build, *, bun_asset=None):
    path = build_path(app, build)
    if not os.path.lexists(path):
        raise Invalid("The named Stargate build is missing.")
    try:
        if path.is_symlink():
            raise Invalid("The named Stargate build failed verification.")
        receipt = stargate_source.read_receipt(path, stargate_source.BUILD_RECEIPT,
                                               engineer_trust.INSTALLER_OWNERS)
    except Invalid:
        raise Invalid("The named Stargate build failed verification.") from None
    if hashlib.sha256(receipt.encode()).hexdigest() != build["receipt"]:
        raise Invalid("The Stargate build receipt does not match the restore file.")
    try:
        binary = json.loads(receipt)["bunDigest"]
        if not isinstance(binary, str) or not DIGEST.fullmatch(binary):
            raise ValueError()
        prepared = stargate_source.verify_installed(build["repository"], build["commit"], path,
                                                     bun_digest=binary, published=True)
    except (OSError, Invalid, ValueError, TypeError, KeyError, RecursionError, subprocess.SubprocessError):
        raise Invalid("The named Stargate build failed verification.") from None
    expected = bun_asset if bun_asset is not None else stargate_source.release_row("bun").checksum
    if prepared.bun_asset != expected:
        raise Invalid("The named Stargate build uses a different Bun release.")
    return prepared


def main(argv):
    """Check against the staged manifest or current payload; --build also verifies the installed generation."""
    build = argv[-1:] == ["--build"]
    if build:
        argv = argv[:-1]
    if len(argv) not in (2, 4) or argv[0] != "check" or (len(argv) == 4 and argv[2] != "--manifest"):
        sys.exit("Usage: install_restore.py check FILE [--manifest MANIFEST] [--build]")
    try:
        if len(argv) == 4:
            manifest = hashlib.sha256(Path(argv[3]).read_bytes()).hexdigest()
        else:
            manifest = running_manifest()
    except (OSError, ValueError):
        sys.exit("subspace-fleet: The running installer's payload manifest could not be read.")
    try:
        record = check(argv[1], manifest)
        if build:
            verify_build(installer_io.APP, record["stargate"])
    except (Refused, Invalid) as refused:
        sys.exit(f"subspace-fleet: {refused}")


if __name__ == "__main__":
    main(sys.argv[1:])
