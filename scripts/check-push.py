"""Run the checks for the projects changed by a push."""

import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
RUST_PROJECTS = ("subspace-framework", "subspace-desktop")
# Top-level inputs that each project's routed checks read outside that project.
PROJECT_DEPENDENCIES = {
    "subspace-api": {"agent-skills"},
    "subspace-desktop": {"subspace-framework"},
    # iOS checks sibling Rust crates and the targets of links in its documentation.
    "subspace-ios": {"agent-skills", "subspace-desktop", "subspace-framework", "AGENTS.md", "docs", "tools"},
    "subspace-web": {"subspace-api"},
}
PATH_DIFF = ("--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z")
# Set by fleet-job (subspace-installer/lib/fleet_job.py) for a push it runs: a file to which a step name, here
# `check:<project>`, is appended as a line when it starts, which fleet-job shows as the job's step.
EVENTS = "FLEET_JOB_EVENTS"
# fleet-job's job IDs, as JOB in subspace-installer/lib/fleet_job.py; it names the events file <job>.events, in its
# private 0700 log directory, and gives the job's ID in FLEET_JOB_ID.
JOB = re.compile(r"\d{8}T\d{6}Z-[0-9a-f]{8}")


def git(*args, stderr=None):
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=stderr)


def merge_conflict_paths(first_parent, second_parent):
    """List unmerged paths, even when the recorded resolution matches Git's tree."""
    try:
        git("merge-tree", "--write-tree", "--name-only", "--no-messages", "-z",
            first_parent, second_parent, stderr=subprocess.PIPE)
    except subprocess.CalledProcessError as error:
        # Exit 1 means conflicts. The first field is the temporary tree ID.
        if error.returncode == 1:
            _, _, paths = error.output.partition(b"\0")
            if paths.endswith(b"\0") and paths.strip(b"\0"):
                return paths
        raise  # Unknown result: keep the full pushed diff.
    return b""


def merged_main_paths(before, after):
    """Use branch paths only when the pushed range demonstrably merged main."""
    try:
        bases = git("merge-base", "--all", "refs/remotes/origin/main", after,
                    stderr=subprocess.PIPE).splitlines()
        if len(bases) != 1:
            return None
        base = bases[0].decode("ascii")
        if not git("rev-list", "-1", f"{before}..{base}", "--"):
            return None  # The old tip already contained this much of main.
        git("merge-base", "--is-ancestor", before, after)

        own_range = (f"{before}..{after}", "--not", base, "--")
        merges = git("rev-list", "--merges", "--parents", *own_range).decode("ascii")
        parents = [line.split()[1:] for line in merges.splitlines()]
        if any(len(pair) != 2 for pair in parents):
            return None
        side_tips = {second for _, second in parents}
        if base not in side_tips:
            return None
        # An unrecognised merge could be from a newer main than we know about.
        for side in side_tips - {base}:
            git("merge-base", "--is-ancestor", side, base)

        # Keep the whole branch diff and the paths touched by pushed branch
        # commits, even if a later commit undid a change. For merges, compare
        # with Git's automatic merge and include its unmerged paths as well.
        conflicts = b"".join(merge_conflict_paths(*pair) for pair in parents)
        branch = git("diff", *PATH_DIFF, base, after, "--")
        commits = git(
            "log", "--format=", "--no-show-signature", "--diff-merges=remerge", *PATH_DIFF, *own_range,
        )
        return branch + commits + conflicts
    except subprocess.CalledProcessError:
        return None


def path_fields(output):
    # An empty field is a separator, never a path.
    return [path for path in os.fsdecode(output).split("\0") if path]


def dependent_paths(before, after, branch_paths):
    """Keep the old coverage where main changed a project built against the branch."""
    branch_projects = {path.partition("/")[0] for path in branch_paths}
    dependents = {project for project, dependencies in PROJECT_DEPENDENCIES.items()
                  if dependencies & branch_projects}
    if dependents:
        for path in path_fields(git("diff", *PATH_DIFF, before, after, "--")):
            if path.partition("/")[0] in dependents:
                yield path


