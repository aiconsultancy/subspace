"""Local Engineer admissions. The installer can narrow them before importing the fleet runtime."""

import json
import os
from pathlib import Path
import pwd
import sys

import durable_file
import engineer_grant
from fleet_validate import Invalid, linux_users, require

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.


def policy(section) -> frozenset[str] | None:
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    enabled = section.get("enabled", False)
    require(type(enabled) is bool, "Expected true or false.")
    if not enabled:
        return None
    return frozenset(linux_users(section.get("requestUsers", []), "engineer.requestUsers"))


def narrow(users, *, path=None):
    """Keep UID 0 and matching names without consulting passwd, or nobody when off."""
    return {} if users is None else {uid: name for uid, name in engineer_grant.effective(path).items()
                                    if uid == 0 or name in users}


def root_name():
    try:
        name = pwd.getpwuid(0).pw_name
        require(pwd.getpwnam(name).pw_uid == 0, "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    if users is None:
        return {}
    granted = {0: root_name()}
    for user in sorted(users - {granted[0]}):
        try:
            uid = pwd.getpwnam(user).pw_uid
            require(pwd.getpwuid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return granted


def retained(users, *, path=None):
    """A reapply can keep a still-current pair, never transfer it to a new UID or name."""
    grant = {}
    for uid, name in narrow(users, path=path).items():
        try:
            if pwd.getpwuid(uid).pw_name == name and pwd.getpwnam(name).pw_uid == uid:
                grant[uid] = name
        except KeyError:
            continue
    return grant


def publish(grant, path=None):
    """Durably replace the grant, or remove it when it grants nobody."""
    path = engineer_grant.PATH if path is None else path
    if grant:
        durable_file.write_durable(path, engineer_grant.encode(grant), 0o644)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        durable_file.sync_directory(path.parent)


def main(args):
    if args != ["root-only"] and not (len(args) == 2 and args[0] == "narrow"):
        print("Usage: engineer_admission.py narrow CONFIG | root-only", file=sys.stderr)
        return 2
    require(os.geteuid() == engineer_grant.OWNER, "Run the Engineer admission command as root.")
    if args == ["root-only"]:
        publish(narrow(frozenset()))
        return 0
    try:
        config = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        require(isinstance(config, dict), "fleet must be an object.")
        users = policy(config.get("engineer", {}))
    except (Invalid, json.JSONDecodeError) as error:
        reason = str(error)
    except (OSError, ValueError, RecursionError):
        reason = "the fleet config could not be read as JSON"
    else:
        publish(narrow(users))
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    publish(narrow(frozenset()))
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
