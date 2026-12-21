"""runtime.py render --root DIR: render a fleet's generated files into DIR, never onto this host.

A preview of what an install of --config and --secrets with the --stargate checkout would write, rendered in install
mode (install=False re-renders an installed fleet from its installed settings, which a preview does not have). In
its own process, as the installer's paths are module globals: every absolute path global of its modules (APP, ETC,
STATE, SYSTEMD, tmpfiles, run directories, officer homes) is rebound under a private staging directory in DIR with an
unguessable name, outside which nothing may be written, created, moved or removed (confine). Only a complete render
is published into DIR; a failure removes the staging directory, and DIR if the preview made it. Host commands are
refused, failing the render, except:
- commands that only read their arguments (READ_COMMANDS), run for real;
- an officer's own directories (runuser ... mkdir), made in DIR and owned by the officer;
- the installer's runtime.py helpers an officer runs (role, workspace and key files), run in this process as the
  officer (HOME its home in DIR);
- host provisioning (PROVISIONING: toolchains, screenshot tools, Git settings, clones) and the firewall, whose rules
  come from live DNS answers (NETWORK): not made, and listed under "actions" in the manifest.

Host state is replaced, never read:
- Accounts and groups: a synthetic table. Service accounts get UIDs from 2100 in the order render provisions them,
  other names from 3000, root 0. The manifest has names.
- chown is recorded, never applied; modes are recorded as asked, applied without setuid, setgid or sticky bits. The
  umask is install.sh's (077) and everything the preview makes itself has an explicit mode.
- Memory is --memory-mib (default 64154, a 64 GB VM), never /proc/meminfo.
- The engine seed (--seed, by default the SHA-256 of the inputs) keys every secrets token.
- The preview renders site routes, listeners and units with placeholders for TLS files and credentials.
  The manifest lists deferred checks and Caddy adaptation. Never deploy a preview tree.
- Repository readability, a network check in validate, is not checked.

Paths read as they would install: the staging path is removed from contents and link targets where it names a path
(unprefixed). A file that is not world-readable may hold secrets and is written only as `sha256:<digest>`.
DIR/.render.json lists every path's SHA-256 (of its rendered contents), mode and owner, and the actions not taken."""

import argparse
import builtins
import grp
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys

MANIFEST = ".render.json"
# Paths the host's own state lives in: a preview root must be outside all of them.
LIVE = tuple(Path(path) for path in ("/etc", "/opt", "/usr", "/boot", "/proc", "/sys", "/dev", "/run",
                                     "/var/lib/subspace-fleet", "/var/lib/systemd", "/root", "/bin", "/sbin", "/lib"))
# Host facts read, never written: these paths keep their host meaning (memory reads are replaced below).
READ_ONLY = (Path("/proc"), Path("/sys"))
SERVICE_UIDS, OTHER_UIDS = 2100, 3000
# Host provisioning steps render takes, which install software or change host settings rather than write the fleet's
# files: a preview lists each call under "actions" in the manifest instead of making it.
PROVISIONING = ("install_toolchains", "install_screenshots", "configure_git", "reconcile_workspaces")
# Host commands that only read their arguments, run for real.
READ_COMMANDS = (["systemd-analyze", "calendar", "--"],)
# Renderers whose output depends on live network state (DNS answers, resolvers), listed under actions like those
# above, with the unit name render records for each.
NETWORK = {"render_firewall": lambda runtime: runtime.FIREWALL}


class Refused(Exception):
    """A host side effect the preview does not make."""


def checked_root(path):
    """DIR, made if absent, and whether it was: refused if it is a link, not an empty directory, or inside a live
    system path."""
    path = Path(path).absolute()
    if path.is_symlink():
        raise Refused(f"{path} is a symbolic link.")
    resolved = path.resolve()
    if resolved == Path("/") or any(resolved == live or resolved.is_relative_to(live) for live in LIVE):
        raise Refused(f"{path} is inside a live system path.")
    if path.exists():
        if not path.is_dir() or any(path.iterdir()):
            raise Refused(f"{path} is not an empty directory.")
        return resolved, False
    path.mkdir(mode=0o700)
    return resolved, True


