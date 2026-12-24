"""Read and run repository checks in a disposable, unprivileged worktree."""

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
from typing import Literal, NamedTuple

from engineer_model import ENGINEER_CHECK_GROUP, ENGINEER_PATH, ETC, STATE, UPDATE_SCRATCH
from engineer_systemd import LaunchStatus, Outcome, command, pair_lifetime, run_transient
import installer_io
import network


MANIFEST_BYTES = 64 * 1024
TAIL_BYTES = 64 * 1024  # the output a receipt keeps; its digest covers all of it
MANIFEST = ".subspace/engineer-checks.json"
MAX_CHECKS = 64
MAX_ARGUMENTS = 128
MAX_ARGUMENT_LENGTH = 4096
# A check given a read-only tree copies it into this tmpfs, private to its unit's mount namespace, and runs there.
PRIVATE_COPY = "/run/engineer-check"
COPY_IN = f'cp -R -- "$0"/. {PRIVATE_COPY}/ && cd {PRIVATE_COPY} && exec "$@"'
MAX_TIMEOUT = 3600
DEFAULT_MEMORY_MIB = 1024
MAX_MEMORY_MIB = 4096
NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
WORKTREE = re.compile(r"/[a-zA-Z0-9._/-]+")
HIDDEN = ("/root", "/home", str(ETC), "/etc/opencode", str(STATE), "/var/lib/private", "/var/log")
# systemd 252 only recognises the localhost shorthand as the entire property value.
PRIVATE_NETWORKS = ("127.0.0.0/8 ::1/128 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 "
                    "192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10")
# Where a check finds the verified tools its caller supplies, bound read-only and first on its PATH. It is in the
# unit's own /run: a root-owned tmpfs the dynamic user cannot write, never in the tree being checked.
TOOLS = "/run/engineer-tools"
# systemd-resolved's list of the host's upstream resolvers, never the stub on loopback or resolved's sockets.
UPSTREAM_RESOLVERS = Path("/run/systemd/resolve/resolv.conf")


class Resolvers(NamedTuple):
    """What a network check may resolve names with, from one read: the nameservers it may reach, and target, where
    the host's /etc/resolv.conf finally leads, where the check reads a private file naming only them."""
    target: str | None = None
    addresses: tuple = ()

    def text(self):
        return "".join(f"nameserver {address}\n" for address in self.addresses)


def network_resolvers(upstream=UPSTREAM_RESOLVERS, host=Path("/etc/resolv.conf")):
    """The host's upstream resolvers (systemd-resolved's list, or the file the host's resolv.conf leads to on a host
    without it), never a loopback, link-local or cloud metadata address. The check's IPAddressDeny stays in force
    for every private address. With no resolver file, or none left, none."""
    def read(path):
        try:
            return network.resolvers(path)
        except FileNotFoundError:
            return set()

    target = os.path.realpath(host)
    allowed = sorted((address for address in read(upstream) or read(Path(target)) if not address.is_loopback
                      and not address.is_link_local and address not in network.METADATA_ADDRESSES
                      and not any(address in ipaddress.ip_network(net) for net in PRIVATE_NETWORKS.split())),
                     key=ipaddress.get_mixed_type_key)
    return Resolvers(target, tuple(allowed)) if allowed else Resolvers()


@contextmanager
def resolver_file(resolvers, root):
    """A private, read-only file naming only resolvers' addresses, for the unit to bind at resolvers.target while
    it runs, or None without any. The parent must be visible to the host manager."""
    if not resolvers.addresses:
        yield None
        return
    folder = Path(tempfile.mkdtemp(prefix="engineer-resolvers-", dir=root))
    try:
        path = folder / "resolv.conf"
        path.write_text(resolvers.text())
        path.chmod(0o444)
        folder.chmod(0o755)  # systemd binds it; the dynamic user reads it
        yield path
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def tool_binding(tools):
    """(the read-only bind, PATH) for a check given a directory of verified tools: bound at TOOLS, first on PATH;
    (None, ENGINEER_PATH) without."""
    if tools is None:
        return None, ENGINEER_PATH
    return (tools, TOOLS), f"{TOOLS}:{ENGINEER_PATH}"


