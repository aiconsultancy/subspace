"""Prepare a deployment repository's update as one commit on an Engineer branch: its pins moved with its own
scripts/update-pins.py, the deployment template files it still holds as scaffolded refreshed from the new Subspace
pin, its agent kit synced with its own scripts/agent-kit.py, and the settings an update keeps made explicit. No
service loads it yet.

The repository's scripts and checks are its own code: they run through the caller's sandboxed check runner
(engineer_checks.run_check), in a scratch copy of files with no Git metadata. The Engineer's Git reads only its own
bare store and an index outside the scratch area, so nothing a script writes can configure the Git that commits
its result. Every input is a full commit and the commit is reproducible: a rerun of the same inputs makes the same
commit on the same branch, so its pull request is found again, never made twice.
"""

from dataclasses import dataclass, field, replace
import json
import os
from pathlib import Path
import re
import stat
from typing import Callable

from engineer_checks import Check, CheckReceipt, read_checks
from engineer_compare import TEMPLATE
from engineer_git import MAX_BLOB, REGULAR, commit_entry, git, read_entry
from engineer_plans import digest
from fleet_validate import COMMIT_SHA

PINNED = ("subspace", "stargate")
PINS = "pins.json"
FLEET_INPUTS = "fleet/fleet.json"
SCRIPT_SECONDS = 300
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*")


class DeployRepoError(RuntimeError):
    """The update cannot be prepared from these inputs; receipt is the failed script's CheckReceipt, if one failed."""

    def __init__(self, message, receipt=None):
        super().__init__(message)
        self.receipt = receipt


@dataclass(frozen=True)
class Move:
    """The pins to move to, each with the release tag that names it (None for an untagged commit, such as a fork's
    integrated commit)."""
    subspace: str
    stargate: str
    releases: dict = field(default_factory=dict)  # {"subspace" | "stargate": tag}

    def __post_init__(self):
        if not all(isinstance(value, str) and COMMIT_SHA.fullmatch(value) for value in (self.subspace, self.stargate)):
            raise DeployRepoError("pin moves need full commit SHAs")
        if not set(self.releases) <= set(PINNED) or not all(isinstance(tag, str) for tag in self.releases.values()):
            raise DeployRepoError("a release tag is named for an unknown pin")
        # An empty tag names no release: that pin moves by its commit, as an untagged one does.
        object.__setattr__(self, "releases", {name: tag for name, tag in self.releases.items() if tag})


@dataclass(frozen=True)
class Prepared:
    """What prepare() made: the Engineer branch and its head commit (None when nothing changed), the paths changed
    since the base, the template files left for review and why, the settings made explicit, each check's receipt,
    and the pull request's title and body."""
    branch: str
    base: str
    commit: str | None
    changed: tuple = ()
    kept: dict = field(default_factory=dict)
    settings: tuple = ()
    receipts: tuple = ()  # CheckReceipts, wire() at the output edge
    title: str = ""
    body: str = ""


def pins_url_variable(repository):
    """The variable update-pins.py reads a repository's URL from: UPDATE_PINS_URL_ and its name, upper case, with
    "-" as "_" (deployment-repo/template/scripts/update-pins.py, remote_tags)."""
    if not isinstance(repository, str) or not REPOSITORY.fullmatch(repository) or "." in repository.split("/")[1]:
        raise DeployRepoError("the deployment's pins.json names a repository update-pins.py cannot address")
    return "UPDATE_PINS_URL_" + repository.split("/")[1].upper().replace("-", "_")


def read_pins(text):
    """{name: {repository, commit, release}} of the pinned components in pins.json's text."""
    try:
        pins = json.loads(text)
        return {name: {"repository": pins[name]["repository"], "commit": pins[name]["commit"],
                       "release": pins[name].get("release", "")} for name in PINNED}
    except (TypeError, ValueError, KeyError, AttributeError):
        raise DeployRepoError("the deployment's pins.json does not name both repositories and commits") from None


def is_executable(path):
    return bool(path.lstat().st_mode & stat.S_IXUSR)


