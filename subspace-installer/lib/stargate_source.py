"""Verify a Stargate source, then publish its checkout without changing another source's files."""

from collections.abc import Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass
import errno
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from types import MappingProxyType
from typing import NamedTuple
from urllib.request import build_opener, urlopen
import zipfile

from engineer_git import ORIGINAL_OBJECTS
import engineer_trust
from fleet_validate import Invalid, plain_absolute, require

RECEIPT = ".git/subspace-source"
CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")
RELEASE = re.compile(r"v(\d+)\.(\d+)\.(\d+)")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
BUILD_RECEIPT = ".git/subspace-build.json"
BUN = ".git/subspace-bun"
ENTRYPOINT = "src/main.ts"
RELEASES = Path(__file__).resolve().parent / "releases.tsv"
ARCHITECTURES = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
MAX_BUN_ARCHIVE = 256 << 20
# The most a receipt may hold: a source receipt is three short lines; a build receipt lists every dependency file.
# A real generation's build receipt is about 5.1 MiB; 16 MiB is three times that, room for Stargate's dependencies to
# grow, while malformed JSON at the cap still parses into a few hundred MiB of objects at most, not gigabytes. It is a
# hard limit for both sides: prepare refuses to write a larger build receipt (build_candidate), which a generation
# reader would refuse as a cache miss or at publication.
RECEIPT_LIMITS = {RECEIPT: 4096, BUILD_RECEIPT: 16 << 20}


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
    """A selection with its release resolved: its tag, or "" for none. A pinned commit's is looked up when it is
    staged (stage_pin)."""
    release: str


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
    lock_name: str = "bun.lock"

    def wire(self):
        return {**self.pin(), "path": str(self.path), "release": self.release, "bunAsset": self.bun_asset,
                "bunDigest": self.bun_digest, "lockDigest": self.lock_digest, "lockName": self.lock_name}

    @classmethod
    def parse(cls, raw):
        require(isinstance(raw, dict)
                and set(raw) == {"repo", "ref", "path", "release", "bunAsset", "bunDigest", "lockDigest", "lockName"}
                and all(isinstance(value, str) for value in raw.values()) and COMMIT_SHA.fullmatch(raw["ref"])
                and raw["lockName"] in LOCK_NAMES
                and all(re.fullmatch(r"[0-9a-f]{64}", raw[key]) for key in ("bunAsset", "bunDigest", "lockDigest")),
                "Invalid prepared Stargate pin.")
        return cls(raw["repo"], raw["ref"], Path(raw["path"]), raw["release"], bun_asset=raw["bunAsset"],
                   bun_digest=raw["bunDigest"], lock_digest=raw["lockDigest"], lock_name=raw["lockName"])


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


def git(directory, *args, timeout=30, env=None):
    return subprocess.run(["git", "-C", directory, *args], capture_output=True, text=True, timeout=timeout, check=True,
                          env={**os.environ, **(env or {})}).stdout.strip()


def tracked_files(directory):
    for row in git(directory, "ls-tree", "-rz", "HEAD").rstrip("\0").split("\0"):
        metadata, _, path = row.partition("\t")
        if metadata.startswith(("100644 blob ", "100755 blob ")):
            yield Path(path)


def require_git():
    require(shutil.which("git"), "Install git before checking the Stargate source.")


def require_remote_trust():
    require(os.access(CA_BUNDLE, os.R_OK), "Install ca-certificates before checking the Stargate source.")


def read_receipt(directory, name, trusted):
    """The text of directory's receipt name: a regular file only the trusted accounts can change, read bounded (its
    RECEIPT_LIMITS), as UTF-8, without following links or blocking. Invalid if refused."""
    text, why = engineer_trust.read_trusted(directory / name, trusted, RECEIPT_LIMITS[name])
    require(text is not None, f"Unreadable Stargate receipt {name}: {why or 'it is missing'}.")
    return text


def read_checkout(directory, trusted):
    """The StagedStargate directory's receipt names, checked against its Git HEAD (and release tag). The receipt must
    be a regular file only the trusted accounts can change, read bounded, without following links or blocking."""
    try:
        repo, ref, release, end = read_receipt(directory, RECEIPT, trusted).split("\n")
        require(repo and not end and COMMIT_SHA.fullmatch(ref) and (not release or RELEASE.fullmatch(release))
                and git(directory, "rev-parse", "HEAD") == ref, "Invalid Stargate checkout receipt.")
        require(not release or git(directory, "rev-parse", f"refs/tags/{release}^{{commit}}") == ref,
                "Invalid Stargate release receipt.")
        return StagedStargate(repo, ref, directory, release)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Invalid("The Stargate checkout does not match its verified source receipt. Re-run the installer.") from None