def _strict_utf8(text):
    """Whether text encodes as UTF-8 as it will at exec: JSON can escape a lone surrogate, which cannot."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


FIELDS = {"name": "name", "run": "run", "timeoutSeconds": "timeout_seconds", "network": "network",
          "memoryMiB": "memory_mib"}
REQUIRED = {"name", "run", "timeoutSeconds"}


@dataclass(frozen=True)
class Check:
    name: str
    run: tuple[str, ...]
    timeout_seconds: int
    network: bool = False
    memory_mib: int = DEFAULT_MEMORY_MIB

    def __post_init__(self):
        if not isinstance(self.name, str) or not NAME.fullmatch(self.name):
            raise ValueError("Invalid Engineer check name.")
        if (not isinstance(self.run, tuple) or not 1 <= len(self.run) <= MAX_ARGUMENTS
                or not all(isinstance(arg, str) and len(arg) <= MAX_ARGUMENT_LENGTH and "\0" not in arg
                           and _strict_utf8(arg) for arg in self.run)
                or not self.run[0] or "=" in self.run[0]):
            raise ValueError("An Engineer check needs a bounded argument array with a command.")
        if type(self.timeout_seconds) is not int or not 1 <= self.timeout_seconds <= MAX_TIMEOUT:
            raise ValueError(f"An Engineer check timeout must be between 1 and {MAX_TIMEOUT} seconds.")
        if type(self.network) is not bool:
            raise ValueError("Engineer check network must be a boolean.")
        if type(self.memory_mib) is not int or not 1 <= self.memory_mib <= MAX_MEMORY_MIB:
            raise ValueError(f"Engineer check memoryMiB must be between 1 and {MAX_MEMORY_MIB}.")

    @classmethod
    def from_json(cls, row) -> "Check":
        """One manifest row (FIELDS), validated as any Check is."""
        if not isinstance(row, dict) or not REQUIRED <= row.keys() <= FIELDS.keys() or not isinstance(row["run"], list):
            raise ValueError("Expected name, run and timeoutSeconds, with optional network and memoryMiB.")
        fields = {FIELDS[key]: value for key, value in row.items()}
        return cls(**{**fields, "run": tuple(row["run"])})


# A manifest row's JSON fields and the Check fields they set; Check's own defaults fill an optional field left out.


@dataclass(frozen=True)
class CheckReceipt:
    name: str
    outcome: LaunchStatus | Literal["notRun"]  # the wire key's name
    exit_code: int | None
    duration: float
    tail: str | None = None
    sha256: str | None = None
    reason: str | None = None
    unit_result: str | None = None  # the unit's own Result (engineer_systemd.Outcome.result): the verdict's evidence
    client: str | None = None  # for launchFailed: what sudo or systemd-run said (Outcome.client); local records only

    @classmethod
    def of(cls, name: str, outcome: Outcome, *, tail: str | None = None, sha256: str | None = None) -> "CheckReceipt":
        return cls(name, outcome.status, outcome.exit_code, outcome.duration, tail=tail, sha256=sha256,
                   unit_result=outcome.result, client=outcome.client)

    @classmethod
    def not_run(cls, name: str, reason: str) -> "CheckReceipt":
        return cls(name, "notRun", None, 0, reason=reason)

    def wire(self) -> dict:
        detail = {key: value for key, value in (("tail", self.tail), ("sha256", self.sha256), ("reason", self.reason),
                                                ("unitResult", self.unit_result), ("client", self.client))
                  if value is not None}
        return {"name": self.name, "outcome": self.outcome, "exitCode": self.exit_code,
                "durationSeconds": round(self.duration, 3), **detail}


def _read_manifest(worktree):
    # Git can supply symlinks. Never let a privileged reader follow either component.
    directory = os.open(worktree / ".subspace", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY)
    try:
        data, _ = installer_io.read_regular("engineer-checks.json", MANIFEST_BYTES, dir_fd=directory)
    except installer_io.NotRegular:
        raise ValueError("Engineer check manifest must be a regular file.") from None
    except installer_io.TooLarge:
        raise ValueError(f"Engineer check manifest exceeds {MANIFEST_BYTES // 1024} KiB.") from None
    finally:
        os.close(directory)
    return data


def _object(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError("Duplicate field in Engineer check manifest.")
    return result


def read_checks(worktree: Path) -> tuple[Check, ...]:
    """An absent declaration is empty; a present malformed declaration fails closed."""
    try:
        data = _read_manifest(worktree)
    except FileNotFoundError:
        return ()
    except OSError:
        raise ValueError("Cannot open the Engineer check manifest safely.") from None
    return parse_checks(data)


def parse_checks(data: bytes | str) -> tuple[Check, ...]:
    """Validate the common declaration format, including from a pinned Git blob."""
    if len(data if isinstance(data, bytes) else data.encode()) > MANIFEST_BYTES:
        raise ValueError(f"Engineer check manifest exceeds {MANIFEST_BYTES // 1024} KiB.")
    try:
        manifest = json.loads(data, object_pairs_hook=_object)
    except (ValueError, RecursionError):
        raise ValueError("Invalid Engineer check JSON.") from None
    if (not isinstance(manifest, dict) or manifest.keys() != {"checks"}
            or not isinstance(manifest["checks"], list) or len(manifest["checks"]) > MAX_CHECKS):
        raise ValueError(f"Expected an Engineer check list of at most {MAX_CHECKS} checks.")
    checks = {}
    for row in manifest["checks"]:
        check = Check.from_json(row)
        if check.name in checks:
            raise ValueError("Duplicate Engineer check name.")
        checks[check.name] = check
    return tuple(checks.values())


def check_root(worktree):
    """Absolute path visible to a check, including the paired mount namespace."""
    return Path("/mnt/engineer-worktree") if worktree.is_relative_to(UPDATE_SCRATCH) else worktree


def _unit_properties(check, worktree, private_copy=False, writable=None, resolvers=Resolvers(), resolver_path=None,
                     tools=None):
    paired = worktree.is_relative_to(UPDATE_SCRATCH)
    accessible = check_root(worktree)
    output = accessible / writable.relative_to(worktree) if writable else accessible
    properties = (
        "DynamicUser=yes", "CapabilityBoundingSet=",
        "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "PrivateDevices=yes",
        "ProtectProc=invisible", "ProtectKernelTunables=yes", "ProtectKernelModules=yes",
        "ProtectControlGroups=yes", "RestrictNamespaces=yes", "RestrictSUIDSGID=yes",
        # A writable projection keeps what the check makes readable to the Engineer through the shared group.
        f"UMask={'0007' if writable else '0077'}", f"MemoryMax={check.memory_mib}M",
        # On systemd 252 the mandatory PrivateTmp mounts take precedence over
        # same-path tmpfs mounts. Keep those read-only and bound TMPDIR separately.
        "ReadOnlyPaths=/tmp /var/tmp",
        # Exclude host service sockets even when a check is allowed Internet access: the unit's own /run, root's and
        # closed to the dynamic user's writes, holding only the mounts below (TOOLS, the resolver list).
        "TemporaryFileSystem=/run:mode=0755,size=1M /dev/shm:mode=1777,size=256M" + (" /mnt:ro" if paired else "")
        + (f" {PRIVATE_COPY}:mode=1777,size={check.memory_mib}M" if private_copy else ""),
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
        "InaccessiblePaths=" + " ".join(f"-{path}" for path in HIDDEN),
        *(() if private_copy else (f"ReadWritePaths={output}", f"WorkingDirectory={accessible}")),
        f"PrivateNetwork={'no' if check.network else 'yes'}",
        *pair_lifetime(worktree),
    )
    if paired:
        properties += (f"SupplementaryGroups={ENGINEER_CHECK_GROUP}",)
        if private_copy or writable:
            properties += (f"BindReadOnlyPaths={worktree}:{accessible}",)
            if writable and not private_copy:
                properties += (f"BindPaths={writable}:{output}",)
        else:
            properties += (f"BindPaths={worktree}:{accessible}",)
    bind, _ = tool_binding(tools)
    if bind is not None:
        properties += ("BindReadOnlyPaths={}:{}".format(*bind),)
    if check.network:
        # Never exempt a resolver from the private network deny list. An exemption opens every port.
        properties += (f"IPAddressDeny={PRIVATE_NETWORKS}",)
        if resolver_path is not None:
            properties += (f"BindReadOnlyPaths={resolver_path}:{resolvers.target}",)
    return properties


class _Log:
    def __init__(self):
        self.digest = hashlib.sha256()
        self.tail = bytearray()

    def append(self, chunk):
        self.digest.update(chunk)
        self.tail.extend(chunk)
        del self.tail[:-TAIL_BYTES]

    def text(self):
        # Replacing invalid bytes must not expand the retained UTF-8 tail beyond the limit.
        return self.tail.decode("utf-8", "replace").encode("utf-8")[-TAIL_BYTES:].decode("utf-8", "ignore")


def run_check(check: Check, worktree: Path, *, allow_network=False, private_copy=False, writable=None, spawn=subprocess.Popen,
              run=command, resolvers=network_resolvers, tools=None, runtime=Path("/run")) -> CheckReceipt:
    """Run from a trusted supervisor, not sudo. The caller provisions an isolated
    checkout writable by the dynamic user and includes no credentials in it.
    Online checks require a reachable public resolver for DNS. Private addresses
    stay blocked on every port, as for offline preparation. Outside a paired
    run, supply a writable host-visible runtime directory for the snapshot.
    Worktree writes must be bounded by a caller-provisioned quota or dedicated
    size-limited filesystem. The unit caps its private temporary filesystems,
    not allocations on the existing filesystem backing ReadWritePaths.

    With private_copy, worktree only needs to be readable by the dynamic user,
    and stays unchanged: the unit copies it into a tmpfs of its own (PRIVATE_COPY,
    in the unit's private mount namespace, sized and charged by memoryMiB) and runs
    the check there. Only the check's processes can reach that copy, and it goes
    with the unit.

    With writable, a directory inside worktree, the check may write only there,
    and what it makes is group-readable (UMask=0007): the caller's projection
    that it takes back afterwards, as engineer_deploy_repo's scripts do.

    With tools, a directory of verified programs, the check finds them first on
    its PATH, bound read-only at TOOLS.
    """
    try:
        worktree = worktree.resolve(strict=True)
    except (OSError, RuntimeError):
        raise ValueError("Engineer checks need an accessible, dedicated worktree.") from None
    paired = worktree != UPDATE_SCRATCH and worktree.is_relative_to(UPDATE_SCRATCH)
    # WORKTREE never matches / itself.
    if (worktree == UPDATE_SCRATCH or not worktree.is_dir() or not WORKTREE.fullmatch(str(worktree))
            or not paired and any(worktree.is_relative_to(path) for path in (*HIDDEN, "/dev", "/tmp", "/run", "/var/tmp"))):
        raise ValueError("Engineer checks need an accessible, dedicated worktree.")
    if writable is not None:
        writable = Path(os.path.normpath(worktree / writable))
        if writable == worktree or not writable.is_relative_to(worktree):
            raise ValueError("A writable projection must be a directory inside the worktree.")
    if check.network and allow_network is not True:
        raise ValueError("Network access for this Engineer check was not authorised.")
    if tools is not None:
        try:
            tools = Path(tools).resolve(strict=True)
        except (OSError, RuntimeError):
            raise ValueError("Engineer check tools need an existing directory.") from None
        if not tools.is_dir() or not WORKTREE.fullmatch(str(tools)):
            raise ValueError("Engineer check tools need an existing directory.")

    source = str(check_root(worktree))
    command_line = ("/bin/sh", "-c", COPY_IN, source, *check.run) if private_copy else check.run
    _, path = tool_binding(tools)
    argv = ("/usr/bin/env", "-i", "--", "HOME=/dev/shm", "TMPDIR=/dev/shm", "LANG=C.UTF-8", f"PATH={path}",
            *command_line)
    log = _Log()
    found = resolvers() if check.network else Resolvers()
    with resolver_file(found, UPDATE_SCRATCH if paired else runtime) as resolver_path:
        properties = _unit_properties(check, worktree, private_copy, writable, found, resolver_path, tools)
        outcome = run_transient("subspace-engineer-check", properties, argv,
                                check.timeout_seconds, spawn=spawn, run=run, capture=log.append)
    return CheckReceipt.of(check.name, outcome, tail=log.text(), sha256=log.digest.hexdigest())
