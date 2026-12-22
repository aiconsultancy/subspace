"""Publish the redacted status to the operator gateway without sharing journal access."""

from contextlib import closing
import os
import sqlite3
import sys
import time

from durable_file import write_durable
from engineer_model import STATE
from engineer_status_publish import encoded, gathered
import installer_io


def publish(database, group, *, directory=STATE / "engineer-status", config=None, clock=time.time):
    """The installer owns the parent. Only the Engineer writes, serialised by check.lock."""
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.execute("BEGIN")
        document = gathered(db, config, clock=clock)
    with installer_io.status_lock(directory):
        installer_io.check_status_directory(directory, os.geteuid(), group)
        write_durable(directory / "status.json", encoded(document).decode("utf-8"), 0o640)


def after_pass(config):
    """A missing or stale display never prevents the next repair pass."""
    if config.status_group is not None:
        try:
            inventory = {"stateDir": str(config.state_dir), "fleet": config.status_fleet}
            publish(config.database, config.status_group, config=inventory)
        except Exception as error:  # noqa: BLE001 - never include journal details or paths in the diagnostic
            print(f"Engineer status publication unavailable ({type(error).__name__})", file=sys.stderr)