class Identities:
    """The synthetic passwd and group table (see the module docstring)."""

    def __init__(self):
        self.users, self.groups, self.homes = {"root": 0}, {"root": 0}, {}
        self.next = {"service": SERVICE_UIDS, "other": OTHER_UIDS}

    def allocate(self, name, kind):
        if name not in self.users:
            self.users[name] = self.groups.setdefault(name, self.next[kind])
            self.next[kind] += 1
        return self.users[name]

    def entry(self, name, home="/nonexistent"):
        uid = self.users.get(name)
        if uid is None:
            uid = self.allocate(name, "other")
        return pwd.struct_passwd((name, "x", uid, self.groups.get(name, uid), "", str(home), "/usr/sbin/nologin"))

    def by_uid(self, uid):
        name = next((name for name, value in self.users.items() if value == uid), None)
        if name is None:
            raise KeyError(f"getpwuid(): uid not found: {uid}")
        return self.entry(name)

    def group(self, name):
        gid = self.groups.get(name)
        if gid is None:
            gid = self.groups[name] = self.next["other"]
            self.next["other"] += 1
        return grp.struct_group((name, "x", gid, []))

    def group_by_gid(self, gid):
        name = next((name for name, value in self.groups.items() if value == gid), None)
        if name is None:
            raise KeyError(f"getgrgid(): gid not found: {gid}")
        return self.group(name)


def confine(root, owners, modes, emulate):
    """Refuse host commands (unless emulate(argv, input) handles one) and writes outside root. Record chown and
    each mode asked for, for the manifest: a mode is applied without setuid, setgid or sticky bits, and never
    without the owner's own access, so the preview stays readable."""
    def inside(path, dir_fd=None):
        """Whether path, relative to dir_fd if given, names root or a path under it, as the kernel resolves it: the
        parent's symbolic links and .. resolved, and never a final symbolic link (which would be followed)."""
        if isinstance(path, int) or dir_fd is not None:
            fd = path if isinstance(path, int) else dir_fd
            if dir_fd is not None and not stat.S_ISDIR(os.fstat(fd).st_mode):
                return False
            base = os.readlink(f"/proc/self/fd/{fd}")
            name = base if isinstance(path, int) else os.path.join(base, os.fsdecode(path))
        else:
            name = os.path.join(os.getcwd(), os.fsdecode(path))
        if name == os.devnull:
            return True
        parent, last = os.path.split(name.rstrip("/") or "/")
        if last in ("", ".", ".."):
            target = Path(os.path.realpath(name))
        elif os.path.islink(name) and not isinstance(path, int):
            return False
        else:
            target = Path(os.path.realpath(parent)) / last
        return target == root or target.is_relative_to(root)

    def guarded(function, *specs):
        """function, refused unless each (position, dir_fd keyword) path argument is inside root."""
        def check(*args, **kwargs):
            for index, keyword in specs:
                if index < len(args) and not inside(args[index], kwargs.get(keyword) if keyword else None):
                    raise Refused(f"render --root refuses to change {args[index]}, outside {root}.")
            return function(*args, **kwargs)
        return check

    real_open = builtins.open

    def checked_open(file, mode="r", *args, **kwargs):
        if any(flag in mode for flag in "wax+") and not isinstance(file, int) and not inside(file):
            raise Refused(f"render --root refuses to write {file}, outside {root}.")
        return real_open(file, mode, *args, **kwargs)

    def checked_os_open(path, flags, *args, **kwargs):
        opener = writing if flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC) else real_os_open
        return opener(path, flags, *args, **kwargs)

    real_run, real_popen = subprocess.run, subprocess.Popen

    def read_only(*args, **kwargs):
        subprocess.Popen = real_popen  # subprocess.run starts its child through this module's Popen.
        try:
            return real_run(*args, **kwargs)
        finally:
            subprocess.Popen = refuse

    def refuse(*args, **kwargs):
        command = args[0] if args else "?"
        words = [str(word) for word in command] if isinstance(command, (list, tuple)) else []
        if any(words[:len(prefix)] == prefix for prefix in READ_COMMANDS):
            return read_only(*args, **kwargs)
        if words and emulate(words, kwargs.get("input")):
            return subprocess.CompletedProcess(command, 0, "", "")
        shown = " ".join(map(str, command)) if isinstance(command, (list, tuple)) else str(command)
        raise Refused(f"render --root refuses the host command: {shown}")

    def named(path):
        if isinstance(path, int):
            return os.readlink(f"/proc/self/fd/{path}")
        return str(Path(os.fsdecode(path)).absolute())

    def record(path, uid, gid, **_):
        owners[named(path)] = (uid, gid)

    real_chmod, real_fchmod, real_mkdir = os.chmod, os.fchmod, os.mkdir

    def usable(mode, directory):
        return (mode & 0o777) | (0o700 if directory else 0o600)

    def chmod(path, mode, **kwargs):
        modes[named(path)] = mode & 0o7777
        directory = os.path.isdir(path) if not isinstance(path, int) else stat.S_ISDIR(os.fstat(path).st_mode)
        return (real_fchmod if isinstance(path, int) else real_chmod)(path, usable(mode, directory), **kwargs)

    def mkdir(path, mode=0o777, **kwargs):
        real_mkdir(path, usable(mode, True), **kwargs)
        modes[named(path)] = mode & 0o7777

    real_os_open = os.open
    writing = guarded(real_os_open, (0, "dir_fd"))
    builtins.open = io.open = checked_open
    os.open = checked_os_open
    os.chmod, os.mkdir = guarded(chmod, (0, "dir_fd")), guarded(mkdir, (0, "dir_fd"))
    os.fchmod = lambda fd, mode: os.chmod(fd, mode)
    for name in ("makedirs", "unlink", "remove", "rmdir", "utime"):
        setattr(os, name, guarded(getattr(os, name), (0, "dir_fd")))
    for name in ("replace", "rename", "link"):
        setattr(os, name, guarded(getattr(os, name), (0, "src_dir_fd"), (1, "dst_dir_fd")))
    os.symlink = guarded(os.symlink, (0, None), (1, "dir_fd"))
    shutil.rmtree = guarded(shutil.rmtree, (0, "dir_fd"))
    os.chown = os.lchown = os.fchown = record
    for name in ("run", "Popen", "call", "check_call", "check_output"):
        setattr(subprocess, name, refuse)
    os.system = os.execv = os.execve = os.posix_spawn = refuse


