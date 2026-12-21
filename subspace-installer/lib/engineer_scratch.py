"""Bounded offline source and check workspaces for the Engineer supervisor."""

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, replace
import os
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory

from engineer_checks import Check, CheckReceipt
from engineer_model import APP, ENGINEER_PATH, STATE


LIVE_ROOTS = (APP, Path("/opt/subspace"), Path("/etc"), Path("/run"), STATE)
MAX_SCRATCH_BYTES = 8 * 1024**3
MOUNT_ESCAPE = re.compile(rb"\\([0-7]{3})")
INSTALLER_TESTS = (
    "policy", "agentsview", "headscale", "private_network", "sessions", "crew_mapping",
    "fleet_checkout", "setup", "memory", "medical", "web", "toolchains",
)


def offline_path(path):
    """Resolve a workspace or input and refuse known live paths."""
    resolved = path.resolve(strict=True)
    if resolved == Path("/") or any(resolved.is_relative_to(root) for root in LIVE_ROOTS):
        raise ValueError("An offline workspace cannot use a live installer path.")
    return resolved


def _read_mountinfo():
    return Path("/proc/self/mountinfo").read_bytes()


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


@dataclass(frozen=True)
class Mount:
    device: str
    filesystem: str
    target: Path


def _unescape(field):
    return os.fsdecode(MOUNT_ESCAPE.sub(lambda match: bytes([int(match[1], 8)]), field))


def _mount(contents, mount_id):
    """Find the opened directory's mount; split on the kernel's ASCII delimiters."""
    found = None
    for record in contents.split(b"\n"):
        if not record:
            continue
        fields = record.split(b" ")
        try:
            separator = fields.index(b"-", 6)
            identity, device, target, filesystem = int(fields[0]), fields[2], fields[4], fields[separator + 1]
        except (ValueError, IndexError):
            raise ValueError("The scratch mount information is malformed.") from None
        if identity == mount_id:
            if found is not None:
                raise ValueError("The scratch mount ID appears more than once.")
            found = Mount(device.decode("ascii"), _unescape(filesystem), Path(_unescape(target)))
    if found is None:
        raise ValueError("The scratch directory's mount is not in the mount information.")
    return found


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
    """Verify a tmpfs of at most MAX_SCRATCH_BYTES, separate from / and state_dir."""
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


def run_check_group(checks, source, scratch, check_workspace, check_runner):
    """Run offline checks in a disposable, credential-free DynamicUser projection."""
    if not checks:
        return
    with scratch.tempdir("engineer-checks-") as scope:
        with check_workspace(source, scope) as worktree:
            worktree = offline_path(worktree)
            if worktree == scope or not worktree.is_relative_to(scope):
                raise ValueError("The check projection must be separate, inside its own scratch directory.")
            scratch.require(worktree)
            for name, check in checks:
                if check.network:
                    yield CheckReceipt.not_run(name, "Network access is not available during offline checks.")
                else:
                    yield replace(check_runner(check, worktree), name=name)
