"""Write the local Engineer admission grant under the installer lock; the listener never imports this module."""

import argparse
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from functools import cache
import json
import os
from pathlib import Path
import stat
import sys

import durable_file
import engineer_grant as grant
from engineer_model import STATE
from fleet_validate import LINUX_USER, Invalid, boolean, checked_name, linux_users, require
import people

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.
REQUEST_INPUT = "engineer-admission.json"


def policy(section):
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    return (frozenset(linux_users(section.get("requestUsers", []), "engineer.requestUsers"))
            if boolean(section.get("enabled", False)) else None)


@dataclass(frozen=True)
class AdmissionInput:
    users: tuple[str, ...] | None
    proxies: tuple[str, ...]
    overlays: tuple[str, ...]
    gateway: str | None

    def to_json(self):
        return {"users": None if self.users is None else list(self.users), "proxies": list(self.proxies),
                "overlays": list(self.overlays), "gateway": self.gateway}

    @classmethod
    def from_json(cls, data):
        require(isinstance(data, dict) and data.keys() == {"users", "proxies", "overlays", "gateway"},
                "Invalid staged Engineer admission inputs.")
        users, gateway = data["users"], data["gateway"]
        if gateway is not None:
            checked_name(gateway, LINUX_USER, "loopbackGateway.user")
        require(isinstance(data["overlays"], list), "Invalid staged site overlay accounts.")
        return cls(None if users is None else tuple(linux_users(users, "engineer.requestUsers")),
                   tuple(linux_users(data["proxies"], "model proxy accounts")),
                   tuple(checked_name(name, LINUX_USER, "site overlay account") for name in data["overlays"]), gateway)


def admission_input(engineer, hosts):
    return AdmissionInput(tuple(engineer["requestUsers"]) if engineer else None, hosts.proxies, hosts.overlays, hosts.gateway)


