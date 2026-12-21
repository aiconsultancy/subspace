"""Read and run repository checks in a disposable, unprivileged worktree."""

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from typing import Literal

from engineer_model import ENGINEER_CHECK_GROUP, ENGINEER_PATH, UPDATE_SCRATCH
from engineer_systemd import LaunchStatus, Outcome, command, pair_lifetime, run_transient


LIMIT = 64 * 1024
MANIFEST = ".subspace/engineer-checks.json"
# A check given a read-only tree copies it into this tmpfs, private to its unit's mount namespace, and runs there.
PRIVATE_COPY = "/run/engineer-check"
COPY_IN = f'cp -R -- "$0"/. {PRIVATE_COPY}/ && cd {PRIVATE_COPY} && exec "$@"'
MAX_TIMEOUT = 3600
DEFAULT_MEMORY_MIB = 1024
MAX_MEMORY_MIB = 4096
NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
WORKTREE = re.compile(r"/[a-zA-Z0-9._/-]+")
HIDDEN = ("/root", "/home", "/etc/subspace-fleet", "/etc/opencode", "/var/lib/subspace-fleet",
          "/var/lib/private", "/var/log")
# systemd 252 only recognises the localhost shorthand as the entire property value.
PRIVATE_NETWORKS = ("127.0.0.0/8 ::1/128 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 "
                    "192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10")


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
        if (not isinstance(self.run, tuple) or not 1 <= len(self.run) <= 128
                or not all(isinstance(arg, str) and len(arg) <= 4096 and "\0" not in arg for arg in self.run)
                or not self.run[0] or "=" in self.run[0]):
            raise ValueError("An Engineer check needs a bounded argument array with a command.")
        if type(self.timeout_seconds) is not int or not 1 <= self.timeout_seconds <= MAX_TIMEOUT:
            raise ValueError("An Engineer check timeout must be between 1 and 3600 seconds.")
        if type(self.network) is not bool:
            raise ValueError("Engineer check network must be a boolean.")
        if type(self.memory_mib) is not int or not 1 <= self.memory_mib <= MAX_MEMORY_MIB:
            raise ValueError(f"Engineer check memoryMiB must be between 1 and {MAX_MEMORY_MIB}.")


@dataclass(frozen=True)
class CheckReceipt:
    name: str
    outcome: LaunchStatus | Literal["notRun"]  # the wire key's name
    exit_code: int | None
    duration: float
    tail: str | None = None
    sha256: str | None = None
    reason: str | None = None

    @classmethod
    def of(cls, name: str, outcome: Outcome, *, tail: str | None = None, sha256: str | None = None) -> "CheckReceipt":
        return cls(name, outcome.status, outcome.exit_code, outcome.duration, tail=tail, sha256=sha256)

    @classmethod
    def not_run(cls, name: str, reason: str) -> "CheckReceipt":
        return cls(name, "notRun", None, 0, reason=reason)

    def wire(self) -> dict:
        detail = {key: value for key, value in (("tail", self.tail), ("sha256", self.sha256), ("reason", self.reason))
                  if value is not None}
        return {"name": self.name, "outcome": self.outcome, "exitCode": self.exit_code,
                "durationSeconds": round(self.duration, 3), **detail}


