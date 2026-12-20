"""Local Engineer admissions. The installer can narrow them before importing the fleet runtime."""

import json
import os
from pathlib import Path
import stat
import sys

import durable_file
import engineer_grant
from fleet_validate import Invalid, boolean, linux_users, require

INVALID_POLICY = 65  # EX_DATAERR: the grant was narrowed successfully, but the installer must stop.
STATE = Path("/var/lib/subspace-fleet")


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


def publish(grant, path):
    """Durably replace or remove the grant, under the exclusive admission lock."""
    if grant:
        durable_file.write_durable(path, engineer_grant.encode(grant), 0o644)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        durable_file.sync_directory(path.parent)


def commit_request_grant(requests, *, path):
    """Under the exclusive lock, publish a change; only durable finalisation clears the guard."""
    guard = engineer_grant.guard_path(path)
    if not requests and not (os.path.lexists(path) or engineer_grant.guarded(path)):
        return
    try:
        unchanged = engineer_grant.load(path) == (requests or None)
    except ValueError:
        unchanged = False
    if unchanged and not engineer_grant.guarded(path):
        return
    try:
        durable_file.write_durable(guard, "", 0o644)
    except (OSError, KeyboardInterrupt):
        raise Invalid("Could not raise the Engineer request publication guard; no new grant was published.") from None
    try:
        publish(requests, path)
    except (OSError, KeyboardInterrupt):
        raise Invalid("Could not finish publishing the Engineer request grant; non-root admissions remain closed.") from None


def non_root_grant(path):
    return {uid: name for uid, name in engineer_grant.effective(path).items() if uid != 0}


def close_admission(path):
    """Under the exclusive lock, fail closed on an ineligible or unverified retained grant."""
    try:
        durable_file.write_durable(engineer_grant.guard_path(path), "", 0o644)
    except OSError:
        publish({}, path)


def finish_request_grant(path):
    """Reopen admission after the installer durably cleared its pending markers."""
    if engineer_grant.guarded(path):
        with engineer_grant.admission_lock(path, exclusive=True):
            # No fallible work after reopening. A crash that brings the marker back only denies requests.
            engineer_grant.guard_path(path).unlink(missing_ok=True)


def read_private_json(path):
    """Read an installer-staged input through a private, root-owned regular file."""
    maximum = 1024 * 1024
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == engineer_grant.OWNER and not info.st_mode & 0o077)
            data = stream.read(maximum + 1)
        require(len(data) <= maximum)
        return json.loads(data.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        raise Invalid("Cannot read the private staged Engineer admission inputs.") from None


def narrow_config(config, path):
    reason = None
    try:
        fleet = json.loads(Path(config).read_text(encoding="utf-8"))
        require(isinstance(fleet, dict), "fleet must be an object.")
        users = policy(fleet.get("engineer", {}))
    except (Invalid, json.JSONDecodeError) as error:
        reason = str(error)
    except (OSError, ValueError, RecursionError):
        reason = "the fleet config could not be read as JSON"
    if os.path.lexists(path):
        with engineer_grant.admission_lock(path, exclusive=True):
            names = users if reason is None else frozenset()
            narrowed = narrow(names, path=path)
            try:
                unchanged = not engineer_grant.guarded(path) and engineer_grant.load(path) == narrowed
            except ValueError:
                unchanged = False
            if not unchanged:
                publish(narrowed, path)
    if reason is None:
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


def main(args, *, state=None):
    require(os.geteuid() == engineer_grant.OWNER, "Run the Engineer admission command as root.")
    path = engineer_grant.PATH
    if len(args) == 2 and args[0] == "narrow":
        return narrow_config(args[1], path)
    if args == ["finish"]:
        finish_request_grant(path)
        return 0
    if args[:1] == ["publish"]:
        from engineer_request_install import grant_requests  # The bootstrap narrowing path needs no host resolver.
        grant_requests(args[1:], state=STATE if state is None else state, path=path)
        return 0
    print("Usage: engineer_admission.py narrow CONFIG | publish STAGE [--reapply] | finish", file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Invalid as error:
        sys.exit(f"subspace-fleet: {error}")
    except (OSError, ValueError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
