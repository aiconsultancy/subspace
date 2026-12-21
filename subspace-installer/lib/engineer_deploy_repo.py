"""Prepare a deployment repository's update as one commit on an Engineer branch: its pins moved with its own
scripts/update-pins.py, its agent kit synced with its own scripts/agent-kit.py, the deployment template files it still
holds as scaffolded refreshed from the new Subspace pin, and the settings an update must make explicit. No service
loads it yet.

The repository's scripts and checks are its own code: they run through the caller's sandboxed check runner
(engineer_checks.run_check), never directly. Every input is a full commit, and the commit is reproducible: a rerun of
the same inputs makes the same commit on the same branch, so its pull request is found again, never made twice.
"""

from dataclasses import dataclass, field, replace
import json
import os
from pathlib import Path
import re

from engineer_checks import Check, read_checks
from engineer_git import git, read_entry, tree_entries
from engineer_plans import digest
from fleet_validate import COMMIT_SHA

TEMPLATE = "deployment-repo/template/"
PINNED = ("subspace", "stargate")
FLEET_INPUTS = "fleet/fleet.json"
SCRIPT_SECONDS = 300
EXECUTABLE = "100755"


class DeployRepoError(RuntimeError):
    """The update cannot be prepared from these inputs; receipt is the failed script's, if one failed."""

    def __init__(self, message, receipt=None):
        super().__init__(message)
        self.receipt = receipt


@dataclass(frozen=True)
class Move:
    """The pins to move to, each with the release tag that names it (None for an untagged commit, such as a fork's
    integrated commit), and the Subspace commit the deployment's templates were last refreshed from."""
    subspace_from: str
    subspace: str
    stargate: str
    releases: dict = field(default_factory=dict)  # {"subspace" | "stargate": tag}

    def __post_init__(self):
        if not all(isinstance(value, str) and COMMIT_SHA.fullmatch(value)
                   for value in (self.subspace_from, self.subspace, self.stargate)):
            raise DeployRepoError("pin moves need full commit SHAs")
        if not set(self.releases) <= set(PINNED) or not all(isinstance(tag, str) for tag in self.releases.values()):
            raise DeployRepoError("a release tag is named for an unknown pin")


@dataclass(frozen=True)
class Prepared:
    """What prepare() made: the Engineer branch and its commit (None when nothing changed), the paths it changed,
    the template files it left for review and why, the settings it made explicit and each check's receipt."""
    branch: str
    base: str
    commit: str | None
    changed: tuple = ()
    kept: dict = field(default_factory=dict)
    settings: tuple = ()
    receipts: tuple = ()
    message: str = ""


def branch_for(base, move, settings):
    """The deterministic Engineer branch for an update of base: the same inputs always name the same branch."""
    return f"engineer/pins-{digest([base, move.subspace, move.stargate, move.releases, settings or {}])[:12]}"


class Repository:
    """Git on one repository through the Engineer's hardened runner."""

    def __init__(self, runner, git_dir, work_tree=None):
        self.runner, self.git_dir, self.work_tree = runner, Path(git_dir), work_tree

    def __call__(self, *args, binary=False, env=None):
        return git(self.runner, self.git_dir, *args, work_tree=self.work_tree, binary=binary, env=env)

    def ok(self, *args, what, env=None):
        result = self(*args, env=env)
        if not result.ok:
            raise DeployRepoError(f"could not {what}: Git exit {result.returncode}")
        return result.stdout


def checkout(runner, store, commit, directory):
    """A work tree of store at commit, detached, in directory."""
    directory.mkdir(mode=0o700)
    repo = Repository(runner, directory / ".git", directory)
    repo.ok("init", "--quiet", what="start a work tree")
    repo.ok("fetch", "--quiet", "--no-tags", "--", str(store), commit, what=f"fetch {commit[:12]}")
    repo.ok("checkout", "--quiet", "--detach", commit, what=f"check out {commit[:12]}")
    return repo


