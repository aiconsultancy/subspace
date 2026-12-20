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

from fleet_validate import Invalid, require

RECEIPT = ".git/subspace-source"
CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")
RELEASE = re.compile(r"v(\d+)\.(\d+)\.(\d+)")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")


class StargateSourceUnavailable(Invalid):
    """The selected Stargate revision could not be inspected."""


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


def git(directory, *args, timeout=30):
    return subprocess.run(["git", "-C", directory, *args], capture_output=True, text=True, timeout=timeout, check=True).stdout.strip()


def prerequisites():
    require(shutil.which("git"), "Install git before checking the Stargate source.")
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


def verified_checkout(repo, ref, directory, *, staged=False):
    require(shutil.which("git"), "Install git before checking the Stargate source.")
    source = read_checkout(directory)
    require(source.pin() == {"repo": repo, "ref": ref}, "The Stargate checkout does not match the selected source.")
    if staged:
        require(not git(directory, "status", "--porcelain", "--untracked-files=all", "--ignored"),
                "The staged Stargate checkout has changed since preflight.")
    else:
        try:
            git(directory, "diff", "--quiet", "HEAD", "--")
        except subprocess.SubprocessError:
            raise Invalid("The installed Stargate checkout has changed since preflight.") from None
    return source


def stage_stargate(repo, ref, directory, cached, hint):
    prerequisites()
    try:
        previous = verified_checkout(repo, ref, cached)
    except Invalid:
        previous = None
    try:
        directory.mkdir(mode=0o700)
        git(directory, "init", "--quiet")
        origin = cached.as_uri() if previous else repo
        git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", origin, ref, timeout=120)
        require(git(directory, "rev-parse", "FETCH_HEAD^{commit}") == ref,
                f"Stargate {ref[:12]} is not a commit SHA in {repo}.")
        git(directory, "checkout", "--quiet", "--detach", ref)
        release = previous.release if previous else ""
        if not previous:
            tags = git(directory, "ls-remote", "--tags", origin, "refs/tags/v*")
            names = (line.split()[1].removeprefix("refs/tags/").removesuffix("^{}") for line in tags.splitlines()
                     if line.split()[0] == ref)
            release = max((name for name in names if RELEASE.fullmatch(name)), default="",
                          key=lambda name: tuple(map(int, name[1:].split("."))))
        if release:
            name = f"refs/tags/{release}"
            git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", origin, f"{name}:{name}")
            require(git(directory, "rev-parse", f"{name}^{{commit}}") == ref, "Stargate release tag moved during preflight.")
        (directory / RECEIPT).write_text(f"{repo}\n{ref}\n{release}\n")
        return read_checkout(directory)
    except (OSError, subprocess.SubprocessError):
        raise StargateSourceUnavailable(f"Could not fetch Stargate {ref[:12]} from {repo}. {hint}") from None


def publish(app, checkout):
    source = read_checkout(checkout)
    verified_checkout(source.repo, source.ref, checkout, staged=True)
    destination = checkout_path(app, source.repo, source.ref)
    if destination.exists():
        verified_checkout(source.repo, source.ref, destination)
        return destination
    with tempfile.TemporaryDirectory(prefix=".stargate-", dir=destination.parent) as stage:
        candidate = Path(stage) / "checkout"
        shutil.copytree(checkout, candidate, symlinks=True)
        subprocess.run(["chmod", "-R", "a+rX", candidate], check=True)
        candidate.rename(destination)
    return destination


def check_stargate_source(source, path, message, marker=None, also=(), alternate_paths=()):
    def matches_file(path, marker):
        file = source / path
        return file.is_file() and (not marker or marker in file.read_text())

    require(any(matches_file(candidate, marker) for candidate in (path, *alternate_paths))
            and all(matches_file(candidate, expected) for candidate, expected in also), message)


if __name__ == "__main__":
    try:
        print(publish(*map(Path, sys.argv[1:])))
    except (OSError, Invalid, subprocess.SubprocessError) as error:
        sys.exit(f"subspace-fleet: {error}")