def inside(root, relative):
    """root/relative, refused if any of its components, the file and every directory above it, is a link, or if
    it would reach outside root."""
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or ".." in parts:
        raise DeployRepoError(f"{relative} is not a path inside the deployment repository")
    for depth in range(1, len(parts) + 1):
        if (root.joinpath(*parts[:depth])).is_symlink():
            raise DeployRepoError(f"{relative} passes through a link in the deployment repository")
    return root / relative


def blocked(root, relative):
    """Why a template file cannot be written at relative: a directory where the file goes, or a file where one of
    its directories goes; None when the path is clear."""
    target = root / relative
    if target.is_dir():
        return "a directory is where the template file goes"
    parent = target.parent
    while parent != root:
        if parent.exists() and not parent.is_dir():
            return f"{parent.relative_to(root)} is a file where the template needs a directory"
        parent = parent.parent
    return None


def check_files(tree):
    """Refuse anything in the scratch copy but directories and regular files: only those are imported."""
    for folder, directories, files in os.walk(tree):
        for name in (*directories, *files):
            mode = os.lstat(os.path.join(folder, name)).st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise DeployRepoError(f"{os.path.relpath(os.path.join(folder, name), tree)} is not a regular file")


def merge_settings(data, settings):
    """Set each {path: value} that data does not already set, in canonical order; (added, not added) dotted paths."""
    added, missed = [], []
    for path, value in sorted(settings.items()):
        into = data
        for key in path[:-1]:
            into = into.setdefault(key, {}) if isinstance(into, dict) else None
        if isinstance(into, dict) and path[-1] not in into:
            into[path[-1]] = value
            added.append(".".join(path))
        elif not isinstance(into, dict):
            missed.append(".".join(path))
    return tuple(added), tuple(missed)


def json_like(text, data):
    """data as JSON in text's own layout: its indentation (two spaces when it has none to copy), its key order and
    whether it ends with a newline, so a file that follows that layout changes only where a setting is added."""
    indent = next((match[1] for match in re.finditer(r"\n([ \t]+)\S", text)), "  ")
    return json.dumps(data, indent=indent, ensure_ascii=False) + ("\n" if text.endswith("\n") else "")


def message(move, kept, settings):
    """(title, body) of the update's commit and pull request, every list in canonical order."""
    title = f"chore(pins): move Subspace to {move.subspace[:12]} and Stargate to {move.stargate[:12]}"
    lines = ["Prepared by the Chief Engineer with this repository's own update-pins.py and agent kit."]
    lines += [f"Made explicit: {key}." for key in sorted(settings)]
    lines += [f"Left for review: {path} ({why})." for path, why in sorted(kept.items())]
    return title, "\n".join(lines) + "\n"


