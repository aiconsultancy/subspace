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
import json
import os
from pathlib import Path
import re
import stat
from typing import NamedTuple

from engineer_checks import Check, CheckReceipt, read_checks
from engineer_compare import TEMPLATE
from engineer_git import MAX_BLOB, REGULAR, Result, commit_entry, commit_file, git, object_id, read_entry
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


class Pin(NamedTuple):
    """A pin to move to: a full commit and the release tag that names it, "" for an untagged commit (such as a
    fork's integrated commit), which moves by its commit."""
    commit: str
    release: str = ""


@dataclass(frozen=True)
class Move:
    """The pin each component moves to: {"subspace": Pin, "stargate": Pin}."""
    pins: Mapping[str, Pin]

    def __post_init__(self):
        if set(self.pins) != set(PINNED):
            raise DeployRepoError("a move names a pin for exactly subspace and stargate")
        pins = {name: Pin(*self.pins[name]) for name in PINNED}
        if not all(isinstance(pin.commit, str) and COMMIT_SHA.fullmatch(pin.commit) and isinstance(pin.release, str)
                   for pin in pins.values()):
            raise DeployRepoError("pin moves need full commit SHAs and string release tags")
        object.__setattr__(self, "pins", pins)


@dataclass(frozen=True)
class Prepared:
    """What prepare() made: the Engineer branch and its head commit (None when nothing changed), the paths changed
    since the base, the template files left for review and why, the settings made explicit, each receipt (scripts,
    then checks), and the pull request's title and body."""
    branch: str
    base: str
    commit: str | None
    changed: tuple = ()
    kept: dict = field(default_factory=dict)
    settings: tuple = ()
    receipts: tuple = ()  # CheckReceipts, wire() at the output edge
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
    """A regular file is at the path, with its Git object ID and mode."""
    oid: str
    mode: str


class Blocked(NamedTuple):
    """A directory is where the file goes, or a file is where one of its directories goes."""
    reason: str


def pins_url_variable(repository):
    """The variable update-pins.py reads a repository's URL from: UPDATE_PINS_URL_ and its name, upper case, with
    "-" as "_" (deployment-repo/template/scripts/update-pins.py, remote_tags)."""
    match = REPOSITORY.fullmatch(repository) if isinstance(repository, str) else None
    if match is None:
        raise DeployRepoError("the deployment's pins.json names a repository update-pins.py cannot address")
    return "UPDATE_PINS_URL_" + match["name"].upper().replace("-", "_")


def read_pins(text):
    """{name: {repository, pin}} of the pinned components in pins.json's text."""
    try:
        pins = json.loads(text)
        return {name: {"repository": pins[name]["repository"],
                       "pin": Pin(pins[name]["commit"], pins[name].get("release", "") or "")} for name in PINNED}
    except (TypeError, ValueError, KeyError, AttributeError):
        raise DeployRepoError("the deployment's pins.json does not name both repositories and commits") from None


def inside(root, relative):
    """root/relative, refused if root or any component below it, the file and every directory above it, is a link,
    or if it would reach outside root."""
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or ".." in parts:
        raise DeployRepoError(f"{relative} is not a path inside the deployment repository")
    for depth in range(len(parts) + 1):
        if root.joinpath(*parts[:depth]).is_symlink():
            raise DeployRepoError(f"{relative} passes through a link in the deployment repository")
    return root / relative


def deployed(root, relative):
    """What the deployment holds at relative, from lstat alone: Absent, Present or Blocked. A link anywhere on the
    path (inside) or a special file such as a pipe at it refuses the update, before anything opens it."""
    parts = inside(root, relative).relative_to(root).parts
    for depth in range(1, len(parts) + 1):
        path = root.joinpath(*parts[:depth])
        try:
            mode = os.lstat(path).st_mode
        except FileNotFoundError:
            return Absent()
        if stat.S_ISLNK(mode):
            raise DeployRepoError(f"{relative} passes through a link in the deployment repository")
        if depth < len(parts) and not stat.S_ISDIR(mode):
            return Blocked(f"{Path(*parts[:depth])} is a file where the template needs a directory")
    if stat.S_ISDIR(mode):
        return Blocked("a directory is where the template file goes")
    if not stat.S_ISREG(mode):
        raise DeployRepoError(f"{relative} is not a regular file")
    return Present(object_id("blob", read_regular(root, relative)), "100755" if mode & stat.S_IXUSR else "100644")


def read_regular(root, relative, limit=MAX_BLOB):
    """The bytes of a regular file at relative, opened without following a link or blocking on a pipe, or None when
    it is absent."""
    path = inside(root, relative)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError:
        raise DeployRepoError(f"{relative} cannot be opened safely") from None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise DeployRepoError(f"{relative} is not a regular file")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise DeployRepoError(f"{relative} is larger than {limit} bytes")
    return data