def root_name(accounts):
    try:
        name = accounts.by_uid(0).pw_name
        require(accounts.owns(0, name), "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    if users is None:
        return {}
    granted = {0: root_name(accounts)}
    for user in sorted(users - {granted[0]}):
        uid = people.linux_uid(user, "engineer.requestUsers", accounts)
        require(accounts.owns(uid, user),
                f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        granted[uid] = user
    return granted


def narrow(users, current):
    """Keep UID 0 and matching names without consulting passwd, or nobody when off."""
    return {} if users is None else {uid: name for uid, name in current.items() if uid == 0 or name in users}


def configured_requests(users, *, reapply, current, accounts):
    names = None if users is None else frozenset(users)
    if not reapply:
        return fresh(names, accounts)
    return {uid: name for uid, name in narrow(names, current).items() if accounts.owns(uid, name)}


def check_eligible(requests, hosts):
    require(not (requests.keys() & (hosts.registered | hosts.proxies)),
            "Fleet service and model proxy UIDs cannot be Engineer request users.")
    for user, uid in hosts.overlays.items():
        require(uid not in requests, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
    if hosts.gateway is not None:
        require(hosts.gateway.pw_uid not in requests,
                "The loopbackGateway account cannot be an Engineer request user.")
    try:
        grant.encode(requests)
    except ValueError:
        raise Invalid("The local Engineer request grant cannot be written: it must fit "
                      f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None


@contextmanager
def exclusive_lock(path):
    """Create or tighten the stable inode under its lock, never replacing it behind a listener."""
    fd = os.open(grant.lock_path(path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        require(grant.root_protected(info),
                "The Engineer admission lock is not a protected regular file owned by root.")
        grant.wait_for_lock(fd, path, exclusive=True)
        gid = grant.engineer_gid()
        if info.st_gid != gid or stat.S_IMODE(info.st_mode) != grant.LOCK_MODE:
            os.fchmod(fd, 0o600)
            os.fchown(fd, grant.OWNER, gid)
            os.fchmod(fd, grant.LOCK_MODE)
            os.fsync(fd)
        yield
    finally:
        os.close(fd)


def retained_file(path):
    """The current candidates for retention. At real checkpoints the exclusive lock pins this read."""
    try:
        current = grant.read_file(path) or {}
    except ValueError:
        return {}  # Invalid contents are not an admission the listener could use.
    return {uid: name for uid, name in current.items() if uid == 0} if grant.guarded(path) else current


def write_grant(requests, path):
    """Durably replace or remove the grant under the exclusive lock."""
    if requests:
        durable_file.write_durable(path, grant.encode(requests), 0o644)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        durable_file.sync_directory(path.parent)


def raise_publication_guard(path):
    durable_file.write_durable(grant.guard_path(path), "", 0o644)


def replace(requests, path, *, raise_guard):
    """Apply one change under the exclusive lock; leave any guard until installer finalisation."""
    try:
        if grant.read_file(path) == (requests or None):
            return
    except ValueError:
        pass
    if raise_guard:
        try:
            raise_publication_guard(path)
        except OSError:
            raise Invalid("Could not raise the Engineer request publication guard; no new grant was published.") from None
    try:
        write_grant(requests, path)
    except OSError:
        if raise_guard:
            raise Invalid("Could not finish publishing the Engineer request grant; non-root admissions remain closed.") from None
        raise


@contextmanager
def decision(path, accounts, resolve, *, reapply, lock=True, create=False):
    """Resolve policy and host identities, returning checked requests with the grant pinned for the caller.

    A plan never takes the writer lock or changes admission. Under the installer lock, only publication
    needs to create a grant that did not already exist. The resolver can omit hosts if it only revokes access.
    """
    present = os.path.lexists(path)
    with ExitStack() as stack:
        if lock and (present or create):
            stack.enter_context(exclusive_lock(path))
        might_admit = present
        try:
            current = retained_file(path) if present or create else {}
            non_root = {uid: name for uid, name in current.items() if uid != 0}
            might_admit = bool(non_root)
            users, hosts = resolve(current)
            if hosts is not None and non_root and lock:
                require(all(accounts.owns(uid, name) for uid, name in non_root.items()),
                        "Cannot verify a retained Engineer request identity.")
                check_eligible(non_root, hosts)
            requests = configured_requests(users, reapply=reapply, current=current, accounts=accounts)
            if requests:
                check_eligible(requests, hosts)
        except BaseException:
            if lock and might_admit:
                try:
                    raise_publication_guard(path)
                except OSError:
                    replace({}, path, raise_guard=False)
            raise
        yield requests, hosts


def read_private_json(path):
    """Read an installer-staged input through a private, root-owned regular file."""
    maximum = 1024 * 1024
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(grant.root_protected(info, mask=0o077))
            data = stream.read(maximum + 1)
        require(len(data) <= maximum)
        return json.loads(data.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        raise Invalid("Cannot read the private staged Engineer admission inputs.") from None


def narrow_config(config, path):
    reason = None
    try:
        fleet = json.loads(config.read_text(encoding="utf-8"))
        require(isinstance(fleet, dict), "fleet must be an object.")
        users = policy(fleet.get("engineer", {}))
    except (Invalid, json.JSONDecodeError) as error:
        reason = str(error)
    except (OSError, ValueError, RecursionError):
        reason = "the fleet config could not be read as JSON"
    if os.path.lexists(path):
        with exclusive_lock(path):
            names = users if reason is None else frozenset()
            replace(narrow(names, retained_file(path)), path, raise_guard=False)
    if reason is None:
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


def publish_stage(stage, *, reapply, state, path):
    @cache
    def staged():
        return AdmissionInput.from_json(read_private_json(stage / REQUEST_INPUT))

    if not os.path.lexists(path) and not grant.guarded(path) and (staged().users is None or reapply):
        return  # A fresh disabled install or retain-only reapply needs no lock or host lookups.
    accounts = people.Accounts()

    def resolve(current):
        data = staged()
        if data.users is None or reapply and not current:
            return data.users, None  # Revoking all access needs no account lookups.
        return data.users, people.resolve(people.HostInputs((), data.proxies, data.overlays, data.gateway),
                                          state=state, strict=True, accounts=accounts)

    with decision(path, accounts, resolve, reapply=reapply, create=True) as (requests, _):
        replace(requests, path, raise_guard=True)


def finish(path):
    """Reopen admission after the installer durably cleared its pending markers and cleaned up."""
    if grant.guarded(path):
        with exclusive_lock(path):
            # A crash that brings the marker back only denies requests.
            grant.guard_path(path).unlink(missing_ok=True)


def main(args, *, state=STATE):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("narrow", allow_abbrev=False).add_argument("config", type=Path)
    publish = commands.add_parser("publish", allow_abbrev=False)
    publish.add_argument("stage", type=Path)
    publish.add_argument("--reapply", action="store_true")
    commands.add_parser("finish", allow_abbrev=False)
    options = parser.parse_args(args)
    require(os.geteuid() == grant.OWNER, "Run the Engineer admission command as root.")
    if options.command == "narrow":
        return narrow_config(options.config, grant.PATH)
    if options.command == "publish":
        publish_stage(options.stage, reapply=options.reapply, state=state, path=grant.PATH)
    else:
        finish(grant.PATH)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Invalid as error:
        sys.exit(f"subspace-fleet: {error}")
    except (OSError, ValueError, KeyError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
    except KeyboardInterrupt:
        sys.exit(130)
