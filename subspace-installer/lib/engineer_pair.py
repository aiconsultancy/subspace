"""Offline pair preparation; no scheduler or live-install entry point."""

import ast
from dataclasses import dataclass, replace
from functools import partial
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
from typing import NamedTuple

from engineer_checks import CheckReceipt, read_checks, tool_binding
from engineer_model import ENGINEER_PATH
from engineer_pair_stage import (APP, BOOTSTRAP, BUN_CACHE, BUN_INPUT, HELPER_LIB, HELPER_PROGRAM, PAIR_MARKER,
                                 PAYLOAD_MANIFEST, STARGATE_INPUT, STARGATE_MIRROR, STARGATE_TREE,
                                 SUBSPACE_MIRROR, SUBSPACE_TREE)
from engineer_scratch import Probe, bounded_scratch, installer_checks, named_checks, offline_path, run_check_group
from engineer_systemd import AppArmorProfile, command as systemd_command, pair_lifetime, run_transient
from engineer_update_policy import InputPath, input_paths_from
from fleet_sections import stargate_repo
from fleet_validate import HTTPS_GIT_URL, linux_users
from engineer_paths import UnsafePath, open_existing
import stargate_source


LIB = Path(__file__).resolve().parent
SHA256 = re.compile(r"[0-9a-f]{64}")
PAIR_PROFILE = Path("/etc/apparmor.d") / AppArmorProfile.PAIR.value
STAGING_TIMEOUT = 300
PLAN_TIMEOUT = 180
EFFECTIVE_SETTINGS_BYTES = 128 * 1024
RUNTIME_BYTES = 4 * 1024 * 1024  # the staged runtime.py, read only to see what it accepts (interface)
RUNTIME = "subspace-installer/lib/runtime.py"
INSTALLED = "effective-config --installed"
OFFLINE = "plan --offline"
PLAN_INSTALLED = "plan --installed"
FIXTURE_HOST = "plan --fixture-host"
PLAN_NOT_OFFLINE = ("The pinned installer predates plan --offline: its plan ran without the network, and fails here "
                    "wherever it needs it, such as to check a public repository.")
PLAN_NOT_UPGRADE = ("The pinned installer cannot plan the upgrade from the installed fleet (it predates plan "
                    "--installed), as the comparison of the two revisions did.")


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
    # The installed fleet.json an upgrade starts from, credential-free like config, or None for a fresh install.
    installed: dict | None = None


class Effective(NamedTuple):
    """An evaluated runtime's effective-config report: its settings; where it reads the settings it reports somewhere
    else ({root: InputPath}, {} from a runtime that does not say); and whether it was evaluated as the upgrade from
    an installed fleet (--installed), or as a fresh install."""
    settings: dict
    input_paths: dict[str, InputPath]
    upgrade: bool

    @classmethod
    def from_report(cls, report, upgrade):
        """The Effective of an effective-config report, or None for any other shape."""
        if not isinstance(report, dict) or not isinstance(report.get("settings"), dict):
            return None
        try:
            return cls(report["settings"], input_paths_from(report.get("inputPaths", {})), upgrade)
        except ValueError:
            return None


def pair_inputs(inputs, selection):
    # Match the installer's spelling in both effective reports and the staged checkout. Offline fixtures
    # can use local mirrors for effective-config, but run_pair still requires an HTTPS pin.
    repo = selection.repo
    if repo[:8].lower() == "https://":
        repo = stargate_repo(repo, "Stargate source")
    gateway = {**inputs.config.get("stargate", {}), "repo": repo, "ref": selection.ref}
    # This projection may be read by a pre-tracking installer, which accepts only repo, ref and api.
    gateway.pop("resolvedRef", None)
    return replace(inputs, config={**inputs.config, "stargate": gateway})


def _write_inputs(app, inputs):
    directory = app / "inputs"
    directory.mkdir(mode=0o700)
    files = (("fleet.json", inputs.config), ("secrets.json", inputs.fixture_secrets),
             ("installed.json", inputs.installed))
    for name, value in ((name, value) for name, value in files if value is not None):
        fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, allow_nan=False)


def _synthetic_etc(directory, users):
    """Resolve only root and the named synthetic accounts."""
    accounts = sorted(set(users) - {"root"})
    if len(accounts) > 1024:
        raise ValueError("Too many synthetic fleet accounts")
    directory.mkdir(mode=0o755)
    ids = list(enumerate(accounts, 40000))
    (directory / "passwd").write_text("root:x:0:0:root:/root:/bin/sh\n" + "".join(
        f"{user}:x:{uid}:{uid}:Fixture account:/nonexistent:/usr/sbin/nologin\n" for uid, user in ids))
    (directory / "group").write_text("root:x:0:\n" + "".join(f"{user}:x:{uid}:\n" for uid, user in ids))
    (directory / "nsswitch.conf").write_text("passwd: files\ngroup: files\nhosts: files\n")


