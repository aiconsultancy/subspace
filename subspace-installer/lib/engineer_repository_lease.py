"""Repository-scoped Git leases and crash-safe write intent for the Engineer."""

from collections.abc import Callable
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import shutil
from tempfile import NamedTemporaryFile

from durable_file import sync_directory
from engineer_git import GroupUncertain, Result, Terminated, group_exists
from engineer_systemd import INVOCATION


class SourceError(RuntimeError):
    """Git source access failed or must wait."""


class FetchError(SourceError):
    """The selected source or its upstream history could not be verified."""


class StoreNeedsReconciliation(FetchError):
    """The store needs operator verification before it can be used again."""

    def __init__(self, dest, *details):
        self.destination = dest
        super().__init__(self.action(dest, *details))

    @staticmethod
    def action(dest):
        return (f"Reconcile {intent_path(dest)}: stop all Git writers, verify their exit, take the flock on "
                f"{dest}.lock, verify the repository, truncate that lock file without unlinking it, "
                "then remove the intent and retry. See the installer README.")


class RepositoryNeedsRepair(StoreNeedsReconciliation):
    @staticmethod
    def action(dest, reason):
        return (f"Reconcile {dest} without removing it: {reason}. Stop all Git writers, verify their exit, take the flock "
                f"on {dest}.lock, and verify and repair the repository before retrying. See the installer README.")


class RetryableStoreError(SourceError):
    """Git cannot proceed on this attempt but can be retried without operator intervention."""


class StoreBusy(RetryableStoreError):
    """A persistent Git store is locked or its previous Git group may still be alive."""


class DisposableStoreRetry(RetryableStoreError):
    def __init__(self, dest):
        self.destination = dest
        super().__init__(f"The temporary Git store {dest.name} is unavailable; retry with a fresh cache")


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


def scope_path(name):
    path = Path(name)
    if not path.is_absolute() or ".." in path.parts or not path.name.endswith(".service"):
        return None
    return CGROUP_ROOT / path.relative_to("/")


@dataclass(frozen=True)
class ServiceScope:
    name: str
    device: int
    inode: int
    root_device: int
    root_inode: int

    @classmethod
    def current(cls):
        name = next((line[3:] for line in Path("/proc/self/cgroup").read_text().splitlines() if line.startswith("0::")), "")
        if (member := scope_path(name)) is None:
            return None
        info, root = member.stat(), CGROUP_ROOT.stat()
        return cls(name, info.st_dev, info.st_ino, root.st_dev, root.st_ino)

    def stopped(self):
        """Prove emptiness of the exact non-delegated service scope, not a different cgroup view."""
        if (member := scope_path(self.name)) is None:
            return False
        root = CGROUP_ROOT.stat()
        if (root.st_dev, root.st_ino) != (self.root_device, self.root_inode):
            return False
        try:
            info = member.stat()
        except FileNotFoundError:
            return True  # A non-delegated service cgroup cannot be removed while it contains tasks.
        if info.st_dev != self.device:
            return False
        if info.st_ino != self.inode:
            return True
        return "populated 0" in (member / "cgroup.events").read_text().splitlines()


BOOT = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
PROOF = re.compile(r"pin-proof-[a-zA-Z0-9_]+")


@dataclass(frozen=True)
class Owner:
    boot: str
    invocation: str | None
    pid: int
    start: int
    scope: ServiceScope | None

    @classmethod
    def current(cls):
        invocation = os.environ.get("INVOCATION_ID", "")
        scope = None
        if INVOCATION.fullmatch(invocation):
            with suppress(OSError):
                scope = ServiceScope.current()
        pid = os.getpid()
        start = process_start(pid)
        if start is None:
            raise OSError("Could not establish the Git lease owner's start time")
        return cls(BOOT_ID.read_text().strip(), invocation or None, pid, start, scope)

    @classmethod
    def decode(cls, raw):
        fields = json.loads(raw)
        if fields["scope"] is not None:
            scope = fields["scope"]
            fields["scope"] = ServiceScope(*scope) if isinstance(scope, list) else ServiceScope(**scope)
        return cls(**fields)

    def abandoned(self):
        current_boot = BOOT_ID.read_text().strip()
        if (not BOOT.fullmatch(self.boot) or not BOOT.fullmatch(current_boot)
                or type(self.pid) is not int or self.pid < 1 or type(self.start) is not int or self.start < 1):
            raise ValueError("invalid intent owner")
        return self.boot != current_boot or (
            process_start(self.pid) != self.start and INVOCATION.fullmatch(self.invocation or "")
            and self.scope is not None and self.scope.stopped())


def reconcile_intent(dest, handle, refusal):
    path = intent_path(dest)
    if not os.path.lexists(path):
        return
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("invalid intent file")
            raw = os.read(fd, 2048)
        finally:
            os.close(fd)
        # The previous installer could die after creating an empty file, before reserving stamp space or running Git.
        abandoned = (not raw and not os.fstat(handle).st_size) or Owner.decode(raw).abandoned()
    except (OSError, ValueError, TypeError, KeyError, IndexError) as error:
        raise refusal() from error
    if not abandoned:
        raise refusal()
    disarm_intent(dest, handle)