def changed_paths():
    before = os.environ.get("PRE_COMMIT_FROM_REF")
    after = os.environ.get("PRE_COMMIT_TO_REF")
    if not before or not after:
        # Prek supplies paths for manual runs and pushes without a base.
        return sys.argv[1:]
    # Prek excludes deleted paths. Keep both sides of a rename so moving
    # code across projects checks both of them.
    merged = merged_main_paths(before, after)
    if merged is None:
        paths = path_fields(git("diff", *PATH_DIFF, before, after, "--"))
    else:
        branch_paths = path_fields(merged)
        paths = [*branch_paths, *dependent_paths(before, after, branch_paths)]
    return list(dict.fromkeys(paths))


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
    if any(file.parts[:2] == ("subspace-ios", "core") for file in files):
        yield "subspace-ios", ("make", "core-tear")

    for project in RUST_PROJECTS:
        changed = [file for file in files if file.parts[0] == project]
        # Markdown and everything under docs/ (evidence screenshots, review
        # specs) get the documentation checks only. iOS pull requests keep
        # their screenshots in subspace-desktop/docs/, and counting those as
        # code ran the whole Desktop check on changes with no Rust in them.
        docs = [file for file in changed if file.suffix.lower() == ".md" or file.parts[1:2] == ("docs",)]
        code = [
            file for file in changed
            if file not in docs and file != PurePosixPath(project, "prek.toml")
        ]
        if code:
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
    if any(
        (file.parts[0] == "subspace-web" and file.suffix.lower() != ".md"
         and file != PurePosixPath("subspace-web", "prek.toml"))
        or file == PurePosixPath("subspace-api", "openapi.json")
        for file in files
    ):
        yield "subspace-web", ("mise", "run", "deps")
        yield "subspace-web", ("mise", "run", "check")


def warn(message):
    try:
        print(f"check-push: {message}", file=sys.stderr, flush=True)
    except Exception:
        pass  # A warning that cannot be shown must not stop the checks.


def open_events(path, job):
    """The events file of fleet-job's job `job`, opened for appending: named <job>.events in a directory that is
    this user's alone (0700, not a symbolic link), itself a regular file of this user's with one link. It is never
    created, never reached through a symbolic link as its last component, and never waited for: a FIFO or socket
    there fails at once. The directories above the file's own are trusted."""
    directory, name = os.path.split(path)
    if not JOB.fullmatch(job) or name != f"{job}.events":
        raise OSError("not the events file of the fleet-job job in FLEET_JOB_ID")
    parent = os.open(directory or ".", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(parent)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise OSError("its directory is not this user's alone (0700)")
        fd = os.open(name, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            raise OSError("not a regular file of this user's with one link")
    except BaseException:
        os.close(fd)
        raise
    return fd


class StepReporter:
    """Report each project check to fleet-job, when it runs this push, as the job's step: `check:<project>`,
    appended to the events file FLEET_JOB_EVENTS names (open_events()), opened once. The step only informs: a file
    that cannot be opened or written warns once, nothing more is written, and the checks run all the same."""

    def __init__(self):
        self.fd = None
        if path := os.environ.get(EVENTS):
            try:
                self.fd = open_events(path, os.environ.get("FLEET_JOB_ID", ""))
            except Exception as error:
                warn(f"cannot record the checks' steps in {EVENTS}: {error}")

    def __call__(self, project):
        if self.fd is None:
            return
        try:
            os.write(self.fd, f"check:{project}\n".encode())
        except Exception as error:
            warn(f"cannot record the step check:{project} in {EVENTS}: {error}")
            self.close()

    def close(self):
        fd, self.fd = self.fd, None  # Never closed twice, even when closing fails.
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass  # The step only informs; the checks' outcome stands.


def main():
    report = StepReporter()
    try:
        for project, command in project_checks(changed_paths()):
            report(project)
            print(f"{project}: {' '.join(command)}", flush=True)
            subprocess.run(command, cwd=ROOT / project, check=True)
    finally:
        report.close()


if __name__ == "__main__":
    main()
