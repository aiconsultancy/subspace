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

from engineer_checks import Check, read_checks, run_check
from engineer_model import ENGINEER_PATH
from fleet_validate import HTTPS_GIT_URL
import stargate_source


APP = Path("/opt/subspace-fleet")  # Inside the isolated root only.
BOOTSTRAP = Path("/opt/subspace/bootstrap")
MIRRORS = Path("/inputs")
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


def _sandbox(*, app, command, bootstrap=None, mounts=(), helper=False):
    # No host /etc, /run, homes, sockets, or fleet state. A fresh namespace is
    # mandatory; absence of bubblewrap or user namespaces is not a fallback.
    argv = ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
            "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL",
            "--uid", "0", "--gid", "0", "--ro-bind", "/usr", "/usr", "--tmpfs", "/usr/local",
            "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--dir", "/etc", "--dir", "/run", "--dir", "/var/lib/subspace-fleet",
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
    return (*argv, "--", *map(str, command))


def _phase(name, argv, timeout, execute):
    start = time.monotonic()
    try:
        # Do not keep validation diagnostics or dependency transport logs; they
        # may quote supplied values or untrusted repository content.
        result = execute(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, env={"PATH": ENGINEER_PATH}, timeout=timeout, check=False)
        outcome, code = "exited", result.returncode
    except OSError:
        outcome, code = "launchFailed", None
    except subprocess.TimeoutExpired:
        outcome, code = "timedOut", None
    return {"name": name, "outcome": outcome, "exitCode": code, "durationSeconds": round(time.monotonic() - start, 3)}


def _isolated_helper(function, *args):
    # Execute only a fixed helper from our own code, never a repository-provided wrapper.
    return ("/usr/bin/python3", "-I", "-B", "-c", "import sys; sys.path.insert(0, '/engineer-lib'); "
            f"from engineer_pair_test import {function}; {function}(*sys.argv[1:])", *args)


def _stage_pins(subspace, repo, ref, release):
    """Runs inside the namespace with read-only local mirrors and no network."""
    from payload import manifest_text, read_payload
    from stargate_source import git, inspect_generation, require_git, stage_stargate

    source = APP / "subspace"
    source.mkdir(mode=0o700)
    git(source, "init", "--quiet")
    git(source, "fetch", "--quiet", "--no-tags", "--depth", "1", (MIRRORS / "subspace.git").as_uri(),
        subspace, timeout=120)
    if git(source, "rev-parse", "FETCH_HEAD^{commit}") != subspace:
        raise ValueError("Subspace mirror did not supply the exact commit.")
    git(source, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", subspace)
    require_git()
    stargate = stage_stargate(APP, stargate_source.StargateSelection(repo, ref, release),
                              APP / "stargate", "Supply a complete local mirror of the pinned Stargate source.",
                              mirror=MIRRORS / "stargate.git")
    inspect_generation(source)
    inspect_generation(stargate.path)
    (APP / "payload.sha256").write_text(manifest_text(read_payload(source / "subspace-installer", optional=True)))


def _install_dependencies():
    cache = APP / "bun-cache"
    checkout = APP / "stargate"
    lock = stargate_source.lockfile(checkout)
    digest = stargate_source.file_digest(lock)
    # Bun never gets lifecycle scripts, an inherited home, or a live cache; a
    # local cache miss fails offline rather than contacting the registry.
    stargate_source.install_dependencies(MIRRORS / "bun", checkout, cache)
    if stargate_source.lockfile(checkout) != lock or stargate_source.file_digest(lock) != digest:
        raise ValueError("The staged Stargate lockfile changed during dependency installation.")
    stargate_source.inspect_generation(checkout)


def _plan_command():
    return ("/usr/bin/python3", "-B", BOOTSTRAP / "subspace-installer/lib/runtime.py", "plan",
            "--no-systemd", "--stage", APP / "plan", "--stargate-checkout", "/inputs/stargate",
            "--bootstrap-preview", BOOTSTRAP, "--payload-manifest", APP / "payload.sha256",
            APP / "inputs/fleet.json", APP / "inputs/secrets.json", "false")


def _prepare(app, sources, execute):
    selected = sources.stargate
    stage = _sandbox(app=app, helper=True,
                     mounts=((sources.subspace_mirror, "/inputs/subspace.git"),
                             (sources.stargate_mirror, "/inputs/stargate.git")),
                     command=_isolated_helper("_stage_pins", sources.subspace, selected.repo,
                                              selected.ref, selected.release))
    return _phase("stage-pins", stage, STAGING_TIMEOUT, execute)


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
             execute=subprocess.run, check_runner=run_check):
    """Prepare two exact commits, run the dry plan, and collect ordered check receipts.

    check_workspace is a trusted context manager factory for credential-free
    projections of staged source trees into a separate supplied scratch
    directory. It must provision DynamicUser access and put the projection on
    a dedicated size-limited filesystem or under a hard filesystem quota.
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
        receipts = [_prepare(app, sources, execute)]
        if receipts[-1]["exitCode"] != 0:
            return receipts
        subspace, stargate = app / "subspace", app / "stargate"
        repository = read_checks(subspace)
        gateway = read_checks(stargate)
        plan_app = root / "plan-app"
        (plan_app / "plan").mkdir(mode=0o700, parents=True)
        _write_inputs(plan_app, inputs, sources.stargate)
        shutil.copyfile(app / "payload.sha256", plan_app / "payload.sha256")
        plan = _sandbox(app=plan_app, bootstrap=subspace, mounts=((stargate, "/inputs/stargate"),),
                        command=_plan_command())
        receipts.append(_phase("installer-plan", plan, PLAN_TIMEOUT, execute))
        # The dry plan imports the clean staged checkout and therefore runs
        # before dependencies make it dirty. A failed plan does not hide test results.
        shutil.copytree(sources.bun_cache, app / "bun-cache", symlinks=True)
        deps = _sandbox(app=app, helper=True, mounts=((sources.bun, "/inputs/bun"),),
                        command=_isolated_helper("_install_dependencies"))
        receipts.append(_phase("stargate-dependencies", deps, STAGING_TIMEOUT, execute))
        defaults = default_checks(shellcheck=shutil.which("shellcheck", path=ENGINEER_PATH) is not None)
        receipts.extend(_run_group((*_named("installer", defaults), *_named("repository", repository)),
                                   subspace, scratch_parent,
                                   check_workspace, check_runner))
        if receipts[2]["exitCode"] == 0:
            receipts.extend(_run_group(_named("stargate", gateway), stargate, scratch_parent,
                                       check_workspace, check_runner))
        return receipts