def verify_checkout(repo, ref, directory, *, status_flags, label, trusted):
    try:
        source = read_checkout(directory, trusted)
        require(source.pin() == {"repo": repo, "ref": ref}, "the checkout does not match the selected source")
        require(not git(directory, "status", "--porcelain", *status_flags), "the checkout has changed since preflight")
        return source
    except (OSError, Invalid, subprocess.SubprocessError) as error:
        detail = str(error) if isinstance(error, Invalid) else "the checkout is unavailable or damaged"
        raise Invalid(f"{label}: {detail}") from None


def verify_staged(repo, ref, directory):
    # This run stages it (or root's setup, for this root run), so only root and this account may change it.
    source = verify_checkout(repo, ref, directory, status_flags=("--untracked-files=all", "--ignored"),
                             label="Staged Stargate source", trusted=engineer_trust.trusted_uids())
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


def verify_installed(repo, ref, directory, *, bun_digest, published=False):
    """The PreparedStargate a built generation's receipt and tree prove; with published, also its published access
    (inspect_generation, from the same walk as its dependency files)."""
    source = verify_checkout(repo, ref, directory, status_flags=("--untracked-files=no",),
                             label="Installed Stargate source", trusted=engineer_trust.INSTALLER_OWNERS)
    require_entrypoint(directory)
    try:
        text = read_receipt(directory, BUILD_RECEIPT, engineer_trust.INSTALLER_OWNERS)
        try:
            record = json.loads(text)
        except (ValueError, RecursionError) as error:  # Also an integer beyond the digit limit, or deep nesting.
            raise Invalid("The Stargate build receipt is not valid JSON.") from error
        binary, digest = record["bunDigest"], record["lockDigest"]
        asset, name = record["bunAsset"], record["lockName"]
        require(set(record) == {"source", "release", "bunAsset", "bunDigest", "lockDigest", "lockName", "files"}
                and record["source"] == source.pin() and record["release"] == source.release
                and re.fullmatch(r"[0-9a-f]{64}", asset) and name == lockfile(directory).name
                and digest == file_digest(directory / name)
                and binary == bun_digest,
                "The Stargate build receipt has a different source or Bun pin.")
        verify_bun(directory / BUN, binary)
        inventory, access = inspect_generation(directory)
        require(record["files"] == inventory, "Installed Stargate dependency files differ from the build receipt.")
        require(not published or access,
                "Installed Stargate files' owners or modes differ from their publication.")
    except (OSError, KeyError, TypeError) as error:
        raise Invalid("The installed Stargate generation has no readable build receipt.") from error
    files = git(directory, "-c", "core.quotePath=false", "ls-files", "--others", "--directory", "--no-empty-directory")
    require(all(path == "node_modules/" or path.endswith("/node_modules/") for path in files.splitlines()),
            "The installed Stargate generation contains unexpected files.")
    return PreparedStargate(repo, ref, directory, source.release, bun_asset=asset, bun_digest=binary,
                            lock_digest=digest, lock_name=name)


def cached_source(repo, ref, directory):
    """The receipt and local Git objects can seed a fresh worktree even if the old one is damaged."""
    if directory is not None:
        try:
            source = read_checkout(directory, engineer_trust.INSTALLER_OWNERS)
            if source.pin() == {"repo": repo, "ref": ref} and git(directory, "cat-file", "-t", ref) == "commit":
                return source
        except (OSError, Invalid, subprocess.SubprocessError):
            pass
    return None


def import_checkout(repo, ref, original, directory):
    copy_checkout(ref, original, directory, trusted=engineer_trust.trusted_uids())  # verify_staged's owner rule
    return verify_staged(repo, ref, directory)