def rebind(root, app):
    """Rebind every absolute path global of the installer's modules under root, except host facts (READ_ONLY) and
    the installer's own files, which render reads: its repository (or payload), or only its lib directory when it
    runs from APP."""
    library = Path(__file__).resolve().parent
    # In a source checkout or payload, the repository beside the installer too (agent skills).
    package = library if library.parent == app else library.parent.parent
    for module in list(sys.modules.values()):
        source = getattr(module, "__file__", None)
        if not source or Path(source).resolve().parent != library:
            continue
        for name, value in list(vars(module).items()):
            if (isinstance(value, Path) and value.is_absolute() and value != Path("/")
                    and not Path(os.path.normpath(value)).is_relative_to(package)
                    and not any(value.is_relative_to(path) for path in READ_ONLY)):
                setattr(module, name, root / value.relative_to("/"))


def make(path, mode, parents=0o755):
    """A directory with mode, and any missing parents with parents (install -d -m MODE), through confine's mkdir and
    chmod, which record each mode."""
    for missing in reversed([path, *path.parents]):
        if not missing.exists():
            os.mkdir(missing, mode if missing == path else parents)
    os.chmod(path, mode)


def deterministic(seed):
    """Replace the secrets module's tokens with a generator keyed by seed."""
    import secrets
    counter = [0]

    def token_bytes(count=32):
        out = b""
        while len(out) < count:
            counter[0] += 1
            out += hashlib.sha256(seed + counter[0].to_bytes(8, "big")).digest()
        return out[:count]

    secrets.token_bytes = token_bytes
    secrets.token_hex = lambda count=32: token_bytes(count).hex()
    secrets.token_urlsafe = lambda count=32: __import__("base64").urlsafe_b64encode(token_bytes(count)).rstrip(
        b"=").decode()
    return token_bytes(32).hex()


def unprefixed(data, root):
    """data with root removed where it names a path: not inside another path, and before "/" or no name character
    (root alone stands for "/")."""
    # Caddy embeds absolute token paths in {file./path} placeholders.
    boundary = rb"(?:(?<![\w./])|(?<=\{file\.))"
    return re.sub(boundary + re.escape(bytes(root)) + rb"(/|(?![\w.-]))", b"/", data)


