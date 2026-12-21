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
from dataclasses import dataclass, field, replace
from functools import partial
import json
import os
from pathlib import Path
import re
import stat
from typing import NamedTuple

from engineer_checks import Check, CheckReceipt, read_checks
from engineer_compare import TEMPLATE, still_scaffolded
from engineer_git import (MAX_BLOB, REGULAR, Result, commit_entry, commit_file, git, git_output, object_id,
                          read_entry, require_commit)
from engineer_plans import digest
from fleet_validate import COMMIT_SHA

PINNED = ("subspace", "stargate")
PINS = "pins.json"
FLEET_INPUTS = "fleet/fleet.json"
SCRIPT_SECONDS = 300
# OWNER/NAME, where NAME gives update-pins.py's variable name (pins_url_variable): no dots.
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/(?P<name>[A-Za-z0-9][A-Za-z0-9_-]*)")


class DeployRepoError(RuntimeError):
    """The update cannot be prepared from these inputs; receipt is the failed script's CheckReceipt, if one failed."""

    def __init__(self, message, receipt=None):
        super().__init__(message)
        self.receipt = receipt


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


@dataclass(frozen=True)
class Move:
    """The pin each component moves to: {"subspace": Pin, "stargate": Pin}."""
    pins: Mapping[str, Pin]

    def __post_init__(self):
        if set(self.pins) != set(PINNED):
            raise DeployRepoError("a move names a pin for exactly subspace and stargate")
        object.__setattr__(self, "pins", {name: Pin.of(*self.pins[name]) for name in PINNED})


@dataclass(frozen=True)
class Prepared:
    """What prepare() made: the Engineer branch and its head commit (None when nothing changed), the paths changed
    since the base, the template files left for review and why, the settings made explicit, each receipt (scripts,
    then checks), and the pull request's title and body."""
    branch: str
    base: str
    commit: str | None
    changed: tuple[str, ...] = ()
    kept: Mapping[str, str] = field(default_factory=dict)
    settings: tuple[str, ...] = ()
    receipts: tuple[CheckReceipt, ...] = ()  # wire() at the output edge
    title: str = ""
    body: str = ""


class Keep(NamedTuple):
    """Leave the deployment's file as it is, for review, and say why."""
    reason: str


class Write(NamedTuple):
    data: bytes
    executable: bool


class Delete(NamedTuple):
    """Remove the deployment's file: the new template no longer has it."""


class Absent(NamedTuple):
    """Nothing is at the path yet: the path or a directory above it is missing."""


class Present(NamedTuple):
    """A regular file is at the path, with its mode and Git object ID."""
    mode: str
    oid: str


class Blocked(NamedTuple):
    """A directory is where the file goes, or a file is where one of its directories goes."""
    reason: str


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
                 for name in PINNED}
    except (TypeError, ValueError, KeyError, AttributeError):
        raise DeployRepoError("the deployment's pins.json does not name both repositories and commits") from None
    return {name: Pinned(repository, Pin.of(commit, release)) for name, (repository, commit, release) in found.items()}