def _no_sudo_grants(directory):
    (directory / "sudoers.d").mkdir(mode=0o755)
    (directory / "sudoers").write_text("# Synthetic policy; no grants.\n@includedir /etc/sudoers.d\n")
    (directory / "sudoers").chmod(0o440)


def _installer_tools(directory, usr=Path("/usr")):
    """Supply the settings for localhost, awk and ephemeral test certificates without exposing host /etc."""
    (directory / "os-release").symlink_to("/usr/lib/os-release")
    (directory / "hosts").write_text("127.0.0.1 localhost\n")
    (directory / "ssl/certs").mkdir(parents=True)
    (directory / "ssl/openssl.cnf").write_text("[req]\ndistinguished_name = dn\n[dn]\n")
    roots = usr / "share/ca-certificates/mozilla"
    with (directory / "ssl/certs/ca-certificates.crt").open("xb") as bundle:
        for cert in sorted(roots.glob("*.crt")):
            if cert.is_file() and not cert.is_symlink():
                with cert.open("rb") as source:
                    shutil.copyfileobj(source, bundle)
                    bundle.write(b"\n")
        if not bundle.tell():
            raise ValueError("Installer checks require the distribution ca-certificates package")
    awk = (usr / "bin/awk").resolve(strict=True)
    if awk.parent != (usr / "bin").resolve() or not awk.is_file() or not os.access(awk, os.X_OK):
        raise ValueError("Installer checks need awk under /usr/bin")
    (directory / "alternatives").mkdir()
    (directory / "alternatives/awk").symlink_to(awk)


def interface(tree):
    """What the staged runtime in tree declares the Engineer may pass it (runtime.ENGINEER_INTERFACE: a tuple of
    strings such as INSTALLED and OFFLINE), so a pinned installer from before an option is still run as it can be,
    never with one it would refuse. Parsed, never run, from the file the sandbox runs: no link on its path is
    followed. As Python reads it, the last assignment, annotated or not, is the one. A runtime that declares
    nothing else, or cannot be read, takes nothing more."""
    try:
        found = open_existing(tree, RUNTIME, os.O_RDONLY)
        if not isinstance(found, int):
            return frozenset()
        with os.fdopen(found, "rb") as stream:
            source = stream.read(RUNTIME_BYTES + 1)
        if len(source) > RUNTIME_BYTES:
            return frozenset()
        declared = ()
        for node in ast.parse(source).body:
            target, value = ((node.targets[0], node.value) if isinstance(node, ast.Assign) and len(node.targets) == 1
                             else (node.target, node.value) if isinstance(node, ast.AnnAssign) else (None, None))
            if isinstance(target, ast.Name) and target.id == "ENGINEER_INTERFACE" and value is not None:
                declared = ast.literal_eval(value)
    except (OSError, UnsafePath, ValueError, TypeError, SyntaxError, RecursionError):
        return frozenset()
    if isinstance(declared, tuple) and all(isinstance(entry, str) for entry in declared):
        return frozenset(declared)
    return frozenset()


def upgrade_mode(installed, declared):
    """Whether a runtime that declares declared (interface) is evaluated as the upgrade from installed, the installed
    fleet.json (None for a fresh install): only when there is one and it takes it."""
    return installed is not None and INSTALLED in declared


def _sandbox(app, mounts, command, *, search_path=ENGINEER_PATH):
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
            "--setenv", "PATH", search_path, "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8",
            "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null",
            "--setenv", "GIT_TERMINAL_PROMPT", "0", "--setenv", "GIT_ALLOW_PROTOCOL", "file"]
    for path in ("bin", "sbin", "lib", "lib64"):
        # Supported installer distributions are usr-merged; lib64 is absent on some architectures.
        if (Path("/usr") / path).is_dir():
            argv.extend(("--symlink", f"usr/{path}", f"/{path}"))
    for path, target in mounts:
        argv.extend(("--ro-bind", str(path), str(target)))
    return (*argv, "--remount-ro", "/dev", "--remount-ro", "/", "--", *map(str, command))


def _phase(name, app, mounts, command, timeout, spawn, run, *, capture=None, memory="2G",
           search_path=ENGINEER_PATH) -> CheckReceipt:
    # Keep the supervisor identity so bubblewrap can access its private inputs.
    # Give each process tree explicit cgroup limits before it enters the namespace.
    properties = (f"User={os.geteuid()}", f"Group={os.getegid()}", f"MemoryMax={memory}", "PrivateNetwork=yes",
                  *pair_lifetime(app))
    # Opt in only on hosts provisioned for restricted user namespaces. Do not retry unprofiled.
    profile = AppArmorProfile.PAIR if PAIR_PROFILE.is_file() else None
    # Discard validation diagnostics and transport logs: these can quote inputs.
    outcome = run_transient("subspace-engineer-pair", properties, _sandbox(app, mounts, command, search_path=search_path),
                            timeout, spawn=spawn, run=run, capture=capture, profile=profile)
    return CheckReceipt.of(name, outcome)