def copy_checkout(ref, original, directory, *, trusted, prepared=False):
    """Import the worktree and Git data, not caller-provided Git configuration, hooks or index state. The receipts
    are read from original first, bounded and owned by trusted (read_receipt), and only the accepted text is
    written into the copy, whose own ownership proves nothing about original's."""
    receipts = {name: read_receipt(original, name, trusted) for name in ((RECEIPT, BUILD_RECEIPT) if prepared
                                                                           else (RECEIPT,))}

    def ignore(path, names):
        relative = Path(path).relative_to(original)
        keep = {Path(".git"): {"objects", "refs", "packed-refs", "shallow", "HEAD", *((Path(BUN).name,) if prepared
                                                                                         else ())},
                Path(".git/refs"): {"tags"}}.get(relative)
        if keep is not None:
            return set(names) - keep
        return {"info"} if relative == Path(".git/objects") else set()

    shutil.copytree(original, directory, symlinks=True, ignore=ignore)
    # Checked before the receipts are created, so their exclusive create cannot follow a link in the copy's metadata.
    metadata = directory / ".git"
    require(not metadata.is_symlink() and metadata.is_dir() and not any(p.is_symlink() for p in metadata.rglob("*")),
            "The staged Stargate checkout needs self-contained Git metadata.")
    for name, text in receipts.items():
        with (directory / name).open("x", encoding="utf-8") as stream:
            stream.write(text)
    require((metadata / "HEAD").read_text().strip() == ref, "The staged Stargate checkout does not match the selected source.")
    git(directory, "init", "--quiet")
    # A packed replacement can change what Git checks out without changing the selected commit ID.
    require(not git(directory, "for-each-ref", "refs/replace/", env=ORIGINAL_OBJECTS),
            "The staged Stargate checkout contains replacement refs.")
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
    """Use GitHub's published release, then peel its Git tag. Staging proves both again at the selected SHA."""
    from engineer_forge import NoRedirect
    from engineer_releases import CatalogueError, GitHubReleases

    require_remote_trust()
    try:
        # Honour the installer's HTTPS proxy just as Git and Bun do. The Engineer keeps its direct-only opener.
        tag = GitHubReleases(build_opener(NoRedirect()).open).latest(repo)
        ref = release_tags(repo).get(tag)
        if ref:
            return tag, ref
        reason = f"The release tag {tag} is missing."
    except CatalogueError as error:
        reason = str(error)
    except (OSError, subprocess.SubprocessError):
        reason = "Git could not read the release tag."
    raise Invalid(f"Could not look up Stargate's latest release at {repo}. {reason} "
                  f"Check access to api.github.com and github.com. {hint} "
                  "Or pin a commit with --stargate-ref <full SHA> or stargate.ref.")


def matching_release(repo, ref):
    return max((tag for tag, sha in release_tags(repo).items() if sha == ref), default="", key=version)


def previous_source(app, repo, ref, running=None):
    """(the installed generation of repo at ref, or None; its receipt's source, if it can seed a fetch). Only for the
    pin the gateway runs (running, a verified StargatePin, or None): any other pin, even one installed before, is
    proved at repo."""
    if running != StargatePin(repo, ref):
        return None, None
    try:
        cached = selected_checkout(app, repo, ref)
    except (OSError, Invalid):
        cached = None
    return cached, cached_source(repo, ref, cached)


def lookup_release(app, repo, ref, hint, running=None):
    """The release tag of a pinned commit: the installed generation's, else the newest remote tag naming it, else
    "" for none."""
    _, previous = previous_source(app, repo, ref, running)
    if previous:
        return previous.release
    require_remote_trust()
    try:
        return matching_release(repo, ref)
    except (OSError, subprocess.SubprocessError):
        raise StargateSourceUnavailable(
            f"Could not fetch Stargate {ref[:12]}'s release tags from {repo}. {hint}") from None


def stage_pin(app, choice, directory, hint, running=None):
    """Stage choice: a StargateSelection, or a pinned commit (a StargatePin), whose release is looked up first
    (lookup_release), so what is staged always carries one."""
    if not isinstance(choice, StargateSelection):
        choice = StargateSelection(choice.repo, choice.ref, lookup_release(app, choice.repo, choice.ref, hint, running))
    return stage_stargate(app, choice, directory, hint, running=running)


def stage_stargate(app, selection, directory, hint, running=None):
    """Fetch and check selection into directory, at its release tag (none for ""). Its caller has checked for Git
    (require_git)."""
    repo, ref, release = selection.repo, selection.ref, selection.release
    cached, previous = previous_source(app, repo, ref, running)
    if not previous or release and release != previous.release:
        require_remote_trust()
    origin = cached.as_uri() if previous else repo
    tag_origin = repo if previous and release != previous.release else origin
    return fetch_selection(selection, directory, origin=origin, tag_origin=tag_origin, hint=hint)


def fetch_exact(directory, origin, ref, *, mismatch="The selected revision is not an exact commit."):
    """Fetch only the requested commit, then check it out detached."""
    directory.mkdir(mode=0o700)
    git(directory, "init", "--quiet")
    git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", origin, ref, timeout=120)
    require(git(directory, "rev-parse", "FETCH_HEAD^{commit}") == ref, mismatch)
    git(directory, "checkout", "--quiet", "--detach", ref)