def open_under(root, relative, flags, *, create=None):
    """Walk relative under root holding a directory descriptor from step to step, never by name from root and never
    through a link: the final entry opened with flags (a regular file only), Absent when it or a directory above it
    is missing, or Blocked. With create (a file mode), missing directories are made and the file must be new. A
    link anywhere, a special file such as a pipe, or a path leaving root refuses the update before anything opens
    it for reading or writing."""
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or ".." in parts:
        raise DeployRepoError(f"{relative} is not a path inside the deployment repository")
    *parents, name = parts
    pinned = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        directory = os.open(root, pinned | os.O_DIRECTORY)
    except OSError:
        raise DeployRepoError(f"{relative} passes through a link in the deployment repository") from None
    try:
        for depth, part in enumerate(parents, 1):
            try:
                following = os.open(part, pinned, dir_fd=directory)
            except FileNotFoundError:
                if create is None:
                    return Absent()
                os.mkdir(part, 0o755, dir_fd=directory)
                following = os.open(part, pinned, dir_fd=directory)
            os.close(directory)
            directory, mode = following, os.fstat(following).st_mode
            if stat.S_ISLNK(mode):
                raise DeployRepoError(f"{relative} passes through a link in the deployment repository")
            if not stat.S_ISDIR(mode):
                return Blocked(f"{Path(*parts[:depth])} is a file where the template needs a directory")
        if create is not None:
            try:
                return os.open(name, flags | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                               create, dir_fd=directory)
            except OSError:
                raise DeployRepoError(f"{relative} cannot be created as a new file") from None
        try:
            entry = os.open(name, pinned, dir_fd=directory)
        except FileNotFoundError:
            return Absent()
        try:
            mode = os.fstat(entry).st_mode
            if stat.S_ISLNK(mode):
                raise DeployRepoError(f"{relative} passes through a link in the deployment repository")
            if stat.S_ISDIR(mode):
                return Blocked("a directory is where the template file goes")
            if not stat.S_ISREG(mode):
                raise DeployRepoError(f"{relative} is not a regular file")
            # Reopen the pinned inode, not the name, which could now be something else.
            return os.open(f"/proc/self/fd/{entry}", flags | os.O_NONBLOCK | os.O_CLOEXEC)
        finally:
            os.close(entry)
    finally:
        os.close(directory)


def read_opened(fd, relative, limit=MAX_BLOB):
    """The bytes of the regular file open at fd, at most limit, and its mode; fd is closed."""
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise DeployRepoError(f"{relative} is not a regular file")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise DeployRepoError(f"{relative} is larger than {limit} bytes")
    return data, "100755" if info.st_mode & stat.S_IXUSR else "100644"


def deployed(root, relative):
    """What the deployment holds at relative (open_under): Absent, Blocked or Present(mode, oid)."""
    opened = open_under(root, relative, os.O_RDONLY)
    if isinstance(opened, (Absent, Blocked)):
        return opened
    data, mode = read_opened(opened, relative)
    return Present(mode, object_id("blob", data))


def read_regular(root, relative, limit=MAX_BLOB):
    """The bytes of the regular file at relative (open_under), or None when it is absent."""
    opened = open_under(root, relative, os.O_RDONLY)
    if isinstance(opened, Blocked):
        raise DeployRepoError(f"{relative} is not a regular file")
    return None if isinstance(opened, Absent) else read_opened(opened, relative, limit)[0]


