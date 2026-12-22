"""Publish the redacted status to the operator gateway without sharing journal access."""

from contextlib import closing
import os
import sqlite3
import stat
import sys
import time

from durable_file import write_durable
from engineer_model import STATE
from engineer_status_publish import encoded, gathered
import installer_io


def check_directory(directory, owner, group):
    info = directory.lstat()
    if (type(group) is not int or group <= 0 or info.st_uid != owner or info.st_gid != group
            or not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o2750
            or installer_io.has_access_acl(directory)):
        raise ValueError("Invalid status directory")
    try:
        os.getxattr(directory, "system.posix_acl_default", follow_symlinks=False)
    except OSError as error:
        if error.errno not in installer_io.NO_XATTRS:
            raise
    else:
        raise ValueError("Unexpected inherited permissions")


def publish(database, group, *, directory=STATE / "engineer-status", config=None, clock=time.time):
    """The installer owns the parent. Only the Engineer writes, serialised by check.lock."""
    check_directory(directory, os.geteuid(), group)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.execute("BEGIN")
        document = gathered(db, config, clock=clock)
    write_durable(directory / "status.json", encoded(document).decode("utf-8"), 0o640)


def after_pass(config):
    """A missing or stale display never prevents the next repair pass."""
    if config.status_group is not None:
        try:
            publish(config.database, config.status_group)
        except Exception as error:  # noqa: BLE001 - never include journal details or paths in the diagnostic
            print(f"Engineer status publication unavailable ({type(error).__name__})", file=sys.stderr)
