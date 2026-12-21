"""Offline pair preparation; no scheduler or live-install entry point."""

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

from engineer_checks import Check, CheckReceipt, read_checks, run_check
from engineer_model import ENGINEER_PATH, PAIR_MEMORY_CEILING_MIB, STATE, UPDATE_SCRATCH
from engineer_pair_stage import (APP, BOOTSTRAP, BUN_CACHE, BUN_INPUT, HELPER_LIB, HELPER_PROGRAM, PAIR_MARKER,
                                 PAYLOAD_MANIFEST, STARGATE_INPUT, STARGATE_MIRROR, STARGATE_TREE,
                                 SUBSPACE_MIRROR, SUBSPACE_TREE)
from engineer_systemd import command as systemd_command, pair_lifetime, run_transient
from fleet_validate import HTTPS_GIT_URL, linux_users
import stargate_source


# Reject live installation paths independently of the configured state device.
LIVE_ROOTS = (APP, Path("/opt/subspace"), Path("/etc"), Path("/run"), STATE)
SCRATCH_ROOTS = (UPDATE_SCRATCH,)
LIB = Path(__file__).resolve().parent
SHA256 = re.compile(r"[0-9a-f]{64}")
DEFAULT_TESTS = (
    "policy", "agentsview", "headscale", "private_network", "sessions", "crew_mapping",
    "fleet_checkout", "setup", "memory", "medical", "web", "toolchains",
)
STAGING_TIMEOUT = 300
PLAN_TIMEOUT = 180
EFFECTIVE_SETTINGS_BYTES = 128 * 1024
MAX_SCRATCH_BYTES = PAIR_MEMORY_CEILING_MIB << 20
MAX_SCRATCH_INODES = PAIR_MEMORY_CEILING_MIB * 256
# A size-capped tmpfs only: it uses no disk blocks, and its pages are charged to the memory cgroup of the unit that
# writes them. A disk filesystem, even a small dedicated one, can be a loop image stored on / and pass every check.
SCRATCH_FILESYSTEM = "tmpfs"
MOUNT_ESCAPE = re.compile(rb"\\([0-7]{3})")


@dataclass(frozen=True)
class PairSources:
    subspace: str
    stargate: stargate_source.StargateSelection
    subspace_mirror: Path
    stargate_mirror: Path
    bun: Path
    bun_digest: str
    bun_cache: Path


@dataclass(frozen=True)
class PlanInputs:
    """Credential-free configuration and synthetic credentials for compatibility checks.

    Same shapes as the intended installation, but never its live secrets,
    key files, or secret cache. The caller owns that input transformation.
    """

    config: dict
    fixture_secrets: dict


def default_checks(*, shellcheck):
    scripts = ("install.sh", "subspace-installer/install.sh")
    checks = [Check(f"bash-syntax-{i}", ("bash", "-n", script), 30)
              for i, script in enumerate(scripts, 1)]
    if shellcheck:
        checks.append(Check("shellcheck", ("shellcheck", *scripts), 60))
    return (*checks, *(Check(name, ("python3", "-B", f"subspace-installer/tests/{name}_test.py"), 300)
                       for name in DEFAULT_TESTS))


def pair_inputs(inputs, selection):
    return replace(inputs, config={**inputs.config, "stargate": {**inputs.config.get("stargate", {}),
                                                                "repo": selection.repo, "ref": selection.ref}})


def _write_inputs(app, inputs):
    directory = app / "inputs"
    directory.mkdir(mode=0o700)
    for name, value in (("fleet.json", inputs.config), ("secrets.json", inputs.fixture_secrets)):
        fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, allow_nan=False)


def _plan_etc(directory, config):
    """Resolve fixture requesters with unique synthetic UIDs and no sudo grants."""
    users = linux_users(config.get("engineer", {}).get("requestUsers", []), "engineer.requestUsers")
    accounts = sorted(set(users) - {"root"})
    if len(accounts) > 1024:
        raise ValueError("Too many synthetic Engineer requester accounts")
    directory.mkdir(mode=0o755)
    ids = list(enumerate(accounts, 40000))
    (directory / "passwd").write_text("root:x:0:0:root:/root:/bin/sh\n" + "".join(
        f"{user}:x:{uid}:{uid}:Fixture requester:/nonexistent:/usr/sbin/nologin\n" for uid, user in ids))
    (directory / "group").write_text("root:x:0:\n" + "".join(f"{user}:x:{uid}:\n" for uid, user in ids))
    (directory / "nsswitch.conf").write_text("passwd: files\ngroup: files\n")
    (directory / "sudoers.d").mkdir(mode=0o755)
    (directory / "sudoers").write_text("# Synthetic policy; no grants.\n@includedir /etc/sudoers.d\n")
    (directory / "sudoers").chmod(0o440)


