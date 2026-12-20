"""Local Engineer admissions. The installer can narrow them before importing the fleet runtime."""

from functools import cache
import json
import os
from pathlib import Path
import pwd
import sys

import durable_file
import engineer_grant
from fleet_validate import Invalid, boolean, linux_users, require

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.


def policy(section) -> frozenset[str] | None:
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    if not boolean(section.get("enabled", False)):
        return None
    return frozenset(linux_users(section.get("requestUsers", []), "engineer.requestUsers"))


def narrow(users, *, path):
    """Keep UID 0 and matching names without consulting passwd, or nobody when off."""
    return {} if users is None else {uid: name for uid, name in engineer_grant.effective(path).items()
                                    if uid == 0 or name in users}


class Accounts:
    """One phase's lookups, shared by requests and service exclusions."""

    def __init__(self):
        self.by_name = cache(pwd.getpwnam)
        self.by_uid = cache(pwd.getpwuid)


def root_name(accounts):
    try:
        name = accounts.by_uid(0).pw_name
        require(accounts.by_name(name).pw_uid == 0, "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts=None):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    if users is None:
        return {}
    accounts = accounts or Accounts()
    granted = {0: root_name(accounts)}
    for user in sorted(users - {granted[0]}):
        try:
            uid = accounts.by_name(user).pw_uid
            require(accounts.by_uid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return granted


def retained(users, *, path, accounts):
    """A reapply can keep a still-current pair, never transfer it to a new UID or name."""
    grant = {}
    for uid, name in narrow(users, path=path).items():
        try:
            if accounts.by_uid(uid).pw_name == name and accounts.by_name(name).pw_uid == uid:
                grant[uid] = name
        except KeyError:
            continue
    return grant


def publish(grant, path):
    """Durably replace the grant, or remove it when it grants nobody."""
    if grant:
        durable_file.write_durable(path, engineer_grant.encode(grant), 0o644)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        durable_file.sync_directory(path.parent)


def configured_requests(users, *, reapply, path, accounts):
    names = None if users is None else frozenset(users)
    return retained(names, path=path, accounts=accounts) if reapply else fresh(names, accounts)


def commit_request_grant(requests, *, path, state):
    """Under the install lock, keep non-root admissions closed until the whole publication succeeds."""
    guard = engineer_grant.guard_path(path)
    try:
        durable_file.write_durable(guard, "", 0o644)
    except (OSError, KeyboardInterrupt):
        raise Invalid("Could not raise the Engineer request publication guard; no new grant was published.") from None
    try:
        publish(requests, path)
        (state / "pending-fleet-checkouts").unlink(missing_ok=True)
        (state / "pending").unlink(missing_ok=True)
        durable_file.sync_directory(state)
        # No fallible work after reopening admission. A crash that brings the marker back only denies requests.
        guard.unlink()
    except (OSError, KeyboardInterrupt):
        raise Invalid("Could not finish publishing the Engineer request grant; non-root admissions remain closed.") from None


def main(args):
    if not (len(args) == 2 and args[0] == "narrow"):
        print("Usage: engineer_admission.py narrow CONFIG", file=sys.stderr)
        return 2
    require(os.geteuid() == engineer_grant.OWNER, "Run the Engineer admission command as root.")
    path = engineer_grant.PATH
    try:
        config = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        require(isinstance(config, dict), "fleet must be an object.")
        users = policy(config.get("engineer", {}))
    except (Invalid, json.JSONDecodeError) as error:
        reason = str(error)
    except (OSError, ValueError, RecursionError):
        reason = "the fleet config could not be read as JSON"
    else:
        publish(narrow(users, path=path), path)
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    publish(narrow(frozenset(), path=path), path)
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
