"""Installed boundary for the update planner, separate from the repair worker."""

from pathlib import Path
import sqlite3

from engineer_journal import Journal
from engineer_model import SUDO, UPDATE
from engineer_plan_model import PlanState
from engineer_systemd import SYSTEMCTL, command

APP = Path("/opt/subspace-fleet")
FORGE_CREDENTIAL = "engineer-forge-token"
DECISIONS_CREDENTIAL = "engineer-decisions-key"


def planner(app=APP):
    """The planner's one installed entry point: `check --config <engineer.json>`."""
    return app / "lib/engineer_updates.py"


def request_update(app=APP, *, run=command):
    """True when systemd accepted a start, not a claim that a plan ran or finished."""
    return planner(app).is_file() and run(*SUDO, "--", SYSTEMCTL, "start", "--no-block", "--", UPDATE).returncode == 0


def status(database, app=APP):
    """Read bounded plan counts only; no URLs, selected inputs, prompts or credential data."""
    result = {"plannerInstalled": planner(app).is_file(), "plans": {}}
    try:
        if database.exists():
            with Journal.read_only(database) as journal:
                if journal.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='update_plans'").fetchone():
                    result["plans"] = {PlanState(state).value: count for state, count in
                                       journal.db.execute("SELECT state, COUNT(*) FROM update_plans GROUP BY state")}
    except (OSError, sqlite3.Error, ValueError, TypeError):
        result["journalUnavailable"] = True
    return result
