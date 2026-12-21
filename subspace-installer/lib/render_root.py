"""runtime.py render --root DIR: render a fleet's generated files into DIR, never onto this host.

What an install of --config and --secrets with the --stargate checkout would write, rendered in install mode
(install=False needs an installed fleet's settings). In its own process: every absolute path global of the installer's
modules is rebound under a private staging directory beside DIR (render_root), outside which nothing may be written,
created, moved or removed (confine). Host commands are refused, failing the render, except commands that only read
(READ_COMMANDS); officers' own directories (runuser ... mkdir) and the installer's runtime.py helpers officers run,
emulated in the stage; and host provisioning and the DNS-dependent firewall (PROVISIONING, NETWORK), not made but
listed under "actions" in the manifest.

Host state is replaced, never read:
- Accounts and groups: a synthetic table. Service accounts get UIDs from 2100 in the order render provisions them,
  other names from 3000, root 0. The manifest has names.
- chown is recorded, never applied; modes are recorded as asked, applied without setuid, setgid or sticky bits. The
  umask is install.sh's (077) and everything the preview makes itself has an explicit mode.
- Memory is --memory-mib (default 64154, a 64 GB VM), never /proc/meminfo.
- The engine seed (--seed, by default the SHA-256 of the inputs and the checkout's commit) keys every secrets token
  and the HMAC of every private file.
- The preview renders site routes, listeners and units with placeholders for TLS files and credentials.
  The manifest lists deferred checks and Caddy adaptation. Never deploy a preview tree.
- Repository readability, a network check in validate, is not checked.

The staging path is removed where it names a path (unprefixed). A file that is not world-readable is written only
as `hmac-sha256:<HMAC of its contents>`, keyed by private_key from the seed and every secret input (--secrets and
--extra), so a known seed alone, --seed's included, cannot be used to guess a short secret. Residual risk: when every
secret input is low-entropy, someone holding the manifest and the config can still guess them all together; any
deterministic key has this limit. DIR/.render.json lists each path's SHA-256 (world-readable) or HMAC (private), mode
and owner, recorded by inode so that a file chowned or chmodded before its rename keeps them, and the actions not
taken. SIGINT, SIGTERM, SIGHUP and SIGQUIT (SIGNALS) remove the stage, and are held back while the render publishes
or cleans up, so DIR ends complete or as it was; SIGKILL leaves the stage, mode 0700, beside DIR."""

import argparse
from contextlib import suppress
import builtins
import errno
import fcntl
import grp
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile

from engineer_trust import DIRECTORY, trusted_uids, walk

MANIFEST = ".render.json"
HMAC_LABEL = b"subspace render --root private file"  # private_key's domain
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
# The host's own state: a preview root must be outside all of these.
LIVE = tuple(Path(path) for path in ("/etc", "/opt", "/usr", "/boot", "/proc", "/sys", "/dev", "/run",
                                     "/var/lib/subspace-fleet", "/var/lib/systemd", "/root", "/bin", "/sbin", "/lib"))
# Host facts read, never written: these paths keep their host meaning (memory reads are replaced below).
READ_ONLY = (Path("/proc"), Path("/sys"))
SERVICE_UIDS, OTHER_UIDS = 2100, 3000
# Host provisioning render does (software, settings), listed under "actions" in the manifest instead.
PROVISIONING = ("install_toolchains", "install_screenshots", "configure_git", "reconcile_workspaces")
# Host commands that only read their arguments, run for real.
READ_COMMANDS = (["systemd-analyze", "calendar", "--"],)
# Renderers that read live DNS, listed under actions too, with the unit name render records for each.
NETWORK = {"render_firewall": "FIREWALL"}
UNDO = []  # Undoes confine, for publishing outside the staging directory.


class Refused(Exception):
    """A host side effect the preview does not make."""