def fetch_selection(selection, directory, *, origin, tag_origin, hint):
    """Stage and verify a Stargate pin from an already selected transport."""
    repo, ref, release = selection.repo, selection.ref, selection.release
    try:
        fetch_exact(directory, origin, ref, mismatch=f"Stargate {ref[:12]} is not a commit SHA in {repo}.")
        if release:
            name = f"refs/tags/{release}"
            git(directory, "fetch", "--quiet", "--no-tags", "--depth", "1", tag_origin, f"{name}:{name}")
            require(git(directory, "rev-parse", f"{name}^{{commit}}") == ref, "Stargate release tag moved during preflight.")
        (directory / RECEIPT).write_text(f"{repo}\n{ref}\n{release}\n")
        return verify_staged(repo, ref, directory)
    except (OSError, subprocess.SubprocessError):
        raise StargateSourceUnavailable(f"Could not fetch Stargate {ref[:12]} from {repo}. {hint}") from None


@dataclass(frozen=True)
class ReleaseRow:
    """One releases.tsv row: a tool's pinned release asset for one architecture."""
    tool: str
    arch: str
    version: str
    repo: str
    asset: str
    checksum: str
    member: str


def release_row(tool, table=RELEASES, arch=None):
    """The one releases.tsv row of tool for this machine's architecture (dpkg's name for it)."""
    arch = arch or ARCHITECTURES.get(platform.machine())
    rows = [ReleaseRow(*line.split()) for line in table.read_text().splitlines()
            if line and not line.startswith("#") and line.split()[:2] == [tool, arch]]
    require(len(rows) == 1 and len(rows[0].checksum) == 64, f"releases.tsv has no single {tool} row for {arch}.")
    return rows[0]


