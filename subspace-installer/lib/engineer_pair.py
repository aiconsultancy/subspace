"""Offline pair preparation; no scheduler or live-install entry point."""

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

from engineer_checks import Check, CheckReceipt, read_checks, run_check
from engineer_model import ENGINEER_PATH, STATE, UPDATE_SCRATCH
from engineer_pair_stage import (APP, BOOTSTRAP, BUN_CACHE, BUN_INPUT, HELPER_LIB, HELPER_PROGRAM, PAIR_MARKER,
                                 PAYLOAD_MANIFEST, STARGATE_INPUT, STARGATE_MIRROR, STARGATE_TREE,
                                 SUBSPACE_MIRROR, SUBSPACE_TREE)
from engineer_systemd import command as systemd_command, run_transient
from fleet_validate import HTTPS_GIT_URL, linux_users
import stargate_source


# Reject live installation paths independently of the configured state device.
LIVE_ROOTS = (APP, Path("/opt/subspace"), Path("/etc"), Path("/run"), STATE)
LIB = Path(__file__).resolve().parent
SHA256 = re.compile(r"[0-9a-f]{64}")
DEFAULT_TESTS = (
    "policy", "agentsview", "headscale", "private_network", "sessions", "crew_mapping",
    "fleet_checkout", "setup", "memory", "medical", "web", "toolchains",
)
STAGING_TIMEOUT = 300
PLAN_TIMEOUT = 180
MAX_SCRATCH_BYTES = 8 * 1024**3
SCRATCH_FILESYSTEMS = frozenset({"tmpfs", "ext4", "xfs"})
MOUNT_ESCAPE = re.compile(r"\\(040|011|012|134)")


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


def _write_inputs(app, inputs, selection=None):
    config = inputs.config if selection is None else {
        **inputs.config, "stargate": {**inputs.config.get("stargate", {}), "repo": selection.repo, "ref": selection.ref}}
    directory = app / "inputs"
    directory.mkdir(mode=0o700)
    for name, value in (("fleet.json", config), ("secrets.json", inputs.fixture_secrets)):
        fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, allow_nan=False)


def _plan_etc(directory, config=None):
    """Resolve fixture requesters with unique synthetic UIDs and no sudo grants."""
    users = linux_users((config or {}).get("engineer", {}).get("requestUsers", []), "engineer.requestUsers")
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


def _phase(name, app, mounts, command, timeout, spawn, run, *, memory="2G") -> CheckReceipt:
    # Keep the supervisor identity so bubblewrap can access its private inputs.
    # Give each process tree explicit cgroup limits before it enters the namespace.
    properties = (f"User={os.geteuid()}", f"Group={os.getegid()}", f"MemoryMax={memory}", "PrivateNetwork=yes")
    # Discard validation diagnostics and transport logs: these can quote inputs.
    outcome = run_transient("subspace-engineer-pair", properties, _sandbox(app, mounts, command), timeout,
                            spawn=spawn, run=run)
    return CheckReceipt.of(name, outcome)


def effective_settings(mirror, commit, inputs, scratch_parent, *, state_dir, spawn=subprocess.Popen, run=systemd_command):
    """Use the exact staged installer in the same offline namespace as the pair check, with fixture inputs only."""
    scratch, device = _bounded_scratch(scratch_parent, state_dir)
    if _scratch(mirror) != mirror or not stargate_source.COMMIT_SHA.fullmatch(commit):
        raise ValueError("Effective settings need a canonical mirror and exact commit")
    with TemporaryDirectory(prefix="engineer-effective-", dir=scratch) as directory:
        app = Path(directory)
        _require_scratch_device(app, device, os.stat)
        stage = _phase("effective-source", app, ((LIB, HELPER_LIB), (mirror, SUBSPACE_MIRROR)),
                       _isolated_helper("stage-subspace", commit), STAGING_TIMEOUT, spawn, run)
        if stage.exit_code != 0:
            return None
        _write_inputs(app, inputs)
        output = bytearray()

        def capture(chunk):
            output.extend(chunk[:max(0, 1024 * 1024 + 1 - len(output))])

        argv = ("/usr/bin/python3", "-B", APP / SUBSPACE_TREE / "subspace-installer/lib/runtime.py", "effective-config",
                "--config", APP / "inputs/fleet.json", "--secrets", APP / "inputs/secrets.json")
        properties = (f"User={os.geteuid()}", f"Group={os.getegid()}", "MemoryMax=2G", "PrivateNetwork=yes")
        try:
            result = run_transient("subspace-engineer-effective", properties, _sandbox(app, (), argv), PLAN_TIMEOUT,
                                   spawn=spawn, run=run, capture=capture)
            value = json.loads(output) if result.exit_code == 0 and len(output) <= 1024 * 1024 else None
        except ValueError:
            return None
        return value["settings"] if isinstance(value, dict) and isinstance(value.get("settings"), dict) else None


