"""Local Engineer admissions. The installer can narrow them before importing the fleet runtime."""

import json
import os
from pathlib import Path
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
    """Publish a changed grant behind the guard, which the installer clears only after durable finalisation."""
    guard = engineer_grant.guard_path(path)
    if not requests and not (os.path.lexists(path) or engineer_grant.guarded(path)):
        return
    with engineer_grant.admission_lock(path, exclusive=True):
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


def finish_request_grant(path):
    """Reopen admission after the installer durably cleared its pending markers."""
    if engineer_grant.guarded(path):
        with engineer_grant.admission_lock(path, exclusive=True):
            # No fallible work after reopening. A crash that brings the marker back only denies requests.
            engineer_grant.guard_path(path).unlink(missing_ok=True)


def main(args):
    if not (len(args) == 2 and args[0] == "narrow"):
        print("Usage: engineer_admission.py narrow CONFIG", file=sys.stderr)
        return 2
    require(os.geteuid() == engineer_grant.OWNER, "Run the Engineer admission command as root.")
    path = engineer_grant.PATH
    reason = None
    try:
        config = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        require(isinstance(config, dict), "fleet must be an object.")
        users = policy(config.get("engineer", {}))
    except (Invalid, json.JSONDecodeError) as error:
        reason = str(error)
    except (OSError, ValueError, RecursionError):
        reason = "the fleet config could not be read as JSON"
    if os.path.lexists(path):
        with engineer_grant.admission_lock(path, exclusive=True):
            publish(narrow(users if reason is None else frozenset(), path=path), path)
    if reason is None:
        return 0
    print(f"subspace-fleet: Invalid Engineer request policy: {reason}", file=sys.stderr)
    print("subspace-fleet: Retained at most root; stopping the installation.", file=sys.stderr)
    return INVALID_POLICY


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError):
        sys.exit("subspace-fleet: Could not update the local Engineer request grant.")