def acquire_bun(row, cache, stage):
    """stage/bun, the pinned Bun of row: from cache (<sha256>-<asset>, kept across runs) or downloaded into it, its
    archive verified by its checksum before the executable is extracted. Returns the checksum, the release's
    identity."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    archive = cache / f"{row.checksum}-{row.asset}"
    if not (archive.is_file() and not archive.is_symlink() and file_digest(archive) == row.checksum):
        url = f"https://github.com/{row.repo}/releases/download/bun-v{row.version}/{row.asset}"
        with tempfile.NamedTemporaryFile(dir=cache, prefix=".download-", delete=False) as output:
            partial = Path(output.name)
            try:
                for attempt in range(3):
                    try:
                        output.seek(0)
                        output.truncate()
                        with urlopen(url, timeout=120) as response:
                            while chunk := response.read(1 << 20):
                                require(output.tell() + len(chunk) <= MAX_BUN_ARCHIVE,
                                        f"The downloaded Bun {row.version} archive is larger than any Bun release.")
                                output.write(chunk)
                        break
                    except (OSError, http.client.HTTPException):  # URLError is an OSError.
                        if attempt == 2:
                            raise Invalid(f"Could not download Bun {row.version} from {url}.") from None
                output.close()
                require(file_digest(partial) == row.checksum,
                        f"The downloaded Bun {row.version} archive does not match its pinned checksum.")
                partial.replace(archive)
            finally:
                partial.unlink(missing_ok=True)
    try:
        with zipfile.ZipFile(archive) as bundle:
            data = bundle.read(row.member)
    except (OSError, KeyError, zipfile.BadZipFile):
        raise Invalid(f"The Bun {row.version} archive has no {row.member}.") from None
    stage_bun(stage, data)
    return row.checksum


def stage_bun(stage, data):
    target = stage / "bun"
    target.unlink(missing_ok=True)
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o755), "wb") as stream:
        stream.write(data)
    target.chmod(0o755)


def install_dependencies(bun, checkout, cache):
    subprocess.run([bun, "install", "--cwd", checkout, "--frozen-lockfile", "--production",
                    "--ignore-scripts", "--linker=hoisted", "--config=/dev/null", "--no-env-file"],
                   env={**os.environ, "BUN_INSTALL_CACHE_DIR": str(cache)},
                   stdout=sys.stderr, check=True)


LOCK_NAMES = ("bun.lock", "bun.lockb")


def lockfile(directory):
    for name in LOCK_NAMES:
        path = directory / name
        if os.path.lexists(path):
            require(stat.S_ISREG(path.lstat().st_mode), f"Stargate's {name} must be a regular file.")
            return path
    raise Invalid("Stargate needs a committed bun.lock or bun.lockb.")


def generation_entries(checkout):
    """(relative path, lstat) of the generation's root (".") and, once each, everything in it: its source files,
    their folders and the dependency trees, never following a link. Of .git, only the folder itself, the Bun the
    gateway runs (BUN) and the build receipt (BUILD_RECEIPT), where they exist: the path to the executable is
    covered, the repository's own files are Git's. One that cannot be read raises. A generation is self-contained:
    a link must be relative and resolve inside it, in the sources and the dependencies alike, or Invalid."""
    def fail(error):
        raise error

    inside = Path(os.path.realpath(checkout))

    def entry(relative):
        info = (checkout / relative).lstat()
        if stat.S_ISLNK(info.st_mode):
            target = os.readlink(checkout / relative)
            require(not os.path.isabs(target) and Path(os.path.realpath(checkout / relative)).is_relative_to(inside),
                    f"The Stargate generation's link {relative.as_posix()} leaves the generation.")
        return relative, info

    yield Path("."), checkout.lstat()
    for parent, directories, files in os.walk(checkout, onerror=fail):
        root = Path(parent).relative_to(checkout)
        if root == Path(".") and ".git" in directories:
            directories.remove(".git")
            for relative in (Path(".git"), Path(BUN), Path(BUILD_RECEIPT)):
                if os.path.lexists(checkout / relative):
                    yield entry(relative)
        for name in (*directories, *files):
            yield entry(root / name)


def inspect_generation(checkout):
    """(the dependency inventory, whether the generation has its published access) from one walk
    (generation_entries). The inventory: every file Bun installed under node_modules, by content hash and execute
    mask, and each link by its target, never running package code. Published access (chmod -R a+rX): the
    generation's owner owns every entry, which no one else may change, every file is readable and every folder
    searchable by all."""
    inventory, published, owner = {}, True, None
    for relative, info in generation_entries(checkout):
        owner = info.st_uid if owner is None else owner
        link = stat.S_ISLNK(info.st_mode)
        wanted = 0o055 if stat.S_ISDIR(info.st_mode) else 0o044  # A link's own mode means nothing.
        published &= info.st_uid == owner and (link or not info.st_mode & 0o022 and info.st_mode & wanted == wanted)
        if "node_modules" not in relative.parts:
            continue
        path = checkout / relative
        if link:
            inventory[relative.as_posix()] = ["link", os.readlink(path)]
        elif stat.S_ISREG(info.st_mode):
            with path.open("rb") as stream:
                # Its published execute mask too (owner, group and other): one that changes in any of them differs.
                inventory[relative.as_posix()] = ["file", hashlib.file_digest(stream, "sha256").hexdigest(),
                                                  info.st_mode & 0o111]
        else:
            require(stat.S_ISDIR(info.st_mode), "The Stargate dependency tree has a special file.")
            inventory[relative.as_posix()] = ["directory"]
    return inventory, published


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


def normalise_generation(checkout):
    """Set the published modes before recording or verifying the generation's execute bits."""
    subprocess.run(["chmod", "-R", "a+rX,go-w", checkout], check=True)


def frozen_install(bun, checkout, cache):
    """Install the locked dependencies without accepting a changed lockfile."""
    inspect_generation(checkout)  # Reject escaping source links before Bun reads the checkout.
    lock = lockfile(checkout)
    digest = file_digest(lock)
    install_dependencies(bun, checkout, cache)
    require(lockfile(checkout) == lock and file_digest(lock) == digest,
            "The Stargate lockfile changed during the frozen install.")
    return lock, digest


def build_candidate(bun, source, cache, bun_digest, bun_asset):
    verify_staged(source.repo, source.ref, source.path)
    lock, digest = frozen_install(bun, source.path, cache)
    check_bundle(bun, source.path, cache.parent)
    shutil.copy2(bun, source.path / BUN)
    normalise_generation(source.path)
    receipt = json.dumps({"source": source.pin(), "release": source.release, "bunAsset": bun_asset,
                          "bunDigest": bun_digest, "lockDigest": digest, "lockName": lock.name,
                          "files": inspect_generation(source.path)[0]}) + "\n"
    size, limit = len(receipt.encode()), RECEIPT_LIMITS[BUILD_RECEIPT]
    require(size <= limit, f"The Stargate build receipt would be {size} bytes, over the installer's limit of "
            f"{limit} bytes: this revision has more dependency files than the installer supports.")
    (source.path / BUILD_RECEIPT).write_text(receipt)
    return PreparedStargate(**source.pin(), path=source.path, release=source.release,
                            bun_asset=bun_asset, bun_digest=bun_digest, lock_digest=digest, lock_name=lock.name)