def write_regular(root, relative, data, mode, *, create):
    """Write data to the regular file at relative: a new file when create, else the existing one. It is opened
    without following a link or blocking on a pipe, and anything but a regular file is refused before writing."""
    path = inside(root, relative)
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC | (os.O_CREAT | os.O_EXCL if create else 0)
    try:
        fd = os.open(path, flags, mode)
    except OSError:
        raise DeployRepoError(f"{relative} cannot be written safely") from None
    with os.fdopen(fd, "wb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise DeployRepoError(f"{relative} is not a regular file")
        stream.truncate()
        stream.write(data)
        os.fchmod(stream.fileno(), mode)


def check_files(tree):
    """Refuse anything in the scratch copy but directories and regular files: only those are imported."""
    for folder, directories, files in os.walk(tree):
        for name in (*directories, *files):
            mode = os.lstat(os.path.join(folder, name)).st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise DeployRepoError(f"{os.path.relpath(os.path.join(folder, name), tree)} is not a regular file")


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


def template_action(old, new, current, *, text=None, why=None):
    """What the refresh does with one changed template file: Keep(reason), Write or Delete. old and new are the
    template's Entries at the two Subspace pins (None when absent), current what the deployment holds (deployed),
    and text the new template's contents, or why it has none. A file still as scaffolded follows the template;
    anything else is kept for review."""
    if isinstance(current, Blocked):
        return Keep(current.reason)
    if any(entry is not None and entry.mode not in REGULAR for entry in (old, new)):
        return Keep("the template file is not a regular file")
    if new is not None and why:
        return Keep(why)
    if new is not None and "@@" in text:
        return Keep("the template file has placeholders to fill")
    if current != (Present(old.oid, old.mode) if old is not None else Absent()):
        return Keep("locally modified since it was scaffolded")
    if new is None:
        return Delete()
    return Write(text.encode("utf-8"), new.mode == "100755")


def message(move, kept, settings):
    """(title, body) of the update's commit and pull request, every list in canonical order."""
    subspace, stargate = (move.pins[name].commit[:12] for name in PINNED)
    title = f"chore(pins): move Subspace to {subspace} and Stargate to {stargate}"
    lines = ["Prepared by the Chief Engineer with this repository's own update-pins.py and agent kit."]
    lines += [f"Made explicit: {key}." for key in sorted(settings)]
    lines += [f"Left for review: {path} ({why})." for path, why in sorted(kept.items())]
    return title, "\n".join(lines) + "\n"


def git_output(objects, *args, what, **options):
    """Run Git through an objects reader and return its output, or DeployRepoError."""
    result = objects(*args, **options)
    if not result.ok:
        raise DeployRepoError(f"could not {what}: Git exit {result.returncode}")
    return result.stdout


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
        git_output(objects, "read-tree", commit, what=f"read {commit[:12]}")
        git_output(objects, "checkout-index", "--all", what=f"export {commit[:12]}")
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
        git_output(objects, "init", "--quiet", "--bare", what=f"start the {name} tag mirror")
        git_output(objects, "fetch", "--quiet", "--no-tags", "--", str(self.sources[name]), pin.commit,
                   what=f"fetch {pin.commit[:12]}")
        git_output(objects, "tag", "--", pin.release, pin.commit, what=f"tag {name} {pin.release}")
        return f"tags/{name}.git"

    def move_pins(self, copy, move, mirrors):
        """Run update-pins.py once per pin, each in its own environment: a tagged pin by its tag, against its own
        mirror (mirrors), so pins.json keeps the release label; an untagged one by its commit. Then check pins.json
        records exactly the move."""
        receipts = {}
        for name, pin in move.pins.items():
            receipts[name] = self.script(copy, f"update-pins-{name}", "deployment/scripts/update-pins.py",
                                         f"--{name}", pin.release or pin.commit, env=mirrors.get(name, ()))
        moved = read_pins(read_regular(copy.tree, PINS) or b"")
        wrong = [name for name in PINNED if moved[name]["pin"] != move.pins[name]]
        if wrong:
            raise DeployRepoError("update-pins.py did not record the requested pins for " + ", ".join(wrong),
                                  receipts[wrong[0]])
        return list(receipts.values())

    def refresh_templates(self, previous, move, tree):
        """Bring each template file that changed between the Subspace pins up to date where the deployment still
        holds it as scaffolded (template_action); the files kept for review, with why."""
        objects = self.objects(self.sources["subspace"])
        listed = git_output(objects, "diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", previous,
                            move.pins["subspace"].commit, "--", TEMPLATE, what="list the template changes")
        kept = {}
        for path in sorted(filter(None, listed.split("\0"))):
            relative = path.removeprefix(TEMPLATE)
            (old, why_old), (new, why_new) = (commit_entry(objects, commit, path)
                                              for commit in (previous, move.pins["subspace"].commit))
            if why_old or why_new:
                kept[relative] = why_old or why_new
                continue
            text, why = (read_entry(objects, new, move.pins["subspace"].commit, MAX_BLOB)
                         if new is not None and new.mode in REGULAR else (None, None))
            current = deployed(tree, relative)
            match template_action(old, new, current, text=text, why=why):
                case Keep(reason):
                    kept[relative] = reason
                case Delete():
                    os.unlink(tree / relative)
                case Write(data, executable):
                    (tree / relative).parent.mkdir(parents=True, exist_ok=True)
                    write_regular(tree, relative, data, 0o755 if executable else 0o644,
                                  create=isinstance(current, Absent))
        return kept

    def subspace_checkout(self, workdir, move):
        """A checkout of the new Subspace pin in workdir for the agent kit to read."""
        source, commit = workdir / "subspace", move.pins["subspace"].commit
        source.mkdir(mode=0o755)
        objects = self.objects(source / ".git", work_tree=source)
        git_output(objects, "init", "--quiet", what="start the Subspace checkout")
        git_output(objects, "fetch", "--quiet", "--no-tags", "--", str(self.sources["subspace"]), commit,
                   what=f"fetch {commit[:12]}")
        git_output(objects, "checkout", "--quiet", "--detach", commit, what=f"check out {commit[:12]}")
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
        git_output(objects, "add", "--all", "--", ".", what="stage the update")
        listed = git_output(objects, "ls-files", "--stage", "-z", what="list the staged files")
        staged = filter(None, listed.split("\0"))
        if any(entry.split(" ", 1)[0] not in REGULAR for entry in staged):
            raise DeployRepoError("the update stages something other than regular files")
        written = git_output(objects, "write-tree", what="write the update tree").strip()
        if written == git_output(self.objects(), "rev-parse", f"{parent}^{{tree}}", what="read the parent").strip():
            return None
        when = git_output(self.objects(), "log", "-1", "--format=%cI", parent, what="read the parent date").strip()
        name, email = self.identity
        stamp = {"GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": when,
                 "GIT_COMMITTER_NAME": name, "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_DATE": when}
        return git_output(self.objects(), "commit-tree", written, "-p", parent, "-m", title,
                          *(("-m", body) if body else ()), env=stamp, what="commit the update").strip()

    def advance(self, branch, commit):
        """Point branch at commit by fast-forward only and return the branch's head. A branch that already descends
        from commit (a rerun after add_fix) is resumed as it is; a diverged branch is refused and left unchanged."""
        tip = self.branch_tip(branch)
        if tip == commit:
            return commit
        if tip is None or self.descends(tip, commit):
            git_output(self.objects(), "update-ref", f"refs/heads/{branch}", commit, tip or "",
                       what=f"advance {branch}")
            return commit
        if self.descends(commit, tip):
            return tip
        raise DeployRepoError(f"{branch} has diverged from this update; it is left as it is")

    def changed(self, base, head):
        """The paths head changes from base."""
        listed = git_output(self.objects(), "diff", "--name-only", "--no-renames", "-z", base, head,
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
        previous = pins["subspace"]["pin"].commit
        kind = self.objects(self.sources["subspace"])("cat-file", "-t", previous) if (
            isinstance(previous, str) and COMMIT_SHA.fullmatch(previous)) else None
        if kind is None or not kind.ok or kind.stdout.strip() != "commit":
            raise DeployRepoError(f"the base's {PINS} pins Subspace to a commit the Subspace store does not hold")
        return pins

    def prepare(self, base, move, workdir, *, settings=None):
        """Prepare the update of the deployment repository from base. workdir is the scratch area (see the class);
        the deployment's scripts run there. The head is published in the store as refs/heads/<branch>, ready for
        engineer_forge.Forge.push."""
        branch = self.branch_for(base, move, settings)
        pins = self.baseline(base)
        copy = self.export(base, workdir, "deployment")
        # The Engineer's Git writes in workdir only before any of the repository's code runs there.
        mirrors = {name: (f"{pins_url_variable(pins[name]['repository'])}={self.tag_mirror(workdir, name, pin)}",)
                   for name, pin in move.pins.items() if pin.release}
        source = self.subspace_checkout(workdir, move)
        receipts = self.move_pins(copy, move, mirrors)
        kept = self.refresh_templates(pins["subspace"]["pin"].commit, move, copy.tree)
        if (copy.tree / "scripts/agent-kit.py").is_file():
            receipts.append(self.sync_kit(copy, source))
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
        change(copy.tree)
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
        if previous is not None and not self.descends(previous, prepared.commit):
            raise DeployRepoError(f"{prepared.branch} does not descend from the head published before")
        forge.push(self.store, self.runner, prepared.branch, prepared.commit, base=base_branch, previous=previous)
        return forge.publication(prepared.branch, base_branch).find_or_create(prepared.commit, prepared.title,
                                                                              prepared.body)