def finish(root, owners, modes, identities, actions):
    """Remove root's prefix from contents, replace private files by their digest, and write the manifest."""
    names = {uid: name for name, uid in identities.users.items()}
    groups = {gid: name for name, gid in identities.groups.items()}
    mine = (os.getuid(), os.getgid())
    entries = {}
    for path in sorted(root.rglob("*")):
        relative = "/" + str(path.relative_to(root))
        info = path.lstat()
        uid, gid = owners.get(str(path), (0, 0))
        uid, gid = (0, 0) if (uid, gid) == mine else (uid, gid)
        entry = {"mode": f"{modes.get(str(path), stat.S_IMODE(info.st_mode)):04o}",
                 "owner": f"{names.get(uid, uid)}:{groups.get(gid, gid)}"}
        if stat.S_ISREG(info.st_mode):
            data = unprefixed(path.read_bytes(), root)
            entry["sha256"] = hashlib.sha256(data).hexdigest()
            if not int(entry["mode"], 8) & stat.S_IROTH:
                data = f"sha256:{entry['sha256']}\n".encode()
            path.write_bytes(data)
        elif stat.S_ISLNK(info.st_mode):
            entry["link"] = unprefixed(os.readlink(path).encode(), root).decode()
        entries[relative] = entry
    manifest = {"paths": entries, "actions": actions}
    descriptor = os.open(root / MANIFEST, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    os.fchmod(descriptor, 0o644)
    with os.fdopen(descriptor, "w") as manifest_file:
        manifest_file.write(json.dumps(manifest, indent=1, sort_keys=True) + "\n")


def preview_web(runtime, cfg, actions):
    """Render the real routes, listener list and units. Do not read site secrets or invoke a host Caddy.
    The live installer must still validate certificates and listeners and adapt the Caddyfile."""
    web = runtime.web
    if not web.enabled(cfg):
        return
    actions.extend(("web.migrate", "web.check_listeners", "web.check_files", "web.adapt"))
    web.migrate = lambda *_: []
    web.adapt = lambda *_: {"preview": "adaptation deferred"}

    # A stable placeholder per name preserves changes to the references, without opening their targets.
    def placeholder(name):
        return "preview-" + hashlib.sha256(name.encode()).hexdigest()

    web.site_files = lambda sites, *_: {name: placeholder(name).encode() for name in web.files_named(sites)}
    if web.management(cfg):
        actions.append("web.management_hash")
        web.management_hash = lambda _caddy, _cache, _key: "preview-management-hash"
    web.officer_tls = lambda options: (placeholder(options["tlsCertificate"]), placeholder(options["tlsPrivateKey"]))


def render_root(options):
    """Render into a staging directory in DIR, published into DIR only once the render is complete."""
    os.umask(0o077)  # install.sh's.
    import runtime
    root, made = checked_root(options.root)
    rename, rmtree, rmdir = os.rename, shutil.rmtree, os.rmdir  # The real ones, before confine.
    stage = root / f".render-{os.urandom(16).hex()}"
    try:
        stage.mkdir(mode=0o700)
        render_stage(stage, options, runtime)
        for child in stage.iterdir():
            rename(child, root / child.name)
        rmdir(stage)
    except BaseException:
        rmtree(stage, ignore_errors=True)
        if made:
            rmdir(root)
        raise


def render_stage(root, options, runtime):
    config, secrets = (json.loads(Path(path).read_text()) for path in (options.config, options.secrets))
    extra = json.loads(Path(options.extra).read_text()) if options.extra else {"tokens": {}, "cloud": {}}
    stargate = Path(options.stargate).resolve()
    seed = bytes.fromhex(options.seed) if options.seed else hashlib.sha256(
        json.dumps([config, secrets, extra, str(stargate)], sort_keys=True).encode()).digest()
    # Read the Stargate checkout's feature evidence (Git blobs) before anything is confined.
    features = runtime.stargate_features(stargate)
    identities, owners, modes = Identities(), {}, {}
    os.environ["TMPDIR"] = str(root / ".tmp")
    (root / ".tmp").mkdir(mode=0o700)
    rebind(root, runtime.APP)
    seed_text = deterministic(seed)
    pwd.getpwnam, pwd.getpwuid = identities.entry, identities.by_uid
    grp.getgrnam, grp.getgrgid = identities.group, identities.group_by_gid
    runtime.installer_io.ROOT_UID, runtime.installer_io.ROOT_GID = os.getuid(), os.getgid()
    runtime.people.REGISTRY_OWNER = runtime.engineer_grant.OWNER = os.getuid()
    runtime.memory.total_memory = lambda: options.memory_mib
    runtime.readable_without_credentials = lambda url: True

    def account(user, home, mode=0o700, group=None, *, accounts=None):
        identities.allocate(user, "service")
        identities.homes[user] = home
        entry = identities.entry(user, home)
        service = runtime.people.ServiceAccount(entry, entry.pw_gid)
        registry = runtime.STATE / "identity"
        runtime.directory(registry, 0o700)
        if not (registry / user).exists():  # As useradd's account is recorded (runtime.account).
            runtime.write(registry / user, f"{entry.pw_uid}\n")
        runtime.directory(home, mode, service, group)
        return service

    runtime.account = account
    actions = []

    def run(*args, user=None, quiet=False):
        """An officer's own directories (runuser -u USER -- mkdir -p [-m MODE] -- PATH...) are made in the preview,
        owned by USER; the installed runtime.py run as an officer is emulated (emulate); any other goes to the confined
        subprocess.run, which refuses it unless it only reads."""
        command = [str(arg) for arg in args]
        if command[:2] == ["runuser", "-u"] and command[3:4] == ["--"]:
            user, command = command[2], command[4:]
        mode = command[3] if command[:3] == ["mkdir", "-p", "-m"] else None
        if user and command[:2] == ["mkdir", "-p"] and command[4 if mode else 2:][:1] == ["--"]:
            for path in command[5 if mode else 3:]:
                if not Path(path).exists():  # As mkdir -p under install.sh's umask.
                    make(Path(path), int(mode or "700", 8), 0o700)
                owners[str(Path(path).absolute())] = (identities.users[user], identities.groups[user])
            return
        if user and command[0] == str(runtime.APP / "lib/runtime.py"):
            if emulate(["runuser", "-u", user, "--", *command], None):
                return
        subprocess.run(command, check=True, stdout=subprocess.DEVNULL if quiet else None)  # Confined (confine).

    runtime.run = run

    def emulate(command, stdin):
        """The installer's own runtime.py helpers an officer runs (role and workspace documents, keys), run in this
        process as that officer would, HOME its home and stdin its input; the files they make are the officer's.
        Each stays confined like the rest of the render."""
        if command[:2] != ["runuser", "-u"] or command[3:5] != ["--", str(runtime.APP / "lib/runtime.py")]:
            return False
        user = command[2]
        if user not in identities.homes or len(command) < 6:
            return False
        home = identities.homes[user]
        before = set(home.rglob("*"))
        saved = os.environ.get("HOME"), sys.stdin
        os.environ["HOME"], sys.stdin = str(home), io.TextIOWrapper(io.BytesIO((stdin or "").encode()))
        try:
            runtime.run_command(command[5], command[6:])
        finally:
            os.environ["HOME"], sys.stdin = saved[0] or "", saved[1]
        ids = (identities.users[user], identities.groups[user])
        owners.update({str(path): ids for path in set(home.rglob("*")) - before})
        return True

    for name in PROVISIONING:
        setattr(runtime, name, lambda *_args, _name=name, **_kwargs: actions.append(_name))
    for name, unit in NETWORK.items():
        setattr(runtime, name, lambda *_args, _name=name, _unit=unit(runtime), **_kwargs: (actions.append(_name),
                                                                                           _unit)[1])
    confine(root, owners, modes, emulate)
    # The directories install.sh makes before render (install -d -m), and the seed render would otherwise draw,
    # private as render writes it.
    for path, mode in ((runtime.ETC, 0o711), (runtime.STATE, 0o755), (runtime.SYSTEMD, 0o755), (runtime.APP, 0o755),
                       (runtime.AGENT_TMPFILES.parent, 0o755), (runtime.fleet_sections.RUN_ROOT, 0o711)):
        make(path, mode)
    descriptor = os.open(runtime.STATE / "engine.seed", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    os.fchmod(descriptor, 0o600)
    with os.fdopen(descriptor, "w") as seed_file:
        seed_file.write((options.seed or seed_text) + "\n")
    cfg = runtime.validate(config, secrets, check_files=False)
    preview_web(runtime, cfg, actions)
    runtime.render(cfg, extra, features, bundles=runtime.effective_irc_bundles(cfg, {}, generate_missing=False))
    shutil.rmtree(root / ".tmp")
    finish(root, owners, modes, identities, actions)


def main(argv):
    parser = argparse.ArgumentParser(prog="subspace-fleet render --root", description=__doc__.split("\n")[0])
    parser.add_argument("--root", required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--secrets", required=True)
    parser.add_argument("--extra", help="extra-secrets.json: the fleet's management tokens (default: none)")
    parser.add_argument("--stargate", required=True, help="the Stargate checkout the fleet would run")
    parser.add_argument("--memory-mib", type=int, default=64154)
    parser.add_argument("--seed", help="hex: the generator's key (default: the SHA-256 of the inputs)")
    options = parser.parse_args(argv)
    try:
        render_root(options)
    except Refused as error:
        sys.exit(f"subspace-fleet: {error}")


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main(sys.argv[1:])
