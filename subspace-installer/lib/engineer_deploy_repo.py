"""Prepare a deployment repository's update as one commit on an Engineer branch: its pins moved with its own
scripts/update-pins.py, the deployment template files it still holds as scaffolded refreshed from the new Subspace
pin, its agent kit synced with its own scripts/agent-kit.py, and the settings an update keeps made explicit. No
service loads it yet.

The repository's scripts and checks are its own code: they run through the caller's sandboxed check runner
(engineer_checks.run_check), in a scratch copy of files with no Git metadata. The Engineer's Git reads only its own
bare store and an index outside the scratch area, so nothing a script writes can configure the Git that commits its
result, and the scratch copy is checked to be the same directory after every script. Every input is a full commit
and the commit is reproducible: a rerun of the same inputs makes the same commit on the same branch, so its pull
request is found again, never made twice.
"""

from collections.abc import Callable, Mapping
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, replace
from functools import partial
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import tempfile
from types import MappingProxyType
from typing import NamedTuple

from engineer_checks import MANIFEST, MANIFEST_BYTES, Check, CheckReceipt, check_root, parse_checks
from engineer_compare import TEMPLATE
from engineer_git import (FILE_MODES, MAX_BLOB, REGULAR, Result, commit_entry, commit_file, git, git_mode,
                          git_output, object_id, read_entry, require_commit)
from engineer_paths import (Absent, Obstructed, UnsafePath, check_regular_tree, create_new, open_existing, remove,
                            remove_directory)
from engineer_plans import digest
from engineer_systemd import command, pair_lifetime, run_transient
from engineer_update_policy import set_default_at
from fleet_validate import COMMIT_SHA

COMPONENTS = ("subspace", "stargate")
PINS = "pins.json"
FLEET_INPUTS = "fleet/fleet.json"
SCRIPT_SECONDS = 300
# OWNER/NAME, where NAME gives update-pins.py's variable name (pins_url_variable): no dots.
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/(?P<name>[A-Za-z0-9][A-Za-z0-9_-]*)")
NO_SETTINGS = MappingProxyType({})
IGNORED = "the deployment's .gitignore leaves it out, so it would not be committed"
OFFLINE = "A deployment update check runs offline."

# A deployment script's run, in its unit: the script ("$@"), then what it made in the projection (owned by the
# unit's dynamic user, group-readable under the unit's UMask=0007) given to the check group ($0), so the Engineer
# can take it back. Only directories and singly linked regular files are touched, so a hard link to a file outside
# keeps that file as it was, and chgrp -h never follows a link; the Engineer refuses links, and anything else, when
# it takes the projection back.
GIVE_BACK = (
    '"$@"; status=$?; '
    'find deployment -user "$(id -u)" -type f -links 1 -exec chmod g+rX -- {} + || status=125; '
    'find deployment -user "$(id -u)" -type d -exec chmod g+rwx -- {} + || status=125; '
    r'find deployment -user "$(id -u)" \( -type d -o -type f -links 1 \) -exec chgrp -h -- "$0" {} + || status=125; '
    'exit $status'
)


RECLAIM_SECONDS = 60
# A deployment tree's bounds. MAX_BLOB still bounds every file read as text or JSON, and every file a script writes;
# a file the update leaves untouched may be larger. The planner is the tighter bound: its MemoryMax is RAM/8 (256 MiB
# to 4 GiB, engineer_install.supervisor_memory_mib) with no swap, the tmpfs pages it writes count against it, and Git
# reads a blob whole. An update holds up to three copies of the tree in that scratch at once (a script's projection
# and the checks' export; in a repair, its export, the repair's copy and its record), so 3 x 128 MiB fits a 4 GiB
# VM's 512 MiB planner with room for its own work, and a 32 MiB file is a quarter of that tree.
DEPLOYMENT_FILE_BYTES = 32 << 20
DEPLOYMENT_TREE_BYTES = 128 << 20
COPY_CHUNK = 1 << 20
# What the agent kit is given of the new Subspace pin: one commit, its trees, every file under KIT_BLOB_LIMIT bytes
# anywhere (so a later release's kit that reads a small file elsewhere still works), and every file under KIT_ROOT
# whatever its size. Nothing more is fetched later: another file fails closed, offline (UNPROVIDED).
KIT_ROOT = "agent-skills"
KIT_BLOB_LIMIT = 64 << 10
# The work store's own upload-pack, allowed to serve a filtered and exact fetch to this one local fetch only.
LOCAL_UPLOAD_PACK = "git -c uploadpack.allowFilter=true -c uploadpack.allowAnySHA1InWant=true upload-pack"
UNPROVIDED = ("the release's agent kit reads {path}, which this planner does not provide: it gives the kit only files "
              "under {limit} bytes and everything under {root}/. Update the Chief Engineer before this release.")


def reclaim_as_root(path, *, spawn=subprocess.Popen, run=command):
    """Remove path, which a killed script's dynamic user may have left holding directories only it could open, in a
    root unit that can write nothing but path's parent, follows no link and stays on path's filesystem. spawn and
    run must reach the system manager as root: the update service passes its sudo launchers."""
    properties = ("ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "PrivateDevices=yes",
                  "PrivateNetwork=yes", "CapabilityBoundingSet=CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER",
                  f"ReadWritePaths={path.parent}", *pair_lifetime(path))
    outcome = run_transient("subspace-engineer-reclaim", properties,
                            ("/usr/bin/rm", "-rf", "--one-file-system", "--", str(path)), RECLAIM_SECONDS,
                            spawn=spawn, run=run)
    return outcome.status == "exited" and outcome.exit_code == 0


class DeployRepoError(RuntimeError):
    """The update cannot be prepared from these inputs; receipt is the failed script's CheckReceipt, if one failed,
    and cleanup what else failed meanwhile: reclaiming the scratch area (DeploymentStore.reclaiming)."""

    def __init__(self, message, receipt=None, cleanup=()):
        super().__init__(message)
        self.receipt = receipt
        self.cleanup = list(cleanup)


class WriterUnconfirmed(DeployRepoError):
    """Only the supervisor can safely reclaim this invocation after stopping all writers."""