def projection_check(check, worktree, *, spawn=subprocess.Popen, run=systemd_command):
    """Run the disposable projection in a private namespace; no caller opts into network access."""
    return _phase(check.name, worktree, (), check.run, check.timeout_seconds, spawn, run, memory=f"{check.memory_mib}M")


def _isolated_helper(function, *args):
    # Execute only a fixed helper from our own code, never a repository-provided wrapper.
    return ("/usr/bin/python3", "-I", "-B", HELPER_PROGRAM, function, *args)


def _plan_command():
    return ("/usr/bin/python3", "-B", BOOTSTRAP / "subspace-installer/lib/runtime.py", "plan",
            "--no-systemd", "--stage", APP / "plan", "--stargate-checkout", STARGATE_INPUT,
            "--bootstrap-preview", BOOTSTRAP, "--payload-manifest", APP / PAYLOAD_MANIFEST,
            APP / "inputs/fleet.json", APP / "inputs/secrets.json", "false")


def _scratch(path):
    resolved = path.resolve(strict=True)
    if (resolved == Path("/") or any(resolved.is_relative_to(root) for root in LIVE_ROOTS)
            and not resolved.is_relative_to(UPDATE_SCRATCH)):
        raise ValueError("Pair checks cannot use a live installer path.")
    return resolved


def _read_mountinfo():
    return Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape")


def _mount_filesystem(path, device, contents):
    """Find the deepest mount containing path and match its device to stat."""
    deepest, filesystems = -1, set()
    for line in contents.splitlines():
        mount, separator, after = line.partition(" - ")
        fields, filesystem = mount.split(), after.split()
        if not separator or len(fields) < 6 or not filesystem:
            raise ValueError("Invalid scratch mount information.")
        target = Path(MOUNT_ESCAPE.sub(lambda match: chr(int(match[1], 8)), fields[4]))
        if not target.is_absolute():
            raise ValueError("Invalid scratch mount path.")
        if not path.is_relative_to(target):
            continue
        depth = len(target.parts)
        if depth > deepest:
            deepest, filesystems = depth, set()
        if depth == deepest and fields[2] == f"{os.major(device)}:{os.minor(device)}":
            filesystems.add(filesystem[0])
    return next(iter(filesystems)) if len(filesystems) == 1 else None


def _bounded_scratch(path, state_dir, *, read_mountinfo=_read_mountinfo, stat=os.stat, statvfs=os.statvfs):
    """Require a small separate filesystem, not merely available space or a different path."""
    path = _scratch(path)
    if not path.is_dir():
        raise ValueError("Engineer pair scratch must be a directory on a dedicated filesystem.")
    try:
        device = stat(path).st_dev
        shared = {stat("/").st_dev, stat(state_dir).st_dev}
        filesystem = statvfs(path)
        fstype = _mount_filesystem(path, device, read_mountinfo())
    except OSError:
        raise ValueError("Cannot verify the Engineer pair scratch filesystem limit.") from None
    if device in shared or not 0 < filesystem.f_blocks * filesystem.f_frsize <= MAX_SCRATCH_BYTES:
        raise ValueError(f"Engineer pair scratch must be on a dedicated filesystem of at most "
                         f"{MAX_SCRATCH_BYTES // 1024**3} GiB, separate from / and the Engineer state filesystem.")
    # Distinct device numbers do not isolate space on pooled filesystems such as Btrfs.
    if fstype not in SCRATCH_FILESYSTEMS:
        raise ValueError("Engineer pair scratch must use a verified tmpfs, ext4 or xfs mount.")
    return path, device