def _isolated_helper(function, *args):
    # Execute only a fixed helper from our own code, never a repository-provided wrapper.
    return ("/usr/bin/python3", "-I", "-B", HELPER_PROGRAM, function, *args)


def effective_settings(mirror, commit, inputs, scratch, *, spawn=subprocess.Popen, run=systemd_command):
    """Evaluate one pinned runtime on fixture inputs, with the pair runner's offline isolation: its Effective report,
    or None. An upgrade's inputs.installed reaches the runtime as --installed when that runtime declares it
    (interface); Effective.upgrade says whether it did, so a comparison can evaluate every revision one way."""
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

        upgrade = upgrade_mode(inputs.installed, interface(app / SUBSPACE_TREE))
        installed = ("--installed", APP / "inputs/installed.json") if upgrade else ()
        argv = ("/usr/bin/python3", "-B", APP / SUBSPACE_TREE / "subspace-installer/lib/runtime.py", "effective-config",
                "--config", APP / "inputs/fleet.json", "--secrets", APP / "inputs/secrets.json", *installed)
        receipt = _phase("effective-config", app, (), argv, PLAN_TIMEOUT, spawn, run, capture=capture)
        if receipt.exit_code != 0 or len(output) > EFFECTIVE_SETTINGS_BYTES:
            return None
        try:
            report = json.loads(output)
        except ValueError:
            return None
        return Effective.from_report(report, upgrade)


def projection_check(check, worktree, *, tools=None, etc=None, spawn=subprocess.Popen, run=systemd_command):
    """Run a pair check in the projection worktree, in the pair's sandbox. With tools, a directory of verified
    programs, the check finds them first on its PATH, bound read-only at engineer_checks.TOOLS. Only built-in
    installer checks get a synthetic etc directory."""
    bind, search_path = tool_binding(tools)
    mounts = () if bind is None else (bind,)
    if etc is not None:
        mounts = (*mounts, (etc, "/etc"))
    return _phase(check.name, worktree, mounts, check.run, check.timeout_seconds, spawn, run,
                  memory=f"{check.memory_mib}M", search_path=search_path)