checked_git = partial(git_output, error=DeployRepoError)


class Pin(NamedTuple):
    """A pin to move to: a full commit and the release tag that names it, "" for an untagged commit (such as a
    fork's integrated commit), which moves by its commit."""
    commit: str
    release: str = ""

    @classmethod
    def of(cls, commit, release=""):
        """The Pin, refused unless commit is a full SHA and release a string: the one check of a pin's shape."""
        if not (isinstance(commit, str) and COMMIT_SHA.fullmatch(commit) and isinstance(release, str)):
            raise DeployRepoError("a pin needs a full commit SHA and a string release tag")
        return cls(commit, release)


class Pinned(NamedTuple):
    """One component's entry in pins.json: the repository it comes from and its pin."""
    repository: str
    pin: Pin


class Move(NamedTuple):
    """The pin each component moves to; Move.of checks both."""
    subspace: Pin
    stargate: Pin

    @classmethod
    def of(cls, subspace, stargate):
        return cls(Pin.of(*subspace), Pin.of(*stargate))


@dataclass(frozen=True)
class Prepared:
    """What prepare() made: the Engineer branch and its head commit, the paths changed since the base, the template
    files left for review and why, the settings made explicit, each receipt (scripts, then checks), and the pull
    request's title and body."""
    branch: str
    base: str
    commit: str
    changed: tuple[str, ...]
    kept: Mapping[str, str]
    settings: tuple[str, ...]
    receipts: tuple[CheckReceipt, ...]  # wire() at the output edge
    title: str
    body: str


@dataclass(frozen=True)
class Unchanged:
    """What prepare() found when the update changes nothing: no commit, and so no branch is made. The template files
    left for review and the scripts' receipts."""
    branch: str
    base: str
    kept: Mapping[str, str]
    receipts: tuple[CheckReceipt, ...]


class Keep(NamedTuple):
    """Leave the deployment's file as it is, for review, and say why."""
    reason: str


class Write(NamedTuple):
    data: bytes
    mode: str  # the template file's Git mode


class Delete(NamedTuple):
    """Remove the deployment's file: the new template no longer has it."""


class Present(NamedTuple):
    """A regular file is at the path, with its mode and Git object ID."""
    mode: str
    oid: str


class Blocked(NamedTuple):
    """Something is in the way of the file: a directory at the path itself (at_path), or a file at where, a
    directory the path needs."""
    where: str
    at_path: bool


class Missing(NamedTuple):
    """The template has no file at the path at this pin."""


class Text(NamedTuple):
    """A template file at one pin: its text, mode and Git object ID."""
    text: str
    mode: str
    oid: str


class Unusable(NamedTuple):
    """A template file the refresh cannot use (not a regular file, or unreadable as text), and why."""
    reason: str


def pins_url_variable(repository):
    """The variable update-pins.py reads a repository's URL from: UPDATE_PINS_URL_ and its name, upper case, with
    "-" as "_" (deployment-repo/template/scripts/update-pins.py, remote_tags)."""
    match = REPOSITORY.fullmatch(repository) if isinstance(repository, str) else None
    if match is None:
        raise DeployRepoError("the deployment's pins.json names a repository update-pins.py cannot address")
    return "UPDATE_PINS_URL_" + match["name"].upper().replace("-", "_")


def read_pins(text):
    """{name: Pinned} of the pinned components in pins.json's text, each pin checked by Pin.of."""
    try:
        pins = json.loads(text)
        found = {name: (pins[name]["repository"], pins[name]["commit"], pins[name].get("release", "") or "")
                 for name in COMPONENTS}
    except (TypeError, ValueError, KeyError, AttributeError):
        raise DeployRepoError("the deployment's pins.json does not name both repositories and commits") from None
    return {name: Pinned(repository, Pin.of(commit, release)) for name, (repository, commit, release) in found.items()}


@contextmanager
def safely(relative):
    """Report a path engineer_paths refuses, or any other OS error on it, as a DeployRepoError."""
    try:
        yield
    except UnsafePath as error:
        raise DeployRepoError(str(error)) from None
    except OSError:
        raise DeployRepoError(f"{relative} cannot be used safely") from None


def read_opened(fd, limit=MAX_BLOB, name="a file"):
    """The bytes of the regular file open at fd (open_existing), refused above limit, and its mode; fd is closed. name
    is the file's, for the refusal."""
    with os.fdopen(fd, "rb") as stream:
        mode = git_mode(os.fstat(stream.fileno()).st_mode)
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise DeployRepoError(f"{name} is larger than {limit} bytes")
    return data, mode


def deployed(root, relative):
    """What the deployment holds at relative: Absent, Blocked or Present(mode, oid) (engineer_paths.open_existing)."""
    with safely(relative):
        found = open_existing(root, relative, os.O_RDONLY)
    if isinstance(found, Absent):
        return found
    if isinstance(found, Obstructed):
        return Blocked(found.where, found.where == relative)
    data, mode = read_opened(found, name=relative)
    return Present(mode, object_id("blob", data))


def read_tree_file(root, relative, limit=MAX_BLOB):
    """(bytes, Git mode) of the regular file at relative, or None when it is absent (engineer_paths.open_existing:
    a link anywhere on the path is refused)."""
    with safely(relative):
        found = open_existing(root, relative, os.O_RDONLY)
    if isinstance(found, Obstructed):
        raise DeployRepoError(f"{relative} is not a regular file")
    return None if isinstance(found, Absent) else read_opened(found, limit, relative)


def read_tree_bytes(root, relative, limit=MAX_BLOB):
    """The bytes of the regular file at relative, or None when it is absent (read_tree_file)."""
    entry = read_tree_file(root, relative, limit)
    return None if entry is None else entry[0]


def read_required(root, relative, limit=MAX_BLOB):
    """read_tree_bytes, refusing a missing file."""
    data = read_tree_bytes(root, relative, limit)
    if data is None:
        raise DeployRepoError(f"{relative} is missing")
    return data


