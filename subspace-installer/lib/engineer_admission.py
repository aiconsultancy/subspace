"""Write the local Engineer admission grant under the installer lock; the listener never imports this module."""

import argparse
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, fields
from enum import Enum, auto
import json
import os
from pathlib import Path
import stat
import sys

from agent_files import MAX_BYTES, private_file, write_private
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
        require(accounts.owns(0, name), "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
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


class Publication(Enum):
    Skip = auto()
    Retain = auto()
    Fresh = auto()


def publication_plan(users, reapply, *, present, guarded):
    if users is None or reapply:
        return Publication.Retain if present or guarded else Publication.Skip
    return Publication.Fresh


def retained_requests(users, current, accounts):
    return {uid: name for uid, name in narrow(users, current).items() if accounts.owns(uid, name)}


def check_eligible(requests, hosts):
    if not requests.keys() & hosts.service_uids():
        return
    roles = [(set(hosts.registered.values()) | set(hosts.fleet.values()) | set(hosts.proxies.values()),
              "Fleet service and model proxy UIDs cannot be Engineer request users.")]
    roles.extend(({uid}, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
                 for user, uid in hosts.overlays.items())
    roles.append((set(hosts.gateway.values()), "The loopbackGateway account cannot be an Engineer request user."))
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
        durable_file.write_durable(path, grant.encode(requests), grant.MODE)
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
        return grant.file_matches(path, requests or None)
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
                guard_or_delete(self.path)
            self.current = narrow(frozenset(), self.current)
        if verified:
            check_eligible(verified, hosts)

    def check_requests(self, users, hosts, *, reapply):
        if users is None:
            return
        requests = (retained_requests(users, self.current, self._accounts) if reapply else fresh(users, self._accounts))
        self.check_grant(requests, hosts)

    @staticmethod
    def check_grant(requests, hosts):
        if requests:
            check_eligible(requests, hosts)
            try:
                grant.encode(requests)
            except ValueError:
                raise Invalid("The local Engineer request grant cannot be written: it must fit "
                              f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None

    def publication(self, users, plan, stage, *, state):
        if plan is Publication.Skip:
            return
        if plan is Publication.Retain and not narrow(users, self.current):
            replace({}, self.path)
            return
        hosts = read_rendered_hosts(stage)
        require(people.registrations(state, strict=True) == hosts.registered,
                "The fleet's identity registry changed after render; rerun the installer.")
        for name, uid in hosts.passwd_bound():
            require(self._accounts.binds(name, uid), "A rendered service's passwd binding changed; rerun the installer.")
        for name, uid in hosts.proxies.items():
            require(self._accounts.matches(uid, name), "A rendered model proxy's canonical passwd binding changed; rerun the installer.")
        self.close_stale(hosts)
        match plan:
            case Publication.Retain:
                requests = retained_requests(users, self.current, self._accounts)
            case Publication.Fresh:
                requests = fresh(users, self._accounts)
        self.check_grant(requests, hosts)
        replace(requests, self.path)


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
                stack.enter_context(exclusive_lock(path))
                locked = True
            current = retained_file(path) if present or create else {}
            might_admit = any(uid != 0 for uid in current)
            yield Admission(path, current, locked=locked, accounts=accounts)
        except BaseException:
            if lock and might_admit and not confirmed_guard(path):
                try:
                    if locked:
                        guard_or_delete(path)
                    else:
                        raise_publication_guard(path)  # Cannot delete a grant while the listener holds its lock.
                except Exception as error:
                    report_close_failure(error)
            raise


def report_close_failure(error):
    print(f"subspace-fleet: Could not close non-root Engineer admissions: {error}", file=sys.stderr)


def close_admission(path):
    """After an identity or publication-input error, try to close retained non-root admission without masking it."""
    try:
        if grant_present(path) and not confirmed_guard(path):
            with exclusive_lock(path):
                try:
                    current = grant.read_file(path) or {}
                except ValueError:
                    return  # Invalid contents cannot admit anyone.
                except OSError:
                    # The locked grant might still admit. Keep the deletion fallback if the marker cannot be raised.
                    guard_or_delete(path)
                    return
                if any(current):
                    guard_or_delete(path)
    except Exception:
        try:
            raise_publication_guard(path)
        except Exception as error:
            report_close_failure(error)


def read_private_json(path):
    """Read an installer-staged input through a private, root-owned regular file."""
    try:
        return json.loads(private_file(path, owner=grant.OWNER).decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        raise Invalid("Cannot read the private staged Engineer admission inputs.") from None


def private_json(name, data):
    """Encode UTF-8 JSON within the same private file size limit the readers enforce."""
    text = json.dumps(data, indent=2, ensure_ascii=True) + "\n"
    require(len(text.encode("utf-8")) <= MAX_BYTES, f"The staged {name} exceeds {MAX_BYTES} bytes.")
    return text


def narrow_config(config, path):
    reason = None
    try:
        fleet = read_private_json(config)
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
    write_private(stage / RENDERED_UIDS, private_json(RENDERED_UIDS, asdict(hosts.identities)).encode())


def read_rendered_hosts(stage):
    data = read_private_json(stage / RENDERED_UIDS)
    error = "Invalid staged Engineer exclusions from render."
    require(isinstance(data, dict) and data.keys() == {field.name for field in fields(people.ServiceIdentities)}, error)
    require(all(isinstance(group, dict) and all(LINUX_USER.fullmatch(name) and grant.valid_uid(uid)
                                               for name, uid in group.items()) for group in data.values()), error)
    require(len(data["gateway"]) <= 1, error)
    return people.ServiceIdentities(**data)


def publish_stage(stage, *, reapply, state, path):
    try:
        fleet = read_private_json(stage / "fleet.json")
        require(isinstance(fleet, dict), "The staged fleet must be an object.")
        users = policy(fleet.get("engineer", {}))
        plan = publication_plan(users, reapply, present=grant_present(path), guarded=grant.guarded(path))
    except BaseException:
        close_admission(path)
        raise
    with pinned(path, create=plan is not Publication.Skip) as admission:
        admission.publication(users, plan, stage, state=state)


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
