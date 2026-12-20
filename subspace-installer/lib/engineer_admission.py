"""Write the local Engineer admission grant under the installer lock; the listener never imports this module."""

import argparse
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import dataclass, replace as update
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
RENDERED_UIDS = "engineer-rendered-uids.json"


def policy(section):
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    return (frozenset(linux_users(section.get("requestUsers", []), "engineer.requestUsers"))
            if boolean(section.get("enabled", False)) else None)


@dataclass(frozen=True)
class AdmissionInput:
    users: frozenset[str] | None
    hosts: people.HostInputs

    def to_json(self):
        return {"users": None if self.users is None else sorted(self.users), "proxies": list(self.hosts.proxies),
                "overlays": list(self.hosts.overlays), "gateway": self.hosts.gateway}

    @classmethod
    def from_json(cls, data):
        require(isinstance(data, dict) and data.keys() == {"users", "proxies", "overlays", "gateway"},
                "Invalid staged Engineer admission inputs.")
        users, gateway = data["users"], data["gateway"]
        if gateway is not None:
            checked_name(gateway, LINUX_USER, "loopbackGateway.user")
        require(isinstance(data["overlays"], list), "Invalid staged site overlay accounts.")
        proxies = tuple(linux_users(data["proxies"], "model proxy accounts"))
        overlays = tuple(checked_name(name, LINUX_USER, "site overlay account") for name in data["overlays"])
        return cls(None if users is None else frozenset(linux_users(users, "engineer.requestUsers")),
                   people.HostInputs(proxies, overlays, gateway))


def admission_input(engineer, host_inputs):
    return AdmissionInput(engineer["requestUsers"] if engineer else None, host_inputs)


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
    if not reapply:
        return fresh(users, accounts)
    return {uid: name for uid, name in narrow(users, current).items() if accounts.owns(uid, name)}