def write_regular(root, relative, data, mode, *, create):
    """Write data to the regular file at relative: a new one when create (engineer_paths.create_new), else the
    existing one, which must have no other hard link (engineer_paths.open_existing)."""
    with safely(relative):
        fd = create_new(root, relative, mode) if create else open_existing(root, relative, os.O_WRONLY)
    if not isinstance(fd, int):
        raise DeployRepoError(f"{relative} cannot be written: it is not an existing regular file")
    with os.fdopen(fd, "wb") as stream:
        stream.truncate()
        stream.write(data)
        os.fchmod(stream.fileno(), mode)


def merge_settings(data, settings):
    """Set each {path: value} that data does not already set, in canonical order; the dotted paths added. A path
    data cannot hold refuses the whole update, naming every such path."""
    added, missed = [], []
    for path, value in sorted(settings.items()):
        placed = set_default_at(data, path, value)
        if placed is None:
            missed.append(".".join(path))
        elif placed:
            added.append(".".join(path))
    if missed:
        raise DeployRepoError(f"{FLEET_INPUTS} cannot hold " + ", ".join(missed))
    return tuple(added)


def json_like(text, data):
    """data as JSON in text's own layout: its indentation (two spaces when it has none to copy), its key order and
    whether it ends with a newline, so a file that follows that layout changes only where a setting is added."""
    indent = next((match[1] for match in re.finditer(r"\n([ \t]+)\S", text)), "  ")
    return json.dumps(data, indent=indent, ensure_ascii=False) + ("\n" if text.endswith("\n") else "")


def require_pins(tree, expected, by, receipt=None):
    """Refuse a scratch copy whose pins.json does not record exactly expected ({name: Pinned}, some or all of the
    components: the repository as well as the pin) after by ran; the error carries by's receipt, when there is
    one."""
    moved = read_pins(read_required(tree, PINS))
    wrong = [name for name, pinned in expected.items() if moved[name] != pinned]
    if wrong:
        raise DeployRepoError(f"{PINS} does not record the requested pins for {', '.join(wrong)} after {by}", receipt)


def trust_file(workdir, name, repository):
    """The GIT_CONFIG_GLOBAL setting for a script's Git to read repository, which the Engineer owns and the script's
    user does not: a read-only file in workdir trusting exactly that path as safe.directory, so Git does not refuse
    it as of dubious ownership. Git takes safe.directory only from global or system configuration (environment
    configuration does not help on Debian 12's or Ubuntu 24.04's Git), and the user's own global configuration is
    never read or changed."""
    path = str(check_root(workdir.resolve()) / repository.resolve().relative_to(workdir.resolve()))
    if any(char in path for char in "\n\0"):
        raise DeployRepoError(f"the scratch area path cannot be written as Git configuration: {path!r}")
    config = workdir / "git-config" / f"{name}.gitconfig"
    config.parent.mkdir(mode=0o750, exist_ok=True)
    quoted = path.replace("\\", "\\\\").replace('"', '\\"')
    config.write_text(f'[safe]\n\tdirectory = "{quoted}"\n', encoding="utf-8")
    config.chmod(0o440)
    return f"GIT_CONFIG_GLOBAL={check_root(workdir.resolve()) / config.relative_to(workdir)}"


def prune(tree, relative):
    """Remove the directories above relative that are left empty, deepest first (engineer_paths.remove_directory)."""
    for directory in PurePosixPath(relative).parents[:-1]:
        if not remove_directory(tree, str(directory)):
            break


def template_source(objects, commit, path):
    """The template file at path in commit, as the refresh can use it: Missing, Text or Unusable."""
    entry, why = commit_entry(objects, commit, path)
    if why:
        return Unusable(why)
    if entry is None:
        return Missing()
    if entry.mode not in REGULAR:
        return Unusable("the template file is not a regular file")
    text, why = read_entry(objects, entry, commit, MAX_BLOB)
    return Unusable(why) if why else Text(text, entry.mode, entry.oid)


def template_action(old, new, current):
    """What the refresh does with one changed template file: Keep(reason), Write or Delete, every reason decided
    here. old and new are the template sources at the two Subspace pins (template_source) and current what the
    deployment holds (deployed). A file still as scaffolded follows the template; anything else is kept for review.
    The scaffolded file is the template's own file at the old pin: the Engineer writes only files without
    placeholders, which scaffolding copies as they are, and judges the scratch copy after the deployment's scripts.
    The comparison's report (engineer_compare.template_rows) judges every template file on the deployment's own
    commits instead, placeholders filled, so its "locally modified" can differ from this one for a file with
    placeholders or one a script changed."""
    for source in (old, new):
        if isinstance(source, Unusable):
            return Keep(source.reason)
    if isinstance(current, Blocked):
        return Keep("a directory is where the template file goes" if current.at_path
                    else f"{current.where} is a file where the template needs a directory")
    if isinstance(new, Text) and "@@" in new.text:
        return Keep("the template file has placeholders to fill")
    scaffolded = (old.mode, old.oid) if isinstance(old, Text) else None
    if scaffolded != ((current.mode, current.oid) if isinstance(current, Present) else None):
        return Keep("locally modified since it was scaffolded")
    if isinstance(new, Missing):
        return Delete()
    return Write(new.text.encode("utf-8"), new.mode)


def message(move, kept, settings):
    """(title, body) of the update's commit and pull request, every list in canonical order."""
    subspace, stargate = (pin.commit[:12] for pin in move)
    title = f"chore(pins): move Subspace to {subspace} and Stargate to {stargate}"
    lines = ["Prepared by the Chief Engineer with this repository's own update-pins.py and agent kit."]
    lines += [f"Made explicit: {key}." for key in sorted(settings)]
    lines += [f"Left for review: {path} ({why})." for path, why in sorted(kept.items())]
    return title, "\n".join(lines) + "\n"


@dataclass(frozen=True)
class ScratchCopy:
    """One exported commit: its files in tree, with no Git metadata there, and the index kept private. workdir is
    the scratch area the deployment's scripts run in: for the deployment copy, tree is the Engineer's own, in a
    private directory, and the scripts change only a projection of it there (DeploymentStore.script)."""
    workdir: Path
    tree: Path
    index: Path


