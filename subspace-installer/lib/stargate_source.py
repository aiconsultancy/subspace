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
BUN = ".git/subspace-bun"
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
    bun_digest: str
    lock_digest: str
    bun_asset: str

    def wire(self):
        return {**self.pin(), "path": str(self.path), "release": self.release, "bunAsset": self.bun_asset,
                "bunDigest": self.bun_digest, "lockDigest": self.lock_digest}

    @classmethod
    def parse(cls, raw):
        require(isinstance(raw, dict)
                and set(raw) == {"repo", "ref", "path", "release", "bunAsset", "bunDigest", "lockDigest"}
                and all(isinstance(value, str) for value in raw.values()) and COMMIT_SHA.fullmatch(raw["ref"])
                and all(re.fullmatch(r"[0-9a-f]{64}", raw[key]) for key in ("bunAsset", "bunDigest", "lockDigest")),
                "Invalid prepared Stargate pin.")
        return cls(raw["repo"], raw["ref"], Path(raw["path"]), raw["release"], bun_asset=raw["bunAsset"],
                   bun_digest=raw["bunDigest"], lock_digest=raw["lockDigest"])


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


def file_digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_bun(path, digest):
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o755 and file_digest(path) == digest:
            return
    except OSError:
        pass
    raise Invalid("The prepared Bun has changed or is not executable. Prepare the install again.")


def verify_installed(repo, ref, directory, *, bun_digest):
    source = verify_checkout(repo, ref, directory, status_flags=("--untracked-files=no",),
                             label="Installed Stargate source")
    require_entrypoint(directory)
    try:
        receipt = directory / BUILD_RECEIPT
        require(not receipt.is_symlink(), "The Stargate build receipt is not a regular file.")
        record = json.loads(receipt.read_text())
        binary, digest = record["bunDigest"], record["lockDigest"]
        asset = record["bunAsset"]
        require(set(record) == {"source", "release", "bunAsset", "bunDigest", "lockDigest", "files"}
                and record["source"] == source.pin() and record["release"] == source.release
                and re.fullmatch(r"[0-9a-f]{64}", asset) and digest == lock_digest(directory)
                and binary == bun_digest,
                "The Stargate build receipt has a different source or Bun pin.")
        verify_bun(directory / BUN, binary)
        require(record["files"] == dependency_inventory(directory),
                "Installed Stargate dependency files differ from the build receipt.")
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise Invalid("The installed Stargate generation has no readable build receipt.") from error
    files = git(directory, "-c", "core.quotePath=false", "ls-files", "--others", "--directory", "--no-empty-directory")
    require(all(path == "node_modules/" or path.endswith("/node_modules/") for path in files.splitlines()),
            "The installed Stargate generation contains unexpected files.")
    return PreparedStargate(repo, ref, directory, source.release, bun_asset=asset, bun_digest=binary, lock_digest=digest)