def _plan_command(offline=True, installed=False, fixture_host=False):
    """The staged installer's dry plan. offline, when that installer declares it (interface), makes it leave what
    needs the network to the real run; an older one is run without it, still with no network. installed: the plan
    is the upgrade from the synthetic installed fleet.json (inputs/installed.json)."""
    return ("/usr/bin/python3", "-B", BOOTSTRAP / "subspace-installer/lib/runtime.py", "plan",
            "--no-systemd", *(("--offline",) if offline else ()),
            *(("--fixture-host",) if fixture_host else ()),
            *(("--installed", APP / "inputs/installed.json") if installed else ()), "--stage", APP / "plan",
            "--stargate-checkout", STARGATE_INPUT,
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


def _manifest_checks(prefix, tree):
    """(named checks, receipts) for a tree's manifest: a refused manifest is one receipt, and the other phases go on."""
    try:
        return named_checks(prefix, read_checks(tree)), []
    except ValueError as error:
        return (), [CheckReceipt.not_run(f"{prefix}:manifest", str(error))]


def _verified_bun(sources, tools):
    """The verified Bun, copied into the pair's private scratch and verified there: every later use runs this copy,
    never the caller's path again."""
    tools.mkdir(mode=0o755)
    bun = tools / "bun"
    # Never through a link: the source is opened without following one, as a regular file only, and the copy is
    # made new, its mode set on the open file, so nothing outside the scratch can be changed on the way.
    source = os.open(sources.bun, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with open(source, "rb") as reading:
        if not stat.S_ISREG(os.fstat(reading.fileno()).st_mode):
            raise ValueError("The staged Bun is not a regular file.")
        target = os.open(bun, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with open(target, "wb") as writing:
            shutil.copyfileobj(reading, writing)
            os.fchmod(writing.fileno(), 0o755)
    stargate_source.verify_bun(bun, sources.bun_digest)
    return bun


def run_pair(sources: PairSources, inputs: PlanInputs, scratch_parent: Path, *, state_dir: Path, check_workspace,
             spawn=subprocess.Popen, check_runner=None, run=systemd_command, probe: Probe = Probe()) -> list[CheckReceipt]:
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
    if check_runner is None:
        check_runner = partial(projection_check, spawn=spawn, run=run)
    selected = sources.stargate
    plan_inputs = pair_inputs(inputs, selected)
    repo = plan_inputs.config["stargate"]["repo"]
    if (not stargate_source.COMMIT_SHA.fullmatch(sources.subspace) or not stargate_source.COMMIT_SHA.fullmatch(selected.ref)
            or not HTTPS_GIT_URL.fullmatch(repo)
            or selected.release and not stargate_source.RELEASE.fullmatch(selected.release)):
        raise ValueError("Pair checks need exact commit pins and a resolved Stargate release.")
    scratch = bounded_scratch(scratch_parent, state_dir, probe)
    for path in (sources.subspace_mirror, sources.stargate_mirror, sources.bun, sources.bun_cache):
        if offline_path(path) != path:
            raise ValueError("Pair inputs must be canonical, staged paths outside the live installation.")
    if not SHA256.fullmatch(sources.bun_digest):
        raise ValueError("Pair checks need the verified Bun binary digest.")
    with scratch.tempdir("engineer-pair-") as root:
        tools = root / "tools"
        bun = _verified_bun(sources, tools)
        app = root / "sources"
        app.mkdir(mode=0o700)
        helper = (LIB, HELPER_LIB)
        stage_mounts = (helper, (sources.subspace_mirror, SUBSPACE_MIRROR), (sources.stargate_mirror, STARGATE_MIRROR))
        stage_command = _isolated_helper("stage-pins", sources.subspace, repo, selected.ref, selected.release)
        staged = _phase("stage-pins", app, stage_mounts, stage_command, STAGING_TIMEOUT, spawn, run)
        if staged.exit_code != 0:
            return [staged]
        subspace, stargate = app / SUBSPACE_TREE, app / STARGATE_TREE
        repository, repository_refused = _manifest_checks("repository", subspace)
        gateway, gateway_refused = _manifest_checks("stargate", stargate)
        plan_app = root / "plan-app"
        (plan_app / "plan").mkdir(mode=0o700, parents=True)
        _write_inputs(plan_app, plan_inputs)
        shutil.copyfile(app / PAYLOAD_MANIFEST, plan_app / PAYLOAD_MANIFEST)
        declared = interface(subspace)
        offline, upgrade = OFFLINE in declared, inputs.installed is not None
        fixture = offline and FIXTURE_HOST in declared
        accounts = root / "plan-etc"
        users = linux_users(inputs.config.get("engineer", {}).get("requestUsers", []), "engineer.requestUsers")
        operators = linux_users(inputs.config.get("operatorUsers", []), "operatorUsers") if fixture else []
        _synthetic_etc(accounts, users + operators)
        _no_sudo_grants(accounts)
        plan_mounts = ((subspace, BOOTSTRAP), (stargate, STARGATE_INPUT), (accounts, "/etc"))
        if upgrade and PLAN_INSTALLED not in declared:
            plan = CheckReceipt.not_run("installer-plan", PLAN_NOT_UPGRADE)
        else:
            command = _plan_command(offline, upgrade, fixture_host=fixture)
            plan = _phase("installer-plan", plan_app, plan_mounts, command, PLAN_TIMEOUT, spawn, run)
            if fixture and plan.outcome == "exited" and plan.exit_code == 0:
                plan = replace(plan, reason="Synthetic host. Verify files, listeners and credentials on the fleet VM.")
        if not offline and plan.outcome == "exited" and plan.exit_code != 0:
            # Never retried with network: the receipt says why a plan that needed it could not pass here.
            plan = replace(plan, reason=PLAN_NOT_OFFLINE)
        # The dry plan imports the clean staged checkout and therefore runs
        # before dependencies make it dirty. A failed plan does not hide test results.
        copy_writable_cache(sources.bun_cache, app / BUN_CACHE)
        deps = _phase("stargate-dependencies", app, (helper, (bun, BUN_INPUT)),
                      _isolated_helper("install-deps"), STAGING_TIMEOUT, spawn, run)
        receipts = [staged, plan, deps, *repository_refused]
        builtins = named_checks("installer", installer_checks())
        etc = root / "installer-etc"
        _synthetic_etc(etc, ())
        try:
            _installer_tools(etc)
        except (OSError, ValueError, RuntimeError):
            receipts.extend(CheckReceipt.not_run(name, "Check the distribution's awk and ca-certificates packages.")
                            for name, _ in builtins)
        else:
            receipts.extend(run_check_group(builtins, subspace, scratch, check_workspace, partial(check_runner, etc=etc)))
        receipts.extend(run_check_group(repository, subspace, scratch, check_workspace, check_runner))
        receipts.extend(gateway_refused)
        if deps.exit_code != 0:
            receipts.extend(CheckReceipt.not_run(name, "Stargate's dependencies did not install.")
                            for name, _ in gateway)
        else:
            # Stargate's checks find the verified Bun first on their PATH, read-only, outside the tree they check.
            receipts.extend(run_check_group(gateway, stargate, scratch, check_workspace,
                                            partial(check_runner, tools=tools)))
        return receipts