def _sandbox(app, mounts, command):
    # No host /etc, /run, homes, sockets, or fleet state. A fresh namespace is
    # mandatory; absence of bubblewrap or user namespaces is not a fallback.
    argv = ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
            "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL",
            "--uid", "0", "--gid", "0", "--ro-bind", "/usr", "/usr",
            "--size", str(1 << 20), "--tmpfs", "/usr/local", "--remount-ro", "/usr/local",
            "--proc", "/proc", "--dev", "/dev",
            "--size", str(256 << 20), "--tmpfs", "/tmp", "--size", str(64 << 20), "--tmpfs", "/dev/shm",
            "--dir", "/etc", "--dir", str(PAIR_MARKER), "--dir", "/var/lib/subspace-fleet",
            "--bind", str(app), str(APP), "--chdir", str(APP),
            "--setenv", "PATH", ENGINEER_PATH, "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8",
            "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null",
            "--setenv", "GIT_TERMINAL_PROMPT", "0", "--setenv", "GIT_ALLOW_PROTOCOL", "file"]
    for path in ("bin", "sbin", "lib", "lib64"):
        # Supported installer distributions are usr-merged; lib64 is absent on some architectures.
        if (Path("/usr") / path).is_dir():
            argv.extend(("--symlink", f"usr/{path}", f"/{path}"))
    for path, target in mounts:
        argv.extend(("--ro-bind", str(path), str(target)))
    return (*argv, "--remount-ro", "/dev", "--remount-ro", "/", "--", *map(str, command))


def _phase(name, app, mounts, command, timeout, spawn, run, *, capture=None, memory="2G") -> CheckReceipt:
    # Keep the supervisor identity so bubblewrap can access its private inputs.
    # Give each process tree explicit cgroup limits before it enters the namespace.
    properties = (f"User={os.geteuid()}", f"Group={os.getegid()}", f"MemoryMax={memory}", "PrivateNetwork=yes",
                  *pair_lifetime(app))
    # Discard validation diagnostics and transport logs: these can quote inputs.
    outcome = run_transient("subspace-engineer-pair", properties, _sandbox(app, mounts, command), timeout,
                            spawn=spawn, run=run, capture=capture)
    return CheckReceipt.of(name, outcome)


def _isolated_helper(function, *args):
    # Execute only a fixed helper from our own code, never a repository-provided wrapper.
    return ("/usr/bin/python3", "-I", "-B", HELPER_PROGRAM, function, *args)


def effective_settings(mirror, commit, inputs, scratch, *, spawn=subprocess.Popen, run=systemd_command):
    """Evaluate one pinned runtime on fixture inputs, with the pair runner's offline isolation."""
    if (mirror.resolve(strict=True) != mirror or not mirror.is_relative_to(scratch.path)
            or not stargate_source.COMMIT_SHA.fullmatch(commit)):
        raise ValueError("Effective settings need a canonical mirror and exact commit")
    scratch.require(mirror)
    with scratch.tempdir("engineer-effective-") as app:
        staged = _phase("effective-source", app, ((LIB, HELPER_LIB), (mirror, SUBSPACE_MIRROR)),
                        _isolated_helper("stage-subspace", commit), STAGING_TIMEOUT, spawn, run)
        if staged.exit_code != 0:
            return None
        _write_inputs(app, inputs)
        output = bytearray()

        def capture(chunk):
            output.extend(chunk[:max(0, EFFECTIVE_SETTINGS_BYTES + 1 - len(output))])

        argv = ("/usr/bin/python3", "-B", APP / SUBSPACE_TREE / "subspace-installer/lib/runtime.py", "effective-config",
                "--config", APP / "inputs/fleet.json", "--secrets", APP / "inputs/secrets.json")
        receipt = _phase("effective-config", app, (), argv, PLAN_TIMEOUT, spawn, run, capture=capture)
        if receipt.exit_code != 0 or len(output) > EFFECTIVE_SETTINGS_BYTES:
            return None
        try:
            report = json.loads(output)
        except ValueError:
            return None
        return report["settings"] if isinstance(report, dict) and isinstance(report.get("settings"), dict) else None


def projection_check(check, worktree, *, spawn=subprocess.Popen, run=systemd_command):
    return _phase(check.name, worktree, (), check.run, check.timeout_seconds, spawn, run, memory=f"{check.memory_mib}M")


def _plan_command():
    return ("/usr/bin/python3", "-B", BOOTSTRAP / "subspace-installer/lib/runtime.py", "plan",
            "--no-systemd", "--stage", APP / "plan", "--stargate-checkout", STARGATE_INPUT,
            "--bootstrap-preview", BOOTSTRAP, "--payload-manifest", APP / PAYLOAD_MANIFEST,
            APP / "inputs/fleet.json", APP / "inputs/secrets.json", "false")


