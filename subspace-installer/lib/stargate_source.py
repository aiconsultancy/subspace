"""Verify a Stargate source, then publish its checkout without changing another source's files."""

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import stat

from fleet_validate import Invalid, require

RECEIPT = ".git/subspace-source"
CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")
RELEASE = re.compile(r"v(\d+)\.(\d+)\.(\d+)")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
BUILD_RECEIPT = ".git/subspace-build.json"
ENTRYPOINT = "src/main.ts"


class StargateSourceUnavailable(Invalid):
    """The selected Stargate revision could not be inspected."""


@dataclass(frozen=True)
class StargatePin:
    repo: str
    ref: str

    def pin(self):
        return {"repo": self.repo, "ref": self.ref}


@dataclass(frozen=True)
class StargateRequest:
    """The saved request may still name the public latest release."""

    repo: str
    ref: str | None

    def saved(self):
        return {"repo": self.repo, "ref": self.ref if self.ref is not None else "latest"}


@dataclass(frozen=True)
class StargateSelection(StargatePin):
    release: str | None = None


@dataclass(frozen=True)
class StagedStargate(StargatePin):
    path: Path
    release: str = ""

    def describe(self):
        label = self.release + " " if self.release else ""
        return f"Stargate {label}{self.ref[:12]}"


@dataclass(frozen=True, kw_only=True)
class PreparedStargate(StagedStargate):
    bun_asset: str
    lock_digest: str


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


def applied_checkout(app, entry):
    """Locate the gateway's actual generation, including pre-receipt installations. Prepare and publish verified it;
    commission and maintenance only look it up."""
    path = entry.parent.parent
    require(entry == path / ENTRYPOINT and path.parent == app / "src" and path.name.startswith("stargate-")
            and not path.is_symlink() and path.is_dir(), "Invalid installed Stargate gateway entrypoint.")
    return path


def git(directory, *args, timeout=30):
    return subprocess.run(["git", "-C", directory, *args], capture_output=True, text=True, timeout=timeout, check=True).stdout.strip()


def tracked_files(directory):
    for row in git(directory, "ls-tree", "-rz", "HEAD").rstrip("\0").split("\0"):
        metadata, _, path = row.partition("\t")
        if metadata.startswith(("100644 blob ", "100755 blob ")):
            yield Path(path)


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


def verify_checkout(repo, ref, directory, *, status_flags, label):
    try:
        source = read_checkout(directory)
        require(source.pin() == {"repo": repo, "ref": ref}, "the checkout does not match the selected source")
        require(not git(directory, "status", "--porcelain", *status_flags), "the checkout has changed since preflight")
        return source
    except (OSError, Invalid, subprocess.SubprocessError) as error:
        detail = str(error) if isinstance(error, Invalid) else "the checkout is unavailable or damaged"
        raise Invalid(f"{label}: {detail}") from None


def verify_staged(repo, ref, directory):
    source = verify_checkout(repo, ref, directory, status_flags=("--untracked-files=all", "--ignored"),
                             label="Staged Stargate source")
    require_entrypoint(directory)
    return source


def require_entrypoint(directory):
    entry = directory / ENTRYPOINT
    require(entry.is_file() and entry.resolve() == directory.resolve() / ENTRYPOINT,
            f"Stargate needs its gateway entrypoint {ENTRYPOINT} as a regular file in the checkout.")


def verify_installed(repo, ref, directory, *, bun_asset=None):
    source = verify_checkout(repo, ref, directory, status_flags=("--untracked-files=no",),
                             label="Installed Stargate source")
    require_entrypoint(directory)
    try:
        receipt = directory / BUILD_RECEIPT
        require(not receipt.is_symlink(), "The Stargate build receipt is not a regular file.")
        record = json.loads(receipt.read_text())
        asset, digest, packages = record["bunAsset"], record["lockDigest"], record["packages"]
        require(record["source"] == source.pin() and record["release"] == source.release
                and re.fullmatch(r"[0-9a-f]{64}", asset) and digest == lock_digest(directory)
                and (bun_asset is None or asset == bun_asset), "The Stargate build receipt has a different source or Bun pin.")
        require(isinstance(packages, list) and all(package_present(directory, name) for name in packages),
                "The installed Stargate generation is missing a locked package.")
        require(record["files"] == dependency_inventory(directory),
                "Installed Stargate dependency files differ from the build receipt.")
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise Invalid("The installed Stargate generation has no readable build receipt.") from error
    files = git(directory, "-c", "core.quotePath=false", "ls-files", "--others", "--directory", "--no-empty-directory")
    require(all(path == "node_modules/" or path.endswith("/node_modules/") for path in files.splitlines()),
            "The installed Stargate generation contains unexpected files.")
    return PreparedStargate(repo, ref, directory, source.release, bun_asset=asset, lock_digest=digest)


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


