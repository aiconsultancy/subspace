"""Write the local Engineer admission grant under the installer lock; the listener never imports this module."""

import argparse
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import asdict, fields
from enum import Enum, auto
import os
from pathlib import Path
import stat
import sys
from typing import NoReturn

from agent_files import read_staged_json, staged_json_text, write_private
import durable_file
import engineer_grant as grant
from engineer_model import STATE
from fleet_validate import LINUX_USER, Invalid, boolean, linux_users, require
import people

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.
RENDERED_UIDS = "engineer-rendered-uids.json"


def policy(section):
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    return (frozenset(linux_users(section.get("requestUsers", []), "engineer.requestUsers"))
            if boolean(section.get("enabled", False)) else None)


def root_name(accounts):
    try:
        name = accounts.by_uid(0).pw_name
        require(accounts.matches(0, name), "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    granted = {0: root_name(accounts)}
    for user in sorted(users - {granted[0]}):
        uid = people.linux_uid(user, "engineer.requestUsers", accounts)
        require(accounts.matches(uid, user),
                f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        granted[uid] = user
    return granted


def narrow(users, current):
    """Keep UID 0 and matching names without consulting passwd, or nobody when off."""
    return {} if users is None else {uid: name for uid, name in current.items() if uid == 0 or name in users}


class Publication(Enum):
    Skip = auto()  # Nothing on disk to narrow or reopen.
    Clear = auto()  # Nothing to retain: delete any grant; finish() lifts any guard.
    Retain = auto()  # Reapply keeps the verified part of a grant on disk.
    Fresh = auto()  # An operator install resolves its policy afresh.


def publication_plan(users, reapply, *, present, guarded):
    if users is not None and not reapply:
        return Publication.Fresh
    if users is not None and present:
        return Publication.Retain
    return Publication.Clear if present or guarded else Publication.Skip


def retained_requests(users, current, accounts):
    return {uid: name for uid, name in narrow(users, current).items() if accounts.matches(uid, name)}


def check_eligible(requests, hosts):
    conflicts = hosts.conflict(requests)
    require(not conflicts.keys() & {"registered", "fleet", "proxies"},
            "Fleet service and model proxy UIDs cannot be Engineer request users.")
    if overlays := conflicts.get("overlays"):
        raise Invalid(f"A site's overlayUser {overlays[0]} shares a UID with an Engineer request user.")
    require("gateway" not in conflicts, "The loopbackGateway account cannot be an Engineer request user.")


def check_grant(requests, hosts):
    if requests:
        check_eligible(requests, hosts)
        try:
            grant.encode(requests)
        except ValueError:
            raise Invalid("The local Engineer request grant cannot be written: it must fit "
                          f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None


def non_root(requests):
    return any(uid != 0 for uid in requests)


@contextmanager
def exclusive_lock(path, *, listener=False):
    """Lock the stable inode, creating it if missing and never replacing it behind a listener. Only publication
    (listener) opens it to the Engineer's group: revocation and cleanup must work once that group is gone."""
    fd = os.open(grant.lock_path(path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        require(grant.root_protected(info),
                "The Engineer admission lock is not a protected regular file owned by root.")
        grant.wait_for_lock(fd, path, exclusive=True)
        if listener:
            open_to_listener(fd, info)
        elif stat.S_IMODE(info.st_mode) & ~grant.LOCK_MODE:
            os.fchmod(fd, stat.S_IMODE(info.st_mode) & grant.LOCK_MODE)  # Tighten a legacy mode; no group needed.
            os.fsync(fd)
        yield
    finally:
        os.close(fd)


def open_to_listener(fd, info):
    """Give the locked inode the group and mode the Engineer's listener requires."""
    gid = grant.engineer_gid()
    if info.st_gid != gid or stat.S_IMODE(info.st_mode) != grant.LOCK_MODE:
        os.fchmod(fd, 0o600)
        os.fchown(fd, grant.OWNER, gid)
        os.fchmod(fd, grant.LOCK_MODE)
        os.fsync(fd)


def retained_file(path):
    """The current candidates for retention. At real checkpoints the exclusive lock pins this read."""
    try:
        return grant.effective(path) or {}
    except ValueError:
        return {}  # Invalid contents are not an admission the listener could use.


def write_grant(requests, path):
    """Durably replace or remove the grant under the exclusive lock."""
    if requests:
        durable_file.write_durable(path, grant.encode(requests), grant.MODE)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        durable_file.sync_directory(path.parent)


def raise_publication_guard(path):
    durable_file.write_durable(grant.guard_path(path), "", 0o644)


def close(path, *, held):
    """Close non-root admission, using deletion only under the exclusive lock if the guard fails.

    Without a lock, skip a grant that cannot admit, and drain the handlers a raised guard leaves running; with a
    lock, the caller may be about to publish one. Return whether a durable guard (rather than deletion) is available
    for publication.
    """
    if not held and not might_admit(path):
        return False
    try:
        raise_publication_guard(path)
    except OSError:
        with nullcontext() if held else exclusive_lock(path):
            write_grant({}, path)
        return False
    if not held:
        drain_or_warn(path)
    return True


def drain_or_warn(path):
    """The shell's bounded drain after a durable guard: an unconfirmed drain is reported, never raised."""
    try:
        drain(path)
    except (OSError, KeyError):
        print("subspace-fleet: Non-root Engineer admissions are guarded; the handler drain could not be confirmed.",
              file=sys.stderr)


def unchanged(requests, path):
    try:
        return grant.file_matches(path, requests or None)
    except ValueError:
        return False


def replace(requests, path):
    """Publish a changed grant under the exclusive lock and keep it guarded until finalisation."""
    if unchanged(requests, path):
        return
    if not close(path, held=True):
        raise Invalid("Could not raise the Engineer request publication guard; the grant was deleted.")
    try:
        write_grant(requests, path)
    except OSError:
        raise Invalid("Could not finish publishing the Engineer request grant; non-root admissions remain closed.") from None


class Admission:
    """A pinned grant and one phase's passwd lookups."""

    def __init__(self, path, current, *, locked, accounts=None):
        self.path, self.current, self.locked = path, current, locked
        self._accounts = accounts or people.Accounts()

    def close_stale(self, hosts):
        """Close admission for stale requester bindings and check the remaining names against service exclusions."""
        retained = {uid: name for uid, name in self.current.items() if uid != 0}
        verified = {uid: name for uid, name in retained.items() if self._accounts.matches(uid, name)}
        if verified != retained:
            # A stale identity is closed now, but a fresh install may name its replacement at publication.
            if self.locked:
                close(self.path, held=True)
            self.current = narrow(frozenset(), self.current)
        if verified:
            check_eligible(verified, hosts)

    def check(self, users, hosts, *, reapply):
        self.close_stale(hosts)
        if users is None:
            return {}
        requests = (retained_requests(users, self.current, self._accounts) if reapply else fresh(users, self._accounts))
        check_grant(requests, hosts)
        return requests

    def verify_snapshot(self, stage, state):
        hosts = read_rendered_hosts(stage)
        require(people.registrations(state, strict=True) == hosts.registered,
                "The fleet's identity registry changed after render; rerun the installer.")
        for name, uid in hosts.passwd_bound():
            require(self._accounts.binds(name, uid), "A rendered service's passwd binding changed; rerun the installer.")
        for name, uid in hosts.proxies.items():
            require(self._accounts.matches(uid, name), "A rendered model proxy's canonical passwd binding changed; rerun the installer.")
        return hosts

    def publication(self, users, plan, stage, *, state):
        match plan:
            case Publication.Skip:
                return
            case Publication.Clear:
                requests = {}
            case Publication.Retain | Publication.Fresh:
                hosts = self.verify_snapshot(stage, state)
                requests = self.check(users, hosts, reapply=plan is Publication.Retain)
            case _:
                assert_never(plan)
        replace(requests, self.path)


def assert_never(plan: NoReturn) -> NoReturn:
    # typing.assert_never is new in Python 3.11.
    raise AssertionError(f"Unknown admission publication plan: {plan!r}")


def grant_present(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


@contextmanager
def pinned(path, *, lock=True, create=False, accounts=None):
    """Pin a real install's retained grant and fail closed on errors; a plan cannot change it."""
    with ExitStack() as stack:
        might_admit, locked = True, False
        try:
            present = might_admit = grant_present(path)
            if lock and (present or create):
                stack.enter_context(exclusive_lock(path, listener=create))
                locked = True
            current = retained_file(path) if present or create else {}
            might_admit = non_root(current)
            yield Admission(path, current, locked=locked, accounts=accounts)
        except BaseException:
            if lock and might_admit:
                preserve_error(path, held=locked)
            raise


def preserve_error(path, *, held):
    try:
        grant.guard_path(path).lstat()
    except OSError:
        pass  # An unreadable marker is not evidence that the earlier closure succeeded.
    else:
        # Do not replace a guard already in place after a failed publication, but drain what it left running.
        if not held:
            drain_or_warn(path)
        return
    try:
        close(path, held=held)
    except Exception as error:
        print(f"subspace-fleet: Could not close non-root Engineer admissions: {error}", file=sys.stderr)


@contextmanager
def close_on_failure(path, errors=BaseException):
    try:
        yield
    except errors:
        preserve_error(path, held=False)
        raise


def narrow_config(config, path):
    reason = None
    try:
        fleet = read_staged_json(config, owner=grant.OWNER)
        require(isinstance(fleet, dict), "fleet must be an object.")
        users = policy(fleet.get("engineer", {}))
    except Invalid as error:
        reason = str(error)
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
    write_private(stage / RENDERED_UIDS, staged_json_text(RENDERED_UIDS, asdict(hosts.identities)).encode())


def read_rendered_hosts(stage):
    data = read_staged_json(stage / RENDERED_UIDS, owner=grant.OWNER)
    error = "Invalid staged Engineer exclusions from render."
    require(isinstance(data, dict) and data.keys() == {field.name for field in fields(people.ServiceIdentities)}, error)
    require(all(isinstance(group, dict) and all(LINUX_USER.fullmatch(name) and grant.valid_uid(uid)
                                               for name, uid in group.items()) for group in data.values()), error)
    require(len(data["gateway"]) <= 1, error)
    return people.ServiceIdentities(**data)


def check_retained(path, hosts, *, accounts):
    """Close admission if the retained grant names a stale requester or overlaps hosts' service identities."""
    with pinned(path, accounts=accounts) as admission:
        admission.close_stale(hosts.identities)


def check_rendered(stage, hosts, path, *, accounts):
    """Before activation, check the retained grant against the services render stages, then record them for
    publication. New requesters are resolved only at publication."""
    check_retained(path, hosts, accounts=accounts)
    record_rendered_hosts(stage, hosts)


def publish_stage(stage, *, reapply, state, path):
    with close_on_failure(path):
        fleet = read_staged_json(stage / "fleet.json", owner=grant.OWNER)
        require(isinstance(fleet, dict), "The staged fleet must be an object.")
        users = policy(fleet.get("engineer", {}))
        plan = publication_plan(users, reapply, present=grant_present(path), guarded=grant.guarded(path))
    # A grant to clear is locked because it is present; Clear with nothing on disk needs no lock or Engineer group.
    with pinned(path, create=plan in {Publication.Retain, Publication.Fresh}) as admission:
        admission.publication(users, plan, stage, state=state)


def might_admit(path):
    """Whether the grant on disk could admit a non-root caller once the guard is lifted."""
    try:
        return non_root(grant.read_file(path) or {})
    except ValueError:
        return False  # Invalid contents cannot admit anyone.
    except OSError:
        return True  # An unreadable grant might.


def finish(path):
    """Reopen admission after the installer durably cleared its pending markers and cleaned up. Lifting a guard
    that reopens non-root admission is done under the exclusive lock, and undone before it is released if the lift
    cannot be made durable; a guard over at most root needs neither the lock nor the Engineer's group."""
    if not grant.guarded(path):
        return
    locked = might_admit(path)
    with exclusive_lock(path) if locked else nullcontext():
        guard = grant.guard_path(path)
        guard.unlink(missing_ok=True)
        try:
            durable_file.sync_directory(path.parent)
        except BaseException:
            if locked:
                close(path, held=True)  # Remove the grant if restoring the guard also fails.
            else:
                raise_publication_guard(path)
            raise


def drain(path):
    """Wait for existing handlers after the shell has durably raised the guard. Lock the existing protected inode
    only: never create it, and never consult the group database, which only the listener's check needs."""
    try:
        fd = os.open(grant.lock_path(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return  # Without a lock no handler can admit.
    try:
        if not grant.root_protected(os.fstat(fd)):
            raise grant.LockUnavailable("The Engineer admission lock is not a protected regular file owned by root")
        grant.wait_for_lock(fd, path, exclusive=True)
    finally:
        os.close(fd)


def main(args, *, state=STATE):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("narrow", allow_abbrev=False).add_argument("config", type=Path)
    publish = commands.add_parser("publish", allow_abbrev=False)
    publish.add_argument("stage", type=Path)
    publish.add_argument("--reapply", action="store_true")
    commands.add_parser("finish", allow_abbrev=False)
    commands.add_parser("drain", allow_abbrev=False)
    options = parser.parse_args(args)
    require(os.geteuid() == grant.OWNER, "Run the Engineer admission command as root.")
    if options.command == "narrow":
        return narrow_config(options.config, grant.PATH)
    if options.command == "publish":
        publish_stage(options.stage, reapply=options.reapply, state=state, path=grant.PATH)
    elif options.command == "finish":
        finish(grant.PATH)
    else:
        drain(grant.PATH)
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
