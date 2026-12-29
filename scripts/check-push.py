"""Run the checks for the projects changed by a push."""

import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
RUST_PROJECTS = ("subspace-framework", "subspace-desktop")
# What each project's checks read outside the project, as path prefixes: a
# path is an input when it is a prefix or lies below one. The Cargo map holds
# Cargo path dependencies, whose code counts but not their documentation; the
# other map the files the checks read, every path of them. Anything else a
# project reads outside itself has to be added here.
CARGO_DEPENDENCIES = {
    "subspace-desktop": {"subspace-framework"},
    # What the mobile core builds, as subspace-ios/scripts/ci-paths.py reads it
    # from the Cargo manifests; subspace-ios/scripts/test_checks.py keeps it so.
    "subspace-ios": {
        "subspace-desktop/Cargo.toml", "subspace-desktop/clients/irc", "subspace-desktop/clients/proxy-fixture",
        "subspace-desktop/clients/route", "subspace-desktop/clients/subspace-api",
        "subspace-desktop/spaces/irc/crates/core", "subspace-desktop/spaces/issues/crates/core",
        "subspace-framework",
    },
}
PROJECT_DEPENDENCIES = {
    "subspace-api": {"agent-skills"},
    # The iOS workflows, and this map, which subspace-ios/scripts/test_checks.py
    # reads to keep it so.
    "subspace-ios": {".github/workflows", "scripts/check-push.py"},
    "subspace-web": {"subspace-api"},
}
# The projects whose checks follow links in their documentation. When a
# branch changes documentation, they check what main changed in theirs.
DOCUMENTED = {"subspace-framework", "subspace-desktop", "subspace-ios"}
MAIN = "refs/remotes/origin/main"
PATH_DIFF = ("--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z")


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def path_set(output):
    # An empty field is a separator, never a path.
    return {path for path in os.fsdecode(output).split("\0") if path}


def diff(before, after):
    return path_set(git("diff", *PATH_DIFF, before, after, "--"))


def main_base(commit):
    """The newest commit on origin/main's first-parent chain that `commit`
    contains (None if there is none), and how many commits the chain has
    after it. A topic that main merged and reverted is not main's, even when
    the branch merged it too."""
    newer = git("rev-list", "--first-parent", MAIN, f"^{commit}", "--").split()
    if not newer:
        return git("rev-parse", MAIN).decode().strip(), 0
    first = git("rev-list", "--parents", "-n", "1", newer[-1].decode()).split()[1:2]
    return (first[0].decode() if first else None), len(newer)


def documentation(file):
    """Markdown, and everything under a project's docs/ (screenshots, review specs)."""
    return file.suffix.lower() == ".md" or file.parts[1:2] == ("docs",)


def is_code(file):
    return not documentation(file) and file != PurePosixPath(file.parts[0], "prek.toml")


def within(path, prefixes):
    return any(path == prefix or path.startswith(prefix + "/") for prefix in prefixes)


def dependents(paths):
    """The projects whose checks read one of these paths."""
    sources = [path for path in paths if is_code(PurePosixPath(path))]
    return ({project for project, inputs in PROJECT_DEPENDENCIES.items()
             if any(within(path, inputs) for path in paths)}
            | {project for project, inputs in CARGO_DEPENDENCIES.items()
               if any(within(path, inputs) for path in sources)})


def branch_paths(before, after, pushed):
    """The branch's own paths and the rule that chose them; None for the paths
    when the push's diff applies."""
    if os.environ.get("PRE_COMMIT_REMOTE_NAME", "origin") != "origin":
        return None, "the push's diff, because it goes to another remote than origin"
    if subprocess.run(["git", "rev-parse", "--verify", "--quiet", f"{MAIN}^{{commit}}"], cwd=ROOT,
                      stdout=subprocess.DEVNULL).returncode:
        return None, "the push's diff, because there is no origin/main"
    # A base that is not on the chain has its whole length after it.
    (old, old_age), (new, new_age) = main_base(before), main_base(after)
    if old is None or new_age >= old_age:
        return None, "the push's diff, because it brings in no newer main"
    # What differs from main now, what this push changes that the branch had
    # changed before, and what the push's own commits touch.
    commits = git("log", "--format=", "--no-show-signature", *PATH_DIFF,
                  f"{before}..{after}", "--not", MAIN, "--")
    own = diff(new, after) | (pushed & diff(old, before)) | path_set(commits)
    readers = dependents(own)
    documented = DOCUMENTED if any(documentation(PurePosixPath(path)) for path in own) else set()
    inherited = {path for path in pushed - own if path.partition("/")[0] in readers
                 or path.partition("/")[0] in documented and documentation(PurePosixPath(path))}
    return own | inherited, f"the branch's own changes since main at {new[:12]}, because it brings in main"