def reusable(app, source, bun_digest, bun_asset):
    try:
        path = selected_checkout(app, source.repo, source.ref)
        installed = verify_installed(source.repo, source.ref, path, bun_digest=bun_digest, published=True)
        if installed.release == source.release and installed.bun_asset == bun_asset:
            return installed
    except (OSError, Invalid, subprocess.SubprocessError):
        pass
    return None


PINS = ".pins"  # Under app/src: generations a prepared stage still references, which pruning keeps.
# Beside it: held while prepare selects a generation to reuse, pins it and records its handoff, and while apply checks
# the pins and publishes, and prune decides. Taken after the installer lock when both are held (prepare-stargate
# holds only this one), and no other lock is taken while it is held.
PINS_LOCK = ".pins.lock"


@contextmanager
def pins_lock(app):
    """Hold the pins lock (PINS_LOCK) in app/src, a directory only root can change, and yield True; without app/src
    yield False, holding nothing: there is nothing to pin or prune, and the caller must not reuse a generation."""
    lock = open_pins_lock(app)
    if lock is None:
        yield False
        return
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield True
    finally:
        os.close(lock)


def open_pins_lock(app):
    """The pins lock's descriptor, opened for writing in app/src, a directory only root can change; None without
    app/src (a first install); otherwise Invalid, naming the path and the cause."""
    handle, why = engineer_trust.walk(app / "src", engineer_trust.INSTALLER_OWNERS, engineer_trust.DIRECTORY)
    if handle is None:
        require(why is None, f"The installed sources cannot be trusted: {why}")
        return None
    try:
        return os.open(PINS_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=handle)
    except OSError as error:
        raise Invalid(f"Cannot open the Stargate pins lock {app / 'src' / PINS_LOCK}: "
                      f"{error.strerror or type(error).__name__}.") from None
    finally:
        os.close(handle)


def pins_directory(app, *, create=False):
    """An O_PATH descriptor of app/src/.pins, made when create; None when it is absent; Invalid unless only root can
    change it and it is a directory, not a link. The one trust check for pinning, unpinning and pruning."""
    pins = app / "src" / PINS
    if create:
        with suppress(FileExistsError):
            os.mkdir(pins, 0o700)  # Refuses to follow a link in the name's place.
    handle, why = engineer_trust.walk(pins, engineer_trust.INSTALLER_OWNERS, engineer_trust.DIRECTORY)
    require(handle is not None or why is None, f"The Stargate pins cannot be trusted: {why}")
    return handle


def check_publication_ready(app):
    """Before any live change, refuse what would stop publication: a pins lock that cannot be opened for writing or
    locked, or pins that pin, unpin and prune would refuse (pins_directory). A lock another process holds is ready:
    only a prepare's select, pin and record step holds it without the installer lock, and publication waits for it."""
    lock = open_pins_lock(app)
    if lock is not None:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        except OSError as error:
            raise Invalid(f"Cannot lock the Stargate pins lock {app / 'src' / PINS_LOCK}: "
                          f"{error.strerror or type(error).__name__}.") from None
        finally:
            os.close(lock)  # Releases it.
    check_pin_directory(app)


def check_pin_directory(app):
    """Refuse pins that pin, unpin and prune would refuse (pins_directory)."""
    handle = pins_directory(app)
    if handle is not None:
        os.close(handle)


def pin_name(generation, stage):
    return f"{generation.name}--{hashlib.sha256(str(stage).encode()).hexdigest()[:16]}"


def pin(app, generation, stage):
    """Keep generation, which the prepared stage reuses, until that stage is applied or gone (under pins_lock)."""
    handle = pins_directory(app, create=True)
    try:
        fd = os.open(pin_name(generation, stage), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=handle)
        with os.fdopen(fd, "w") as stream:
            stream.write(f"{stage}\n")
    finally:
        os.close(handle)


def unpin(app, generation, stage):
    """Drop the stage's pin once its generation is selected. Cleanup after the selector moved never fails apply: a pin
    that cannot be removed is kept, which only keeps its generation, and said."""
    try:
        handle = pins_directory(app)
        if handle is not None:
            try:
                with suppress(FileNotFoundError):
                    os.unlink(pin_name(generation, stage), dir_fd=handle)
            finally:
                os.close(handle)
    except (OSError, Invalid) as error:
        print(f"subspace-fleet: kept the pin for {generation.name}: {error}", file=sys.stderr)


