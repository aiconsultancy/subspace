"""The first quota reading after an install, upgrade, prepared apply or restore (runtime.py check-usage-collection).

It only ever warns: install.sh ignores its status, and the verb ends itself within LIMIT seconds (limit_to), a
warning blocked on a full standard error pipe included, so it can neither stop nor undo a working install. It starts
the quota collector until one run publishes a new snapshot with the proxy's account list, and checks the guard's
state file and every directory above it by the rule Stargate v0.58.0's snapshot mode applies to them. Its caller
passes in every path, unit name and the gateway's user ID; nothing here reads the installer's configuration.
"""

import json
import os
import signal
import stat
import subprocess
import sys
import time

from installer_io import read_regular

LIMIT = 60  # seconds for the whole verb, warnings included
SECONDS = 45  # for the collector's runs
RETRY = 3  # seconds between runs
SNAPSHOT_LIMIT = 128 * 1024  # Stargate's own maxSnapshotBytes (src/backends/quota/collector-snapshot.ts)
READING_WARNING = (
    "subspace-fleet: warning: the first quota reading after this install failed. The usage guard keeps its last "
    "state until a reading works, so it can neither start nor lift a pause. See sudo journalctl "
    "--namespace=subspace-fleet -u {collector} -u {proxy}.")
STATE_WARNING = (
    "subspace-fleet: warning: Stargate refuses the usage guard's state file {path}, which is not a regular file with "
    "one link, so the usage guard can neither start nor lift a pause. Put a regular file there with the saved "
    "policy, owned by the gateway's user, mode 0644.")
STATE_DIRECTORY_WARNING = (
    "subspace-fleet: warning: Stargate refuses the usage guard's state file under {path}, so the usage guard can "
    "neither start nor lift a pause. {path} must be a real directory, not a symbolic link, owned by root or the "
    "gateway's user, and not writable by group or others.")


def limit_to(seconds):
    """End the process within seconds, with status 0 and nothing written. A process killed by SIGALRM itself would
    have bash print "Alarm clock", which could block on a full pipe again; the handler also interrupts a blocked
    write. The process stays in the terminal's process group, so Ctrl-C still reaches it."""
    signal.signal(signal.SIGALRM, lambda *_: os._exit(0))
    signal.alarm(seconds)


def snapshot_identity(info):
    """What tells one published snapshot from another: Stargate publishes each by a rename, so a new run's file has
    a new identity."""
    return info.st_dev, info.st_ino, info.st_mtime_ns


def published_identity(path, lstat=os.lstat):
    """The snapshot's identity before a run, or None if there is none to compare."""
    try:
        return snapshot_identity(lstat(path))
    except OSError:
        return None


def accounts_published(path, before):
    """Whether a run published a new snapshot (its identity is not before's) in which the collector read the proxy's
    account list: a regular file, not a link, within the size limit, whose accounts list is not empty. Stargate's
    QuotaReader leaves it empty only when it could not read the proxy at all; a provider without an account still has
    its own entry. It does not show that Claude or Codex answered, or that anyone has signed in: every entry may be
    "unavailable". Anything unreadable or malformed is not published."""
    try:
        data, info = read_regular(path, SNAPSHOT_LIMIT)
        if snapshot_identity(info) == before:
            return False
        snapshot = json.loads(data)
    except (OSError, ValueError, RecursionError):
        return False
    accounts = snapshot.get("accounts") if isinstance(snapshot, dict) else None
    return isinstance(accounts, list) and bool(accounts)


def state_warning(state_file, directories, gateway_uid, lstat=os.lstat):
    """The warning for the first path that Stargate's snapshot mode refuses, else None. It opens the state file
    through withSnapshotPath (collector-snapshot.ts): each of directories, from / down, must be a real directory owned
    by root or the gateway's user and not writable by group or others, even before the file exists; then
    readPinnedState takes only a regular file with one link, where v0.57.0 followed a link. Without the gateway's user,
    or on any error while looking, there is no warning."""
    if gateway_uid is None:
        return None
    owners = {0, gateway_uid}
    try:
        for directory in directories:
            info = lstat(directory)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid not in owners or info.st_mode & 0o022:
                return STATE_DIRECTORY_WARNING.format(path=directory)
        info = lstat(state_file)
    except OSError:
        return None
    return None if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 else STATE_WARNING.format(path=state_file)


def print_warning(line):
    """One warning line on standard error that can never fail the caller."""
    try:
        if sys.stderr is not None:  # None when standard error was closed before Python started.
            print(line, file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def check(*, collector, proxy, snapshot, state_file, directories, gateway_uid, run=subprocess.run,
          clock=time.monotonic, sleep=time.sleep, lstat=os.lstat):
    """Start collector until one run publishes a new snapshot with the proxy's account list (accounts_published),
    within SECONDS, or warn once; and warn about the state file or a directory above it (state_warning), whatever the
    reading. The proxy may still be starting, so one miss is retried; a stuck start ends at its own timeout. Returns
    whether a run published; never raises, and prints nothing else."""
    published = False
    deadline = clock() + SECONDS
    while (left := deadline - clock()) > 0:  # A sleep that overran the deadline ends the tries.
        before = published_identity(snapshot)
        try:
            started = run(["systemctl", "start", "--", collector], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=left).returncode == 0
        except (OSError, subprocess.SubprocessError):
            started = False
        if started and accounts_published(snapshot, before):
            published = True
            break
        if clock() + RETRY >= deadline:
            break
        sleep(RETRY)
    if not published:
        print_warning(READING_WARNING.format(collector=collector, proxy=proxy))
    if warning := state_warning(state_file, directories, gateway_uid, lstat):
        print_warning(warning)
    return published
