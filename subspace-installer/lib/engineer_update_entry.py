"""Installed boundary for the update planner, separate from the repair worker."""

from enum import Enum
import hashlib
import sys
import time

from engineer_model import APP, SUDO, UPDATE
from engineer_systemd import SYSTEMCTL, command
from engineer_trust import read_trusted
from payload_manifest import parse_manifest

FORGE_CREDENTIAL = "engineer-forge-token"
DECISIONS_CREDENTIAL = "engineer-decisions-key"
UPDATE_ENABLED = False  # Groundwork only: installed units and requests use the same release gate.
SURVEY_WAIT_SECONDS = 120


class Submission(str, Enum):
    QUEUED = "queued"
    UNAVAILABLE = "unavailable"
    UNCONFIRMED = "unconfirmed"


def planner(app=APP):
    """The planner's one installed entry point: `check --config <engineer.json>`."""
    return app / "lib/engineer_updates.py"


def installed_planner(app=APP, *, owners=frozenset({0})):
    """A leftover executable is not part of this payload unless its protected manifest proves its bytes."""
    manifest, why = read_trusted(app / "lib/installer-payload.sha256", owners)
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


def ready(app=APP):
    return UPDATE_ENABLED and installed_planner(app)


def request_update(app=APP, *, run=command):
    """Report systemd admission, without claiming a plan ran or finished."""
    if not ready(app):
        return Submission.UNAVAILABLE
    result = run(*SUDO, "--", SYSTEMCTL, "start", "--no-block", "--", UPDATE)
    # A nonzero client exit cannot prove that PID 1 did not queue the job.
    return Submission.UNCONFIRMED if result.returncode else Submission.QUEUED


def wait_for_survey(state_dir, since, *, latest, clock=time.monotonic, sleep=time.sleep):
    """Bound the wait for a result published at or after the requested survey's wall-clock threshold."""
    deadline = clock() + SURVEY_WAIT_SECONDS
    while True:
        result = latest(state_dir) or {}
        at = result.get("at")
        if type(at) is int and at >= since:
            return result
        remaining = deadline - clock()
        if remaining <= 0:
            return None
        sleep(min(1, remaining))


if __name__ == "__main__":
    sys.exit(0 if ready() else 1)