def checked_root(path):
    """(DIR, its parent's descriptor, DIR's, whether the preview made DIR). Refused inside a live system path, below a
    link or a directory another account could change (walk), if DIR is a link or not an empty directory of ours, or
    while another preview holds DIR's lock: an exclusive flock on DIR, held until its descriptor closes, after
    publishing and cleanup."""
    path = Path(os.path.abspath(path))
    resolved = path.resolve()
    if resolved == Path("/") or any(resolved == live or resolved.is_relative_to(live) for live in LIVE):
        raise Refused(f"{path} is inside a live system path.")
    parent, why = walk(path.parent, trusted_uids(), DIRECTORY)
    if parent is None:
        raise Refused(f"{path} is not in a safe directory: {why or 'its parent does not exist'}.")
    made = not os.path.lexists(f"/proc/self/fd/{parent}/{path.name}")
    try:
        if made:
            os.mkdir(path.name, 0o700, dir_fd=parent)
        directory = os.open(path.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    except OSError as error:
        os.close(parent)
        raise Refused(f"{path} is a symbolic link or not a directory: {error.strerror}.") from None
    try:
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(directory), os.close(parent)
        raise Refused(f"Another render --root is publishing into {path}.") from None
    info = os.fstat(directory)
    if os.listdir(directory) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        os.close(directory), os.close(parent)
        raise Refused(f"{path} is not an empty directory of this account's that only it can write.")
    return path, parent, directory, made



class Identities:
    """The synthetic passwd and group table (see the module docstring)."""

    def __init__(self):
        self.users, self.groups, self.homes = {"root": 0}, {"root": 0}, {}
        self.next = {"service": SERVICE_UIDS, "other": OTHER_UIDS}

    def allocate(self, name, kind="other", users=True):
        table = self.users if users else self.groups
        if name not in table:
            table[name] = self.groups.setdefault(name, self.next[kind])
            self.next[kind] += 1
        return table[name]

    def entry(self, name, home="/nonexistent"):
        uid = self.allocate(name)
        return pwd.struct_passwd((name, "x", uid, self.groups.get(name, uid), "", str(home), "/usr/sbin/nologin"))

    def group(self, name):
        return grp.struct_group((name, "x", self.allocate(name, users=False), []))

    def by_uid(self, uid):  # KeyError for an unknown one, as pwd's
        return self.entry({value: name for name, value in self.users.items()}[uid])

    def group_by_gid(self, gid):
        return self.group({value: name for name, value in self.groups.items()}[gid])


def confine(root, owners, modes, emulate):
    """Refuse host commands (unless emulate(argv, input) handles one) and writes outside root; record chown and modes
    (applied without setuid, setgid or sticky bits, and never without the owner's access). UNDO undoes it."""
    def inside(path, dir_fd=None):
        """Whether path (relative to dir_fd) is under root as the kernel resolves it, and not a final link."""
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
        """function, refused unless each (position, name, dir_fd keyword) path argument is inside root."""
        def check(*args, **kwargs):
            for index, name, keyword in specs:
                path = args[index] if index < len(args) else kwargs.get(name)
                if path is not None and not inside(path, kwargs.get(keyword) if keyword else None):
                    raise Refused(f"render --root refuses to change {path}, outside {root}.")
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
        # runtime.captain_merge_targets validates a literal branch without opening a repository.
        branch_check = (len(words) == 3 and words[:2] == ["/usr/bin/git", "check-ref-format"]
                        and words[2].startswith("refs/heads/") and not kwargs.get("shell")
                        and kwargs.get("executable") is None)
        if branch_check or any(words[:len(prefix)] == prefix for prefix in READ_COMMANDS):
            return read_only(*args, **kwargs)
        if words and emulate(words, kwargs.get("input")):
            return subprocess.CompletedProcess(command, 0, "", "")
        shown = " ".join(map(str, command)) if isinstance(command, (list, tuple)) else str(command)
        raise Refused(f"render --root refuses the host command: {shown}")

    def record(path, uid, gid, **kwargs):
        owners[identity(path, **kwargs)] = (uid, gid)

    def forgetting(function, index, name, keyword):
        """function, first forgetting what was recorded for the file it removes or replaces, whose inode may be
        reused."""
        def forget(*args, **kwargs):
            with suppress(OSError, LookupError):
                gone = identity(args[index] if index < len(args) else kwargs[name], kwargs.get(keyword), False)
                owners.pop(gone, None), modes.pop(gone, None)
            return function(*args, **kwargs)
        return forget

    real_chmod, real_fchmod, real_mkdir = os.chmod, os.fchmod, os.mkdir

    def usable(mode, directory):
        return (mode & 0o777) | (0o700 if directory else 0o600)

    def chmod(path, mode, **kwargs):
        modes[identity(path, **kwargs)] = mode & 0o7777
        directory = stat.S_ISDIR(status(path, **kwargs).st_mode)
        return (real_fchmod if isinstance(path, int) else real_chmod)(path, usable(mode, directory), **kwargs)

    def mkdir(path, mode=0o777, **kwargs):
        real_mkdir(path, usable(mode, True), **kwargs)
        modes[identity(path, **kwargs)] = mode & 0o7777

    real_os_open, path = os.open, (0, "path", "dir_fd")
    writing = guarded(real_os_open, path)
    patches = {(builtins, "open"): checked_open, (io, "open"): checked_open, (os, "open"): checked_os_open,
               (os, "chmod"): guarded(chmod, path), (os, "mkdir"): guarded(mkdir, path),
               (os, "fchmod"): lambda fd, mode: os.chmod(fd, mode),
               (os, "makedirs"): guarded(os.makedirs, (0, "name", None)),
               (os, "symlink"): guarded(os.symlink, (0, "src", None), (1, "dst", "dir_fd")),
               (shutil, "rmtree"): guarded(shutil.rmtree, path),
               (os, "utime"): guarded(os.utime, path),
               **{(os, name): guarded(forgetting(getattr(os, name), *path), path) for name in ("unlink", "remove",
                                                                                               "rmdir")},
               **{(os, name): guarded(forgetting(getattr(os, name), 1, "dst", "dst_dir_fd"), (0, "src", "src_dir_fd"),
                                      (1, "dst", "dst_dir_fd")) for name in ("replace", "rename", "link")},
               **{(os, name): record for name in ("chown", "lchown", "fchown")},
               **{(subprocess, name): refuse for name in ("run", "Popen", "call", "check_call", "check_output")},
               **{(os, name): refuse for name in ("system", "execv", "execve", "posix_spawn")}}
    saved = {target: getattr(*target) for target in patches}
    for (module, name), value in patches.items():
        setattr(module, name, value)
    UNDO.append(lambda: [setattr(module, name, value) for (module, name), value in saved.items()])


def rebind(root, app):
    """Rebind the installer modules' absolute path globals under root, but host facts (READ_ONLY) and the installer's
    own files: its repository (or payload), with the agent skills beside it, or its lib directory in APP."""
    library = Path(__file__).resolve().parent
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
    """A directory with mode and any missing parents with parents (install -d -m MODE); confine records each mode."""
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


def status(path, dir_fd=None, follow_symlinks=True, **_):
    return os.fstat(path) if isinstance(path, int) else os.stat(path, dir_fd=dir_fd, follow_symlinks=follow_symlinks)


def identity(path, dir_fd=None, follow_symlinks=True, **_):
    """The file's (device, inode): what owners and modes are recorded by, as a file keeps it through a rename."""
    info = status(path, dir_fd, follow_symlinks)
    return info.st_dev, info.st_ino


def unprefixed(data, root):
    """data with root removed where it names a path: not inside another path, and before "/" or no name character
    (root alone stands for "/")."""
    # Caddy embeds absolute token paths in {file./path} placeholders.
    boundary = rb"(?:(?<![\w./])|(?<=\{file\.))"
    return re.sub(boundary + re.escape(bytes(root)) + rb"(/|(?![\w.-]))", b"/", data)


def private_key(seed, secrets, extra):
    """The private files' HMAC key: the seed, domain-separated, bound to every secret input (the module docstring)."""
    inputs = hashlib.sha256(json.dumps([secrets, extra], sort_keys=True).encode()).digest()
    return hmac.new(seed, HMAC_LABEL + inputs, "sha256").digest()


def finish(root, owners, modes, identities, actions, key):
    """Remove root's prefix from contents, replace each private file by its HMAC under key (private_key), and write
    the manifest."""
    names = {uid: name for name, uid in identities.users.items()}
    groups = {gid: name for name, gid in identities.groups.items()}
    mine = (os.getuid(), os.getgid())
    entries = {}
    for path in sorted(root.rglob("*")):
        relative = "/" + str(path.relative_to(root))
        info = path.lstat()
        recorded = owners.get((info.st_dev, info.st_ino), mine)
        uid, gid = (0 if value == real else value for value, real in zip(recorded, mine))
        entry = {"mode": f"{modes.get((info.st_dev, info.st_ino), stat.S_IMODE(info.st_mode)):04o}",
                 "owner": f"{names.get(uid, uid)}:{groups.get(gid, gid)}"}
        if stat.S_ISREG(info.st_mode):
            data = unprefixed(path.read_bytes(), root)
            if int(entry["mode"], 8) & stat.S_IROTH:
                entry["sha256"] = hashlib.sha256(data).hexdigest()
            else:
                entry["hmac-sha256"] = hmac.new(key, data, "sha256").hexdigest()
                data = f"hmac-sha256:{entry['hmac-sha256']}\n".encode()
            path.write_bytes(data)
        elif stat.S_ISLNK(info.st_mode):
            entry["link"] = unprefixed(os.readlink(path).encode(), root).decode()
        entries[relative] = entry
    manifest = {"paths": entries, "actions": actions}
    create(root / MANIFEST, json.dumps(manifest, indent=1, sort_keys=True) + "\n", 0o644)


def create(path, text, mode):
    """A new file with exactly mode, whatever the umask."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    os.fchmod(descriptor, mode)
    with os.fdopen(descriptor, "w") as file:
        file.write(text)


def move(name, source, target):
    os.rename(name, name, src_dir_fd=source, dst_dir_fd=target)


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
    """Render in a staging directory beside DIR, in its checked parent, then move each entry into DIR by descriptor,
    so a parent replaced later cannot redirect it. Any failure, also partway, removes the stage, every entry
    published, and DIR if the preview made it."""
    os.umask(0o077)  # install.sh's.
    import runtime
    root, parent, directory, made = checked_root(options.root)
    stage = staged = None
    published = []
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)  # Held back until the stage is known to cleanup.
    try:
        stage = Path(tempfile.mkdtemp(prefix=".render-", dir=root.parent))  # 0700, with an unguessable name.
        staged = os.open(stage.name, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        render_stage(stage, options, runtime)
        [UNDO.pop()() for _ in tuple(UNDO)]
        signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)  # Held back until DIR is complete, or as it was.
        for name in sorted(os.listdir(stage), key=lambda name: (name == MANIFEST, name)):  # The manifest last.
            move(name, staged, directory)
            published.append(name)  # Only once moved (signals are held back): cleanup removes only this render's.
        os.rmdir(stage.name, dir_fd=parent)
    except BaseException as error:
        # Each step of the cleanup is attempted, none replaces the error that ended the render, and no signal stops it.
        signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        [UNDO.pop()() for _ in tuple(UNDO)]
        for name in published:  # Directories (make), and the manifest.
            with suppress(OSError):
                os.unlink(name, dir_fd=directory) if name == MANIFEST else shutil.rmtree(name, dir_fd=directory)
        if stage is not None:
            shutil.rmtree(stage.name, dir_fd=parent, ignore_errors=True)
        if made:
            with suppress(OSError):
                os.rmdir(root.name, dir_fd=parent)
        if getattr(error, "errno", None) == errno.EXDEV:
            raise Refused(f"{root} is a mount point: preview into a directory on its parent's filesystem.") from None
        raise
    finally:
        for descriptor in (staged, directory, parent):
            if descriptor is not None:
                os.close(descriptor)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)  # A signal held back is handled now: its exit code stays.


def render_stage(root, options, runtime):
    config, secrets = (json.loads(Path(path).read_text()) for path in (options.config, options.secrets))
    extra = json.loads(Path(options.extra).read_text()) if options.extra else {"tokens": {}, "cloud": {}}
    stargate = Path(options.stargate).resolve()
    # The default seed: the inputs and the checkout's commit, never its path, so a checkout anywhere renders alike.
    commit = subprocess.run(["git", "-C", str(stargate), "rev-parse", "--verify", "HEAD^{commit}"], check=True,
                            capture_output=True, text=True).stdout.strip()
    seed = bytes.fromhex(options.seed) if options.seed else hashlib.sha256(
        json.dumps([config, secrets, extra, commit], sort_keys=True).encode()).digest()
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
        """runuser -u USER -- mkdir -p [-m MODE] -- PATH... makes USER's directories; USER's runtime.py is emulated;
        anything else goes to the confined subprocess.run."""
        command = [str(arg) for arg in args]
        if command[:2] == ["runuser", "-u"] and command[3:4] == ["--"]:
            user, command = command[2], command[4:]
        mode = command[3] if command[:3] == ["mkdir", "-p", "-m"] else None
        if user and command[:2] == ["mkdir", "-p"] and command[4 if mode else 2:][:1] == ["--"]:
            for path in command[5 if mode else 3:]:
                if not Path(path).exists():  # As mkdir -p under install.sh's umask.
                    make(Path(path), int(mode or "700", 8), 0o700)
                owners[identity(path)] = (identities.users[user], identities.groups[user])
            return
        if user and command[0] == str(runtime.APP / "lib/runtime.py"):
            if emulate(["runuser", "-u", user, "--", *command], None):
                return
        subprocess.run(command, check=True, stdout=subprocess.DEVNULL if quiet else None)  # Confined (confine).

    runtime.run = run

    def emulate(command, stdin):
        """The installer's runtime.py helpers an officer runs, run here, confined, with HOME its home and stdin its
        input; the files they make are the officer's."""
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
        owners.update({identity(path, follow_symlinks=False): ids for path in set(home.rglob("*")) - before})
        return True

    for name in PROVISIONING:
        setattr(runtime, name, lambda *_args, _name=name, **_kwargs: actions.append(_name))
    for name, unit in NETWORK.items():
        setattr(runtime, name, lambda *_, _name=name, _unit=getattr(runtime, unit), **__: (actions.append(_name),
                                                                                        _unit)[1])
    confine(root, owners, modes, emulate)
    # The directories install.sh makes before render (install -d -m), and the seed render would draw, as it writes it.
    for path, mode in ((runtime.ETC, 0o711), (runtime.STATE, 0o755), (runtime.SYSTEMD, 0o755),
                       (runtime.APP / "bin", 0o755),
                       (runtime.AGENT_TMPFILES.parent, 0o755), (runtime.fleet_sections.RUN_ROOT, 0o711)):
        make(path, mode)
    create(runtime.STATE / "engine.seed", (options.seed or seed_text) + "\n", 0o600)
    cfg = runtime.validate(config, secrets, check_files=False)
    # This child renders synthetic identities. Never inspect, revoke or publish a host sudo grant.
    runtime.before_engineer_render = lambda *_: actions.append("engineer.identity" if cfg["engineer"] else "engineer.revoke")
    if cfg["engineer"]:
        runtime.after_engineer_render = lambda *_: actions.extend(("engineer.bootstrap", "engineer.sudo"))
        runtime.engineer_install.check_account = lambda _: identities.groups[runtime.engineer_account()[0]]
        runtime.engineer_credentials.EngineerCredentials.password = lambda *_: "preview-only"
        actions.append("engineer.ircCredential")
    preview_web(runtime, cfg, actions)
    bundles = {}
    if cfg["irc"]["auth"] == "certificate":
        actions.append("irc.clientCertificates")
        bundles = {person["id"]: "preview-only-" + person["account"] for person in cfg["members"]}
        runtime.irc_fingerprint = lambda bundle, _: hashlib.sha256(bundle.encode("ascii")).hexdigest()
    runtime.render(cfg, extra, features, bundles=bundles)
    shutil.rmtree(root / ".tmp")
    finish(root, owners, modes, identities, actions, private_key(seed, secrets, extra))


def main(argv):
    parser = argparse.ArgumentParser(prog="subspace-fleet render --root", description=__doc__.split("\n")[0])
    for name in ("--root", "--config", "--secrets", "--stargate"):  # --stargate: the checkout the fleet would run
        parser.add_argument(name, required=True)
    parser.add_argument("--extra", help="extra-secrets.json: the fleet's management tokens (default: none)")
    parser.add_argument("--memory-mib", type=int, default=64154)
    parser.add_argument("--seed", help="hex: the generator's key (default: the SHA-256 of the inputs and the commit)")
    options = parser.parse_args(argv)

    def stop(number, _frame):
        """One of SIGNALS: one SystemExit, which removes the stage (render_root); repeats are ignored. SIGKILL
        cannot be caught: it leaves the 0700 stage beside DIR."""
        for signum in SIGNALS:
            signal.signal(signum, signal.SIG_IGN)
        sys.exit(128 + number)

    for signum in SIGNALS:
        signal.signal(signum, stop)
    try:
        render_root(options)
    except Refused as error:
        sys.exit(f"subspace-fleet: {error}")


if __name__ == "__main__":
    main(sys.argv[1:])