@dataclass(frozen=True)
class DeploymentStore:
    """A deployment repository's private bare store and the services that update it: the Engineer's Git runner, the
    sandboxed check runner, the Subspace and Stargate stores holding the commits to pin ({"subspace", "stargate"}),
    the commit identity (name, email) and a private directory (index and Engineer-owned checkouts) the sandbox cannot
    write. Call under the caller's lock on store."""
    runner: Callable
    run_check: Callable
    store: Path
    sources: dict
    identity: tuple
    private: Path

    def objects(self, store):
        """A reader of store's objects, as engineer_git's helpers take one."""
        return lambda *args, **options: git(self.runner, store, *args, **options)

    def git(self, *args, store=None, work_tree=None, index=None, env=None, what):
        environment = {**(env or {}), **({"GIT_INDEX_FILE": str(index)} if index else {})}
        result = git(self.runner, store or self.store, *args, work_tree=work_tree, env=environment)
        if not result.ok:
            raise DeployRepoError(f"could not {what}: Git exit {result.returncode}")
        return result.stdout

    def export(self, commit, tree, index):
        """commit's files in a new directory tree, with no Git metadata there: the index stays private."""
        try:
            tree.mkdir(mode=0o700)
        except OSError:
            raise DeployRepoError(f"{tree.name} already exists in the scratch area") from None
        self.git("read-tree", commit, work_tree=tree, index=index, what=f"read {commit[:12]}")
        self.git("checkout-index", "--all", work_tree=tree, index=index, what=f"export {commit[:12]}")

    def branch_for(self, base, move, settings):
        """The deterministic Engineer branch for an update of base: the same inputs always name the same branch."""
        explicit = sorted([list(path), value] for path, value in (settings or {}).items())
        inputs = [base, move.subspace, move.stargate, move.releases, explicit, list(self.identity)]
        return f"engineer/pins-{digest(inputs)[:12]}"

    def script(self, workdir, name, path, *args, env=()):
        """Run one of the deployment's scripts from workdir; a non-zero exit fails the update."""
        receipt = self.run_check(Check(name, ("/usr/bin/env", *env, "python3", "-B", path, *args), SCRIPT_SECONDS),
                                 workdir)
        if receipt.status != "exited" or receipt.exit_code != 0:
            outcome = receipt.status if receipt.status != "exited" else f"exit {receipt.exit_code}"
            raise DeployRepoError(f"the deployment's {path} ({name}) did not succeed: {outcome}", receipt)
        return receipt

    def tag_mirror(self, workdir, name, commit, tag):
        """A bare repository in workdir holding only commit, tagged tag, for update-pins.py to resolve offline."""
        mirror = workdir / "tags" / f"{name}.git"
        mirror.parent.mkdir(mode=0o700, exist_ok=True)
        self.git("init", "--quiet", "--bare", store=mirror, what=f"start the {name} tag mirror")
        self.git("fetch", "--quiet", "--no-tags", "--", str(self.sources[name]), commit, store=mirror,
                 what=f"fetch {commit[:12]}")
        self.git("tag", "--", tag, commit, store=mirror, what=f"tag {name} {tag}")
        return f"tags/{name}.git"

    def move_pins(self, workdir, tree, move, mirrors):
        """Run update-pins.py once per pin, each in its own environment: a tagged pin by its tag, against its own
        mirror (mirrors), so pins.json keeps the release label; an untagged one by its commit. Then check pins.json
        records exactly the move."""
        receipts = []
        for name in PINNED:
            tag = move.releases.get(name)
            receipts.append(self.script(workdir, f"update-pins-{name}", "deployment/scripts/update-pins.py",
                                        f"--{name}", tag or getattr(move, name), env=mirrors.get(name, ())))
        moved = read_pins(inside(tree, PINS).read_text())
        if any((moved[name]["commit"], moved[name]["release"]) != (getattr(move, name), move.releases.get(name, ""))
               for name in PINNED):
            wrong = [name for name in PINNED if (moved[name]["commit"], moved[name]["release"])
                     != (getattr(move, name), move.releases.get(name, ""))]
            raise DeployRepoError("update-pins.py did not record the requested pins for " + ", ".join(wrong),
                                  receipts[-1])
        return receipts

    def refresh_templates(self, previous, move, tree):
        """Bring each template file that changed between the Subspace pins up to date where the deployment still
        holds it as scaffolded: the old template's bytes and mode, or absent from both. Anything else is kept for
        review, with why."""
        source = self.sources["subspace"]
        objects = self.objects(source)
        listed = self.git("diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", previous, move.subspace, "--",
                          TEMPLATE, store=source, what="list the template changes")
        kept = {}
        for path in sorted(filter(None, listed.split("\0"))):
            relative = path.removeprefix(TEMPLATE)
            entries = [commit_entry(objects, commit, path) for commit in (previous, move.subspace)]
            texts = [read_entry(objects, entry, commit, MAX_BLOB) if entry else (None, why)
                     for (entry, why), commit in zip(entries, (previous, move.subspace))]
            (old, _), (new, _) = entries
            target = inside(tree, relative)
            if reason := blocked(tree, relative):
                kept[relative] = reason
                continue
            current = (target.read_bytes(), "100755" if is_executable(target) else "100644") if target.is_file() \
                else None
            why = next((reason for _, reason in texts if reason), None)
            if why or any(entry and entry.mode not in REGULAR for entry in (old, new)):
                kept[relative] = why or "the template file is not a regular file"
            elif "@@" in "".join(text or "" for text, _ in texts):
                kept[relative] = "the template file has placeholders to fill"
            elif current != ((texts[0][0].encode(), old.mode) if old else None):
                kept[relative] = "locally modified since it was scaffolded"
            elif new is None:
                target.unlink(missing_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(texts[1][0])
                target.chmod(0o755 if new.mode == "100755" else 0o644)
        return kept

    def subspace_checkout(self, workdir, move):
        """A checkout of the new Subspace pin in workdir for the agent kit to read."""
        source = workdir / "subspace"
        source.mkdir(mode=0o700)
        self.git("init", "--quiet", store=source / ".git", work_tree=source, what="start the Subspace checkout")
        self.git("fetch", "--quiet", "--no-tags", "--", str(self.sources["subspace"]), move.subspace,
                 store=source / ".git", work_tree=source, what=f"fetch {move.subspace[:12]}")
        self.git("checkout", "--quiet", "--detach", move.subspace, store=source / ".git", work_tree=source,
                 what=f"check out {move.subspace[:12]}")
        return source

    def sync_kit(self, workdir, source):
        """Run the deployment's agent-kit.py sync against the Subspace checkout."""
        # The runner's user does not own the checkout, which Git otherwise refuses to read.
        return self.script(workdir, "agent-kit", "deployment/scripts/agent-kit.py", "sync", "--source", "subspace",
                           env=("GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory",
                                f"GIT_CONFIG_VALUE_0={source.resolve()}"))

    def make_explicit(self, tree, settings):
        """Write settings, as engineer_update_policy.preserve_defaults returns them, where fleet/fleet.json does not
        already set them; every requested setting must be writable."""
        if not settings:
            return ()
        inputs = inside(tree, FLEET_INPUTS)
        try:
            text = inputs.read_text()
            data = json.loads(text)
        except (OSError, UnicodeDecodeError, ValueError):
            data = None
        if not isinstance(data, dict):
            raise DeployRepoError(f"settings to keep need a {FLEET_INPUTS} JSON object: "
                                  + ", ".join(".".join(path) for path in sorted(settings)))
        added, missed = merge_settings(data, settings)
        if missed:
            raise DeployRepoError(f"{FLEET_INPUTS} cannot hold " + ", ".join(missed))
        if added:
            inputs.write_text(json_like(text, data))
        return added

    def commit_staged(self, tree, index, parent, branch, title, body):
        """Stage tree's files and commit them on parent; (commit, paths changed from parent), or (None, ()) when
        nothing changed. The branch advances only by fast-forward; when its tip already descends from this commit,
        as after add_fix, the tip is kept. parent's date and the identity make the commit reproducible."""
        check_files(tree)
        self.git("add", "--all", "--", ".", work_tree=tree, index=index, what="stage the update")
        changed = tuple(filter(None, self.git("diff", "--cached", "--name-only", "-z", parent, work_tree=tree,
                                              index=index, what="list the update").split("\0")))
        if not changed:
            return None, ()
        written = self.git("write-tree", index=index, what="write the update tree").strip()
        when = self.git("log", "-1", "--format=%cI", parent, what="read the parent date").strip()
        name, email = self.identity
        stamp = {"GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": when,
                 "GIT_COMMITTER_NAME": name, "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_DATE": when}
        commit = self.git("commit-tree", written, "-p", parent, "-m", title, *(("-m", body) if body else ()),
                          env=stamp, what="commit the update").strip()
        tip = git(self.runner, self.store, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}^{{commit}}")
        resumed = tip.stdout.strip()
        if tip.ok and resumed != commit and git(self.runner, self.store, "merge-base", "--is-ancestor", commit,
                                                resumed).ok:
            listed = self.git("diff", "--name-only", "-z", parent, resumed, what="list the resumed branch")
            return resumed, tuple(filter(None, listed.split("\0")))
        self.git("update-ref", f"refs/heads/{branch}", commit, *((tip.stdout.strip(),) if tip.ok else ("",)),
                 what=f"advance {branch}")
        return commit, changed

    def checks(self, commit, workdir):
        """The repository's checks, run in a fresh copy of exactly commit's files; a check that needs the network is
        not run."""
        tree = workdir / f"checks-{commit[:12]}"
        self.export(commit, tree, self.private / f"checks-{commit[:12]}.index")
        try:
            checks = read_checks(tree)
        except ValueError as error:
            raise DeployRepoError(f"the deployment's check manifest: {error}") from None
        return tuple(CheckReceipt.not_run(check.name, "A deployment update check runs offline.") if check.network
                     else self.run_check(check, tree) for check in checks)

    def prepare(self, base, move, workdir, *, settings=None):
        """Prepare the update of the deployment repository from base. workdir is a private, empty directory the caller
        provisions for the check runner; the deployment's scripts run there. The head is published in the store as
        refs/heads/<branch>, ready for engineer_forge.Forge.push."""
        branch = self.branch_for(base, move, settings)
        entry, why = commit_entry(self.objects(self.store), base, PINS)
        if entry is None or entry.mode not in REGULAR:
            raise DeployRepoError(f"the base has no {PINS} as a regular file" + (f": {why}" if why else ""))
        pins = read_pins(self.git("show", f"{base}:{PINS}", what="read the base pins"))
        tree, index = workdir / "deployment", self.private / "update.index"
        self.export(base, tree, index)
        # The Engineer's Git writes in workdir only before any of the repository's code runs there.
        mirrors = {name: (f"{pins_url_variable(pins[name]['repository'])}="
                          f"{self.tag_mirror(workdir, name, getattr(move, name), move.releases[name])}",)
                   for name in PINNED if move.releases.get(name)}
        source = self.subspace_checkout(workdir, move)
        receipts = self.move_pins(workdir, tree, move, mirrors)
        kept = self.refresh_templates(pins["subspace"]["commit"], move, tree)
        if (tree / "scripts/agent-kit.py").is_file():
            receipts.append(self.sync_kit(workdir, source))
        added = self.make_explicit(tree, settings)
        title, body = message(move, kept, added)
        commit, changed = self.commit_staged(tree, index, base, branch, title, body)
        if commit is None:
            return Prepared(branch, base, None, kept=kept, receipts=tuple(receipts))
        receipts += self.checks(commit, workdir)
        return Prepared(branch, base, commit, changed, kept, added, tuple(receipts), title, body)

    def add_fix(self, prepared, workdir, change, summary):
        """Add a commit on top of the prepared branch, made by change(tree) in a fresh copy of its head, and run the
        checks again: a failed check is repaired forward, never by rewriting the branch. Returns the Prepared for the
        new head, or the same one when change altered nothing."""
        if prepared.commit is None:
            raise DeployRepoError("nothing was prepared to fix")
        tree, index = workdir / "fix", self.private / "fix.index"
        self.export(prepared.commit, tree, index)
        change(tree)
        commit, changed = self.commit_staged(tree, index, prepared.commit, prepared.branch, summary, "")
        if commit is None:
            return prepared
        return replace(prepared, commit=commit, changed=tuple(sorted({*prepared.changed, *changed})),
                       receipts=self.checks(commit, workdir))

    def publish(self, forge, prepared, base_branch):
        """Push the prepared branch and find or create its one pull request (engineer_forge)."""
        if prepared.commit is None:
            raise DeployRepoError("nothing was prepared to publish")
        ref = f"refs/heads/{prepared.branch}^{{commit}}"
        tip = git(self.runner, self.store, "rev-parse", "--verify", "--quiet", ref)
        if not tip.ok or tip.stdout.strip() != prepared.commit:
            raise DeployRepoError(f"{prepared.branch} in the work store no longer names the prepared commit")
        forge.push(self.store, self.runner, prepared.branch, prepared.commit)
        return forge.publication(prepared.branch, base_branch).find_or_create(prepared.commit, prepared.title,
                                                                              prepared.body)