def _scratch(path):
    resolved = path.resolve(strict=True)
    if resolved == Path("/"):
        raise ValueError("Pair checks cannot use a live installer path.")
    if any(resolved.is_relative_to(root) for root in SCRATCH_ROOTS):
        return resolved  # bounded_scratch still proves the mount and device before any write.
    if any(resolved.is_relative_to(root) for root in LIVE_ROOTS):
        raise ValueError("Pair checks cannot use a live installer path.")
    return resolved


def _read_mountinfo():
    return Path("/proc/self/mountinfo").read_bytes()


def _mount_id(fd):
    """The ID of the mount an open file is on, as /proc/self/fdinfo gives it."""
    for line in Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii").splitlines():
        name, _, value = line.partition(":")
        if name == "mnt_id":
            return int(value.strip())
    raise ValueError("The scratch directory's mount ID is unavailable.")


@dataclass(frozen=True)
class Probe:
    """The operating system reads the scratch checks make, each replaceable in tests."""
    mountinfo: Callable[[], bytes] = _read_mountinfo
    mount_id: Callable[[int], int] = _mount_id
    stat: Callable = os.stat
    statvfs: Callable = os.statvfs


@dataclass(frozen=True)
class Mount:
    device: str  # major:minor
    filesystem: str
    target: Path
    root: Path


def _unescape(field):
    return os.fsdecode(MOUNT_ESCAPE.sub(lambda match: bytes([int(match[1], 8)]), field))


def _mount(contents, mount_id):
    """The mountinfo record of mount_id: records are split on LF only and fields on ASCII spaces, as the kernel writes
    them, and octal escapes are decoded."""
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
            found = Mount(device.decode("ascii"), _unescape(filesystem), Path(_unescape(target)), Path(_unescape(fields[3])))
    if found is None:
        raise ValueError("The scratch directory's mount is not in the mount information.")
    return found


@dataclass(frozen=True)
class Scratch:
    """A verified scratch directory (bounded_scratch): path on a dedicated, size-capped tmpfs whose device is device.
    Every temporary directory is made in it with tempdir(), and require(path) refuses a path that has left that
    filesystem. stat is the probe's, so tests can replace it."""
    path: Path
    device: int
    stat: Callable

    def require(self, path):
        if self.stat(path).st_dev != self.device:
            raise ValueError("Engineer pair scratch moved off its verified filesystem.")

    @contextmanager
    def tempdir(self, prefix):
        with TemporaryDirectory(prefix=prefix, dir=self.path) as directory:
            path = Path(directory)
            self.require(path)
            yield path


def bounded_scratch(path, state_dir, probe=Probe()):
    """The Scratch at path: a directory outside the live installation on a tmpfs of at most MAX_SCRATCH_BYTES,
    separate from / and state_dir, its mount found by the opened directory's mnt_id. ValueError otherwise."""
    path = _scratch(path)
    if not path.is_dir():
        raise ValueError("Engineer pair scratch must be a directory on a dedicated tmpfs.")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            mount = _mount(probe.mountinfo(), probe.mount_id(fd))
            device = probe.stat(fd).st_dev
            filesystem = probe.statvfs(fd)
        finally:
            os.close(fd)
        if probe.stat(path).st_dev != device:
            raise ValueError("The pair scratch device changed during validation.")
        shared = {probe.stat("/").st_dev, probe.stat(state_dir).st_dev}
    except OSError:
        raise ValueError("Cannot verify the Engineer pair scratch filesystem limit.") from None
    if mount.device != f"{os.major(device)}:{os.minor(device)}":
        raise ValueError("The scratch directory's mount record names another device.")
    if mount.filesystem != SCRATCH_FILESYSTEM or mount.target != path or mount.root != Path("/"):
        raise ValueError("Engineer pair scratch must be a dedicated size-capped tmpfs mounted at the scratch root.")
    if device in shared or not 0 < filesystem.f_blocks * filesystem.f_frsize <= MAX_SCRATCH_BYTES:
        raise ValueError(f"Engineer pair scratch must be on a dedicated tmpfs of at most "
                         f"{MAX_SCRATCH_BYTES // 1024**3} GiB, separate from / and the Engineer state filesystem.")
    if not 0 < filesystem.f_files <= MAX_SCRATCH_INODES:
        raise ValueError("Engineer pair scratch must have a bounded inode quota.")
    return Scratch(path, device, probe.stat)


def _named(prefix, checks):
    return tuple((f"{prefix}:{check.name}", check) for check in checks)


