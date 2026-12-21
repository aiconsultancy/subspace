"""Bounded offline source and check workspaces for the Engineer supervisor."""

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, replace
from itertools import chain
import os
from pathlib import Path
import re
import shutil
import stat
from tempfile import TemporaryDirectory

from engineer_checks import Check, CheckReceipt
from engineer_model import (APP, ENGINEER_CHECK_GROUP, ENGINEER_PATH, PAIR_MEMORY_CEILING_MIB, STATE, UPDATE_SCRATCH,
                            check_group_id)


LIVE_ROOTS = (APP, Path("/opt/subspace"), Path("/etc"), Path("/run"), STATE)
SHARED_MOUNTS = frozenset(map(Path, ("/dev", "/dev/shm", "/run", "/tmp", "/var/tmp")))
MAX_SCRATCH_BYTES = PAIR_MEMORY_CEILING_MIB << 20
MAX_SCRATCH_INODES = PAIR_MEMORY_CEILING_MIB * 256
MOUNT_ESCAPE = re.compile(rb"\\([0-7]{3})")
INSTALLER_TESTS = (
    "policy", "agentsview", "headscale", "private_network", "sessions", "crew_mapping",
    "fleet_checkout", "setup", "memory", "medical", "web", "toolchains",
)


def offline_path(path):
    """Resolve a workspace or input and refuse known live paths."""
    resolved = path.resolve(strict=True)
    if resolved.is_relative_to(UPDATE_SCRATCH):
        return resolved  # bounded_scratch verifies the dedicated mount before any write.
    if resolved == Path("/") or any(resolved.is_relative_to(root) for root in LIVE_ROOTS):
        raise ValueError("An offline workspace cannot use a live installer path.")
    return resolved


def _read_mountinfo():
    return Path("/proc/self/mountinfo").read_bytes()


def _host_mountinfo():
    return Path("/proc/1/mountinfo").read_bytes()


def _swap_max():
    for line in Path("/proc/self/cgroup").read_text().splitlines():
        if line.startswith("0::"):
            path = Path(line[3:])
            if path.is_absolute() and ".." not in path.parts:
                return (Path("/sys/fs/cgroup") / path.relative_to("/") / "memory.swap.max").read_text().strip()
    raise OSError("The supervisor's memory cgroup is unavailable.")


def _mount_id(fd):
    for line in Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii").splitlines():
        name, _, value = line.partition(":")
        if name == "mnt_id":
            return int(value.strip())
    raise ValueError("The scratch directory's mount ID is unavailable.")


@dataclass(frozen=True)
class Probe:
    """Operating system reads used in verification; replaceable in tests."""

    mountinfo: Callable[[], bytes] = _read_mountinfo
    mount_id: Callable[[int], int] = _mount_id
    stat: Callable = os.stat
    statvfs: Callable = os.statvfs
    host_mountinfo: Callable[[], bytes] = _host_mountinfo
    swap_max: Callable[[], str] = _swap_max


@dataclass(frozen=True)
class Mount:
    device: str
    filesystem: str
    target: Path
    root: Path = Path("/")
    noswap: bool = False


def _unescape(field):
    return os.fsdecode(MOUNT_ESCAPE.sub(lambda match: bytes([int(match[1], 8)]), field))


def _mounts(contents):
    """Read mount rows using the kernel's ASCII delimiters."""
    for record in contents.split(b"\n"):
        if not record:
            continue
        fields = record.split(b" ")
        try:
            separator = fields.index(b"-", 6)
            identity, device, root, target = int(fields[0]), fields[2], fields[3], fields[4]
            filesystem, options = fields[separator + 1], fields[separator + 3]
        except (ValueError, IndexError):
            raise ValueError("The scratch mount information is malformed.") from None
        yield identity, Mount(device.decode("ascii"), _unescape(filesystem), Path(_unescape(target)),
                              Path(_unescape(root)), b"noswap" in options.split(b","))


def _mount(contents, mount_id):
    found = [mount for identity, mount in _mounts(contents) if identity == mount_id]
    if not found:
        raise ValueError("The scratch directory's mount is not in the mount information.")
    if len(found) != 1:
        raise ValueError("The scratch mount ID appears more than once.")
    return found[0]


@dataclass(frozen=True)
class Scratch:
    """A verified directory on a dedicated, size-capped tmpfs."""

    path: Path
    device: int
    stat: Callable

    def require(self, path):
        if self.stat(path).st_dev != self.device:
            raise ValueError("Engineer scratch moved off its verified filesystem.")

    @contextmanager
    def tempdir(self, prefix):
        self.require(self.path)
        with TemporaryDirectory(prefix=prefix, dir=self.path) as directory:
            path = Path(directory)
            self.require(path)
            yield path


