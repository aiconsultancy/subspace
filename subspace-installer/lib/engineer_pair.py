"""Offline pair preparation; no scheduler or live-install entry point."""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

from engineer_checks import Check, read_checks, run_check
from engineer_model import ENGINEER_PATH
from engineer_systemd import SYSTEMCTL, command as systemd_command
from fleet_validate import HTTPS_GIT_URL
import stargate_source


APP = Path("/opt/subspace-fleet")  # Inside the isolated root only.
BOOTSTRAP = Path("/opt/subspace/bootstrap")
LIVE_ROOTS = (APP, Path("/opt/subspace"), Path("/etc"), Path("/run"), Path("/var/lib/subspace-fleet"))
LIB = Path(__file__).resolve().parent
PIN = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
DEFAULT_TESTS = (
    "policy", "agentsview", "headscale", "private_network", "sessions", "crew_mapping",
    "fleet_checkout", "setup", "memory", "medical", "web", "toolchains",
)
STAGING_TIMEOUT = 300
PLAN_TIMEOUT = 180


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


def _write_inputs(app, inputs, selection):
    config = {**inputs.config, "stargate": {**inputs.config.get("stargate", {}), "repo": selection.repo,
                                            "ref": selection.ref}}
    directory = app / "inputs"
    directory.mkdir(mode=0o700)
    for name, value in (("fleet.json", config), ("secrets.json", inputs.fixture_secrets)):
        fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, allow_nan=False)


def _plan_etc(directory):
    """Resolve synthetic UID 0 and parse a sudo policy that grants nothing."""
    directory.mkdir(mode=0o755)
    (directory / "passwd").write_text("root:x:0:0:root:/root:/bin/sh\n")
    (directory / "group").write_text("root:x:0:\n")
    (directory / "nsswitch.conf").write_text("passwd: files\ngroup: files\n")
    (directory / "sudoers.d").mkdir(mode=0o755)
    (directory / "sudoers").write_text("# Synthetic policy; no grants.\n@includedir /etc/sudoers.d\n")
    (directory / "sudoers").chmod(0o440)


def _sandbox(*, app, command, bootstrap=None, mounts=(), helper=False):
    # No host /etc, /run, homes, sockets, or fleet state. A fresh namespace is
    # mandatory; absence of bubblewrap or user namespaces is not a fallback.
    argv = ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
            "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL",
            "--uid", "0", "--gid", "0", "--ro-bind", "/usr", "/usr",
            "--size", str(1 << 20), "--tmpfs", "/usr/local", "--remount-ro", "/usr/local",
            "--proc", "/proc", "--dev", "/dev",
            "--size", str(256 << 20), "--tmpfs", "/tmp", "--size", str(64 << 20), "--tmpfs", "/dev/shm",
            "--dir", "/etc", "--dir", "/run/engineer-pair", "--dir", "/var/lib/subspace-fleet",
            "--bind", str(app), str(APP), "--chdir", str(APP),
            "--setenv", "PATH", ENGINEER_PATH, "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8",
            "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null",
            "--setenv", "GIT_TERMINAL_PROMPT", "0", "--setenv", "GIT_ALLOW_PROTOCOL", "file"]
    for path in ("bin", "sbin", "lib", "lib64"):
        # Supported installer distributions are usr-merged; lib64 is absent on some architectures.
        if (Path("/usr") / path).is_dir():
            argv.extend(("--symlink", f"usr/{path}", f"/{path}"))
    if bootstrap is not None:
        argv.extend(("--ro-bind", str(bootstrap), str(BOOTSTRAP)))
    if helper:
        argv.extend(("--ro-bind", str(LIB), "/engineer-lib"))
    for path, target in mounts:
        argv.extend(("--ro-bind", str(path), target))
    return (*argv, "--remount-ro", "/dev", "--remount-ro", "/", "--", *map(str, command))


def _phase(name, argv, timeout, execute, run):
    start = time.monotonic()
    unit = f"subspace-engineer-pair-{uuid4().hex}.service"
    # Keep the supervisor identity so bubblewrap can access its private inputs.
    # Give each process tree explicit cgroup limits before it enters the namespace.
    properties = (f"User={os.geteuid()}", f"Group={os.getegid()}", "MemoryMax=2G", "MemorySwapMax=0",
                  "TasksMax=256", f"RuntimeMaxSec={timeout}s", "TimeoutStopSec=5s", "KillMode=control-group",
                  "NoNewPrivileges=yes", "PrivateNetwork=yes")
    launch = ("/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect", f"--unit={unit}",
              *(f"--property={prop}" for prop in properties), "--", *(arg.replace("$", "$$") for arg in argv))
    try:
        # Do not keep validation diagnostics or dependency transport logs; they
        # may quote supplied values or untrusted repository content.
        result = execute(launch, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, env={"PATH": ENGINEER_PATH}, timeout=timeout + 15, check=False)
        outcome, code = "exited", result.returncode
    except OSError:
        outcome, code = "launchFailed", None
    except subprocess.TimeoutExpired:
        outcome, code = "timedOut", None
        run(SYSTEMCTL, "stop", "--", unit, timeout=10)
    return {"name": name, "outcome": outcome, "exitCode": code, "durationSeconds": round(time.monotonic() - start, 3)}


def _isolated_helper(function, *args):
    # Execute only a fixed helper from our own code, never a repository-provided wrapper.
    return ("/usr/bin/python3", "-I", "-B", "/engineer-lib/engineer_pair_stage.py", function, *args)