def inode(path):
    """Whether path is a directory, and its device and inode, without following a link."""
    info = os.lstat(path)
    return stat.S_ISDIR(info.st_mode), info.st_dev, info.st_ino


def open_tree_file(root, relative):
    """(stream, size, Git mode) of the regular file at relative, or None when it is absent (engineer_paths.open_existing:
    a link anywhere on the path is refused)."""
    with safely(relative):
        found = open_existing(root, relative, os.O_RDONLY)
    if isinstance(found, Obstructed):
        raise DeployRepoError(f"{relative} is not a regular file")
    if isinstance(found, Absent):
        return None
    stream = os.fdopen(found, "rb")
    info = os.fstat(stream.fileno())
    return stream, info.st_size, git_mode(info.st_mode)


def same_bytes(left, right):
    """Whether two streams, read from their start, hold the same bytes; both are left at their start."""
    try:
        while True:
            chunk = left.read(COPY_CHUNK)
            if chunk != right.read(COPY_CHUNK):
                return False
            if not chunk:
                return True
    finally:
        left.seek(0)
        right.seek(0)


def copy_regular_tree(source, target, limit=DEPLOYMENT_FILE_BYTES, *, original=None):
    """Copy source's directories and regular files into the new directory target, reading each file without
    following a link and refusing anything else (check_regular_tree); the copies are the caller's own, with only
    the owner's execute bit kept. Each file is at most limit bytes, and all of them DEPLOYMENT_TREE_BYTES.

    With original, the tree source was projected from (a script's result taken back): a file over limit is taken
    only when it is original's own file at that path, byte for byte with the same mode, and then from original."""
    with safely(source.name):
        check_regular_tree(source)
    target.mkdir(mode=0o700)
    def unreadable(error):
        raise DeployRepoError("cannot read the full deployment tree") from error

    total = 0
    for folder, directories, files in os.walk(source, onerror=unreadable):
        relative = Path(folder).relative_to(source)
        for name in directories:
            (target / relative / name).mkdir(mode=0o700)
        for name in files:
            path = (relative / name).as_posix()
            entry = open_tree_file(source, path)
            if entry is None:
                raise DeployRepoError(f"{path} is not a regular file")
            stream, size, mode = entry
            with stream:
                if size > limit:
                    kept = open_tree_file(original, path) if original is not None else None
                    with kept[0] if kept else nullcontext():
                        if kept is None or kept[1:] != (size, mode) or not same_bytes(stream, kept[0]):
                            whose = "a file a script writes" if original is not None else "a deployment file"
                            raise DeployRepoError(f"{path} is {size} bytes, over the {limit}-byte limit for {whose}")
                        total += copy_stream(kept[0], target, path, mode, size)
                else:
                    total += copy_stream(stream, target, path, mode, limit)
            if total > DEPLOYMENT_TREE_BYTES:
                raise DeployRepoError(f"the deployment tree is over the {DEPLOYMENT_TREE_BYTES}-byte limit")


def copy_stream(stream, target, path, mode, limit):
    """Write stream's bytes, at most limit of them, to a new file at target/path with only the owner's execute bit
    kept: the bytes written."""
    with safely(path):
        fd = create_new(target, path, 0o750 if mode == "100755" else 0o640)
    if not isinstance(fd, int):
        raise DeployRepoError(f"{path} cannot be written: it is not an existing regular file")
    written = 0
    with os.fdopen(fd, "wb") as out:
        while chunk := stream.read(COPY_CHUNK):
            written += len(chunk)
            if written > limit:
                raise DeployRepoError(f"{path} grew past the {limit}-byte limit while it was copied")
            out.write(chunk)
    return written


