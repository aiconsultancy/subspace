"""Installed boundary for the update planner, separate from the repair worker."""

import argparse
from enum import Enum
import hashlib
from pathlib import Path
import sys

from engineer_model import APP, SUDO, UPDATE
from engineer_systemd import SYSTEMCTL, command
from engineer_trust import read_trusted
from payload import MANIFEST
from payload_manifest import parse_manifest

UPDATE_ENABLED = False  # Groundwork only: installed units and requests use the same release gate.


class Submission(str, Enum):
    QUEUED = "queued"
    UNAVAILABLE = "unavailable"
    UNCONFIRMED = "unconfirmed"


def planner(app=APP):
    """The planner's one installed entry point: `check --config <engineer.json>`."""
    return app / "lib/engineer_update_runner.py"


def installed_planner(app=APP, *, owners=frozenset({0})):
    """A leftover executable is not part of this payload unless its protected manifest proves its bytes."""
    manifest, why = read_trusted(app / "lib" / MANIFEST, owners)
    if why or manifest is None:
        return False
    try:
        hashes, absent = parse_manifest(manifest)
    except ValueError:
        return False
    path = planner(app).relative_to(app).as_posix()
    if path in absent or path not in hashes:
        return False
    text, why = read_trusted(planner(app), owners)
    return why is None and text is not None and hashlib.sha256(text.encode()).hexdigest() == hashes[path]


def ready(app, *, enabled):
    return enabled and installed_planner(app)


def request_update(app=APP, *, run=command):
    """Report systemd admission, without claiming a plan ran or finished."""
    if not ready(app, enabled=UPDATE_ENABLED):
        return Submission.UNAVAILABLE
    result = run(*SUDO, "--", SYSTEMCTL, "start", "--no-block", "--", UPDATE)
    # A nonzero client exit cannot prove that PID 1 did not queue the job.
    return Submission.UNCONFIRMED if result.returncode else Submission.QUEUED


def main(argv=None):
    parser = argparse.ArgumentParser(description="Check update preparation readiness.", allow_abbrev=False)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--enabled", action="store_true")
    args = parser.parse_args(argv)
    return 0 if ready(args.app, enabled=args.enabled) else 1


if __name__ == "__main__":
    sys.exit(main())
