"""Local Engineer admissions. The installer can narrow them before importing the fleet runtime."""

import json
import os
from pathlib import Path
import pwd
import sys
import tempfile

import engineer_grant
from fleet_validate import LINUX_USER, Invalid, checked_name, require

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.


def policy(section) -> frozenset[str] | None:
    """The enabled request policy, or None when off. Check no unrelated fleet settings here."""
    require(isinstance(section, dict), "engineer must be an object.")
    enabled = section.get("enabled", False)
    require(type(enabled) is bool, "Expected true or false.")
    if not enabled:
        return None
    users = section.get("requestUsers", [])
    require(isinstance(users, list), "engineer.requestUsers must be an array.")
    names = frozenset(checked_name(user, LINUX_USER, "engineer.requestUsers Linux username") for user in users)
    require(all(not name.startswith("ss-") for name in names), "engineer.requestUsers cannot name fleet service users.")
    return names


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


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(grant, path=None):
    """Durably replace the grant, or remove it when it grants nobody."""
    path = engineer_grant.PATH if path is None else path
    if grant:
        write_grant(path, engineer_grant.encode(grant))
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        sync_directory(path.parent)


def write_grant(path, text):
    """The writer; the caller runs as the grant's owner."""
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(text)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
            stream.close()
            temporary.replace(path)
            sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def main(args):
    require(args in (["root-only"], ["revoke"]) or len(args) == 2 and args[0] == "narrow",
            "Expected narrow CONFIG, root-only or revoke.")
    require(os.geteuid() == engineer_grant.OWNER, "Run the Engineer admission command as root.")
    if args[0] != "narrow":
        publish(narrow(frozenset()) if args[0] == "root-only" else {})
        return 0
    try:
        config = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        require(isinstance(config, dict), "fleet must be an object.")
        users = policy(config.get("engineer", {}))
    except (OSError, ValueError, RecursionError):
        publish(narrow(frozenset()))
        print("subspace-fleet: Could not read the Engineer request policy; retained at most root.", file=sys.stderr)
        return INVALID_POLICY
    publish(narrow(users))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
