"""Verify a Stargate source, then publish its checkout without changing another source's files."""

from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from uuid import uuid4

from fleet_validate import Invalid, require

RECEIPT = ".git/subspace-source"
CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")
RELEASE = re.compile(r"v(\d+)\.(\d+)\.(\d+)")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
BUILD_STAMP = ".subspace-deps"


class StargateSourceUnavailable(Invalid):
    """The selected Stargate revision could not be inspected."""


@dataclass(frozen=True)
class StargateSelection:
    repo: str
    ref: str
    release: str | None = None

    def pin(self):
        return {"repo": self.repo, "ref": self.ref}


@dataclass(frozen=True)
class StagedStargate:
    repo: str
    ref: str
    path: Path
    release: str = ""

    def pin(self):
        return {"repo": self.repo, "ref": self.ref}

    def describe(self):
        label = self.release + " " if self.release else ""
        return f"Stargate {label}{self.ref[:12]}"


def checkout_path(app, repo, ref):
    # A same-SHA repository switch cannot change the active checkout's tags or receipt.
    key = hashlib.sha256(repo.encode()).hexdigest()
    return app / "src" / f"stargate-{ref}-{key}"


def selected_checkout(app, repo, ref):
    base = checkout_path(app, repo, ref)
    try:
        target = base.with_suffix(".current").readlink()
    except FileNotFoundError:
        raise Invalid("The selected Stargate source is not installed.") from None
    require(target == Path(target.name) and target.name.startswith(base.name + "-"),
            "Invalid installed Stargate generation selector.")
    return base.parent / target


def git(directory, *args, timeout=30):
    return subprocess.run(["git", "-C", directory, *args], capture_output=True, text=True, timeout=timeout, check=True).stdout.strip()


def require_git():
    require(shutil.which("git"), "Install git before checking the Stargate source.")


def require_remote_trust():
    require(os.access(CA_BUNDLE, os.R_OK), "Install ca-certificates before checking the Stargate source.")


def read_checkout(directory):
    try:
        repo, ref, release, end = (directory / RECEIPT).read_text().split("\n")
        require(repo and not end and COMMIT_SHA.fullmatch(ref) and (not release or RELEASE.fullmatch(release))
                and git(directory, "rev-parse", "HEAD") == ref, "Invalid Stargate checkout receipt.")
        require(not release or git(directory, "rev-parse", f"refs/tags/{release}^{{commit}}") == ref,
                "Invalid Stargate release receipt.")
        return StagedStargate(repo, ref, directory, release)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Invalid("The Stargate checkout does not match its verified source receipt. Re-run the installer.") from None


def verify_checkout(repo, ref, directory, *check, label):
    try:
        source = read_checkout(directory)
        require(source.pin() == {"repo": repo, "ref": ref}, "the checkout does not match the selected source")
        require(not git(directory, *check), "the checkout has changed since preflight")
        return source
    except (OSError, Invalid, subprocess.SubprocessError) as error:
        detail = str(error) if isinstance(error, Invalid) else "the checkout is unavailable or damaged"
        raise Invalid(f"{label}: {detail}") from None


def verify_staged(repo, ref, directory):
    return verify_checkout(repo, ref, directory, "status", "--porcelain", "--untracked-files=all", "--ignored",
                           label="Staged Stargate source")


def verify_installed(repo, ref, directory):
    source = verify_checkout(repo, ref, directory, "status", "--porcelain", "--untracked-files=no",
                             label="Installed Stargate source")
    deps = directory / "node_modules"
    stamp = directory / BUILD_STAMP
    require(deps.is_dir() and not deps.is_symlink() and any(deps.iterdir())
            and stamp.is_file() and not stamp.is_symlink() and bool(stamp.read_text().strip()),
            "The installed Stargate generation is missing its dependency artifacts.")
    files = git(directory, "-c", "core.quotePath=false", "ls-files", "--others", "--directory", "--no-empty-directory")
    require(all(path == stamp.name or path == "node_modules/" or path.endswith("/node_modules/")
                for path in files.splitlines()), "The installed Stargate generation contains unexpected files.")
    return source


def cached_source(repo, ref, directory):
    """The receipt and local Git objects can seed a fresh worktree even if the old one is damaged."""
    if directory is not None:
        try:
            source = read_checkout(directory)
            if source.pin() == {"repo": repo, "ref": ref} and git(directory, "cat-file", "-t", ref) == "commit":
                return source
        except (OSError, Invalid, subprocess.SubprocessError):
            pass
    return None