def bounded_scratch(path, state_dir, probe=Probe()):
    """Verify a host-visible, non-swapping tmpfs, separate from / and state_dir."""
    path = offline_path(path)
    if not path.is_dir():
        raise ValueError("Engineer scratch must be a directory on a dedicated tmpfs.")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            mount = _mount(probe.mountinfo(), probe.mount_id(fd))
            device = probe.stat(fd).st_dev
            filesystem = probe.statvfs(fd)
        finally:
            os.close(fd)
        if probe.stat(path).st_dev != device:
            raise ValueError("The scratch device changed during validation.")
        shared = {probe.stat("/").st_dev, probe.stat(state_dir).st_dev}
    except OSError:
        raise ValueError("Cannot verify the Engineer scratch filesystem limit.") from None
    if mount.device != f"{os.major(device)}:{os.minor(device)}":
        raise ValueError("The scratch directory's mount record names another device.")
    # A disk filesystem could be a loop image stored on / even if its device and reported size differ.
    if mount.filesystem != "tmpfs":
        raise ValueError("Engineer scratch must be a size-capped tmpfs.")
    if device in shared or not 0 < filesystem.f_blocks * filesystem.f_frsize <= MAX_SCRATCH_BYTES:
        raise ValueError(f"Engineer scratch must be on a dedicated tmpfs of at most "
                         f"{MAX_SCRATCH_BYTES // 1024**3} GiB, separate from / and the Engineer state filesystem.")
    if path in SHARED_MOUNTS or mount.target != path or mount.root != Path("/"):
        raise ValueError("Engineer scratch must be a dedicated mount point, not a shared mount or subdirectory.")
    if not 0 < filesystem.f_files <= MAX_SCRATCH_INODES:
        raise ValueError("Engineer scratch must have a bounded inode quota.")
    try:
        host = [row for _, row in _mounts(probe.host_mountinfo()) if row.target == path]
    except OSError:
        raise ValueError("Cannot verify the Engineer scratch mount in the system manager's namespace.") from None
    # Mount IDs are local to the namespace. The manager must see the same whole filesystem at this path.
    if len(host) != 1 or (host[0].device, host[0].filesystem, host[0].root) != (mount.device, "tmpfs", Path("/")):
        raise ValueError("The system manager does not see the same dedicated scratch mount.")
    try:
        no_swap = (mount.noswap and host[0].noswap) or probe.swap_max() == "0"
    except OSError:
        no_swap = False
    if not no_swap:
        raise ValueError("Engineer scratch needs a noswap tmpfs or a supervisor cgroup with memory.swap.max=0.")
    return Scratch(path, device, probe.stat)


def named_checks(prefix, checks):
    return tuple((f"{prefix}:{check.name}", check) for check in checks)


def installer_checks():
    """The trusted built-in installer checks shared by pair and integration."""
    scripts = ("install.sh", "subspace-installer/install.sh")
    checks = [Check(f"bash-syntax-{i}", ("bash", "-n", script), 30) for i, script in enumerate(scripts, 1)]
    if shutil.which("shellcheck", path=ENGINEER_PATH) is not None:
        checks.append(Check("shellcheck", ("shellcheck", *scripts), 60))
    return (*checks, *(Check(name, ("python3", "-B", f"subspace-installer/tests/{name}_test.py"), 300)
                       for name in INSTALLER_TESTS))


def share_check_export(worktree, *, gid=None):
    """Share only a disposable export with the dedicated check group, without following symbolic links."""
    gid = check_group_id() if gid is None else gid
    if gid is None:
        raise ValueError(f"The Engineer check group {ENGINEER_CHECK_GROUP} is not installed.")
    for path in chain((worktree,), worktree.rglob("*")):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            continue
        if stat.S_ISDIR(info.st_mode):
            mode = 0o750
        elif stat.S_ISREG(info.st_mode):
            mode = 0o750 if info.st_mode & stat.S_IXUSR else 0o640
        else:
            raise ValueError("An Engineer check export may only contain files, directories and symbolic links")
        os.chown(path, -1, gid, follow_symlinks=False)
        os.chmod(path, mode, follow_symlinks=False)


def run_check_group(checks, source, scratch, check_workspace, check_runner, *, check_group=None):
    """Run offline checks in a disposable, credential-free DynamicUser projection."""
    if not checks:
        return
    with scratch.tempdir("engineer-checks-") as scope:
        with check_workspace(source, scope) as worktree:
            worktree = offline_path(worktree)
            if worktree == scope or not worktree.is_relative_to(scope):
                raise ValueError("The check projection must be separate, inside its own scratch directory.")
            scratch.require(worktree)
            if scope.is_relative_to(UPDATE_SCRATCH):
                share_check_export(worktree, gid=check_group)
            for name, check in checks:
                if check.network:
                    yield CheckReceipt.not_run(name, "Network access is not available during offline checks.")
                else:
                    yield replace(check_runner(check, worktree), name=name)