def pin_arguments(runner, move, sources, workdir, tree):
    """update-pins.py's arguments and environment. A tagged pin is passed by its tag, resolved offline against a
    bare repository in workdir that holds only that tag, so pins.json keeps the release label; an untagged pin is
    passed by its commit, which the script records with no label."""
    try:
        repositories = {name: json.loads((tree / "pins.json").read_text())[name]["repository"] for name in PINNED}
    except (OSError, ValueError, KeyError, TypeError):
        raise DeployRepoError("the deployment's pins.json does not name both repositories") from None
    arguments, environment = [], []
    for name in PINNED:
        commit, tag = getattr(move, name), move.releases.get(name)
        arguments += [f"--{name}", tag or commit]
        if tag is None:
            continue
        variable = "UPDATE_PINS_URL_" + str(repositories[name]).split("/")[-1].upper().replace("-", "_")
        if not re.fullmatch(r"UPDATE_PINS_URL_[A-Z0-9_]+", variable):
            raise DeployRepoError(f"the deployment's {name} repository has no usable name")
        (workdir / "tags").mkdir(mode=0o700, exist_ok=True)
        mirror = Repository(runner, workdir / "tags" / f"{name}.git")
        mirror.ok("init", "--quiet", "--bare", what=f"start the {name} tag mirror")
        mirror.ok("fetch", "--quiet", "--no-tags", "--", str(sources[name]), commit, what=f"fetch {commit[:12]}")
        mirror.ok("tag", "--", tag, commit, what=f"tag {name} {tag}")
        environment.append(f"{variable}=tags/{name}.git")
    return arguments, environment


def run_script(run_check, workdir, name, argv):
    """Run one of the deployment's scripts from workdir, failing the update on a non-zero exit."""
    receipt = run_check(Check(name, argv, SCRIPT_SECONDS), workdir)
    if receipt["outcome"] != "exited" or receipt["exitCode"] != 0:
        raise DeployRepoError(f"the deployment's {name} did not succeed", receipt)
    return receipt


def inside(root, relative):
    """root/relative, refused if it would reach outside root or through a link."""
    target = root / relative
    resolved = Path(os.path.realpath(target.parent))
    if not resolved.is_relative_to(root.resolve()) or target.is_symlink():
        raise DeployRepoError(f"{relative} leaves the deployment repository")
    return target


@dataclass(frozen=True)
class TemplateFile:
    text: str | None  # None when the commit has no such file
    executable: bool = False
    why: str | None = None  # why it cannot be read as text, if it cannot


def template_file(source, commit, path):
    entries, why = tree_entries(source, commit, [path])
    entry = next((entry for entry in entries or () if entry.path == path), None)
    if why is not None or entry is None:
        return TemplateFile(None, why=why)
    text, why = read_entry(source, entry, commit, 1024 * 1024)
    return TemplateFile(text, entry.mode == EXECUTABLE, why)