def _require_scratch_device(path, device, stat):
    if stat(path).st_dev != device:
        raise ValueError("Engineer pair scratch moved off its verified filesystem.")


def _named(prefix, checks):
    return tuple((f"{prefix}:{check.name}", check) for check in checks)


def _run_group(checks, source, scratch_parent, device, stat, check_workspace, check_runner):
    # A disposable projection is provisioned by the trusted caller for
    # DynamicUser access; it never includes APP, its inputs, or Git credentials.
    if not checks:
        return
    with TemporaryDirectory(prefix="engineer-pair-checks-", dir=scratch_parent) as projection:
        scope = Path(projection)
        _require_scratch_device(scope, device, stat)
        with check_workspace(source, scope) as worktree:
            worktree = _scratch(worktree)
            if worktree == scope or not worktree.is_relative_to(scope):
                raise ValueError("The check projection must be separate from APP, inside its own scratch directory.")
            _require_scratch_device(worktree, device, stat)
            for name, check in checks:
                if check.network:
                    yield CheckReceipt.not_run(name, "Network access is not available during the offline pair test.")
                    continue
                result = check_runner(check, worktree)
                yield replace(result, name=name)


def run_pair(sources: PairSources, inputs: PlanInputs, scratch_parent: Path, *, state_dir: Path, check_workspace,
             spawn=subprocess.Popen, check_runner=run_check, run=systemd_command,
             read_mountinfo=_read_mountinfo, stat=os.stat, statvfs=os.statvfs) -> list[CheckReceipt]:
    """Prepare two exact commits, run the dry plan, and collect ordered check receipts.

    check_workspace is a trusted context manager factory for credential-free
    projections of staged source trees into a separate supplied scratch
    directory. It provisions DynamicUser access; the projection must remain
    inside the verified scratch filesystem.
    The supervisor supplies the configured Engineer state_dir and keeps a
    small, dedicated filesystem mounted for scratch_parent. The phase units'
    tmpfs and cgroup limits do not bound disk writes to the source, dependency
    or plan directories.
    """
    selected = sources.stargate
    if (not stargate_source.COMMIT_SHA.fullmatch(sources.subspace) or not stargate_source.COMMIT_SHA.fullmatch(selected.ref)
            or not HTTPS_GIT_URL.fullmatch(selected.repo)
            or selected.release and not stargate_source.RELEASE.fullmatch(selected.release)):
        raise ValueError("Pair checks need exact commit pins and a resolved Stargate release.")
    scratch_parent, device = _bounded_scratch(scratch_parent, state_dir, read_mountinfo=read_mountinfo,
                                             stat=stat, statvfs=statvfs)
    for path in (sources.subspace_mirror, sources.stargate_mirror, sources.bun, sources.bun_cache):
        if _scratch(path) != path:
            raise ValueError("Pair inputs must be canonical, staged paths outside the live installation.")
    if not SHA256.fullmatch(sources.bun_digest):
        raise ValueError("Pair checks need the verified Bun binary digest.")
    stargate_source.verify_bun(sources.bun, sources.bun_digest)
    with TemporaryDirectory(prefix="engineer-pair-", dir=scratch_parent) as scratch:
        root = Path(scratch)
        _require_scratch_device(root, device, stat)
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
        _write_inputs(plan_app, inputs, selected)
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
                                   subspace, scratch_parent, device, stat,
                                   check_workspace, check_runner))
        if deps.exit_code == 0:
            receipts.extend(_run_group(_named("stargate", gateway), stargate, scratch_parent, device, stat,
                                       check_workspace, check_runner))
        return receipts