PIN_NAME = re.compile(r"[A-Za-z0-9._-]{1,200}--[0-9a-f]{16}")


def pin_stage(text):
    """The prepared stage a pin's text names, or None unless it is a plain absolute path the system can probe."""
    stage = text.strip()
    parts = stage.split("/")[1:]
    if plain_absolute(stage) and len(stage.encode()) < 4096 and all(0 < len(part.encode()) <= 255 for part in parts):
        return Path(stage)
    return None


def pin_entries(app, *, remove_stale=False):
    """({pin name: whether its prepared stage still exists}, None) of the regular pin files in app/src/.pins, read as
    root's short files relative to its directory without following links; ({}, None) without pins; or (None, why)
    if .pins itself cannot be trusted. Anything else named like a pin is not one, and is left alone. remove_stale
    unlinks, relative to the same directory, each pin file whose stage is gone."""
    pins = app / "src" / PINS
    try:
        handle = pins_directory(app)
    except Invalid as error:
        return None, str(error)
    if handle is None:
        return {}, None
    entries = {}
    try:
        listing = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=handle)
        try:
            for name in os.listdir(listing):
                if not PIN_NAME.fullmatch(name):
                    continue
                try:
                    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=listing)
                except OSError as error:
                    if error.errno in (errno.ENOENT, errno.ELOOP, errno.EMLINK, errno.ENXIO):
                        continue  # Gone, a link or a socket: not a pin.
                    raise  # A pin that may be valid but cannot be read keeps every generation (below).
                try:
                    info = os.fstat(fd)
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid not in engineer_trust.INSTALLER_OWNERS
                            or info.st_mode & 0o022 or info.st_size > engineer_trust.MAX_LINE_FILE):
                        continue  # A directory or anything else named like a pin is left alone.
                    data = b""
                    while chunk := os.read(fd, engineer_trust.MAX_LINE_FILE + 1 - len(data)):
                        data += chunk
                        if len(data) > engineer_trust.MAX_LINE_FILE:
                            break
                    if len(data) != info.st_size:  # Changed or cut short while read: whether it is live is unknown.
                        return None, f"{pins / name} read {len(data)} of {info.st_size} bytes"
                finally:
                    os.close(fd)
                try:
                    stage = pin_stage(data.decode())
                except UnicodeDecodeError:
                    stage = None
                entries[name] = stage is not None and (stage / "prepared.json").is_file()
                if remove_stale and not entries[name]:
                    with suppress(OSError):
                        os.unlink(name, dir_fd=listing)
        finally:
            os.close(listing)
    except OSError as error:
        return None, f"{pins} cannot be listed: {error.strerror or type(error).__name__}"
    finally:
        os.close(handle)
    return entries, None


def prune(app, repo, ref):
    """Once the selected generation is ready, remove stale pin files, then only the selected generation's unpinned
    peers, decided from one scan under pins_lock. If the pins cannot be trusted or read, nothing is removed, and it
    says why."""
    with pins_lock(app):
        entries, why = pin_entries(app, remove_stale=True)
        if entries is None:
            print(f"subspace-fleet: kept every Stargate generation: {why}", file=sys.stderr)
            return
        live = {name.rsplit("--", 1)[0] for name, alive in entries.items() if alive}
        base = checkout_path(app, repo, ref)
        selected = selected_checkout(app, repo, ref)
        for generation in base.parent.glob(base.name + "-*"):
            if (generation != selected and generation.is_dir() and not generation.is_symlink()
                    and generation.name not in live):
                shutil.rmtree(generation)


def verify_prepared(source, candidate, *, published=False):
    """candidate is still what prepare built or chose; a published generation keeps its published access too."""
    verified = verify_installed(source.repo, source.ref, candidate, bun_digest=source.bun_digest, published=published)
    require(verified.wire() == {**source.wire(), "path": str(candidate)},
            "The Stargate build receipt changed after prepare.")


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
        candidate = source.path if reuse else work / "checkout"
        if not reuse:
            copy_checkout(source.ref, source.path, candidate, trusted=engineer_trust.INSTALLER_OWNERS, prepared=True)
            # A fresh copy gets its published access first, so the one check below (verify_prepared, published)
            # covers a reused and a fresh generation alike, before the selector moves.
            normalise_generation(candidate)
        verify_prepared(source, candidate, published=True)
        destination = candidate
        if not reuse:
            destination = base.with_name(f"{base.name}-{work.name.removeprefix('.stargate-')}")
            candidate.rename(destination)
        selector = work / "current"
        selector.symlink_to(destination.name)
        if not selector_path.is_symlink() or selector_path.readlink() != Path(destination.name):
            pending.touch()
            selector.replace(selector_path)
    return destination