def refresh_templates(source, move, tree):
    """Bring each template file that changed between the pins up to date where the deployment still holds it as
    scaffolded: equal to the old template, or absent from both. Anything else is kept for review, with why."""
    listed = source.ok("diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", move.subspace_from, move.subspace,
                       "--", TEMPLATE, what="list the template changes")
    kept = {}
    for path in filter(None, listed.split("\0")):
        relative = path.removeprefix(TEMPLATE)
        old, new = (template_file(source, commit, path) for commit in (move.subspace_from, move.subspace))
        target = inside(tree, relative)
        current = target.read_bytes() if target.is_file() else None
        if old.why or new.why:
            kept[relative] = old.why or new.why
        elif "@@" in (old.text or "") + (new.text or ""):
            kept[relative] = "the template file has placeholders to fill"
        elif current != (old.text.encode() if old.text is not None else None):
            kept[relative] = "locally modified since it was scaffolded"
        elif new.text is None:
            target.unlink(missing_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(new.text)
            target.chmod(0o755 if new.executable else 0o644)
    return kept


def leaves(value, path=()):
    """{dotted path: value} of every non-mapping value in a settings mapping."""
    if not isinstance(value, dict):
        return {path: value}
    return {key: leaf for name, child in value.items() for key, leaf in leaves(child, (*path, name)).items()}


def nested(flat):
    result = {}
    for path, value in flat.items():
        into = result
        for name in path[:-1]:
            into = into.setdefault(name, {})
        into[path[-1]] = value
    return result


@dataclass(frozen=True)
class Defaults:
    """The candidate's changed defaults: those kept by setting the old value explicitly (keep, settings for
    make_explicit) and the paths whose old behaviour the candidate cannot keep, which need a decision; refused when the
    candidate refuses the installation's inputs as they are, which needs a decision whatever changed."""
    keep: dict
    cannot: tuple
    refused: bool = False


def preserved_defaults(inputs, installed, evaluate):
    """Which of the candidate's changed settings the installation can keep as they behave now.

    inputs are the installation's fleet inputs; installed is the effective settings the installed release computes
    from them; evaluate(inputs) is the candidate's own effective settings for inputs (its effective-config, run in
    the check sandbox), raising ValueError when the candidate refuses them. A changed setting the inputs leave to its
    default is kept when the candidate accepts the old value explicitly and nothing else then differs from its own
    result. A changed setting the inputs do set, or one whose old value the candidate refuses, cannot be kept."""
    old, given = leaves(installed), leaves(inputs)
    try:
        new = leaves(evaluate(inputs))
    except ValueError:
        return Defaults({}, (), refused=True)
    changed = sorted(path for path in old.keys() | new.keys() if old.get(path) != new.get(path))
    keep, cannot = {}, []
    for path in changed:
        if path in given or path not in old:
            cannot.append(".".join(path))
            continue
        try:
            trial = leaves(evaluate(nested({**given, **keep, path: old[path]})))
        except ValueError:
            trial = None
        expected = {**new, **keep, path: old[path]}
        if trial == expected:
            keep[path] = old[path]
        else:
            cannot.append(".".join(path))
    return Defaults(nested(keep), tuple(cannot))


def make_explicit(tree, settings):
    """Add each setting fleet/fleet.json does not already set, keeping every value it sets; the dotted keys added."""
    inputs = inside(tree, FLEET_INPUTS)
    if not settings or not inputs.is_file():
        return ()
    try:
        data, added = json.loads(inputs.read_text()), []
    except (UnicodeDecodeError, ValueError):
        data = None
    if not isinstance(data, dict):
        raise DeployRepoError(f"the deployment's {FLEET_INPUTS} is not a JSON object")

    def merge(into, values, prefix):
        for key, value in values.items():
            if isinstance(value, dict) and isinstance(into.get(key, {}), dict):
                merge(into.setdefault(key, {}), value, f"{prefix}{key}.")
            elif key not in into:
                into[key] = value
                added.append(prefix + key)

    merge(data, settings, "")
    if added:
        inputs.write_text(json.dumps(data, indent=2) + "\n")
    return tuple(added)


def message(move, kept, settings):
    lines = [f"chore(pins): move Subspace to {move.subspace[:12]} and Stargate to {move.stargate[:12]}", "",
             "Prepared by the Chief Engineer with this repository's own update-pins.py and agent kit."]
    lines += [f"Made explicit: {key}." for key in settings]
    lines += [f"Left for review: {path} ({why})." for path, why in sorted(kept.items())]
    return "\n".join(lines) + "\n"


def commit_to_branch(repo, store, parent, branch, text, identity):
    """Commit the work tree's staged changes on parent and advance branch in store to it, fast-forward only; the
    commit, or None when nothing is staged. parent's own date and the caller's identity make it reproducible."""
    if not repo.ok("diff", "--cached", "--name-only", "-z", what="list the staged changes"):
        return None
    when = repo.ok("log", "-1", "--format=%cI", parent, what="read the parent date").strip()
    name, email = identity
    stamp = {"GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": when,
             "GIT_COMMITTER_NAME": name, "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_DATE": when}
    repo.ok("commit", "--quiet", "-m", text, env=stamp, what="commit the update")
    commit = repo.ok("rev-parse", "HEAD", what="read the update commit").strip()
    Repository(repo.runner, store).ok("fetch", "--quiet", "--no-tags", "--", str(repo.work_tree),
                                      f"{commit}:refs/heads/{branch}", what=f"advance {branch} in the work store")
    return commit


def staged(repo):
    repo.ok("add", "--all", "--", ".", what="stage the update")
    return tuple(filter(None, repo.ok("diff", "--cached", "--name-only", "-z", what="list the update").split("\0")))


def prepare(runner, run_check, store, base, sources, move, workdir, *, identity, settings=None):
    """Prepare the update of the deployment repository in store from base, under the caller's lock on store.

    sources maps "subspace" and "stargate" to stores holding move's commits (both Subspace commits for Subspace).
    workdir is a private, empty directory the caller provisions for the check runner; the deployment's scripts run
    there, its checks in its work tree. The commit is published in store as refs/heads/<branch>, ready for
    engineer_forge.Forge.push. identity is (name, email).
    """
    branch = branch_for(base, move, settings)
    tree = workdir / "deployment"
    repo = checkout(runner, store, base, tree)
    arguments, environment = pin_arguments(runner, move, sources, workdir, tree)
    receipts = [run_script(run_check, workdir, "update-pins", ("/usr/bin/env", *environment, "python3", "-B",
                                                                "deployment/scripts/update-pins.py", *arguments))]
    if (tree / "scripts/agent-kit.py").is_file():
        checkout(runner, sources["subspace"], move.subspace, workdir / "subspace")
        # The runner's user does not own the source checkout, which Git otherwise refuses to read.
        receipts.append(run_script(run_check, workdir, "agent-kit", (
            "/usr/bin/env", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory",
            f"GIT_CONFIG_VALUE_0={(workdir / 'subspace').resolve()}", "python3", "-B",
            "deployment/scripts/agent-kit.py", "sync", "--source", "subspace")))
    kept = refresh_templates(Repository(runner, sources["subspace"]), move, tree)
    added = make_explicit(tree, settings)
    changed, text = staged(repo), message(move, kept, added)
    commit = commit_to_branch(repo, store, base, branch, text, identity)
    if commit is None:
        return Prepared(branch, base, None, kept=kept, receipts=tuple(receipts))
    receipts += [run_check(check, tree) for check in read_checks(tree)]
    return Prepared(branch, base, commit, changed, kept, added, tuple(receipts), text)


def add_fix(runner, run_check, store, prepared, workdir, change, summary, *, identity):
    """Add a commit on top of the prepared branch, made by change(tree) in a fresh work tree at its head, and run the
    repository's checks again on it: a failed check is repaired forward, never by rewriting the branch. Returns the
    Prepared for the new head, or the same one when change altered nothing."""
    tree = workdir / "fix"
    repo = checkout(runner, store, prepared.commit, tree)
    change(tree)
    changed = staged(repo)
    commit = commit_to_branch(repo, store, prepared.commit, prepared.branch, summary, identity)
    if commit is None:
        return prepared
    receipts = tuple(run_check(check, tree) for check in read_checks(tree))
    return replace(prepared, commit=commit, changed=tuple(sorted({*prepared.changed, *changed})), receipts=receipts)


def publish(forge, store, runner, prepared, base_branch):
    """Push the prepared branch and find or create its one pull request (engineer_forge)."""
    title, _, body = prepared.message.partition("\n\n")
    forge.push(store, runner, prepared.branch, prepared.commit)
    return forge.publication(prepared.branch, base_branch).find_or_create(prepared.commit, title, body)
