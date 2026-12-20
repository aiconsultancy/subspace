"""Read and run repository checks in a disposable, unprivileged worktree."""

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import stat
import subprocess
import time
from uuid import uuid4

from engineer_model import ENGINEER_PATH
from engineer_systemd import SYSTEMCTL


LIMIT = 64 * 1024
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


def _unit_args(check, worktree, unit):
    properties = (
        "DynamicUser=yes", "NoNewPrivileges=yes", "CapabilityBoundingSet=",
        "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "PrivateDevices=yes",
        "ProtectProc=invisible", "ProtectKernelTunables=yes", "ProtectKernelModules=yes",
        "ProtectControlGroups=yes", "RestrictNamespaces=yes", "RestrictSUIDSGID=yes",
        "KillMode=control-group", "TimeoutStopSec=5s", "UMask=0077", "TasksMax=256",
        f"MemoryMax={check.memory_mib}M", "MemorySwapMax=0",
        # On systemd 252 the mandatory PrivateTmp mounts take precedence over
        # same-path tmpfs mounts. Keep those read-only and bound TMPDIR separately.
        "ReadOnlyPaths=/tmp /var/tmp",
        # Exclude host service sockets even when a check is allowed Internet access.
        "TemporaryFileSystem=/run:ro /dev/shm:mode=1777,size=256M",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
        "InaccessiblePaths=" + " ".join(f"-{path}" for path in HIDDEN),
        f"ReadWritePaths={worktree}", f"WorkingDirectory={worktree}",
        f"RuntimeMaxSec={check.timeout_seconds}s", f"PrivateNetwork={'no' if check.network else 'yes'}",
    )
    if check.network:
        # DynamicUser is outside the fleet's officer-UID egress policy.
        properties += (f"IPAddressDeny={PRIVATE_NETWORKS}",)
    # ExecStart's $$ escape keeps argv literal, including on Debian 12's systemd 252.
    literal_argv = tuple(arg.replace("$", "$$") for arg in check.run)
    return ("/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect",
            f"--unit={unit}", *(f"--property={prop}" for prop in properties), "--",
            "/usr/bin/env", "-i", "--", "HOME=/dev/shm", "TMPDIR=/dev/shm", "LANG=C.UTF-8", f"PATH={ENGINEER_PATH}",
            *literal_argv)


class _Log:
    def __init__(self):
        self.digest = hashlib.sha256()
        self.tail = bytearray()
        self.environment = False
        self.conflict = False

    def append(self, chunk):
        self.digest.update(chunk)
        text = (self.tail[-128:] + chunk).lower()
        self.environment |= any(phrase in text for phrase in (
            b"no such file or directory", b"command not found", b"connection refused",
            b"network is unreachable", b"temporary failure in name resolution", b"operation not permitted",
        ))
        self.conflict |= bool(re.search(rb"(?:^|\n)(?:<{7} |>{7} )", text))
        self.tail.extend(chunk)
        del self.tail[:-LIMIT]

    def failure(self, code, timed_out):
        if not code:
            return None
        if timed_out or code in (125, 126, 127) or self.environment:
            return "environment"
        return "conflict-residue" if self.conflict else "test"

    def text(self):
        # Replacing invalid bytes must not expand the retained UTF-8 tail beyond the limit.
        return self.tail.decode("utf-8", "replace").encode("utf-8")[-LIMIT:].decode("utf-8", "ignore")


def _collect(argv, log, timeout, *, spawn):
    deadline = time.monotonic() + timeout
    with spawn(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
               env={"PATH": ENGINEER_PATH, "LANG": "C.UTF-8"}) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise subprocess.TimeoutExpired(argv, timeout)
                    chunk = os.read(child.stdout.fileno(), 8192)
                    if not chunk:
                        break
                    log.append(chunk)
            return child.wait(timeout=max(0, deadline - time.monotonic()))
        except BaseException:
            child.kill()
            raise


def run_check(check: Check, worktree: Path, *, allow_network=False, spawn=subprocess.Popen, stop=subprocess.run) -> dict:
    """Run from a trusted supervisor, not sudo. The caller provisions an isolated
    checkout writable by the dynamic user and includes no credentials in it.
    Worktree writes must be bounded by a caller-provisioned quota or dedicated
    size-limited filesystem. The unit caps its private temporary filesystems,
    not allocations on the existing filesystem backing ReadWritePaths.
    """
    worktree = worktree.resolve(strict=True)
    if (worktree == Path("/") or not worktree.is_dir() or not WORKTREE.fullmatch(str(worktree))
            or any(worktree.is_relative_to(path) for path in (*HIDDEN, "/dev", "/tmp", "/run", "/var/tmp"))):
        raise ValueError("Engineer checks need an accessible, dedicated worktree.")
    if check.network and allow_network is not True:
        raise ValueError("Network access for this Engineer check was not authorised.")

    unit = f"subspace-engineer-check-{uuid4().hex}.service"
    argv = _unit_args(check, worktree, unit)
    start = time.monotonic()
    log = _Log()
    timed_out = False
    try:
        # RuntimeMaxSec stops the unit; this deadline also bounds a stalled systemd-run client.
        code = _collect(argv, log, check.timeout_seconds + 15, spawn=spawn)
    except OSError:
        code = 125
    except subprocess.TimeoutExpired:
        code, timed_out = 124, True
        try:
            stop((SYSTEMCTL, "stop", "--", unit), timeout=10, stdin=subprocess.DEVNULL,
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass  # The unit still has its own independent deadline.
    elapsed = time.monotonic() - start
    timed_out |= bool(code and elapsed >= check.timeout_seconds)
    return {"name": check.name, "exitCode": code, "durationSeconds": round(elapsed, 3),
            "tail": log.text(), "sha256": log.digest.hexdigest(),
            "failure": log.failure(code, timed_out)}