def changed_paths():
    before = os.environ.get("PRE_COMMIT_FROM_REF")
    after = os.environ.get("PRE_COMMIT_TO_REF")
    if not before or not after:
        print("check-push: paths from prek, for a push without a base", flush=True)
        return sys.argv[1:]
    # Keep deleted paths and both sides of a rename, so moving code across
    # projects checks both of them.
    pushed = diff(before, after)
    own, rule = branch_paths(before, after, pushed)
    print(f"check-push: paths from {rule}", flush=True)
    return sorted(pushed if own is None else own)


def project_checks(paths):
    files = [PurePosixPath(path) for path in paths]
    if any(file.parts[0] == "agent-skills" and file.suffix.lower() != ".md" for file in files):
        yield "agent-skills", ("mise", "exec", "node@22", "--", "node", "--test", "tests/*.test.mjs")

    if any(
        file.parts[0] == "subspace-ios"
        and file != PurePosixPath("subspace-ios", "prek.toml")
        for file in files
    ):
        yield "subspace-ios", ("make", "lint-checks")
    if any(file.parts[:2] == ("subspace-ios", "core") and is_code(file) for file in files):
        yield "subspace-ios", ("make", "core-tear")

    fully_checked = set()
    for project in RUST_PROJECTS:
        changed = [file for file in files if file.parts[0] == project]
        # Markdown and everything under docs/ (evidence screenshots, review
        # specs) get the documentation checks only. iOS pull requests keep
        # their screenshots in subspace-desktop/docs/, and counting those as
        # code ran the whole Desktop check on changes with no Rust in them.
        docs = [file for file in changed if documentation(file)]
        code = [file for file in changed if is_code(file)]
        if code:
            fully_checked.add(project)
            yield project, ("mise", "run", "check")
            if any(
                file.suffix == ".rs"
                or file in {PurePosixPath(project, "rustqual.toml"),
                            PurePosixPath(project, "rustqual-baseline.json")}
                for file in code
            ):
                yield project, ("mise", "run", "quality")
            if project == "subspace-desktop":
                # The Tear models drive the hub's paging and the IRC login
                # cache, which this project's checks do not exercise.
                yield project, ("mise", "run", "tear")
        elif docs:
            yield project, ("mise", "run", "--skip-tools", "board-docs", ":::", "docs-index")

    if any(file.parts[0] == "subspace-api" and file.suffix.lower() != ".md" for file in files):
        package = json.loads((ROOT / "subspace-api" / "package.json").read_text(encoding="utf-8"))
        for args in (
            ("install", "--frozen-lockfile"),
            ("run", "typecheck"),
            ("run", "lint"),
            ("test",),
            ("run", "test:tear"),
        ):
            yield "subspace-api", ("mise", "exec", package["packageManager"], "--", "bun", *args)

    # The web app's API types are generated from the API's OpenAPI document, so a change to it
    # checks the web app for drift.
    web = [
        file for file in files
        if (file.parts[0] == "subspace-web" and file.suffix.lower() != ".md"
            and file != PurePosixPath("subspace-web", "prek.toml"))
        or file == PurePosixPath("subspace-api", "openapi.json")
    ]
    if web:
        yield "subspace-web", ("mise", "run", "deps")
        # The desktop's captures retell the web app's sample data, so a change to the data
        # compares the two, unless this push runs the desktop's full check, which includes the
        # comparison. Both skip it while the web app's packages are missing, so it follows deps
        # here; the full check has already run by now and relies on an earlier install.
        if "subspace-desktop" not in fully_checked and any(
            file.parts[:3] == ("subspace-web", "src", "mocks")
            or file == PurePosixPath("subspace-web", "scripts", "serve-mock-api.ts")
            for file in web
        ):
            yield "subspace-desktop", ("python3", "-I", "scripts/test-sample-data.py")
        yield "subspace-web", ("mise", "run", "check")


def main():
    for project, command in project_checks(changed_paths()):
        print(f"{project}: {' '.join(command)}", flush=True)
        subprocess.run(command, cwd=ROOT / project, check=True)


if __name__ == "__main__":
    main()