def _run_group(checks, source, scratch, check_workspace, check_runner):
    # A disposable projection is provisioned by the trusted caller for
    # DynamicUser access; it never includes APP, its inputs, or Git credentials.
    if not checks:
        return
    with scratch.tempdir("engineer-pair-checks-") as scope:
        with check_workspace(source, scope) as worktree:
            worktree = _scratch(worktree)
            if worktree == scope or not worktree.is_relative_to(scope):
                raise ValueError("The check projection must be separate from APP, inside its own scratch directory.")
            scratch.require(worktree)
            for name, check in checks:
                if check.network:
                    yield CheckReceipt.not_run(name, "Network access is not available during the offline pair test.")
                    continue
                result = check_runner(check, worktree)
                yield replace(result, name=name)


def run_pair(sources: PairSources, inputs: PlanInputs, scratch_parent: Path, *, state_dir: Path, check_workspace,
             spawn=subprocess.Popen, check_runner=run_check, run=systemd_command,
             probe: Probe = Probe()) -> list[CheckReceipt]:
    """Prepare two exact commits, run the dry plan, and collect ordered check receipts.

    check_workspace is a trusted context manager factory for credential-free
    projections of staged source trees into a separate supplied scratch
    directory. It provisions DynamicUser access; the projection must remain
    inside the verified scratch filesystem.
    Supply a dedicated host tmpfs visible at scratch_parent to both the supervisor
    and the system manager's phase and check services. A supervisor-private mount
    cannot be used. Size it for available memory up to 8 GiB and bound the
    supervisor's memory as well as each writer's.
    """
    selected = sources.stargate
    if (not stargate_source.COMMIT_SHA.fullmatch(sources.subspace) or not stargate_source.COMMIT_SHA.fullmatch(selected.ref)
            or not HTTPS_GIT_URL.fullmatch(selected.repo)
            or selected.release and not stargate_source.RELEASE.fullmatch(selected.release)):
        raise ValueError("Pair checks need exact commit pins and a resolved Stargate release.")
    scratch = bounded_scratch(scratch_parent, state_dir, probe)
    for path in (sources.subspace_mirror, sources.stargate_mirror, sources.bun, sources.bun_cache):
        if _scratch(path) != path:
            raise ValueError("Pair inputs must be canonical, staged paths outside the live installation.")
    if not SHA256.fullmatch(sources.bun_digest):
        raise ValueError("Pair checks need the verified Bun binary digest.")
    stargate_source.verify_bun(sources.bun, sources.bun_digest)
    with scratch.tempdir("engineer-pair-") as root:
        app = root / "sources"
        app.mkdir(mode=0o700)
        helper = (LIB, HELPER_LIB)
        stage_mounts = (helper, (sources.subspace_mirror, SUBSPACE_MIRROR), (sources.stargate_mirror, STARGATE_MIRROR))
        stage_command = _isolated_helper("stage-pins", sources.subspace, selected.repo, selected.ref, selected.release)
        staged = _phase("stage-pins", app, stage_mounts, stage_command, STAGING_TIMEOUT, spawn, run)
        if staged.exit_code != 0:
            return [staged]
        subspace, stargate = app / SUBSPACE_TREE, app / STARGATE_TREE
        repository = read_checks(subspace)
        gateway = read_checks(stargate)
        plan_app = root / "plan-app"
        (plan_app / "plan").mkdir(mode=0o700, parents=True)
        _write_inputs(plan_app, pair_inputs(inputs, selected))
        shutil.copyfile(app / PAYLOAD_MANIFEST, plan_app / PAYLOAD_MANIFEST)
        accounts = root / "plan-etc"
        _plan_etc(accounts, inputs.config)
        plan_mounts = ((subspace, BOOTSTRAP), (stargate, STARGATE_INPUT), (accounts, "/etc"))
        plan = _phase("installer-plan", plan_app, plan_mounts, _plan_command(), PLAN_TIMEOUT, spawn, run)
        # The dry plan imports the clean staged checkout and therefore runs
        # before dependencies make it dirty. A failed plan does not hide test results.
        shutil.copytree(sources.bun_cache, app / BUN_CACHE, symlinks=True)
        deps = _phase("stargate-dependencies", app, (helper, (sources.bun, BUN_INPUT)),
                      _isolated_helper("install-deps"), STAGING_TIMEOUT, spawn, run)
        receipts = [staged, plan, deps]
        defaults = default_checks(shellcheck=shutil.which("shellcheck", path=ENGINEER_PATH) is not None)
        receipts.extend(_run_group((*_named("installer", defaults), *_named("repository", repository)),
                                   subspace, scratch, check_workspace, check_runner))
        if deps.exit_code == 0:
            receipts.extend(_run_group(_named("stargate", gateway), stargate, scratch, check_workspace,
                                       check_runner))
        return receipts