def disarm_intent(dest, handle, *, stamped=False):
    if not stamped:
        os.ftruncate(handle, 0)  # Also removes reserved bytes or an incomplete stamp after a verified exit.
        os.fsync(handle)
    intent_path(dest).unlink()
    sync_directory(dest.parent)


@contextmanager
def writer_intent(dest, handle, owner, *, disposable=False):
    """Publish a complete owner record before reserving the stamp and allowing Git to start.

    Once a disposable store's stamp is durable, its typed retry or pending stop outlives a failed intent clean-up: the
    stamp alone keeps the store out of use, and a remaining intent is refused at admission as before.
    """
    path = intent_path(dest)
    linked = False
    try:
        with NamedTemporaryFile(dir=dest.parent, prefix=f".{dest.name}.intent-") as temporary:
            raw = json.dumps(asdict(owner)).encode("ascii")
            temporary.write(raw)
            temporary.flush()
            os.fsync(temporary.fileno())
            os.link(temporary.name, path)  # Under the flock, but still refuse replacement.
            linked = True
        # A visible record must survive power loss before any reserved lock bytes can survive it.
        sync_directory(dest.parent)
        os.posix_fallocate(handle, 0, STAMP_BYTES)
        os.fsync(handle)
    except BaseException:
        # No command started. Sync the empty lock before removing the complete owner record.
        if linked:
            disarm_intent(dest, handle)
        raise
    state = "armed"

    def stamp(pgid, proof):
        nonlocal state
        state = "incomplete"
        record_quarantine(dest, handle, pgid, proof)
        state = "stamped"

    try:
        yield stamp
    except BaseException as error:
        if state != "incomplete":
            try:
                disarm_intent(dest, handle, stamped=state == "stamped")
            except OSError as failure:
                if not (disposable and state == "stamped"):
                    raise
                error.add_note(f"Clearing the Git write intent after the durable stamp also failed: {failure}")
        raise
    else:
        if state != "incomplete":
            disarm_intent(dest, handle, stamped=state == "stamped")


def check_stop(signals, error=None, *, pending=None):
    pending = pending or getattr(error, "pending_signal", None) or (signals[0] if signals else None)
    if pending is not None:
        raise Terminated(128 + pending) from error


@dataclass
class RepositoryLease:
    """Commands associated with one repository's exact flock, including its explicitly assigned scratch proofs."""

    destination: Path
    handle: int
    runner: Callable[..., Result]
    signals: list[int]
    disposable: bool = field(default=False, kw_only=True)
    owner: Owner = field(default_factory=Owner.current)
    quarantined: bool = field(default=False, init=False)
    unrecorded: bool = field(default=False, init=False)
    closed: bool = field(default=False, init=False)

    def close(self):
        self.closed = True

    def refusal(self):
        return DisposableStoreRetry(self.destination) if self.disposable else StoreNeedsReconciliation(self.destination)

    def uncertain_exit(self, *, unstamped=False):
        if self.disposable:
            return DisposableStoreRetry(self.destination)
        return StoreBusy("A read-only Git group did not confirm exit" if unstamped else
                         "The Git store is quarantined: a Git group's exit is unknown")

    def admit(self, cache_root):
        reconcile_intent(self.destination, self.handle, self.refusal)
        self.check_quarantine(cache_root)

    def check_quarantine(self, cache_root):
        value = os.pread(self.handle, STAMP_BYTES, 0)
        if not value:
            return
        record = re.fullmatch(rb"([1-9][0-9]{0,9}) ((?:pin-proof-[a-zA-Z0-9_]+)?)\n", value)
        if not record or int(record[1]) >= 2**31 or group_exists(int(record[1])):
            raise self.uncertain_exit()
        if record[2]:
            with suppress(FileNotFoundError):
                shutil.rmtree(cache_root / record[2].decode("ascii"))
        os.ftruncate(self.handle, 0)

    def run(self, argv, *args, proof="", read_only=False, **kwargs):
        check_stop(self.signals)
        if self.closed:
            raise FetchError("The Git repository lease has already been released")
        if self.quarantined:
            raise self.refusal() if self.unrecorded else self.uncertain_exit()
        if proof and not PROOF.fullmatch(proof):
            raise ValueError("invalid pin-proof alias")
        kwargs["grouped"] = True
        if read_only:
            # The caller admits only exact repository-format probes, which cannot mutate refs or delegate work.
            try:
                result = self.runner(argv, *args, **kwargs)
            except GroupUncertain as error:
                check_stop(self.signals, error)
                raise self.uncertain_exit(unstamped=True) from error
        else:
            with writer_intent(self.destination, self.handle, self.owner, disposable=self.disposable) as stamp:
                check_stop(self.signals)
                try:
                    result = self.runner(argv, *args, **kwargs)
                except GroupUncertain as error:
                    self.quarantined = True
                    try:
                        stamp(error.pgid, proof)
                    except OSError as failure:
                        self.unrecorded = True
                        check_stop(self.signals, failure, pending=error.pending_signal)
                        raise self.refusal() from failure
                    check_stop(self.signals, error)
                    raise self.uncertain_exit() from error
        check_stop(self.signals)
        return result
