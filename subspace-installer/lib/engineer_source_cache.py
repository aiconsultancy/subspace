"""The Chief Engineer's locked Git source cache and independent proof of a remote pin.

Git requests a tree filter for pin proof and a blob filter for ancestry. GitHub supports these filters; filtering
is best effort on other HTTPS servers, where Git can fall back to an unfiltered fetch. The Git runner's 120-second
deadline bounds each fetch, not the amount of data it may receive.
All cache Git commands run grouped. Helpers are stopped and the whole group's exit checked before cleanup.
The repository lock carries a durable intent until Git is quiescent or a complete quarantine stamp is durable.
A group whose exit cannot be confirmed quarantines the cache and keeps any temporary proof repository.
No fetch starts Git's automatic maintenance, which would detach and outlive the lock: the cache is compacted, when
Git's thresholds call for it, in the foreground under the lock, after its fetches.
"""

from collections.abc import Callable
from contextlib import contextmanager, suppress
from copy import copy
from enum import Enum
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import tempfile
import threading
from typing import NamedTuple

from durable_file import sync_directory
from engineer_git import ORIGINAL_OBJECTS, GroupUncertain, Result, Terminated, git, group_exists, untrusted_objects
from engineer_trust import FILE, trusted_uids, untrusted_directory, untrusted_path
from fleet_validate import COMMIT_SHA, HTTPS_GIT_URL
from git_source import display_url, proof_key

OSS_REF = "refs/engineer/oss"
# A work store's refs: the remote's branches and tags, mirrored, and each exact input commit.
MIRROR_REFS = "refs/engineer/mirror/"
INPUT_REFS = "refs/engineer/inputs/"
PIN_REF = "refs/engineer/pin"
RELEASE_REF = "refs/engineer/release"


DEPLOYMENT_SOURCE = "engineer.source"  # the deployment store's config key naming where its HEAD came from


def deployment_source(repo):
    """The identity the deployment store records for repo: a digest of its proof_key, never the URL itself."""
    return hashlib.sha256(str(proof_key(repo)).encode()).hexdigest()


class FetchError(RuntimeError):
    """The selected source or its upstream history could not be verified."""


class StoreUnavailable(RuntimeError):
    """A persistent destination could not be prepared or refreshed."""


class StoreBusy(RuntimeError):
    """Another writer holds the destination, or its exit is unconfirmed."""


class CacheBusy(FetchError):
    """Another process holds the source cache lock."""


class StoreNeedsReconciliation(FetchError):
    """An intent or stamp cannot prove the previous writer stopped."""

    def __init__(self, dest):
        super().__init__(f"Reconcile {intent_path(dest)}: stop all Git writers, verify their exit, take the flock on "
                         f"{dest}.lock, verify the repository, truncate that lock file without unlinking it, "
                         "then remove the intent and retry. See the installer README.")


STAMP_BYTES = 256
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
CGROUP_ROOT = Path("/sys/fs/cgroup")


def intent_path(dest):
    return dest.with_name(f"{dest.name}.lock.intent")


