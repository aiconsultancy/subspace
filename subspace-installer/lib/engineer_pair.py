"""Offline pair preparation; no scheduler or live-install entry point."""

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess

from engineer_checks import CheckReceipt, read_checks, run_check
from engineer_model import ENGINEER_PATH
from engineer_pair_stage import (APP, BOOTSTRAP, BUN_CACHE, BUN_INPUT, HELPER_LIB, HELPER_PROGRAM, PAIR_MARKER,
                                 PAYLOAD_MANIFEST, STARGATE_INPUT, STARGATE_MIRROR, STARGATE_TREE,
                                 SUBSPACE_MIRROR, SUBSPACE_TREE)
from engineer_scratch import Probe, bounded_scratch, installer_checks, named_checks, offline_path, run_check_group
from engineer_systemd import command as systemd_command, pair_lifetime, run_transient
from fleet_validate import HTTPS_GIT_URL, linux_users
import stargate_source


LIB = Path(__file__).resolve().parent
SHA256 = re.compile(r"[0-9a-f]{64}")
STAGING_TIMEOUT = 300
PLAN_TIMEOUT = 180
EFFECTIVE_SETTINGS_BYTES = 128 * 1024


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


def copy_writable_cache(source, target):
    """The seed may be read-only; only private copies should receive dependency cache writes."""
    shutil.copytree(source, target, symlinks=True)
    for root, _, files in os.walk(target):
        Path(root).chmod(0o700)
        for name in files:
            path = Path(root) / name
            mode = path.lstat().st_mode
            if stat.S_ISREG(mode):
                path.chmod(0o600 | (mode & stat.S_IXUSR))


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
    supervisor's memory as well as each writer's. Use noswap or a no-swap
    supervisor memory cgroup.
    """
    selected = sources.stargate
    if (not stargate_source.COMMIT_SHA.fullmatch(sources.subspace) or not stargate_source.COMMIT_SHA.fullmatch(selected.ref)
            or not HTTPS_GIT_URL.fullmatch(selected.repo)
            or selected.release and not stargate_source.RELEASE.fullmatch(selected.release)):
        raise ValueError("Pair checks need exact commit pins and a resolved Stargate release.")
    scratch = bounded_scratch(scratch_parent, state_dir, probe)
    for path in (sources.subspace_mirror, sources.stargate_mirror, sources.bun, sources.bun_cache):
        if offline_path(path) != path:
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
        copy_writable_cache(sources.bun_cache, app / BUN_CACHE)
        deps = _phase("stargate-dependencies", app, (helper, (sources.bun, BUN_INPUT)),
                      _isolated_helper("install-deps"), STAGING_TIMEOUT, spawn, run)
        receipts = [staged, plan, deps]
        checks = (*named_checks("installer", installer_checks()), *named_checks("repository", repository))
        receipts.extend(run_check_group(checks, subspace, scratch, check_workspace, check_runner))
        if deps.exit_code == 0:
            receipts.extend(run_check_group(named_checks("stargate", gateway), stargate, scratch, check_workspace,
                                            check_runner))
        return receipts