def write_regular(root, relative, data, mode, *, create):
    """Write data to the regular file at relative (open_under): a new file when create, else the existing one."""
    opened = open_under(root, relative, os.O_WRONLY, create=mode if create else None)
    if not isinstance(opened, int):
        raise DeployRepoError(f"{relative} cannot be written: it is not an existing regular file")
    with os.fdopen(opened, "wb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise DeployRepoError(f"{relative} is not a regular file")
        stream.truncate()
        stream.write(data)
        os.fchmod(stream.fileno(), mode)


def check_files(tree):
    """Refuse anything in the scratch copy but directories and regular files, and any file with another hard link,
    which a script could have linked in from outside the copy: only what is left is imported."""
    for folder, directories, files in os.walk(tree):
        for name in (*directories, *files):
            info = os.lstat(os.path.join(folder, name))
            relative = os.path.relpath(os.path.join(folder, name), tree)
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise DeployRepoError(f"{relative} is not a regular file")
            if stat.S_ISREG(info.st_mode) and info.st_nlink > 1:
                raise DeployRepoError(f"{relative} has another hard link, which could be outside the scratch copy")


def sorted_keys(value):
    """value with every object's keys in sorted order, so equal settings write equal bytes."""
    return json.loads(json.dumps(value, sort_keys=True))


def merge_settings(data, settings):
    """Set each {path: value} that data does not already set, in canonical order; the dotted paths added. A path
    data cannot hold refuses the whole update, naming every such path."""
    added, missed = [], []
    for path, value in sorted(settings.items()):
        into = data
        for key in path[:-1]:
            into = into.setdefault(key, {}) if isinstance(into, dict) else None
        if not isinstance(into, dict):
            missed.append(".".join(path))
        elif path[-1] not in into:
            into[path[-1]] = sorted_keys(value)
            added.append(".".join(path))
    if missed:
        raise DeployRepoError(f"{FLEET_INPUTS} cannot hold " + ", ".join(missed))
    return tuple(added)


def json_like(text, data):
    """data as JSON in text's own layout: its indentation (two spaces when it has none to copy), its key order and
    whether it ends with a newline, so a file that follows that layout changes only where a setting is added."""
    indent = next((match[1] for match in re.finditer(r"\n([ \t]+)\S", text)), "  ")
    return json.dumps(data, indent=indent, ensure_ascii=False) + ("\n" if text.endswith("\n") else "")


def require_pins(tree, pins, by, receipts=None):
    """Refuse a scratch copy whose pins.json does not record exactly pins ({name: Pin}) after by ran; the error
    carries the receipt (receipts, by name) of a pin found wrong, when there is one."""
    moved = read_pins(read_regular(tree, PINS) or b"")
    wrong = [name for name in PINNED if moved[name].pin != pins[name]]
    if wrong:
        raise DeployRepoError(f"{PINS} does not record the requested pins for {', '.join(wrong)} after {by}",
                              (receipts or {}).get(wrong[0]))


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
    deployment holds (deployed). A file still as scaffolded (engineer_compare.still_scaffolded) follows the
    template; anything else is kept for review.

    The scaffolded file is old, the template's own file: the Engineer writes only files without placeholders, which
    scaffolding copies as they are, and it judges the scratch copy, which the deployment's scripts have run on. The
    comparison's template rows judge the deployment's commits instead (engineer_compare.template_rows)."""
    for source in (old, new):
        if isinstance(source, Unusable):
            return Keep(source.reason)
    if isinstance(current, Blocked):
        return Keep(current.reason)
    if isinstance(new, Text) and "@@" in new.text:
        return Keep("the template file has placeholders to fill")
    scaffolded = (old.mode, old.oid) if isinstance(old, Text) else None
    if not still_scaffolded(scaffolded, (current.mode, current.oid) if isinstance(current, Present) else None):
        return Keep("locally modified since it was scaffolded")
    if isinstance(new, Missing):
        return Delete()
    return Write(new.text.encode("utf-8"), new.mode == "100755")


def message(move, kept, settings):
    """(title, body) of the update's commit and pull request, every list in canonical order."""
    subspace, stargate = (move.pins[name].commit[:12] for name in PINNED)
    title = f"chore(pins): move Subspace to {subspace} and Stargate to {stargate}"
    lines = ["Prepared by the Chief Engineer with this repository's own update-pins.py and agent kit."]
    lines += [f"Made explicit: {key}." for key in sorted(settings)]
    lines += [f"Left for review: {path} ({why})." for path, why in sorted(kept.items())]
    return title, "\n".join(lines) + "\n"


@dataclass(frozen=True)
class ScratchCopy:
    """One exported commit: its files in tree, under the scratch area workdir, with no Git metadata there; the index
    kept private; and the tree's lstat (device, inode), which require() checks it still has."""
    workdir: Path
    tree: Path
    index: Path
    identity: tuple[int, int]

    def require(self):
        """Refuse a scratch copy a script has replaced, by a link or another directory."""
        info = os.lstat(self.tree)
        if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) != self.identity:
            raise DeployRepoError("the deployment scratch copy was replaced while the scripts ran")