def cached_bun(app, asset):
    """Find an executable from a published, protected generation of the requested release asset."""
    require(re.fullmatch(r"[0-9a-f]{64}", asset), "Invalid Bun release checksum.")
    for path in (app, app / "src"):
        try:
            info = path.lstat()
        except OSError:
            return None
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            return None
    for generation in sorted((app / "src").glob("stargate-*-*-*")):
        if not re.fullmatch(r"stargate-[0-9a-f]{40}-[0-9a-f]{64}-[\w-]+", generation.name):
            continue
        receipt, binary = generation / BUILD_RECEIPT, generation / BUN
        try:
            for path, kind in ((generation, stat.S_ISDIR), (receipt.parent, stat.S_ISDIR),
                               (receipt, stat.S_ISREG), (binary, stat.S_ISREG)):
                info = path.lstat()
                require(kind(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
                        "Unprotected Stargate generation file.")
            record = json.loads(receipt.read_text())
            if record["bunAsset"] == asset and re.fullmatch(r"[0-9a-f]{64}", record["bunDigest"]):
                verify_bun(binary, record["bunDigest"])
                return binary
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return None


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


def copy_checkout(ref, original, directory, *, prepared=False):
    # Import the worktree and Git data, not caller-provided Git configuration, hooks or index state.
    def ignore(path, names):
        relative = Path(path).relative_to(original)
        receipts = (RECEIPT, BUILD_RECEIPT, BUN) if prepared else (RECEIPT,)
        keep = {Path(".git"): {"objects", "refs", "packed-refs", "shallow", "HEAD", *(Path(name).name for name in receipts)},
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
    """Fetch and check selection into directory. Its caller has checked for Git (require_git)."""
    repo, ref, release = selection.repo, selection.ref, selection.release
    try:
        cached = selected_checkout(app, repo, ref)
    except (OSError, Invalid):
        cached = None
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


def dependency_inventory(checkout):
    """Every file Bun installed under node_modules, by content hash, and each link by its target: never following a
    link or running package code. Bun alone resolves the dependencies; this records what it left."""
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
                with path.open("rb") as stream:
                    result[relative.as_posix()] = ["file", hashlib.file_digest(stream, "sha256").hexdigest()]
            else:
                require(stat.S_ISDIR(info.st_mode), "The Stargate dependency tree has a special file.")
                result[relative.as_posix()] = ["directory"]
    return result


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


def build_candidate(bun, source, cache, bun_digest, bun_asset):
    verify_staged(source.repo, source.ref, source.path)
    digest = lock_digest(source.path)
    install_dependencies(bun, source.path, cache)
    require(lock_digest(source.path) == digest, "The Stargate lockfile changed during the frozen install.")
    check_bundle(bun, source.path, cache.parent)
    shutil.copy2(bun, source.path / BUN)
    (source.path / BUILD_RECEIPT).write_text(json.dumps({"source": source.pin(), "release": source.release,
        "bunAsset": bun_asset, "bunDigest": bun_digest, "lockDigest": digest,
        "files": dependency_inventory(source.path)}) + "\n")
    return PreparedStargate(**source.pin(), path=source.path, release=source.release,
                            bun_asset=bun_asset, bun_digest=bun_digest, lock_digest=digest)


def reusable(app, source, bun_digest, bun_asset):
    try:
        path = selected_checkout(app, source.repo, source.ref)
        installed = verify_installed(source.repo, source.ref, path, bun_digest=bun_digest)
        if installed.release == source.release and installed.bun_asset == bun_asset:
            return installed
    except (OSError, Invalid, subprocess.SubprocessError):
        pass
    return None


PINS = ".pins"  # Under app/src: generations a prepared stage still references, which pruning keeps.


def pin_path(app, generation, stage):
    return app / "src" / PINS / f"{generation.name}--{hashlib.sha256(str(stage).encode()).hexdigest()[:16]}"


def pin(app, generation, stage):
    """Keep generation, which the prepared stage reuses, until that stage is applied or gone."""
    path = pin_path(app, generation, stage)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(f"{stage}\n")


def unpin(app, generation, stage):
    pin_path(app, generation, stage).unlink(missing_ok=True)


def pinned(app, generation):
    """Whether a prepared stage that still exists references generation: a pin whose stage is gone is stale."""
    for path in (app / "src" / PINS).glob(f"{generation.name}--*"):
        stage = Path(path.read_text().strip())
        if (stage / "prepared.json").is_file():
            return True
        path.unlink(missing_ok=True)
    return False


def prune(app, repo, ref, keep):
    """Remove the generations of repo and ref that are no longer selected, unless kept (as the applied gateway's) or
    a prepared stage still references one (pinned)."""
    base = checkout_path(app, repo, ref)
    selected = selected_checkout(app, repo, ref)
    for generation in base.parent.glob(base.name + "-*"):
        if (generation != selected and generation not in keep and generation.is_dir() and not generation.is_symlink()
                and not pinned(app, generation)):
            shutil.rmtree(generation)


def publish(app, pending, source, *, reuse=False):
    """Select exactly the generation prepare pinned, or verify and promote its staged candidate."""
    base = checkout_path(app, source.repo, source.ref)
    base.parent.mkdir(parents=True, exist_ok=True)
    selector_path = base.with_suffix(".current")
    # The installer lock excludes any other writer. Abandoned work folders were never selected.
    for leftover in base.parent.glob(".stargate-*"):
        if leftover.is_dir() and not leftover.is_symlink():
            shutil.rmtree(leftover)
    with tempfile.TemporaryDirectory(prefix=".stargate-", dir=base.parent) as stage:
        work = Path(stage)
        if reuse:
            destination = source.path
            verify_bun(destination / BUN, source.bun_digest)
        else:
            candidate = work / "checkout"
            copy_checkout(source.ref, source.path, candidate, prepared=True)
            verified = verify_installed(source.repo, source.ref, candidate, bun_digest=source.bun_digest)
            require((verified.release, verified.bun_asset, verified.lock_digest)
                    == (source.release, source.bun_asset, source.lock_digest),
                    "The Stargate build receipt changed after prepare.")
            subprocess.run(["chmod", "-R", "a+rX", candidate], check=True)
            destination = base.with_name(f"{base.name}-{work.name.removeprefix('.stargate-')}")
            candidate.rename(destination)
        selector = work / "current"
        selector.symlink_to(destination.name)
        if not selector_path.is_symlink() or selector_path.readlink() != Path(destination.name):
            pending.touch()
            selector.replace(selector_path)
    return destination