# Feature evidence ---------------------------------------------------------------

class Feature(NamedTuple):
    path: str
    marker: str | None = None
    alternates: tuple = ()
    also: tuple = ()
    absent: str | None = None


@dataclass(frozen=True)
class StargateFeatures:
    path: Path
    supported: frozenset[str]
    scripts: frozenset[str]
    contract: Mapping[str, int]
    bun: Path
    known: frozenset[str]  # Every feature the catalogue names, which has() refuses to guess beyond.

    @property
    def entry(self):
        return self.path / ENTRYPOINT

    def tool(self, script):
        return [str(self.bun), "--config=/dev/null", "--no-env-file", "--no-install",
                str(self.path / "scripts" / script)]

    def has(self, name):
        if name not in self.known:
            raise KeyError(name)
        return name in self.supported


def feature_pattern(path):
    """A feature path as a regular expression over tracked paths: ** spans directories, * stays within one."""
    parts = re.split(r"(\*\*/|\*)", path)
    return re.compile("".join({"**/": "(?:[^/]+/)*", "*": "[^/]*"}.get(part, re.escape(part)) for part in parts))


CONTRACT = Path("scripts/officer-tools-contract.json")


def feature_files(paths, catalogue):
    """The tracked files each feature path of catalogue ({name: Feature}) names, and those whose text a scan
    reads."""
    named = {}
    for feature in catalogue.values():
        for path in (feature.path, *feature.alternates, *(path for path, _ in feature.also)):
            expression = feature_pattern(path)
            named.setdefault(path, {file for file in paths if expression.fullmatch(file.as_posix())})
    read = {file for feature in catalogue.values() for path in (feature.path, *feature.alternates)
            if feature.marker is not None or feature.absent is not None for file in named[path]}
    read |= {file for feature in catalogue.values() for path, _ in feature.also for file in named[path]}
    return named, read | ({CONTRACT} & set(paths))


def read_blobs(source, files):
    """Each file's committed text, in one git cat-file --batch; a file that is not UTF-8 has none."""
    files = sorted(files)
    if not files:
        return {}
    output = subprocess.run(["git", "-C", source, "cat-file", "--batch"], input=b"".join(
        f"HEAD:{file.as_posix()}\n".encode() for file in files), capture_output=True, timeout=60, check=True).stdout
    contents = {}
    for file in files:
        header, _, output = output.partition(b"\n")
        header_fields = header.split()
        require(len(header_fields) == 3 and header_fields[1] == b"blob",
                f"Could not read {file} from the Stargate checkout.")
        size = int(header_fields[2])
        try:
            contents[file] = output[:size].decode()
        except UnicodeError:
            pass
        output = output[size + 1:]
    return contents


def stargate_features(source, catalogue, app, *, files=None, read=None):
    """Feature evidence for catalogue ({name: Feature}) from the checkout's committed files only, never its working
    tree. app is the installer's, whose shared Bun a gateway installed before generation-owned binaries uses."""
    paths = frozenset((files or tracked_files)(source))
    named, needed = feature_files(paths, catalogue)
    read = read or read_blobs
    contents = read(source, needed)

    def matches(path, marker, absent=None):
        for file in named[path]:
            if marker is None and absent is None:
                return True
            if (content := contents.get(file)) is not None and (marker is None or marker in content) \
                    and (absent is None or absent not in content):
                return True
        return False

    supported = frozenset(name for name, feature in catalogue.items()
                          if any(matches(path, feature.marker, feature.absent)
                                 for path in (feature.path, *feature.alternates))
                          and all(matches(*row) for row in feature.also))
    try:
        declared = json.loads(contents.get(CONTRACT, "{}"))
    except ValueError:
        declared = {}
    contract = ({key: value for key, value in declared.items() if type(value) is int}
                if isinstance(declared, dict) else {})
    scripts = frozenset(str(file) for file in paths if file.parent == Path("scripts") and file.suffix == ".ts")
    # A gateway installed before generation-owned binaries still uses its legacy Bun.
    bun = source / BUN if (source / BUILD_RECEIPT).is_file() else Path(app) / "bin/bun"
    return StargateFeatures(source, supported, scripts, MappingProxyType(contract), bun, frozenset(catalogue))