@dataclass(frozen=True)
class DeploymentStore:
    """A deployment repository's private bare store and the services that update it: the Engineer's Git runner, the
    sandboxed check runner, the Subspace and Stargate stores holding the commits to pin ({"subspace", "stargate"}),
    the commit identity (name, email), a private directory (indexes) the sandbox cannot write, and the check
    group's ID (engineer_model.ENGINEER_CHECK_GROUP, which check units join through SupplementaryGroups=), which
    shares the scratch area with the check runner: Engineer-owned, in that group, directories 0750 and files 0640
    (0750 when executable), and closed to everyone else. Call under the caller's lock on
    store.

    workdir is the scratch area (scratch()): Engineer-owned and shared read-only with the check group, so a script
    cannot rename what is in it. The deployment copy the Engineer commits stays in a private directory; each script
    changes only a writable projection of it, deployment/ in workdir (script()), which the Engineer then takes
    back."""
    runner: Callable[..., Result]
    run_check: Callable[..., CheckReceipt]
    store: Path
    sources: Mapping[str, Path]
    identity: tuple[str, str]
    private: Path
    check_group: int
    plain_runner: Callable[..., Result]
    # Removes what the Engineer itself cannot: path -> whether it ran (reclaim_as_root, through the service's own
    # launchers: the caller supplies them).
    reclaim_root: Callable[[Path], bool]

    def reclaim(self, path):
        """Remove path from the scratch area. A script killed before its hand-back can leave directories there that
        only its dynamic user could open; those go through reclaim_root, and what is still left refuses the update
        instead of keeping the bounded scratch occupied."""
        try:
            # A script may have replaced it with a link or a file: remove that, never what it points to.
            if path.is_symlink() or not path.is_dir():
                path.unlink()
            else:
                shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except OSError:
            pass
        if not self.reclaim_root(path) or os.path.lexists(path):
            raise DeployRepoError(f"could not reclaim {path.name} from the scratch area")

    @contextmanager
    def reclaiming(self, *paths, failed="the deployment update failed"):
        """Reclaim paths only when no deployment writer can remain. An error from the block, and its
        receipt, is what the caller sees, with any reclaim failure in its cleanup. An OSError from the block becomes
        a DeployRepoError saying failed, caused by it, so the step's result reports the reclaim failures beside it;
        on any other exception they are notes. Otherwise the first reclaim failure is raised, with the others in its
        cleanup."""
        try:
            yield
        except WriterUnconfirmed:
            raise
        except BaseException as error:
            if getattr(error, "_writer_unconfirmed", False):
                raise
            failures = [str(failure) for failure in self._reclaim_all(paths)]
            if isinstance(error, DeployRepoError):
                error.cleanup.extend(failures)
            elif isinstance(error, OSError):
                # A filesystem error from the block (such as taking a script's result back) is the update's own
                # failure: reported as one, failed, with the reclaim failures beside it, where the step's result
                # shows them.
                raise DeployRepoError(f"{failed}: {type(error).__name__}", cleanup=failures) from error
            else:
                for failure in failures:
                    error.add_note(failure)
            raise
        if failures := self._reclaim_all(paths):
            first, *others = failures
            first.cleanup.extend(str(other) for other in others)
            raise first

    def _reclaim_all(self, paths):
        """Reclaim every one of paths, whatever fails: the failures, as DeployRepoErrors."""
        failures = []
        for path in paths:
            try:
                self.reclaim(path)
            except DeployRepoError as failure:
                failures.append(failure)
            except Exception as failure:  # noqa: BLE001 - every path is still reclaimed, and this one reported
                failures.append(DeployRepoError(f"could not reclaim {path.name} from the scratch area: "
                                                f"{type(failure).__name__}"))
        return failures

    def share(self, path, *, writable=False):
        """Give path, and everything in it, to the check group, closed to everyone else: directories 0750, files
        0640 (0750 when executable). writable, for a script's projection, lets the group write too (directories
        0770, files 0660 or 0770). A link is never followed."""
        for name in (path, *(Path(folder) / entry for folder, dirs, files in os.walk(path)
                             for entry in (*dirs, *files))):
            info = os.lstat(name)
            if stat.S_ISLNK(info.st_mode):
                continue
            os.chown(name, -1, self.check_group, follow_symlinks=False)
            directory = stat.S_ISDIR(info.st_mode)
            mode = 0o750 if directory or info.st_mode & stat.S_IXUSR else 0o640
            os.chmod(name, mode | 0o020 if writable else mode, follow_symlinks=False)

    @contextmanager
    def scratch(self, root):
        """A fresh scratch area for prepare() in root, shared with the check group (share), removed afterwards."""
        workdir = Path(tempfile.mkdtemp(prefix="deployment-", dir=root))
        with self.reclaiming(workdir, failed="the update's scratch area failed"):
            self.share(workdir)
            yield workdir

    def objects(self, store=None, *, work_tree=None, index=None):
        """A reader of store's objects (the deployment store by default), as engineer_git's helpers take one."""
        environment = {"GIT_INDEX_FILE": str(index)} if index else {}
        runner = self.runner if store is None or store == self.store else self.plain_runner
        return lambda *args, env=None, **options: git(runner, store or self.store, *args, work_tree=work_tree,
                                                      env={**environment, **(env or {})}, grouped=True, **options)

    def tree_bytes(self, commit):
        """The total size of commit's files, refused before anything is written when one is over
        DEPLOYMENT_FILE_BYTES or all of them over DEPLOYMENT_TREE_BYTES, naming the file or the total and the limit."""
        listed = checked_git(self.objects(), "ls-tree", "-r", "-l", "-z", "--full-tree", commit,
                             what=f"size {commit[:12]}")
        total = 0
        for entry in filter(None, listed.split("\0")):
            meta, _, path = entry.partition("\t")
            _, kind, _, size = meta.split()
            if kind != "blob":
                continue  # anything but a file: what the export writes is checked as regular files (commit_tree)
            if int(size) > DEPLOYMENT_FILE_BYTES:
                raise DeployRepoError(f"{path} is {size} bytes, over the {DEPLOYMENT_FILE_BYTES}-byte limit for a "
                                      "deployment file")
            total += int(size)
        if total > DEPLOYMENT_TREE_BYTES:
            raise DeployRepoError(f"the deployment tree is {total} bytes, over the {DEPLOYMENT_TREE_BYTES}-byte limit")
        return total

    def export(self, commit, workdir, name):
        """commit's files in a new directory workdir/name, with its index in the private directory: refused, with
        nothing written, when the tree is over its bounds (tree_bytes)."""
        self.tree_bytes(commit)
        tree, index = workdir / name, self.private / f"{name}.index"
        try:
            tree.mkdir(mode=0o700)
        except OSError:
            raise DeployRepoError(f"{name} already exists in the scratch area") from None
        objects = self.objects(work_tree=tree, index=index)
        checked_git(objects, "read-tree", commit, what=f"read {commit[:12]}")
        checked_git(objects, "checkout-index", "--all", what=f"export {commit[:12]}")
        self.share(tree)
        return ScratchCopy(workdir, tree, index)

    def branch_for(self, base, move, settings):
        """The deterministic Engineer branch for an update of base: the same inputs always name the same branch. The
        template baseline comes from the base's pins.json, so base binds it."""
        explicit = sorted([list(path), value] for path, value in settings.items())
        pins = {name: list(pin) for name, pin in move._asdict().items()}
        return f"engineer/pins-{digest([base, pins, explicit, list(self.identity)])[:12]}"

    def script(self, copy, name, path, *args, env=()):
        """Run one of the deployment's scripts from copy's scratch area, on a projection of the deployment copy that
        only its run may write (deployment/ there: the check group's, closed to everyone else), then take the result
        back into the Engineer's copy as regular files only, Engineer-owned with the group modes. A non-zero exit
        fails the update and keeps nothing, and so does a projection that was replaced or holds anything but
        directories and regular files."""
        projection = copy.workdir / "deployment"
        copy_regular_tree(copy.tree, projection)
        self.share(projection, writable=True)
        made = inode(projection)
        with self.reclaiming(projection, copy.tree.with_name("incoming"),
                             failed="the script's result could not be taken back"):
            run = ("/bin/sh", "-c", GIVE_BACK, str(self.check_group), "/usr/bin/env", *env, "python3", "-B", path,
                   *args)
            try:
                receipt = self.run_check(Check(name, run, SCRIPT_SECONDS), copy.workdir, writable=projection)
            except OSError as error:
                raise WriterUnconfirmed(
                    f"the deployment's {path} ({name}) could not be run to an end: {type(error).__name__}",
                    cleanup=("cleanup deferred until the supervisor confirms all deployment writers stopped",),
                ) from error
            except BaseException as error:
                # Preserve cancellation and unexpected launcher errors through both scratch scopes.
                error._writer_unconfirmed = True
                raise
            if receipt.outcome != "exited" or receipt.exit_code != 0:
                result = (f"exit {receipt.exit_code}" if receipt.outcome == "exited"
                          else f"failed ({receipt.unit_result})" if receipt.outcome == "failed" else receipt.outcome)
                raise DeployRepoError(f"the deployment's {path} ({name}) did not succeed: {result}", receipt)
            if inode(projection) != made:
                raise DeployRepoError("the deployment projection was replaced while the script ran", receipt)
            incoming = copy.tree.with_name("incoming")
            # What the script wrote is bounded as text (MAX_BLOB); a larger file must be the Engineer's own, untouched.
            copy_regular_tree(projection, incoming, MAX_BLOB, original=copy.tree)
            shutil.rmtree(copy.tree)
            incoming.rename(copy.tree)
            self.share(copy.tree)
        return receipt

    def tag_mirror(self, workdir, name, pin):
        """A bare repository in workdir holding only the pin's commit, tagged with its release, for update-pins.py
        to resolve offline: the commit object alone, with no history, trees or files (fetch_local)."""
        mirror = workdir / "tags" / f"{name}.git"
        mirror.parent.mkdir(mode=0o750, exist_ok=True)
        objects = self.objects(mirror)
        checked_git(objects, "init", "--quiet", "--bare", what=f"start the {name} tag mirror")
        # update-pins.py only lists the mirror's tags (ls-remote), so the commit object is all it needs.
        self.fetch_local(objects, name, (pin.commit,), "tree:0", what=f"fetch {pin.commit[:12]}")
        checked_git(objects, "tag", "--", pin.release, pin.commit, what=f"tag {name} {pin.release}")
        self.share(mirror.parent)
        return mirror

    def move_pins(self, copy, expected, mirrors):
        """Run update-pins.py once per pin, each in its own environment: a tagged pin by its tag, against its own
        mirror (mirrors), so pins.json keeps the release label; an untagged one by its commit. After each run,
        pins.json must record the pins moved so far, in their own repositories (expected)."""
        receipts, moved = [], {}
        for name, pinned in expected.items():
            receipts.append(self.script(copy, f"update-pins-{name}", "deployment/scripts/update-pins.py",
                                        f"--{name}", pinned.pin.release or pinned.pin.commit,
                                        env=mirrors.get(name, ())))
            moved[name] = pinned
            require_pins(copy.tree, moved, f"update-pins.py --{name}", receipts[-1])
        return receipts

    def refresh_templates(self, previous, move, copy):
        """Bring each template file that changed between the Subspace pins up to date where the deployment still
        holds it as scaffolded (template_action); the files kept for review, with why. Which new files the
        deployment's ignore rules leave out is decided once everything has written the copy (ignored)."""
        tree = copy.tree
        objects = self.objects(self.sources["subspace"])
        listed = checked_git(objects, "diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", previous,
                             move.subspace.commit, "--", TEMPLATE, what="list the template changes")
        kept = {}
        changed = [(path.removeprefix(TEMPLATE), *(template_source(objects, commit, path)
                                                   for commit in (previous, move.subspace.commit)))
                   for path in sorted(filter(None, listed.split("\0")))]
        # Removals first, so a template directory that became a file, or a file that became a directory, is out of
        # the way when the new one is written.
        for relative, old, new in sorted(changed, key=lambda row: not isinstance(row[2], Missing)):
            current = deployed(tree, relative)
            match template_action(old, new, current):
                case Keep(reason):
                    kept[relative] = reason
                case Delete():
                    with safely(relative):
                        remove(tree, relative)
                        prune(tree, relative)
                case Write(data, mode):
                    write_regular(tree, relative, data, FILE_MODES[mode] & 0o750,
                                  create=isinstance(current, Absent))
        return kept

    def ignored(self, copy):
        """The files in copy that git add would leave out because the deployment's ignore rules, as they now stand
        in copy (.gitignore files the release or the agent kit wrote included, and one that ignores itself), cover
        them and the base does not track them: every one, whoever wrote it, sorted."""
        listed = checked_git(self.objects(work_tree=copy.tree, index=copy.index), "ls-files", "--others", "--ignored",
                             "--exclude-standard", "-z", what="list the ignored files")
        return sorted(filter(None, listed.split("\0")))

    def fetch_local(self, objects, name, wants, object_filter, *, depth=True, what):
        """Fetch exactly wants from the work store sources[name] into objects' bare repository, filtered by
        object_filter and, with depth, with no history. The store's own upload-pack serves the filter
        (LOCAL_UPLOAD_PACK), through a file:// URL, as a fetch from a path cannot filter. The promisor remote Git
        records for it is then forgotten, so no later read fetches anything: a missing object fails closed, offline.
        The store's own configuration and refs are only read."""
        url = Path(self.sources[name]).resolve().as_uri()
        checked_git(objects, "fetch", "--quiet", "--no-tags", *(("--depth=1",) if depth else ()),
                    f"--filter={object_filter}", f"--upload-pack={LOCAL_UPLOAD_PACK}", "--", url, *wants, what=what)
        checked_git(objects, "config", "--remove-section", f"remote.{url}", what=f"forget the {name} store")

    def subspace_checkout(self, workdir, move):
        """The new Subspace pin in workdir, a bare repository for the agent kit to read through Git, as every version
        of it does: the one commit with no history, its trees, every file under KIT_BLOB_LIMIT bytes, then every file
        still missing under KIT_ROOT, each fetched alone (fetch_local), so any other file fails closed, offline."""
        source, commit = workdir / "subspace", move.subspace.commit
        source.mkdir(mode=0o750)
        objects = self.objects(source)
        checked_git(objects, "init", "--quiet", "--bare", what="start the Subspace checkout")
        self.fetch_local(objects, "subspace", (commit,), f"blob:limit={KIT_BLOB_LIMIT}", what=f"fetch {commit[:12]}")
        listed = checked_git(objects, "rev-list", "--objects", "--missing=print", commit, "--", KIT_ROOT,
                             what=f"list {commit[:12]}'s agent kit")
        if missing := [line[1:] for line in listed.split("\n") if line.startswith("?")]:
            # Wanted by name, the kit's files come whatever the filter, which only keeps the fetch exact.
            self.fetch_local(objects, "subspace", missing, "blob:none", depth=False,
                             what=f"fetch {commit[:12]}'s agent kit")
        self.share(source)
        return source

    def unprovided(self, source, commit):
        """The paths in commit that subspace_checkout did not give the agent kit."""
        objects = self.objects(source)
        entries = [line.split("\t", 1) for line in checked_git(objects, "ls-tree", "-r", "-z", commit,
                                                                 what=f"list {commit[:12]}").split("\0") if line]
        paths = {}
        for meta, path in entries:
            if meta.split()[1] == "blob":
                paths.setdefault(meta.split()[2], []).append(path)
        listed = checked_git(objects, "rev-list", "--objects", "--missing=print", commit,
                             what=f"check {commit[:12]}'s files")
        return [path for line in listed.split("\n") if line.startswith("?") for path in paths.get(line[1:], ())]

    def sync_kit(self, copy, trust, source, commit):
        """Run the deployment's agent-kit.py sync against the Subspace pin (subspace_checkout), which trust
        (trust_file) lets the script's Git read. A kit that failed reading a file the planner did not give it, as its
        output shows, says so, by path; any other failure, or one this lookup cannot explain, is raised unchanged."""
        try:
            return self.script(copy, "agent-kit", "deployment/scripts/agent-kit.py", "sync", "--source", "subspace",
                               env=(trust,))
        except DeployRepoError as error:
            tail = getattr(error.receipt, "tail", None)
            if isinstance(error, WriterUnconfirmed) or not tail:
                raise
            try:
                path = next((path for path in self.unprovided(source, commit) if path in tail), None)
            except DeployRepoError:
                path = None
            if path is None:
                raise
            raise DeployRepoError(UNPROVIDED.format(path=path, limit=KIT_BLOB_LIMIT, root=KIT_ROOT),
                                  error.receipt, error.cleanup) from error

    def make_explicit(self, tree, settings):
        """Write settings, as engineer_update_policy.preserve_defaults returns them, where fleet/fleet.json does not
        already set them; every requested setting must be writable."""
        if not settings:
            return ()
        try:
            raw = read_tree_bytes(tree, FLEET_INPUTS)
            text = raw.decode("utf-8") if raw is not None else ""
            data = json.loads(text) if raw is not None else None
        except (UnicodeDecodeError, ValueError):
            data = None
        if not isinstance(data, dict):
            raise DeployRepoError(f"settings to keep need a {FLEET_INPUTS} JSON object: "
                                  + ", ".join(".".join(path) for path in sorted(settings)))
        added = merge_settings(data, settings)
        if added:
            try:
                encoded = json_like(text, data).encode("utf-8")
            except UnicodeEncodeError:
                raise DeployRepoError(f"{FLEET_INPUTS} cannot be written as UTF-8") from None
            write_regular(tree, FLEET_INPUTS, encoded, 0o640, create=False)
        return added

    def branch_tip(self, branch):
        """The commit refs/heads/<branch> names in the store, or None when it does not exist."""
        result = self.objects()("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}^{{commit}}")
        return result.stdout.strip() if result.ok else None

    def descends(self, ancestor, commit):
        return self.objects()("merge-base", "--is-ancestor", ancestor, commit).ok

    def commit_tree(self, copy, parent, title, body):
        """Stage copy's files and commit them on parent, or None when the tree is parent's. Only regular files are
        staged, never a link or a nested repository. parent's date and the identity make the commit reproducible."""
        with safely(copy.tree.name):
            check_regular_tree(copy.tree)
        objects = self.objects(work_tree=copy.tree, index=copy.index)
        checked_git(objects, "add", "--all", "--", ".", what="stage the update")
        listed = checked_git(objects, "ls-files", "--stage", "-z", what="list the staged files")
        staged = filter(None, listed.split("\0"))
        if any(entry.split(" ", 1)[0] not in REGULAR for entry in staged):
            raise DeployRepoError("the update stages something other than regular files")
        written = checked_git(objects, "write-tree", what="write the update tree").strip()
        if written == checked_git(self.objects(), "rev-parse", f"{parent}^{{tree}}", what="read the parent").strip():
            return None
        self.manifest(written)  # exactly the manifest the commit will hold, before the branch can move
        when = checked_git(self.objects(), "log", "-1", "--format=%cI", parent, what="read the parent date").strip()
        name, email = self.identity
        stamp = {"GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": when,
                 "GIT_COMMITTER_NAME": name, "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_DATE": when}
        return checked_git(self.objects(), "commit-tree", written, "-p", parent, "-m", title,
                           *(("-m", body) if body else ()), env=stamp, what="commit the update").strip()

    def advance(self, branch, commit):
        """Point branch at commit by fast-forward only and return the branch's head. A branch that already descends
        from commit (a rerun after add_fix) is resumed as it is; a diverged branch is refused and left unchanged."""
        tip = self.branch_tip(branch)
        if tip == commit:
            return commit
        if tip is None or self.descends(tip, commit):
            checked_git(self.objects(), "update-ref", f"refs/heads/{branch}", commit, tip or "",
                        what=f"advance {branch}")
            return commit
        if self.descends(commit, tip):
            return tip
        raise DeployRepoError(f"{branch} has diverged from this update; it is left as it is")

    def changed(self, base, head):
        """The paths head changes from base."""
        listed = checked_git(self.objects(), "diff", "--name-only", "--no-renames", "-z", base, head,
                             what="list the update")
        return tuple(filter(None, listed.split("\0")))

    def manifest(self, commit):
        """The checks commit's own manifest declares, read from commit itself (engineer_checks.parse_checks), or
        DeployRepoError for one that is not valid."""
        text, why = commit_file(self.objects(), commit, MANIFEST, MANIFEST_BYTES)
        try:
            if why:
                raise ValueError(why)
            return parse_checks(text) if text is not None else ()
        except ValueError as error:
            raise DeployRepoError(f"the deployment's check manifest: {error}") from None

    def checks(self, commit, workdir):
        """The repository's checks (manifest), run on one read-only copy of exactly commit's files that the dynamic
        check user may read (DeploymentStore.share). Each check runs with run_check's private_copy: its
        unit copies the files into a tmpfs only its own processes can reach and works there, so no check can write
        the copy, see another's output or be seen by another user. The copy is removed once the checks have run; a
        check that needs the network is not run. workdir must let the check user reach the copy."""
        checks = self.manifest(commit)
        if all(check.network for check in checks):
            return tuple(CheckReceipt.not_run(check.name, OFFLINE) for check in checks)
        copy = self.export(commit, workdir, f"checks-{commit[:12]}")
        try:
            with safely(copy.tree.name):
                check_regular_tree(copy.tree)
            return tuple(CheckReceipt.not_run(check.name, OFFLINE) if check.network
                         else self.run_check(check, copy.tree, private_copy=True) for check in checks)
        finally:
            shutil.rmtree(copy.tree, ignore_errors=True)
            copy.index.unlink(missing_ok=True)

    def baseline(self, base):
        """The base's pins, read as a regular file, with the Subspace commit its templates came from checked to be a
        full SHA naming a commit object (not a tag) the Subspace store holds."""
        text, why = commit_file(self.objects(), base, PINS)
        if text is None:
            raise DeployRepoError(f"the base has no {PINS} as a regular file" + (f": {why}" if why else ""))
        pins = read_pins(text)
        require_commit(self.objects(self.sources["subspace"]), pins["subspace"].pin.commit, error=DeployRepoError,
                       message=f"the base's {PINS} pins Subspace to a commit the Subspace store does not hold")
        return pins

    def prepare(self, base, move, workdir, *, settings=NO_SETTINGS):
        """Prepare the update of the deployment repository from base. workdir is the scratch area (see the class);
        the deployment's scripts run there. The head is published in the store as refs/heads/<branch>, ready for
        engineer_forge.Publication.push; Unchanged when the update changes nothing."""
        require_commit(self.objects(), base, error=DeployRepoError,
                       message="the base must be a full commit SHA the deployment store holds")
        branch = self.branch_for(base, move, settings)
        pins = self.baseline(base)
        expected = {name: Pinned(pins[name].repository, pin) for name, pin in move._asdict().items()}
        for name, pin in move._asdict().items():
            require_commit(self.objects(self.sources[name]), pin.commit, error=DeployRepoError,
                           message=f"the {name} pin {pin.commit[:12]} is not a commit the {name} store holds")
        with tempfile.TemporaryDirectory(prefix="deployment-", dir=self.private) as own:
            # The Engineer's copy, which no script reaches: scripts change projections of it (script()).
            copy = replace(self.export(base, Path(own), "deployment"), workdir=workdir)
            return self.update(base, branch, move, settings, pins, expected, copy, workdir)

    def update(self, base, branch, move, settings, pins, expected, copy, workdir):
        """prepare()'s update of copy, the Engineer's copy of base, with the scripts run in workdir."""
        # The Engineer's Git writes in workdir only before any of the repository's code runs there.
        mirrors = {name: (f"{pins_url_variable(pins[name].repository)}={check_root(workdir.resolve())}/tags/{name}.git",
                          trust_file(workdir, f"tags-{name}", self.tag_mirror(workdir, name, pin)))
                   for name, pin in move._asdict().items() if pin.release}
        source = self.subspace_checkout(workdir, move)
        trust = trust_file(workdir, "subspace", source)
        self.share(workdir / "git-config")
        receipts = self.move_pins(copy, expected, mirrors)
        kept = self.refresh_templates(pins["subspace"].pin.commit, move, copy)
        if isinstance(deployed(copy.tree, "scripts/agent-kit.py"), Present):
            receipts.append(self.sync_kit(copy, trust, source, move.subspace.commit))
            require_pins(copy.tree, expected, "agent-kit.py", receipts[-1])
        added = self.make_explicit(copy.tree, settings)
        # Decided only now, with every template file, the agent kit's output and the settings in place, so nothing
        # the commit leaves out goes unmentioned.
        kept = {**kept, **dict.fromkeys(self.ignored(copy), IGNORED)}
        title, body = message(move, kept, added)
        commit = self.commit_tree(copy, base, title, body)
        if commit is None:
            return Unchanged(branch, base, kept, tuple(receipts))
        head = self.advance(branch, commit)
        receipts += self.checks(head, workdir)
        return Prepared(branch=branch, base=base, commit=head, changed=self.changed(base, head), kept=kept,
                        settings=added, receipts=tuple(receipts), title=title, body=body)

    def add_fix(self, prepared, workdir, change, summary):
        """Add a commit on top of the prepared branch, made by change(tree) in a fresh copy of its head, and run the
        checks again: a failed check is repaired forward, never by rewriting the branch. Returns the Prepared for the
        new head, or the same one when change altered nothing."""
        copy = self.export(prepared.commit, workdir, "fix")
        pins = read_pins(read_required(copy.tree, PINS))
        change(copy.tree)
        with safely(copy.tree.name):
            check_regular_tree(copy.tree)
        self.share(copy.tree)
        require_pins(copy.tree, pins, "the repair")
        if left := self.ignored(copy):
            raise DeployRepoError("the repair writes files the deployment ignores, which would not be committed: "
                                  + ", ".join(left))
        commit = self.commit_tree(copy, prepared.commit, summary, "")
        if commit is None:
            return prepared
        head = self.advance(prepared.branch, commit)
        return replace(prepared, commit=head, changed=self.changed(prepared.base, head),
                       receipts=self.checks(head, workdir))