def import_checkout(repo, ref, original, directory, *, complete=False):
    # Import the worktree and Git data, not caller-provided Git configuration, hooks or index state.
    def ignore(path, names):
        relative = Path(path).relative_to(original)
        keep = {Path(".git"): {"objects", "refs", "packed-refs", "shallow", "HEAD", "subspace-source"},
                Path(".git/refs"): {"tags"}}.get(relative)
        if keep is not None:
            return set(names) - keep
        return {"info"} if relative == Path(".git/objects") else set()

    shutil.copytree(original, directory, symlinks=True, ignore=ignore)
    metadata = directory / ".git"
    require(not metadata.is_symlink() and metadata.is_dir() and not any(p.is_symlink() for p in metadata.rglob("*")),
            "The staged Stargate checkout needs self-contained Git metadata.")
    require((metadata / "HEAD").read_text().strip() == ref, "The staged Stargate checkout does not match the selected source.")
    git(directory, "init", "--quiet")
    git(directory, "read-tree", ref)
    return (verify_installed if complete else verify_staged)(repo, ref, directory)


def release_tags(repo):
    tags = {}
    for line in git(Path("/"), "ls-remote", "--tags", repo, "refs/tags/v*", timeout=60).splitlines():
        sha, _, name = line.partition("\t")
        if not name.startswith("refs/tags/"):
            continue
        tag = name.removeprefix("refs/tags/").removesuffix("^{}")
        if RELEASE.fullmatch(tag) and COMMIT_SHA.fullmatch(sha) and (name.endswith("^{}") or tag not in tags):
            tags[tag] = sha
    return tags


def version(tag):
    return tuple(map(int, tag[1:].split(".")))


def latest_release(repo, hint):
    try:
        require_remote_trust()
        tags = release_tags(repo)
    except (OSError, subprocess.SubprocessError):
        tags = {}
    require(tags, f"Could not look up Stargate's latest release at {repo}. {hint} "
            "Or pin a release with --stargate-ref <full SHA>.")
    tag = max(tags, key=version)
    return tag, tags[tag]


def stage_stargate(repo, ref, directory, cached, hint, release=None):
    require_git()
    previous = cached_source(repo, ref, cached)
    if not previous or release and release != previous.release:
        require_remote_trust()
    try:
        directory.mkdir(mode=0o700)
        git(directory, "init", "--quiet")
        origin = cached.as_uri() if previous else repo
        git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", origin, ref, timeout=120)
        require(git(directory, "rev-parse", "FETCH_HEAD^{commit}") == ref,
                f"Stargate {ref[:12]} is not a commit SHA in {repo}.")
        git(directory, "checkout", "--quiet", "--detach", ref)
        if release is None:
            release = previous.release if previous else max(
                (tag for tag, sha in release_tags(repo).items() if sha == ref), default="", key=version)
        if release:
            name = f"refs/tags/{release}"
            tag_origin = origin
            if previous and release != previous.release:
                tag_origin = repo
            git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", tag_origin, f"{name}:{name}")
            require(git(directory, "rev-parse", f"{name}^{{commit}}") == ref, "Stargate release tag moved during preflight.")
        (directory / RECEIPT).write_text(f"{repo}\n{ref}\n{release}\n")
        return read_checkout(directory)
    except (OSError, subprocess.SubprocessError):
        raise StargateSourceUnavailable(f"Could not fetch Stargate {ref[:12]} from {repo}. {hint}") from None


def install_dependencies(bun, checkout, cache):
    subprocess.run([bun, "install", "--cwd", checkout, "--frozen-lockfile", "--production",
                    "--ignore-scripts"], env={**os.environ, "BUN_INSTALL_CACHE_DIR": str(cache)},
                   stdout=sys.stderr, check=True)
    (checkout / BUILD_STAMP).write_text(f"{uuid4()}\n")


def build_candidate(bun, source, cache):
    verify_staged(source.repo, source.ref, source.path)
    install_dependencies(bun, source.path, cache)
    return verify_installed(source.repo, source.ref, source.path)


def reusable(app, source, *, same_build=False):
    try:
        path = selected_checkout(app, source.repo, source.ref)
        installed = verify_installed(source.repo, source.ref, path)
        if installed.release == source.release and (not same_build or
                (installed.path / BUILD_STAMP).read_bytes() == (source.path / BUILD_STAMP).read_bytes()):
            return installed
    except (OSError, Invalid, subprocess.SubprocessError):
        pass
    return None


def publish(app, pending, source):
    if installed := reusable(app, source, same_build=True):
        return installed.path
    base = checkout_path(app, source.repo, source.ref)
    # The installer lock excludes any other writer. Abandoned work folders were never selected.
    for leftover in base.parent.glob(".stargate-*"):
        if leftover.is_dir() and not leftover.is_symlink():
            shutil.rmtree(leftover)
    with tempfile.TemporaryDirectory(prefix=".stargate-", dir=base.parent) as stage:
        work = Path(stage)
        candidate = work / "checkout"
        import_checkout(source.repo, source.ref, source.path, candidate, complete=True)
        subprocess.run(["chmod", "-R", "a+rX", candidate], check=True)
        destination = base.with_name(f"{base.name}-{work.name.removeprefix('.stargate-')}")
        candidate.rename(destination)
        selector = work / "current"
        selector.symlink_to(destination.name)
        pending.touch()
        selector.replace(base.with_suffix(".current"))
    return destination