def _plan_command():
    return ("/usr/bin/python3", "-B", BOOTSTRAP / "subspace-installer/lib/runtime.py", "plan",
            "--no-systemd", "--stage", APP / "plan", "--stargate-checkout", "/inputs/stargate",
            "--bootstrap-preview", BOOTSTRAP, "--payload-manifest", APP / "payload.sha256",
            APP / "inputs/fleet.json", APP / "inputs/secrets.json", "false")


def _prepare(app, sources, execute, run):
    selected = sources.stargate
    stage = _sandbox(app=app, helper=True,
                     mounts=((sources.subspace_mirror, "/inputs/subspace.git"),
                             (sources.stargate_mirror, "/inputs/stargate.git")),
                     command=_isolated_helper("stage-pins", sources.subspace, selected.repo,
                                              selected.ref, selected.release))
    return _phase("stage-pins", stage, STAGING_TIMEOUT, execute, run)


def _scratch(path):
    resolved = path.resolve(strict=True)
    if resolved == Path("/") or any(resolved.is_relative_to(root) for root in LIVE_ROOTS):
        raise ValueError("Pair checks cannot use a live installer path.")
    return resolved


def _named(prefix, checks):
    return tuple((f"{prefix}:{check.name}", check) for check in checks)


def _run_group(checks, source, scratch_parent, check_workspace, check_runner):
    # A disposable projection is provisioned by the trusted caller for
    # DynamicUser access; it never includes APP, its inputs, or Git credentials.
    if not checks:
        return
    with TemporaryDirectory(prefix="engineer-pair-checks-", dir=scratch_parent) as projection:
        scope = Path(projection)
        with check_workspace(source, scope) as worktree:
            worktree = _scratch(worktree)
            if worktree == scope or not worktree.is_relative_to(scope):
                raise ValueError("The check projection must be separate from APP, inside its own scratch directory.")
            for name, check in checks:
                if check.network:
                    yield {"name": name, "outcome": "notRun", "exitCode": None, "durationSeconds": 0,
                           "reason": "Network access is not available during the offline pair test."}
                    continue
                result = check_runner(check, worktree)
                yield {**result, "name": name}


def run_pair(sources: PairSources, inputs: PlanInputs, scratch_parent: Path, *, check_workspace,
             execute=subprocess.run, check_runner=run_check, run=systemd_command):
    """Prepare two exact commits, run the dry plan, and collect ordered check receipts.

    check_workspace is a trusted context manager factory for credential-free
    projections of staged source trees into a separate supplied scratch
    directory. It must provision DynamicUser access and put the projection on
    a dedicated size-limited filesystem or under a hard filesystem quota.
    The supervisor must also bound the entire scratch_parent for source,
    dependency and plan writes; the units' tmpfs and cgroup limits do not.
    """
    if (not PIN.fullmatch(sources.subspace) or not PIN.fullmatch(sources.stargate.ref)
            or not HTTPS_GIT_URL.fullmatch(sources.stargate.repo)
            or sources.stargate.release and not stargate_source.RELEASE.fullmatch(sources.stargate.release)):
        raise ValueError("Pair checks need exact commit pins and a resolved Stargate release.")
    scratch_parent = _scratch(scratch_parent)
    for path in (sources.subspace_mirror, sources.stargate_mirror, sources.bun, sources.bun_cache):
        if _scratch(path) != path:
            raise ValueError("Pair inputs must be canonical, staged paths outside the live installation.")
    if not SHA256.fullmatch(sources.bun_digest):
        raise ValueError("Pair checks need the verified Bun binary digest.")
    stargate_source.verify_bun(sources.bun, sources.bun_digest)
    with TemporaryDirectory(prefix="engineer-pair-", dir=scratch_parent) as scratch:
        root = Path(scratch)
        app = root / "sources"
        app.mkdir(mode=0o700)
        receipts = [_prepare(app, sources, execute, run)]
        if receipts[-1]["exitCode"] != 0:
            return receipts
        subspace, stargate = app / "subspace", app / "stargate"
        repository = read_checks(subspace)
        gateway = read_checks(stargate)
        plan_app = root / "plan-app"
        (plan_app / "plan").mkdir(mode=0o700, parents=True)
        _write_inputs(plan_app, inputs, sources.stargate)
        shutil.copyfile(app / "payload.sha256", plan_app / "payload.sha256")
        accounts = root / "plan-etc"
        _plan_etc(accounts)
        plan = _sandbox(app=plan_app, bootstrap=subspace, mounts=((stargate, "/inputs/stargate"), (accounts, "/etc")),
                        command=_plan_command())
        receipts.append(_phase("installer-plan", plan, PLAN_TIMEOUT, execute, run))
        # The dry plan imports the clean staged checkout and therefore runs
        # before dependencies make it dirty. A failed plan does not hide test results.
        shutil.copytree(sources.bun_cache, app / "bun-cache", symlinks=True)
        deps = _sandbox(app=app, helper=True, mounts=((sources.bun, "/inputs/bun"),),
                        command=_isolated_helper("install-deps"))
        receipts.append(_phase("stargate-dependencies", deps, STAGING_TIMEOUT, execute, run))
        defaults = default_checks(shellcheck=shutil.which("shellcheck", path=ENGINEER_PATH) is not None)
        receipts.extend(_run_group((*_named("installer", defaults), *_named("repository", repository)),
                                   subspace, scratch_parent,
                                   check_workspace, check_runner))
        if receipts[2]["exitCode"] == 0:
            receipts.extend(_run_group(_named("stargate", gateway), stargate, scratch_parent,
                                       check_workspace, check_runner))
        return receipts