@contextmanager
def exclusive_repository(dest, busy):
    """Use the same lock file for every owner of a repository, regardless of the cache root."""
    handle = os.open(f"{dest}.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise busy from None
        reconcile_intent(dest, handle)
        yield handle
    finally:
        os.close(handle)


def record_quarantine(dest, handle, pgid, scratch=""):
    stamp = f"{pgid} {scratch}\n".encode("ascii")
    if os.pwrite(handle, stamp, 0) != len(stamp):
        raise OSError("could not record the Git quarantine")
    os.ftruncate(handle, len(stamp))
    os.fsync(handle)
    sync_directory(dest.parent)


def process_start(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        return None if fields[0] in {"Z", "X"} else int(fields[19])
    except FileNotFoundError:
        return None


def service_scope():
    """Capture the non-delegated systemd service cgroup that contains Git and its helpers."""
    group = next((line[3:] for line in Path("/proc/self/cgroup").read_text().splitlines() if line.startswith("0::")), "")
    path = Path(group)
    if not path.is_absolute() or ".." in path.parts or not path.name.endswith(".service"):
        return None
    member = CGROUP_ROOT / path.relative_to("/")
    info, root = member.stat(), CGROUP_ROOT.stat()
    return [group, info.st_dev, info.st_ino, root.st_dev, root.st_ino]


def intent_owner():
    invocation = os.environ.get("INVOCATION_ID", "")
    invocation = invocation if re.fullmatch(r"[a-f0-9]{32}", invocation) else None
    pid = os.getpid()
    scope = None
    if invocation:
        with suppress(OSError):
            scope = service_scope()
    return {"boot": BOOT_ID.read_text().strip(), "invocation": invocation, "pid": pid, "start": process_start(pid),
            "scope": scope}


def scope_stopped(scope):
    name, device, inode, root_device, root_inode = scope
    path = Path(name)
    if not path.is_absolute() or ".." in path.parts or not path.name.endswith(".service"):
        return False
    root = CGROUP_ROOT.stat()
    if (root.st_dev, root.st_ino) != (root_device, root_inode):
        return False  # A different mount or cgroup namespace is not proof of absence.
    member = CGROUP_ROOT / path.relative_to("/")
    try:
        info = member.stat()
    except FileNotFoundError:
        return True  # A non-delegated service cgroup cannot be removed while it contains tasks.
    if info.st_dev != device:
        return False
    if info.st_ino != inode:
        return True  # The old cgroup was removed, not merely reused for another process.
    return "populated 0" in (member / "cgroup.events").read_text().splitlines()


def reconcile_intent(dest, handle):
    path = intent_path(dest)
    if not os.path.lexists(path):
        return
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("invalid intent file")
            owner = json.loads(os.read(fd, 2048))
        finally:
            os.close(fd)
        boot, current_boot = owner["boot"], BOOT_ID.read_text().strip()
        pid, start, invocation, scope = (owner[key] for key in ("pid", "start", "invocation", "scope"))
        boot_id = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
        if (not re.fullmatch(boot_id, boot) or not re.fullmatch(boot_id, current_boot)
                or type(pid) is not int or pid < 1 or type(start) is not int or start < 1):
            raise ValueError("invalid intent owner")
        abandoned = boot != current_boot or (
            process_start(pid) != start and re.fullmatch(r"[a-f0-9]{32}", invocation or "")
            and scope is not None and scope_stopped(scope))
    except (OSError, ValueError, TypeError, KeyError, IndexError) as error:
        raise StoreNeedsReconciliation(dest) from error
    if not abandoned:
        raise StoreNeedsReconciliation(dest)
    disarm_intent(dest, handle)


def disarm_intent(dest, handle, *, stamped=False):
    if not stamped:
        os.ftruncate(handle, 0)  # Also removes reserved bytes or an incomplete stamp after a verified exit.
        os.fsync(handle)
    intent_path(dest).unlink()
    sync_directory(dest.parent)


@contextmanager
def writer_intent(dest, handle):
    """Reserve a durable refusal before allowing a persistent Git group to start.

    A failed or partial stamp cannot erase this separate marker. An interruption with no durable group ID
    requires operator reconciliation, not automatic lock cleanup.
    """
    path = intent_path(dest)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        owner = json.dumps(intent_owner()).encode("ascii")
        if os.write(fd, owner) != len(owner):
            raise OSError("could not write the Git intent owner")
        os.fsync(fd)
        os.posix_fallocate(handle, 0, STAMP_BYTES)  # Allocate the quarantine stamp before spawning Git.
        os.fsync(handle)
        sync_directory(dest.parent)
    except BaseException:
        # No command started. Clean up under the flock, even if the arming sync itself failed.
        os.ftruncate(handle, 0)
        path.unlink()
        with suppress(OSError):
            sync_directory(dest.parent)
        raise
    finally:
        os.close(fd)
    state = "armed"

    def stamp(pgid, scratch=""):
        nonlocal state
        state = "incomplete"
        record_quarantine(dest, handle, pgid, scratch)
        state = "stamped"

    try:
        yield stamp
    finally:
        if state != "incomplete":
            disarm_intent(dest, handle, stamped=state == "stamped")


class Store(Enum):
    """A remote's stores, each its own repository and lock, named by its filename prefix: blob-filtered ancestry
    (merge_base), one-tag-deep releases, the full-blob integration mirror (work_store) and the rollout exchange's
    branch (engineer_rollout_git). The deployment repository has the one store of its own."""
    ANCESTRY = ""
    RELEASE = "release-"
    INTEGRATION = "integration-"
    EXCHANGE = "exchange-"
    DEPLOYMENT = "deployment"


class WorkStore(NamedTuple):
    path: Path
    objects: Callable[..., Result]  # The offline reader; only valid inside work_store().


class PersistentWorkStore(NamedTuple):
    path: Path
    objects: Callable[..., Result]
    runner: Callable[..., Result]  # Every destination Git command uses this repository-bound runner.


class FetchedHistory(NamedTuple):
    base: str | None
    pin: str
    upstream: str
    objects: Callable[..., Result]  # Only valid while history() holds the cache lock.


def credential_config(directory=None):
    """Git's helper can read the systemd credential; only its path goes in Git's arguments. Entries match by
    repository, not host (credential.useHttpPath), so each is written with its repository's path, as
    https://user:token@github.com/owner/repository.git."""
    directory = os.environ.get("CREDENTIALS_DIRECTORY") if directory is None else directory
    path = Path(directory or "/nonexistent") / "git-credentials"
    if directory and re.fullmatch(r"/[A-Za-z0-9._/@-]+", str(path)) and path.is_file():
        return [("credential.helper", f"store --file={path}"), ("credential.useHttpPath", "true")]
    return []


class SourceCache:
    """Bare repositories under root, one per OSS remote. Only tests allow schemes other than HTTPS."""

    def __init__(self, root, runner, schemes=("https",), credentials=()):
        self.root, self.runner = root, runner
        self.schemes = tuple(schemes)
        self.proven = set()  # (proof_key(remote), commit) pairs a fetch has proved in this run
        self.signals = []
        self._leases = {}
        self._deferring = False
        self.config = [("protocol.allow", "never"),
                       *((f"protocol.{scheme}.allow", "always") for scheme in self.schemes), *credentials]

    def check_remote(self, url):
        scheme = url.partition(":")[0] if isinstance(url, str) else ""
        if scheme not in self.schemes or (scheme == "https" and not HTTPS_GIT_URL.fullmatch(url)):
            raise FetchError("not an allowed remote: use an https:// Git URL")

    def git(self, directory, *args, config=(), **kwargs):
        """Git on the cache with its transport allow-list and config, the caller's extra (key, value) pairs after it.
        Set the child mask only; the Engineer's process may be serving other requests. Once the transaction has
        recorded a signal, no further command starts: Terminated goes on to the lock's release."""
        if self.signals:
            raise Terminated(128 + self.signals[0])
        runner = self._leases.get(directory, next(reversed(self._leases.values()), self.runner))
        return git(runner, directory, *args, umask=0o077, grouped=True, config=(*self.config, *config), **kwargs)

    def fetch(self, directory, *args, config=()):
        """The cache's one way to fetch: in its own process group, which a timeout or SIGTERM stops whole, with no
        automatic maintenance, which would detach and outlive the caller's lock."""
        return self.git(directory, "fetch", "--no-auto-maintenance", *args, config=config)

    def init(self, directory):
        return self.git(directory, "init", "--quiet", "--bare", "--template=")

    def compact(self, dest):
        """Git's automatic compaction of the cache, when its thresholds call for it: in the foreground and its own
        group, under the caller's lock. Raises FetchError."""
        compacted = self.git(dest, "gc", "--auto", "--quiet",
                             config=(("gc.autoDetach", "false"), ("maintenance.autoDetach", "false")))
        if not compacted.ok:
            raise FetchError(f"could not compact the cache: Git exit {compacted.returncode}")

    def merge_base(self, repo, commit, oss, *, inspect_pin=None):
        with self.history(repo, commit, oss, inspect_pin=inspect_pin) as history:
            return history.base

    @contextmanager
    def history(self, repo, commit, oss, *, inspect_pin=None):
        """Yield the verified pin, OSS default head and their unique Git base (or None), plus offline objects.

        Hold the OSS cache lock for fetching both histories and all uses of the returned object reader.
        A busy cache fetches nothing. Raises FetchError.
        """
        if not isinstance(commit, str) or not COMMIT_SHA.fullmatch(commit):
            raise FetchError("the commit is not a full 40-character commit SHA")
        if not isinstance(repo, str) or not repo.strip():
            raise FetchError(f"no remote is configured for commit {commit[:12]}")
        self.check_remote(repo)
        self.check_remote(oss)
        with self.fetching(oss) as dest:
            self._verify_remote_pin(repo, commit)
            flags = ("--filter=blob:none", "--refmap=")
            pin = self._fetch_commit(dest, repo, commit, PIN_REF,
                                     f"history for {commit[:12]} from {display_url(repo)}", *flags, expected=commit)
            if inspect_pin is not None:
                # The pin has been verified at its own remote. This local probe uses the trees already fetched.
                inspect_pin(self.local_objects(dest), pin)
            upstream = self._fetch_commit(dest, oss, "HEAD", OSS_REF, f"the OSS remote {display_url(oss)}", *flags,
                                          expected=None)
            shallow = self.git(dest, "rev-parse", "--is-shallow-repository")
            if not shallow.ok:
                raise FetchError(f"could not check the cache's history: Git exit {shallow.returncode}")
            if shallow.stdout.strip() != "false":
                raise FetchError("the cache history is shallow or its completeness is unknown")
            self.compact(dest)
            base = self.git(dest, "merge-base", "--all", pin, upstream)
            if base.returncode == 1:
                candidate = None
            else:
                candidates = base.stdout.splitlines()
                if not base.ok or not candidates or not all(COMMIT_SHA.fullmatch(item) for item in candidates):
                    raise FetchError(f"could not read the merge base: Git exit {base.returncode}")
                if len(candidates) != 1:
                    raise FetchError("the upstream merge base is ambiguous")
                candidate = candidates[0]
            yield FetchedHistory(candidate, pin, upstream, self.local_objects(dest))

    def refresh_deployment(self, repo):
        """Publish the deployment repo's freshly fetched HEAD in its own bare store, recording which repository it came
        from (deployment_source). Never check out remote files."""
        self.check_remote(repo)
        with self.fetching(repo, Store.DEPLOYMENT) as dest:
            commit = self._fetch_commit(dest, repo, "HEAD", PIN_REF, "the deployment repository",
                                        "--refmap=", "--depth=1", expected=None)
            self.compact(dest)
            # Unrecorded while HEAD moves: an interruption leaves a HEAD whose source nobody can claim.
            unset = self.git(dest, "config", "--unset-all", DEPLOYMENT_SOURCE)
            updated = unset if unset.returncode not in (0, 5) else self.git(dest, "update-ref", "--no-deref", "HEAD",
                                                                             commit)
            recorded = self.git(dest, "config", DEPLOYMENT_SOURCE, deployment_source(repo)) if updated.ok else updated
            if not recorded.ok:
                raise FetchError(f"could not publish the deployment repository HEAD: Git exit {recorded.returncode}")

    def remote_tags(self, repo):
        """List tag targets at this remote; annotated targets are peeled, not yet proved commits."""
        self.check_remote(repo)
        with self.fetching(repo, Store.RELEASE) as dest:
            listed = self.git(dest, "ls-remote", "--tags", "--", repo)
        if not listed.ok:
            raise FetchError(f"could not list release tags at {display_url(repo)}: Git exit {listed.returncode}")
        tags, peeled = {}, {}
        for line in listed.stdout.splitlines():
            sha, _, ref = line.partition("\t")
            name, marker, tail = ref.removeprefix("refs/tags/").partition("^{}")
            if not COMMIT_SHA.fullmatch(sha) or not ref.startswith("refs/tags/") or not name or tail:
                raise FetchError("the remote returned an invalid tag listing")
            targets = peeled if marker else tags
            if name in targets:
                raise FetchError("the remote returned a duplicate tag")
            targets[name] = sha
        if peeled.keys() - tags.keys():
            raise FetchError("the remote returned a peeled target without a tag")
        return tags | peeled

    def fetch_release(self, repo, tag, commit, *, inspect=None):
        """Prove the advertised commit at the named tag, and optionally read it while locked. Releases have their own
        store, fetched one tag deep with every blob: the ancestry store's blob-filtered history (merge_base) would
        leave the commit present but its files unreadable, and that store must never become shallow."""
        self.check_remote(repo)
        if not isinstance(commit, str) or not COMMIT_SHA.fullmatch(commit):
            raise FetchError("the release commit is not a full SHA")
        if not isinstance(tag, str) or not tag or tag.startswith("-"):
            raise FetchError("the release tag is invalid")
        ref = f"refs/tags/{tag}"
        with self.fetching(repo, Store.RELEASE) as dest:
            if not self.git(dest, "check-ref-format", ref).ok:
                raise FetchError("the release tag is invalid")
            self._fetch_commit(dest, repo, ref, RELEASE_REF, f"release tag at {display_url(repo)}",
                               "--refmap=", "--depth=1", expected=commit)
            if inspect is not None:
                return inspect(self.local_objects(dest), commit)

    def local_objects(self, dest):
        """Read only objects already in this store, without transport, lazy fetching or replace refs."""
        disabled = tuple((f"protocol.{scheme}.allow", "never") for scheme in self.schemes)

        def objects(*args, binary=False):
            return self.git(dest, *args, config=disabled, binary=binary,
                            env={"GIT_NO_LAZY_FETCH": "1", **ORIGINAL_OBJECTS})

        return objects

    def store_path(self, repo, store=Store.ANCESTRY):
        """Where repo's store of that kind lives."""
        if store is Store.DEPLOYMENT:
            return self.root.parent / "deployment.git"
        return self.root / f"{store.value}{hashlib.sha256(str(proof_key(repo)).encode()).hexdigest()[:24]}.git"

    @contextmanager
    def work_store(self, repo, *, pins=()):
        """Refresh a separate full-blob mirror; optionally bring in exact (remote, commit) inputs.

        Remote ref names stay under their own prefix. Pruning never deletes integration branches or plan pins.
        Hold the store's lock while comparing or starting an integration; the caller must not keep the reader.
        """
        self.check_remote(repo)
        pins = tuple(pins)
        for remote, commit in pins:
            self.check_remote(remote)
            if not isinstance(commit, str) or not COMMIT_SHA.fullmatch(commit):
                raise FetchError("a work store input is not a full commit SHA")
        with self.fetching(repo, Store.INTEGRATION) as dest:
            mirrored = self.fetch(dest, "--quiet", "--atomic", "--prune", "--no-tags", "--refmap=", "--", repo,
                                  f"+refs/heads/*:{MIRROR_REFS}heads/*", f"+refs/tags/*:{MIRROR_REFS}tags/*")
            if not mirrored.ok:
                raise FetchError(f"could not mirror {display_url(repo)}: Git exit {mirrored.returncode}")
            for remote, commit in pins:
                self._verify_remote_pin(remote, commit)
                self._fetch_commit(dest, remote, commit, f"{INPUT_REFS}{commit}",
                                   f"work store input from {display_url(remote)}", "--refmap=", expected=commit)
            shallow = self.git(dest, "rev-parse", "--is-shallow-repository")
            if not shallow.ok or shallow.stdout.strip() != "false":
                raise FetchError("the work store history is shallow or its completeness is unknown")
            self.compact(dest)
            yield WorkStore(dest, self.local_objects(dest))

    @contextmanager
    def persistent_work_store(self, repo, into, *, pins=(), recover_locks=False):
        """Refresh and lend a persistent destination under its own lock, without rebuilding an owned store.

        Only an update-owned fork may request abandoned-lock cleanup. The deployment destination shares this
        lock with the survey and rollout rather than relying on the planner's updates.lock.
        """
        with self.defer_stop(), exclusive_repository(into, StoreBusy("The persistent Git store is busy")) as handle:
            try:
                self.check_quarantine(handle)
            except StoreNeedsReconciliation:
                raise
            except FetchError as error:
                raise StoreBusy("The persistent Git store is quarantined: a previous Git group's exit is unknown") from error
            destination = copy(self)
            destination._leases = {}
            destination.runner = self.owned_runner(into, handle, persistent=True)
            with self.work_store(repo, pins=pins) as fetched:
                try:
                    destination.prepare_destination(into)
                    if recover_locks:
                        clear_git_locks(into)
                    destination.refresh_destination(into, fetched.path)
                except OSError as error:
                    raise StoreUnavailable("Could not use the destination Git store") from error
            yield PersistentWorkStore(into, destination.local_objects(into), destination.runner)

    @contextmanager
    def defer_stop(self):
        """Stop between commands without losing the repository lock before cleaning the active command."""
        if self._deferring or threading.current_thread() is not threading.main_thread():
            yield
            return
        self._deferring = True
        previous = signal.signal(signal.SIGTERM, lambda sig, _: self.signals.append(sig))
        try:
            try:
                yield
            except BaseException as error:
                if self.signals and not isinstance(error, Terminated):
                    raise Terminated(128 + self.signals[0]) from error
                raise
            if self.signals:
                raise Terminated(128 + self.signals[0]) from None
        finally:
            signal.signal(signal.SIGTERM, previous)
            self.signals.clear()
            self._deferring = False

    def owned_runner(self, dest, handle, *, persistent):
        uncertain = False

        def owned(argv, *args, **kwargs):
            nonlocal uncertain
            if self.signals:
                raise Terminated(128 + self.signals[0])
            if uncertain:
                raise StoreBusy("The Git store is quarantined: a Git group's exit is unknown")
            kwargs["grouped"] = True
            with writer_intent(dest, handle) as stamp:
                if self.signals:
                    raise Terminated(128 + self.signals[0])
                try:
                    result = self.runner(argv, *args, **kwargs)
                except GroupUncertain as error:
                    uncertain = True
                    scratch = Path(argv[2].removeprefix("--git-dir="))
                    proof = (scratch.name if not persistent and scratch.parent == self.root
                             and re.fullmatch(r"pin-proof-[a-zA-Z0-9_]+", scratch.name) else "")
                    pending = error.pending_signal or (self.signals[0] if self.signals else None)
                    try:
                        stamp(error.pgid, proof)
                    except OSError as failure:
                        pending = pending or (self.signals[0] if self.signals else None)
                        if pending is not None:
                            raise Terminated(128 + pending) from failure
                        raise StoreNeedsReconciliation(dest) from failure
                    pending = pending or (self.signals[0] if self.signals else None)
                    if pending is not None:
                        raise Terminated(128 + pending) from error
                    if persistent:
                        raise StoreBusy("The persistent Git store is quarantined: a Git group's exit is unknown") from error
                    raise
            if self.signals:
                raise Terminated(128 + self.signals[0])
            return result

        return owned

    def prepare_destination(self, into):
        def private_directory(path):
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise StoreUnavailable("The destination must be the Engineer's private directory")

        existing = os.path.lexists(into)
        if existing:
            private_directory(into)
        if not existing or not any(into.iterdir()):
            staged = into.with_name(f"{into.name}.init")
            if os.path.lexists(staged):
                private_directory(staged)
                shutil.rmtree(staged)  # Only an unpublished init, under the checked destination lock.
            staged.mkdir(mode=0o700)
            staged.chmod(0o700)
            if not self.init(staged).ok:
                raise StoreUnavailable("Could not initialise the destination Git store")
            self.check_destination(staged)
            staged.rename(into)
        else:
            self.check_destination(into)

    def check_destination(self, path):
        if private(path):
            raise StoreUnavailable("The destination is not a trusted Git store")
        probe = self.git(path, "rev-parse", "--is-bare-repository")
        if not probe.ok or probe.stdout.strip() != "true":
            raise StoreUnavailable("The destination is not a readable bare repository")

    def refresh_destination(self, into, source):
        # Prune the mirror only. Input pins, preparation owners and Engineer branches outlive source caches.
        # Git must delete a stale parent ref before creating its replacement child; --atomic cannot do both.
        for namespace, flag in ((MIRROR_REFS, "--prune"), (INPUT_REFS, "--atomic")):
            copied = self.fetch(into, "--quiet", flag, "--no-tags", "--refmap=", "--", str(source),
                                f"+{namespace}*:{namespace}*", config=(("protocol.file.allow", "always"),))
            if not copied.ok:
                raise StoreUnavailable(f"Could not copy into the destination Git store: Git exit {copied.returncode}")

    @contextmanager
    def fetching(self, repo, store=Store.ANCESTRY):
        try:
            with self.locked(repo, store) as dest:
                yield dest
        except GroupUncertain as error:
            raise FetchError(str(error)) from None
        except OSError as error:
            raise FetchError(f"could not use the source cache: {error.strerror or type(error).__name__}") from error

    def fetch_commit(self, dest, url, wanted, ref, what, *flags, expected=None):
        """In a store the caller holds (locked()), fetch wanted from url into ref afresh and return the commit it
        resolves to, which must be expected unless that is None. Raises FetchError."""
        return self._fetch_commit(dest, url, wanted, ref, what, *flags, expected=expected)

    def _fetch_commit(self, dest, url, wanted, ref, what, *flags, expected):
        """Fetch wanted into ref and return the commit it resolves to, which must be expected unless that is None.
        A fetch must create its verification ref afresh: a successful transport alone proves nothing."""
        cleared = self.git(dest, "update-ref", "--no-deref", "-d", ref)
        if not cleared.ok:
            raise FetchError(f"could not clear the old ref for {what}: Git exit {cleared.returncode}")
        fetched = self.fetch(dest, "--quiet", "--no-tags", *flags, "--", url, f"+{wanted}:{ref}")
        if not fetched.ok:
            raise FetchError(f"could not fetch {what}: Git exit {fetched.returncode}")
        resolved = self.git(dest, "rev-parse", "--verify", f"{ref}^{{commit}}")
        sha = resolved.stdout.strip()
        if not resolved.ok or not COMMIT_SHA.fullmatch(sha) or (expected is not None and sha != expected):
            reason = f"the fetch did not supply the expected commit for {what}"
            raise FetchError(reason if resolved.ok else f"{reason}: Git exit {resolved.returncode}")
        return sha

    @contextmanager
    def locked(self, oss, store=Store.ANCESTRY):
        """Hold the source repository lock, with command-scoped intent and deferred cancellation."""
        dest = self.store_path(oss, store)
        busy = CacheBusy(f"the source cache for {display_url(oss)} is busy")
        with self.defer_stop(), exclusive_repository(dest, busy) as handle:
            self.check_quarantine(handle)
            self._leases[dest] = self.owned_runner(dest, handle, persistent=False)
            try:
                yield self.prepare_repository(dest)
            finally:
                del self._leases[dest]

    def check_quarantine(self, handle):
        value = os.pread(handle, 256, 0)
        if not value:
            return
        record = re.fullmatch(rb"([1-9][0-9]{0,9}) ((?:pin-proof-[a-zA-Z0-9_]+)?)\n", value)
        if not record or int(record[1]) >= 2**31 or group_exists(int(record[1])):
            raise FetchError("the source cache is quarantined: a previous Git group's exit is unknown")
        if record[2]:
            try:
                shutil.rmtree(self.root / record[2].decode("ascii"))
            except FileNotFoundError:
                pass
        os.ftruncate(handle, 0)

    def prepare_repository(self, dest):
        """Repair the private cache before its first Git read, then rebuild an unusable store once."""
        for attempt in (1, 2):
            if not os.path.lexists(dest):
                made = self.init(dest)
                if not made.ok:
                    raise FetchError(f"could not create {dest}: Git exit {made.returncode}")
                dest.chmod(0o700)
            refused = private(dest)
            if not refused:
                try:
                    clear_git_locks(dest)
                except OSError:
                    refused = "could not clear abandoned Git locks"
                else:
                    probe = self.git(dest, "rev-parse", "--is-bare-repository")
                    if probe.ok and probe.stdout.strip() == "true":
                        return dest
                    refused = f"not a readable bare repository (Git exit {probe.returncode})"
            if attempt == 2 or os.path.islink(dest) or os.lstat(dest).st_uid != os.geteuid():
                raise FetchError(f"refused the cache {dest}: {refused}")
            shutil.rmtree(dest)  # This account's own cache, which something could change: start again.

    def _verify_remote_pin(self, repo, commit):
        """Ask for a shallow, tree-filtered fetch in an empty repository: cached history is not proof repo serves it. A
        commit proved at a remote once is not fetched again in this run: at the same URL, or for GitHub the same
        repository (proof_key)."""
        if (proof_key(repo), commit) in self.proven:
            return
        scratch = Path(tempfile.mkdtemp(prefix="pin-proof-", dir=self.root))
        uncertain = False
        try:
            made = self.init(scratch)
            if not made.ok:
                raise FetchError(f"could not create a repository to check the pin: Git exit {made.returncode}")
            self._fetch_commit(scratch, repo, commit, PIN_REF, f"{commit[:12]} from {display_url(repo)}",
                               "--depth=1", "--filter=tree:0", expected=commit)
        except (GroupUncertain, StoreNeedsReconciliation):
            uncertain = True
            raise
        except Terminated as error:
            uncertain = isinstance(error.__cause__, (GroupUncertain, OSError))
            raise
        finally:
            if not uncertain:
                shutil.rmtree(scratch)
        self.proven.add((proof_key(repo), commit))


def clear_git_locks(dest):
    """Remove only Git's abandoned mutation locks, under the exclusive outer lock on the private repository."""
    def refuse(error):
        raise error

    for folder, dirs, files in os.walk(dest / "refs", onerror=refuse, followlinks=False):
        if any(name.endswith(".lock") for name in dirs):
            raise OSError("a ref lock is a directory")
        for name in files:
            if name.endswith(".lock"):
                (Path(folder) / name).unlink()
    for name in ("HEAD.lock", "packed-refs.lock", "shallow.lock", "index.lock", "gc.pid.lock"):
        (dest / name).unlink(missing_ok=True)


def private(dest):
    """Why the cache repository dest is not this account's alone, or None: it must be a directory with mode 0700, and
    its config, HEAD, objects and refs changeable by trusted accounts only, with no alternates naming other stores."""
    info = os.lstat(dest)
    if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700:
        return f"{dest} is not a directory with mode 0700"
    trusted = trusted_uids()
    return (untrusted_path(dest, trusted) or untrusted_path(dest / "config", trusted, FILE)
            or untrusted_path(dest / "HEAD", trusted, FILE) or untrusted_objects(dest / "objects", trusted)
            or untrusted_directory(dest / "refs", trusted, lambda entry: 32)
            or (f"{dest / 'objects/info/alternates'} names other object stores"
                if os.path.lexists(dest / "objects/info/alternates") else None))


def source_cache(root, runner, schemes=("https",), credentials=()):
    """(The SourceCache at root, or None; why it is refused, or None). root's parent, the state directory, is
    checked before root is made in it."""
    refused = untrusted_path(root.parent, trusted_uids())
    if refused:
        return None, f"fetch cache refused: {refused}; incorporated upstream unknown"
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError as error:
        return None, f"fetch cache refused: {error.strerror or type(error).__name__}; incorporated upstream unknown"
    refused = untrusted_path(root, trusted_uids())
    if refused:
        return None, f"fetch cache refused: {refused}; incorporated upstream unknown"
    return SourceCache(root, runner, schemes, credentials), None