def check_eligible(requests, hosts):
    roles = [(hosts.registered | hosts.proxies, "Fleet service and model proxy UIDs cannot be Engineer request users.")]
    roles.extend(({uid}, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
                 for user, uid in hosts.overlays.items())
    if hosts.gateway is not None:
        roles.append(({hosts.gateway.pw_uid}, "The loopbackGateway account cannot be an Engineer request user."))
    for uids, reason in roles:
        require(not requests.keys() & uids, reason)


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
        return grant.effective(path) or {}
    except ValueError:
        return {}  # Invalid contents are not an admission the listener could use.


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


def confirmed_guard(path):
    """The listener treats uncertainty as guarded; an install needs proof that the marker is present."""
    try:
        grant.guard_path(path).lstat()
    except OSError:
        return False
    return True


def guard_or_delete(path):
    """With the exclusive lock held, close non-root admission even if the guard cannot be written."""
    try:
        raise_publication_guard(path)
    except OSError:
        write_grant({}, path)
        return False
    return True


def unchanged(requests, path):
    try:
        return grant.read_file(path) == (requests or None)
    except ValueError:
        return False


def replace(requests, path):
    """Publish a changed grant under the exclusive lock and keep it guarded until finalisation."""
    if unchanged(requests, path):
        return
    if not guard_or_delete(path):
        raise Invalid("Could not raise the Engineer request publication guard; the grant was deleted.")
    try:
        write_grant(requests, path)
    except OSError:
        raise Invalid("Could not finish publishing the Engineer request grant; non-root admissions remain closed.") from None


class Admission:
    """A pinned grant and one phase's passwd lookups."""

    def __init__(self, path, current, *, locked):
        self.path, self.current, self.locked = path, current, locked
        self._accounts = people.Accounts()

    def decide(self, host_inputs, users=None, *, reapply=False, state, strict):
        """Resolve one phase's hosts, check retained users, and return the proposed grant alongside the hosts."""
        hosts = people.resolve(host_inputs, state=state, strict=strict, accounts=self._accounts)
        self._check_retained(hosts)
        return hosts, self.requests(users, hosts, reapply=reapply)

    def _check_retained(self, hosts):
        retained = {uid: name for uid, name in self.current.items() if uid != 0}
        verified = {uid: name for uid, name in retained.items() if self._accounts.matches(uid, name)}
        if verified != retained:
            # A stale identity is closed now, but a fresh install may name its replacement at publication.
            if self.locked:
                guard_or_delete(self.path)
            self.current = narrow(frozenset(), self.current)
        if verified:
            check_eligible(verified, hosts)

    def requests(self, users, hosts, *, reapply):
        if users is None:
            return {}
        requests = configured_requests(users, reapply=reapply, current=self.current, accounts=self._accounts)
        if requests:
            check_eligible(requests, hosts)
            try:
                grant.encode(requests)
            except ValueError:
                raise Invalid("The local Engineer request grant cannot be written: it must fit "
                              f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None
        return requests


@contextmanager
def pinned(path, *, lock=True, create=False):
    """Pin a real install's retained grant and fail closed on errors; a plan cannot change it.

    Callers keep Engineer preflight inside this boundary so an unreadable registration or failed sudo check cannot
    leave the old admission grant open. Dashboard operator and listener checks are independent of admission.
    """
    with ExitStack() as stack:
        might_admit, locked = True, False
        try:
            try:
                path.lstat()
            except FileNotFoundError:
                might_admit = False
            present = might_admit
            if lock and (present or create):
                stack.enter_context(exclusive_lock(path))
                locked = True
            current = retained_file(path) if present or create else {}
            might_admit = any(uid != 0 for uid in current)
            yield Admission(path, current, locked=locked)
        except BaseException:
            if lock and might_admit and not confirmed_guard(path):
                if locked:
                    guard_or_delete(path)
                else:
                    raise_publication_guard(path)  # Cannot delete a grant while the listener still holds its lock.
            raise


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
    with pinned(path) as admission:
        if admission.locked:
            names = users if reason is None else frozenset()
            requests = narrow(names, admission.current)
            if not unchanged(requests, path):
                write_grant(requests, path)
    if reason is None:
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


def record_rendered_hosts(stage, hosts):
    data = {"uids": sorted(hosts.service_uids), "bindings": hosts.bindings}
    durable_file.write_durable(stage / RENDERED_UIDS, json.dumps(data, sort_keys=True) + "\n", 0o600)


def read_rendered_hosts(stage):
    data = read_private_json(stage / RENDERED_UIDS)
    error = "Invalid staged Engineer exclusions from render."
    require(isinstance(data, dict) and data.keys() == {"uids", "bindings"}, error)
    uids, bindings = data["uids"], data["bindings"]
    require(isinstance(uids, list) and all(map(grant.valid_uid, uids)) and isinstance(bindings, dict)
            and all(LINUX_USER.fullmatch(name) and grant.valid_uid(uid) for name, uid in bindings.items()), error)
    require(set(bindings.values()) <= set(uids), error)
    return set(uids), bindings


def publish_stage(stage, *, reapply, state, path):
    with pinned(path) as existing:
        data = AdmissionInput.from_json(read_private_json(stage / REQUEST_INPUT))
        no_grant_to_update = not existing.locked and not grant.guarded(path) and (data.users is None or reapply)
        if no_grant_to_update:
            return  # A fresh disabled install or retain-only reapply needs no lock or host lookups.
        with (nullcontext(existing) if existing.locked else pinned(path, create=True)) as admission:
            requests = {}
            if not (data.users is None or (reapply and not admission.current)):
                activated, bindings = read_rendered_hosts(stage)
                # The render's named bindings and the current registry must both still exclude service identities.
                current = update(data.hosts, services=tuple(bindings))
                hosts, requests = admission.decide(current, data.users, state=state, strict=True, reapply=reapply)
                require(hosts.bindings == bindings, "A rendered service's passwd binding changed; rerun the installer.")
                require(not requests.keys() & activated,
                        "A UID used by this install's rendered roles cannot request Engineer work.")
            replace(requests, path)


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