def import_checkout(repo, ref, original, directory):
    copy_checkout(ref, original, directory)
    return verify_staged(repo, ref, directory)


def copy_checkout(ref, original, directory):
    # Import the worktree and Git data, not caller-provided Git configuration, hooks or index state.
    def ignore(path, names):
        relative = Path(path).relative_to(original)
        keep = {Path(".git"): {"objects", "refs", "packed-refs", "shallow", "HEAD", Path(RECEIPT).name},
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


def matching_release(repo, ref):
    return max((tag for tag, sha in release_tags(repo).items() if sha == ref), default="", key=version)


def stage_stargate(app, selection, directory, hint):
    repo, ref, release = selection.repo, selection.ref, selection.release
    try:
        cached = selected_checkout(app, repo, ref)
    except (OSError, Invalid):
        cached = None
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
            release = previous.release if previous else matching_release(repo, ref)
        if release:
            name = f"refs/tags/{release}"
            tag_origin = origin
            if previous and release != previous.release:
                tag_origin = repo
            git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", tag_origin, f"{name}:{name}")
            require(git(directory, "rev-parse", f"{name}^{{commit}}") == ref, "Stargate release tag moved during preflight.")
        (directory / RECEIPT).write_text(f"{repo}\n{ref}\n{release}\n")
        return verify_staged(repo, ref, directory)
    except (OSError, subprocess.SubprocessError):
        raise StargateSourceUnavailable(f"Could not fetch Stargate {ref[:12]} from {repo}. {hint}") from None


def install_dependencies(bun, checkout, cache):
    subprocess.run([bun, "install", "--cwd", checkout, "--frozen-lockfile", "--production",
                    "--ignore-scripts", "--linker=hoisted", "--config=/dev/null", "--no-env-file"],
                   env={**os.environ, "BUN_INSTALL_CACHE_DIR": str(cache)},
                   stdout=sys.stderr, check=True)


def lock_digest(path):
    return hashlib.sha256((path / "bun.lock").read_bytes()).hexdigest()


def package_present(checkout, name):
    if not isinstance(name, str):
        return False
    path = Path(name)
    return (not path.is_absolute() and ".." not in path.parts and "node_modules" in path.parts
            and path.name == "package.json" and (checkout / path).resolve().is_relative_to(checkout.resolve())
            and (checkout / path).is_file())


def dependency_inventory(checkout):
    """Capture dependency contents by shape, never following symlinks or reading package code."""
    result = {}
    for parent, directories, files in os.walk(checkout, followlinks=False):
        root = Path(parent).relative_to(checkout)
        if root == Path("."):
            directories[:] = [name for name in directories if name != ".git"]
        for name in (*directories, *files):
            relative = root / name
            if "node_modules" not in relative.parts:
                continue
            path = checkout / relative
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                result[relative.as_posix()] = ["link", os.readlink(path)]
            elif stat.S_ISREG(info.st_mode):
                result[relative.as_posix()] = ["file", info.st_size]
            else:
                require(stat.S_ISDIR(info.st_mode), "The Stargate dependency tree has a special file.")
                result[relative.as_posix()] = ["directory"]
    return result


def inspect_build(bun, checkout):
    """Use pinned Bun only as a JSONC parser and resolver; never import the checkout's code."""
    program = """
if (Bun.resolveSync('./src/main.ts', process.cwd()) !== `${process.cwd()}/src/main.ts`)
  throw Error('Cannot resolve the Stargate entrypoint');
console.log(JSON.stringify({lock: Bun.JSONC.parse(await Bun.file('bun.lock').text()), cpu: process.arch}));
"""
    return json.loads(subprocess.run([bun, "--config=/dev/null", "--no-env-file", "--no-install", "-e", program],
                                     cwd=checkout, capture_output=True, text=True, timeout=30, check=True).stdout)


def check_bundle(bun, checkout, scratch):
    """Prove the gateway loads: pinned Bun bundles its whole import graph offline into scratch, with macros off, so
    no repository code runs."""
    with tempfile.TemporaryDirectory(prefix=".stargate-bundle-", dir=scratch) as output:
        result = subprocess.run([bun, "--config=/dev/null", "--no-env-file", "--no-macros", "--no-install", "build",
                                 ENTRYPOINT, "--target=bun", "--outdir", output],
                                cwd=checkout, capture_output=True, text=True, timeout=120)
    errors = [line.strip() for line in result.stderr.splitlines() if line.strip().startswith("error:")]
    require(result.returncode == 0, f"Stargate's gateway does not load with its locked dependencies: "
            f"{errors[0] if errors else 'bun build failed'}.")


def locked_packages(checkout, observation):
    """Walk production edges in Bun's hoisted lock layout, including applicable optional packages."""
    lock, cpu = observation["lock"], observation["cpu"]
    table = lock["packages"]
    package_name = r"(?:@[\w.-]+/)?[\w.-]+"
    seen, files = set(), set()

    def matches(value, expected):
        alternatives = [value] if isinstance(value, str) else value
        return not alternatives or (f"!{expected}" not in alternatives
                                    and (expected in alternatives or all(v.startswith("!") for v in alternatives)))

    def visit(name, parents, optional):
        require(re.fullmatch(package_name, name), "Invalid package in the Stargate lockfile.")
        places = ("/".join((*parents[:depth], name)) for depth in range(len(parents), -1, -1))
        key = next((value for value in places if value in table), None)
        if key is None:
            require(optional, f"Stargate's lockfile has no production package {name}.")
            return
        row = table[key]
        fields = next((value for value in row if isinstance(value, dict)), {})
        if not (matches(fields.get("os"), "linux") and matches(fields.get("cpu"), cpu)
                and matches(fields.get("libc"), "glibc")):
            return
        parts = re.findall(package_name, key)
        require("/".join(parts) == key and not any(segment in {".", ".."} for segment in key.split("/")),
                "Invalid package layout in the Stargate lockfile.")
        manifest = "/".join("node_modules/" + part for part in parts) + "/package.json"
        if optional and not package_present(checkout, manifest):
            # Optional peers may be in the development graph only. Optional dependencies with a matching platform
            # are checked as required below, once their owning package is selected.
            return
        require(package_present(checkout, manifest), f"Stargate's built dependencies are missing {name}.")
        if key not in seen:
            seen.add(key)
            files.add(manifest)
            walk(fields, parts)

    def walk(fields, parents):
        for relation in ("dependencies", "optionalDependencies", "peerDependencies"):
            for name in fields.get(relation, {}):
                optional = relation == "peerDependencies" and name in fields.get("optionalPeers", ())
                visit(name, parents, optional)

    for fields in lock["workspaces"].values():
        walk(fields, [] if fields is lock["workspaces"].get("") else [fields["name"]])
    return sorted(files)


def build_candidate(bun, source, cache, bun_asset):
    verify_staged(source.repo, source.ref, source.path)
    digest = lock_digest(source.path)
    install_dependencies(bun, source.path, cache)
    require(lock_digest(source.path) == digest, "The Stargate lockfile changed during the frozen install.")
    check_bundle(bun, source.path, cache.parent)
    packages = locked_packages(source.path, inspect_build(bun, source.path))
    (source.path / BUILD_RECEIPT).write_text(json.dumps({"source": source.pin(), "release": source.release,
        "bunAsset": bun_asset, "lockDigest": digest, "packages": packages,
        "files": dependency_inventory(source.path)}) + "\n")
    return verify_installed(source.repo, source.ref, source.path, bun_asset=bun_asset)


def reusable(app, source, bun_asset):
    try:
        path = selected_checkout(app, source.repo, source.ref)
        installed = verify_installed(source.repo, source.ref, path, bun_asset=bun_asset)
        if installed.release == source.release:
            return installed
    except (OSError, Invalid, subprocess.SubprocessError):
        pass
    return None


def publish(app, pending, source):
    if reusable(app, source, source.bun_asset):
        return
    base = checkout_path(app, source.repo, source.ref)
    # The installer lock excludes any other writer. Abandoned work folders were never selected.
    for leftover in base.parent.glob(".stargate-*"):
        if leftover.is_dir() and not leftover.is_symlink():
            shutil.rmtree(leftover)
    with tempfile.TemporaryDirectory(prefix=".stargate-", dir=base.parent) as stage:
        work = Path(stage)
        candidate = work / "checkout"
        copy_checkout(source.ref, source.path, candidate)
        receipt = source.path / BUILD_RECEIPT
        require(receipt.is_file() and not receipt.is_symlink(), "The Stargate build receipt is missing.")
        shutil.copyfile(receipt, candidate / BUILD_RECEIPT)
        verify_installed(source.repo, source.ref, candidate, bun_asset=source.bun_asset)
        subprocess.run(["chmod", "-R", "a+rX", candidate], check=True)
        destination = base.with_name(f"{base.name}-{work.name.removeprefix('.stargate-')}")
        candidate.rename(destination)
        selector = work / "current"
        selector.symlink_to(destination.name)
        pending.touch()
        selector.replace(base.with_suffix(".current"))