def _read_manifest(worktree):
    # Git can supply symlinks. Never let a privileged reader follow either component.
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    directory = os.open(worktree / ".subspace", flags | os.O_DIRECTORY)
    try:
        fd = os.open("engineer-checks.json", flags | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("Engineer check manifest must be a regular file.")
            data = stream.read(LIMIT + 1)
    finally:
        os.close(directory)
    if len(data) > LIMIT:
        raise ValueError("Engineer check manifest exceeds 64 KiB.")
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
    if len(data if isinstance(data, bytes) else data.encode()) > LIMIT:
        raise ValueError("Engineer check manifest exceeds 64 KiB.")
    try:
        manifest = json.loads(data, object_pairs_hook=_object)
    except (ValueError, RecursionError):
        raise ValueError("Invalid Engineer check JSON.") from None
    if (not isinstance(manifest, dict) or manifest.keys() != {"checks"}
            or not isinstance(manifest["checks"], list) or len(manifest["checks"]) > 64):
        raise ValueError("Expected an Engineer check list of at most 64 checks.")
    checks = {}
    required = {"name", "run", "timeoutSeconds"}
    for row in manifest["checks"]:
        if (not isinstance(row, dict) or not required <= row.keys() <= required | {"network", "memoryMiB"}
                or not isinstance(row["run"], list)):
            raise ValueError("Expected name, run and timeoutSeconds, with optional network and memoryMiB.")
        check = Check(row["name"], tuple(row["run"]), row["timeoutSeconds"], row.get("network", False),
                      row.get("memoryMiB", DEFAULT_MEMORY_MIB))
        if check.name in checks:
            raise ValueError("Duplicate Engineer check name.")
        checks[check.name] = check
    return tuple(checks.values())


def check_root(worktree):
    """Absolute path visible to a check, including the paired mount namespace."""
    return Path("/mnt/engineer-worktree") if worktree.is_relative_to(UPDATE_SCRATCH) else worktree


def _unit_properties(check, worktree, private_copy=False, writable=None):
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
        # Exclude host service sockets even when a check is allowed Internet access.
        "TemporaryFileSystem=/run:ro /dev/shm:mode=1777,size=256M" + (" /mnt:ro" if paired else "")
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
    if check.network:
        # DynamicUser is outside the fleet's officer-UID egress policy.
        properties += (f"IPAddressDeny={PRIVATE_NETWORKS}",)
    return properties


class _Log:
    def __init__(self):
        self.digest = hashlib.sha256()
        self.tail = bytearray()

    def append(self, chunk):
        self.digest.update(chunk)
        self.tail.extend(chunk)
        del self.tail[:-LIMIT]

    def text(self):
        # Replacing invalid bytes must not expand the retained UTF-8 tail beyond the limit.
        return self.tail.decode("utf-8", "replace").encode("utf-8")[-LIMIT:].decode("utf-8", "ignore")


def run_check(check: Check, worktree: Path, *, allow_network=False, private_copy=False, writable=None, spawn=subprocess.Popen,
              run=command) -> CheckReceipt:
    """Run from a trusted supervisor, not sudo. The caller provisions an isolated
    checkout writable by the dynamic user and includes no credentials in it.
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
    """
    worktree = worktree.resolve(strict=True)
    paired = worktree != UPDATE_SCRATCH and worktree.is_relative_to(UPDATE_SCRATCH)
    if (worktree == UPDATE_SCRATCH or worktree == Path("/") or not worktree.is_dir() or not WORKTREE.fullmatch(str(worktree))
            or not paired and any(worktree.is_relative_to(path) for path in (*HIDDEN, "/dev", "/tmp", "/run", "/var/tmp"))):
        raise ValueError("Engineer checks need an accessible, dedicated worktree.")
    if writable is not None:
        writable = Path(os.path.normpath(worktree / writable))
        if writable == worktree or not writable.is_relative_to(worktree):
            raise ValueError("A writable projection must be a directory inside the worktree.")
    if check.network and allow_network is not True:
        raise ValueError("Network access for this Engineer check was not authorised.")

    source = str(check_root(worktree))
    command_line = ("/bin/sh", "-c", COPY_IN, source, *check.run) if private_copy else check.run
    argv = ("/usr/bin/env", "-i", "--", "HOME=/dev/shm", "TMPDIR=/dev/shm", "LANG=C.UTF-8", f"PATH={ENGINEER_PATH}",
            *command_line)
    log = _Log()
    outcome = run_transient("subspace-engineer-check", _unit_properties(check, worktree, private_copy, writable), argv,
                            check.timeout_seconds, spawn=spawn, run=run, capture=log.append)
    return CheckReceipt.of(check.name, outcome, tail=log.text(), sha256=log.digest.hexdigest())