@dataclass(frozen=True)
class DeploymentStore:
    """A deployment repository's private bare store and the services that update it: the Engineer's Git runner, the
    sandboxed check runner, the Subspace and Stargate stores holding the commits to pin ({"subspace", "stargate"}),
    the commit identity (name, email) and a private directory (indexes) the sandbox cannot write. Call under the
    caller's lock on store.

    The caller provisions workdir, the scratch area the check runner may write, owned by the Engineer and not
    writable by the sandbox user at its top, so a script cannot rename what is in it; prepare() makes only
    deployment/ in it for the scripts to change (the check runner's caller grants that access)."""
    runner: Callable[..., Result]
    run_check: Callable[..., CheckReceipt]
    store: Path
    sources: Mapping[str, Path]
    identity: tuple[str, str]
    private: Path

    def objects(self, store=None, *, work_tree=None, index=None):
        """A reader of store's objects (the deployment store by default), as engineer_git's helpers take one."""
        environment = {"GIT_INDEX_FILE": str(index)} if index else {}
        return lambda *args, env=None, **options: git(self.runner, store or self.store, *args, work_tree=work_tree,
                                                      env={**environment, **(env or {})}, **options)

    def export(self, commit, workdir, name):
        """commit's files in a new directory workdir/name, with its index in the private directory."""
        tree, index = workdir / name, self.private / f"{name}.index"
        try:
            tree.mkdir(mode=0o700)
        except OSError:
            raise DeployRepoError(f"{name} already exists in the scratch area") from None
        objects = self.objects(work_tree=tree, index=index)
        checked_git(objects, "read-tree", commit, what=f"read {commit[:12]}")
        checked_git(objects, "checkout-index", "--all", what=f"export {commit[:12]}")
        info = os.lstat(tree)
        return ScratchCopy(workdir, tree, index, (info.st_dev, info.st_ino))

    def branch_for(self, base, move, settings):
        """The deterministic Engineer branch for an update of base: the same inputs always name the same branch. The
        template baseline comes from the base's pins.json, so base binds it."""
        explicit = sorted([list(path), value] for path, value in (settings or {}).items())
        pins = {name: list(pin) for name, pin in move.pins.items()}
        return f"engineer/pins-{digest([base, pins, explicit, list(self.identity)])[:12]}"

    def script(self, copy, name, path, *args, env=()):
        """Run one of the deployment's scripts from copy's scratch area; a non-zero exit fails the update, and so
        does a scratch copy that was replaced meanwhile."""
        receipt = self.run_check(Check(name, ("/usr/bin/env", *env, "python3", "-B", path, *args), SCRIPT_SECONDS),
                                 copy.workdir)
        copy.require()
        if receipt.outcome != "exited" or receipt.exit_code != 0:
            result = receipt.outcome if receipt.outcome != "exited" else f"exit {receipt.exit_code}"
            raise DeployRepoError(f"the deployment's {path} ({name}) did not succeed: {result}", receipt)
        return receipt

    def tag_mirror(self, workdir, name, pin):
        """A bare repository in workdir holding only the pin's commit, tagged with its release, for update-pins.py
        to resolve offline."""
        mirror = workdir / "tags" / f"{name}.git"
        mirror.parent.mkdir(mode=0o755, exist_ok=True)
        objects = self.objects(mirror)
        checked_git(objects, "init", "--quiet", "--bare", what=f"start the {name} tag mirror")
        checked_git(objects, "fetch", "--quiet", "--no-tags", "--", str(self.sources[name]), pin.commit,
                    what=f"fetch {pin.commit[:12]}")
        checked_git(objects, "tag", "--", pin.release, pin.commit, what=f"tag {name} {pin.release}")
        return f"tags/{name}.git"

    def move_pins(self, copy, move, mirrors):
        """Run update-pins.py once per pin, each in its own environment: a tagged pin by its tag, against its own
        mirror (mirrors), so pins.json keeps the release label; an untagged one by its commit. Then check pins.json
        records exactly the move."""
        receipts = {}
        for name, pin in move.pins.items():
            receipts[name] = self.script(copy, f"update-pins-{name}", "deployment/scripts/update-pins.py",
                                         f"--{name}", pin.release or pin.commit, env=mirrors.get(name, ()))
        require_pins(copy.tree, move.pins, "update-pins.py", receipts)
        return list(receipts.values())

    def refresh_templates(self, previous, move, tree):
        """Bring each template file that changed between the Subspace pins up to date where the deployment still
        holds it as scaffolded (template_action); the files kept for review, with why."""
        objects = self.objects(self.sources["subspace"])
        listed = checked_git(objects, "diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", previous,
                             move.pins["subspace"].commit, "--", TEMPLATE, what="list the template changes")
        kept = {}
        for path in sorted(filter(None, listed.split("\0"))):
            relative = path.removeprefix(TEMPLATE)
            old, new = (template_source(objects, commit, path) for commit in (previous, move.pins["subspace"].commit))
            current = deployed(tree, relative)
            match template_action(old, new, current):
                case Keep(reason):
                    kept[relative] = reason
                case Delete():
                    # deployed() has just walked this path: no link on it, and no script has run since.
                    os.unlink(tree / relative)
                case Write(data, executable):
                    write_regular(tree, relative, data, 0o755 if executable else 0o644,
                                  create=isinstance(current, Absent))
        return kept

    def subspace_checkout(self, workdir, move):
        """A checkout of the new Subspace pin in workdir for the agent kit to read."""
        source, commit = workdir / "subspace", move.pins["subspace"].commit
        source.mkdir(mode=0o755)
        objects = self.objects(source / ".git", work_tree=source)
        checked_git(objects, "init", "--quiet", what="start the Subspace checkout")
        checked_git(objects, "fetch", "--quiet", "--no-tags", "--", str(self.sources["subspace"]), commit,
                    what=f"fetch {commit[:12]}")
        checked_git(objects, "checkout", "--quiet", "--detach", commit, what=f"check out {commit[:12]}")
        return source

    def sync_kit(self, copy, source):
        """Run the deployment's agent-kit.py sync against the Subspace checkout."""
        # The runner's user does not own the checkout, which Git otherwise refuses to read.
        return self.script(copy, "agent-kit", "deployment/scripts/agent-kit.py", "sync", "--source", "subspace",
                           env=("GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory",
                                f"GIT_CONFIG_VALUE_0={source.resolve()}"))

    def make_explicit(self, tree, settings):
        """Write settings, as engineer_update_policy.preserve_defaults returns them, where fleet/fleet.json does not
        already set them; every requested setting must be writable."""
        if not settings:
            return ()
        try:
            text = (read_regular(tree, FLEET_INPUTS) or b"").decode("utf-8")
            data = json.loads(text)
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
            write_regular(tree, FLEET_INPUTS, encoded, 0o644, create=False)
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
        check_files(copy.tree)
        objects = self.objects(work_tree=copy.tree, index=copy.index)
        checked_git(objects, "add", "--all", "--", ".", what="stage the update")
        listed = checked_git(objects, "ls-files", "--stage", "-z", what="list the staged files")
        staged = filter(None, listed.split("\0"))
        if any(entry.split(" ", 1)[0] not in REGULAR for entry in staged):
            raise DeployRepoError("the update stages something other than regular files")
        written = checked_git(objects, "write-tree", what="write the update tree").strip()
        if written == checked_git(self.objects(), "rev-parse", f"{parent}^{{tree}}", what="read the parent").strip():
            return None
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

    def checks(self, commit, workdir):
        """The repository's checks, run in a fresh copy of exactly commit's files; a check that needs the network is
        not run."""
        tree = self.export(commit, workdir, f"checks-{commit[:12]}").tree
        try:
            checks = read_checks(tree)
        except ValueError as error:
            raise DeployRepoError(f"the deployment's check manifest: {error}") from None
        return tuple(CheckReceipt.not_run(check.name, "A deployment update check runs offline.") if check.network
                     else self.run_check(check, tree) for check in checks)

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

    def prepare(self, base, move, workdir, *, settings=None):
        """Prepare the update of the deployment repository from base. workdir is the scratch area (see the class);
        the deployment's scripts run there. The head is published in the store as refs/heads/<branch>, ready for
        engineer_forge.Forge.push."""
        branch = self.branch_for(base, move, settings)
        pins = self.baseline(base)
        for name, pin in move.pins.items():
            require_commit(self.objects(self.sources[name]), pin.commit, error=DeployRepoError,
                           message=f"the {name} pin {pin.commit[:12]} is not a commit the {name} store holds")
        copy = self.export(base, workdir, "deployment")
        # The Engineer's Git writes in workdir only before any of the repository's code runs there.
        mirrors = {name: (f"{pins_url_variable(pins[name].repository)}={self.tag_mirror(workdir, name, pin)}",)
                   for name, pin in move.pins.items() if pin.release}
        source = self.subspace_checkout(workdir, move)
        receipts = self.move_pins(copy, move, mirrors)
        kept = self.refresh_templates(pins["subspace"].pin.commit, move, copy.tree)
        if isinstance(deployed(copy.tree, "scripts/agent-kit.py"), Present):
            receipts.append(self.sync_kit(copy, source))
            require_pins(copy.tree, move.pins, "agent-kit.py", {"subspace": receipts[-1], "stargate": receipts[-1]})
        added = self.make_explicit(copy.tree, settings)
        title, body = message(move, kept, added)
        commit = self.commit_tree(copy, base, title, body)
        if commit is None:
            return Prepared(branch, base, None, kept=kept, receipts=tuple(receipts))
        head = self.advance(branch, commit)
        receipts += self.checks(head, workdir)
        return Prepared(branch, base, head, self.changed(base, head), kept, added, tuple(receipts), title, body)

    def add_fix(self, prepared, workdir, change, summary):
        """Add a commit on top of the prepared branch, made by change(tree) in a fresh copy of its head, and run the
        checks again: a failed check is repaired forward, never by rewriting the branch. Returns the Prepared for the
        new head, or the same one when change altered nothing."""
        if prepared.commit is None:
            raise DeployRepoError("nothing was prepared to fix")
        copy = self.export(prepared.commit, workdir, "fix")
        pins = read_pins(read_regular(copy.tree, PINS) or b"")
        change(copy.tree)
        require_pins(copy.tree, {name: pinned.pin for name, pinned in pins.items()}, "the repair")
        commit = self.commit_tree(copy, prepared.commit, summary, "")
        if commit is None:
            return prepared
        head = self.advance(prepared.branch, commit)
        return replace(prepared, commit=head, changed=self.changed(prepared.base, head),
                       receipts=self.checks(head, workdir))

    def publish(self, forge, prepared, base_branch, *, previous=None):
        """Push the prepared branch and find or create its one pull request against base_branch (engineer_forge).
        previous is the head an earlier publish pushed (its Pull's commit), when the branch is published already
        and add_fix has moved it on: Forge.push then moves the published branch by a verified fast-forward from
        exactly that head. Without it, Forge.push only creates the branch. Forge.push also checks that the branch
        still names the prepared commit and is neither the base nor the default branch."""
        if prepared.commit is None:
            raise DeployRepoError("nothing was prepared to publish")
        if previous is not None and (not isinstance(previous, str) or not COMMIT_SHA.fullmatch(previous)
                                     or not self.descends(previous, prepared.commit)):
            raise DeployRepoError(f"{prepared.branch} does not descend from the head published before")
        forge.push(self.store, self.runner, prepared.branch, prepared.commit, base=base_branch, previous=previous)
        return forge.publication(prepared.branch, base_branch).find_or_create(prepared.commit, prepared.title,
                                                                              prepared.body)
