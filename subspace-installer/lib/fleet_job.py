#!/usr/bin/env python3
"""fleet-job: run a heavy check, build or push under the fleet lock, recorded in a shared job ledger.

    fleet-job run --label KIND:NAME [--ship-lock NAME] [--wait | --no-wait] [--timeout SECONDS] [--detach]
                  [--crew ID] [--repo KEY] [--branch NAME] [--head SHA] -- COMMAND...
    fleet-job push --repo KEY --branch NAME --head SHA [--remote NAME] [same lock options]
    fleet-job status [--json] [--since HOURS]

A detached supervisor (setsid) takes the ship lock, if any, then the fleet lock (flock on /opt/subspace-fleet, the
same lock as `flock -n -E 75 --close /opt/subspace-fleet`), runs the job in its own process group and records how
it ended, so the job outlives the shell that started it. It holds <job>.lock for as long as it lives: a reader
that finds that lock free and no recorded end derives `interrupted` (it had started) or `left-queue` (it had not),
and the owning officer's next call writes that down.

`status` shows the running job, the waiting jobs in queue order and the jobs that ended within --since hours,
however they ended (finished, failed, skipped, refused, left the queue or interrupted), with their exit status:
the most recent ten as text, every one with --json.

The ledger is /var/lib/subspace-fleet/jobs/<officer>/<job>.json: owned by the officer, in the group every officer
shares (GROUP), directories 0750 and files 0640. It records what job ran where and how it ended, never a command
line, environment or output; each job's output goes to a private log in the officer's home. A job may report its
current step by appending a step name as a line to the file FLEET_JOB_EVENTS names. Each record is written whole,
as JSON with no trailing line feed, into a temporary file that is synced and renamed over the record, and then its
directory is synced. A step is advisory: one the ledger cannot take is noted in the log and the job runs on. The
first stop signal wins, and the supervisor exits with it however recording the ending goes.

A push resolves its remote's one push URL (rewriting applied, and refused if a second pass of rewriting would
change it) and checks the head there, takes its checkout's lock, then reads the checkout once: that snapshot must
show the branch checked out at the head with nothing uncommitted or untracked, and it is the baseline of the push.
git pushes the commit by the remote's name, so the hooks see that name and the checked URL (prek's
PRE_COMMIT_REMOTE_NAME and _URL), through a pre-push hook that refuses any other URL and then runs the checkout's
own. The checkout lock covers one thing: another `fleet-job push` from that checkout, which waits for it (or exits
75 with --no-wait). It does not stop anything else in the checkout, such as an edit, a commit or a checkout; the
hooks run there, so do not change it while a push from it runs. A push whose checkout (HEAD, its branch, the
index, tracked or untracked files) differs from the snapshot when the push ends is recorded `failed`
(`checkout-changed-during-push`) with the remote SHA it read back: its hooks did not check that commit, so run
them again.

The URL check reads the URL, not the network: it cannot see where SSH really connects, as the officer's SSH
configuration (Host mappings, core.sshCommand, GIT_SSH_COMMAND) is trusted and used as it is.

A keeper between the supervisor and the job (lib/fleet_job_keeper.py) is the job's subreaper
(PR_SET_CHILD_SUBREAPER): every process the job starts, whatever its process group or session, becomes the keeper's
child once its own parent has gone. When the job ends, normally or not, when it is stopped and when the supervisor
dies (the keeper gets SIGTERM then, PR_SET_PDEATHSIG), the keeper sends SIGTERM to each of its children and SIGKILL
after KEEP_GRACE seconds, until its own wait reports that none is left. It holds the job's, ship's, checkout's and
fleet's locks with the supervisor, so they stay held until that sweep ends, however long it takes (the supervisor
never kills the keeper), a dead supervisor's included; the job never inherits them. A sweep under way shows in the
record ("sweeping"). Each ending records what the sweep stopped, as a count and the command names ("swept"), and the
log says so too. What it cannot stop: anything left once the keeper itself is killed with SIGKILL, or another signal
it does not handle (the job then gets SIGTERM, its other descendants are left running), and work started through
another service, such as a container engine, systemd-run, at or ssh, which is no descendant of the job.

`push --signed` is refused for now: Stargate's signed adapter publishes the checkout's HEAD, not an expected head,
so it could publish a commit other than the one checked. Use `subspace-github-officer push` directly until it
accepts one.
"""

import argparse
import contextlib
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time

import fleet_job_keeper

COMMAND = "fleet-job"
GROUP = "ss-fleet-jobs"
ROOT = Path("/var/lib/subspace-fleet/jobs")
FLEET_LOCK = Path("/opt/subspace-fleet")
EXIT_BUSY = 75
POLICIES = ("coordinated", "flock")

LABEL = re.compile(r"(push|check|build|suite):[a-z0-9][a-z0-9._-]{0,63}")
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
REMOTE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
BRANCH = re.compile(r"(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._/-]{0,180}(?<!/)")
SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
STEP = re.compile(r"[a-z0-9][a-z0-9._:/-]{0,79}")
JOB = re.compile(r"\d{8}T\d{6}Z-[0-9a-f]{8}")

ACTIVE = ("queued", "started")
ENDED = ("finished", "failed", "skipped", "refused", "left-queue", "interrupted")
ENDED_SHOWN = 10  # The ended jobs status's text lists, the most recent; --json gives every one.
# The exit status of a job that ended without its own (an interrupted job's derived ending among them).
EXIT = {"finished": 0, "skipped": 0, "refused": EXIT_BUSY, "left-queue": EXIT_BUSY, "interrupted": 1, "failed": 1}
POLL = 0.2
STOPS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)  # The signals that stop a job.
GIT_TIMEOUT = 300  # Seconds for any one git read, ls-remote and fetch included.
# The transports any git command of a push may use, in the one setting that overrides every protocol.* one:
# no plain HTTP, git:// or remote helper (`name::url`, `name://`, remote.<name>.vcs).
ALLOW_PROTOCOL = {"GIT_ALLOW_PROTOCOL": "file:https:ssh"}
NO_REDIRECTS = ("-c", "http.followRedirects=false")  # For every URL; git_options() adds the checked one's.
HELPER = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*::")  # git's `<helper>::<address>`, at the start only
SCHEME = re.compile(r"([A-Za-z][A-Za-z0-9+.-]*)://")
# The pre-push hook of a push: refuse a URL other than the one checked, then run the checkout's own hook, by its
# own path so that it finds what sits beside it (prek's pre-push.legacy), with the caller's own
# GIT_ALLOW_PROTOCOL (or none), as the push's allowlist is the push's alone.
GUARD_HOOK = """#!/bin/sh
if [ "$2" != "$FLEET_JOB_PUSH_URL" ]; then
    echo "fleet-job: refused a push to a URL other than the checked one" >&2
    : > "$FLEET_JOB_REFUSED"
    exit 1
fi
if [ -n "${FLEET_JOB_CALLER_ALLOW_PROTOCOL+set}" ]; then
    GIT_ALLOW_PROTOCOL=$FLEET_JOB_CALLER_ALLOW_PROTOCOL
    export GIT_ALLOW_PROTOCOL
else
    unset GIT_ALLOW_PROTOCOL
fi
unset FLEET_JOB_CALLER_ALLOW_PROTOCOL
if [ -x "$FLEET_JOB_PRE_PUSH" ]; then
    exec "$FLEET_JOB_PRE_PUSH" "$@"
fi
"""


class JobError(Exception):
    pass


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def seconds_since(stamp, at=None):
    then = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    return max(0, int(((at or datetime.now(timezone.utc)) - then).total_seconds()))


def checked(value, pattern, what):
    if value is not None and not (isinstance(value, str) and pattern.fullmatch(value)):
        raise JobError(f"{COMMAND}: invalid {what}")
    return value


def settings(env):
    """The ledger root, fleet lock, policy and officer. FLEET_JOB_STATE moves the ledger for tests, which may then
    also name the officer; a real officer is always the Linux user that runs the command (ss-<id>)."""
    root = Path(env.get("FLEET_JOB_STATE") or ROOT)
    officer = env.get("FLEET_JOB_OFFICER") if env.get("FLEET_JOB_STATE") else None
    if officer is None:
        user = pwd.getpwuid(os.getuid()).pw_name
        officer = user[3:] if user.startswith("ss-") else None
    policy = env.get("FLEET_JOB_POLICY") or "coordinated"
    return {
        "root": root, "officer": checked(officer, NAME, "officer (run it as a fleet officer)") if officer else None,
        "fleetLock": Path(env.get("FLEET_JOB_FLEET_LOCK") or FLEET_LOCK),
        "policy": policy if policy in POLICIES else "coordinated",
        "logs": Path(env.get("HOME") or pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/subspace/fleet-jobs",
    }


# --- The ledger ----------------------------------------------------------------------------------------------------


def share(fd, directory):
    """0640 in the directory's group, the one every officer shares, whatever the caller's umask and group."""
    os.fchmod(fd, 0o640)
    group = os.stat(directory).st_gid
    if os.fstat(fd).st_gid != group:
        os.fchown(fd, -1, group)


class NotSynced(OSError):
    """write_record renamed the record into place, but syncing its directory failed: readers see the new record,
    though it may not be on disk yet. An OSError, so every caller that handles one still does."""


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_record(directory, record):
    """Rewrite <job>.json atomically and durably, shared with the fleet's officers: the whole record into this
    process's own temporary file, synced, renamed over the record, then the directory synced. The record is JSON
    with no trailing line feed (every reader parses JSON), so a write that fits the record is the whole write. A
    write that fails or makes no progress before the rename leaves the previous record in place, and removes the
    temporary file; once renamed, the record is published, and a failed sync of the directory raises NotSynced to
    say so."""
    target = directory / f"{record['job']}.json"
    temporary = directory / f".{record['job']}.{os.getpid()}.tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
    try:
        try:
            share(fd, directory)
            data = memoryview(json.dumps(record, sort_keys=True).encode())
            while data:
                written = os.write(fd, data)
                if written <= 0:
                    raise OSError(f"writing {temporary} made no progress")
                data = data[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, target)
    except BaseException:
        with contextlib.suppress(OSError):
            temporary.unlink()
        raise
    try:
        sync_directory(directory)
    except OSError as error:
        raise NotSynced(error.errno, f"{target} was replaced, but its directory was not synced: {error}") from error


def lock_free(path):
    """Whether nobody holds path's lock. A shared, non-blocking probe never waits and never blocks a holder."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except FileNotFoundError:
        return True
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False
    finally:
        os.close(fd)


def abandoned(record):
    """How an active job whose supervisor is gone ended: interrupted once it had started, else out of the queue."""
    return {**{key: value for key, value in record.items() if key != "sweeping"},
            "state": "interrupted" if record.get("startedAt") else "left-queue", "reason": "supervisor-gone"}


def derive(record, directory):
    """The record as a reader should see it: an active job whose supervisor is gone ended there."""
    if record.get("state") in ACTIVE and lock_free(directory / f"{record['job']}.lock"):
        return {**abandoned(record), "derived": True}
    return record


def read_records(root, officer=None):
    """Every readable job record (or one officer's), derived, with the directory it came from."""
    records = []
    try:
        officers = [root / officer] if officer else sorted(root.iterdir())
    except OSError:
        return records
    for directory in officers:
        if not NAME.fullmatch(directory.name):
            continue
        try:
            paths = sorted(directory.glob("*.json"))
        except OSError:
            continue
        for path in paths:
            try:
                record = json.loads(path.read_text())
            except (OSError, ValueError):
                continue
            if isinstance(record, dict) and JOB.fullmatch(str(record.get("job", ""))) and record["job"] == path.stem:
                records.append((derive(record, directory), directory))
    return records


def persist_derived(config):
    """Write down the derived endings of the calling officer's own jobs, which only it may write."""
    if config["officer"] is None:
        return
    for record, directory in read_records(config["root"], config["officer"]):
        if record.get("derived"):
            settle(directory, record["job"])


def settle(directory, job):
    """Write down one derived ending under the job's lock, from the record as it is now: a job that recorded its
    own end after the first look keeps it, and one whose supervisor is back holding the lock is left alone."""
    fd = os.open(directory / f"{job}.lock", os.O_RDONLY)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        try:
            current = json.loads((directory / f"{job}.json").read_text())
        except (OSError, ValueError):
            return
        if current.get("state") in ACTIVE:
            write_record(directory, with_sweep({**abandoned(current), "endedAt": now()}))
    finally:
        os.close(fd)


def fleet_lock_held(path):
    """Whether /proc/locks lists an flock on path's inode: read without taking the lock or seeing any process."""
    try:
        inode, locks = os.stat(path).st_ino, Path("/proc/locks").read_text()
    except OSError:
        return None
    return any(re.search(rf"\bFLOCK\b.*:{inode} ", line) and "->" not in line for line in locks.splitlines())


def holder(root, lock):
    """The recorded running job that holds lock, if any."""
    for record, _ in read_records(root):
        if record.get("state") in ACTIVE and lock in record.get("holding", []):
            return {key: record.get(key) for key in ("job", "officer", "crew", "label")}
    return None


# --- The supervisor ------------------------------------------------------------------------------------------------


class Supervisor:
    """Holds the job's lock, the ship and fleet locks and the job itself; records every change."""

    def __init__(self, spec):
        self.spec, self.root = spec, Path(spec["root"])
        self.directory = self.root / spec["record"]["officer"]
        self.record = dict(spec["record"])
        self.child = None  # The keeper, which starts the job and stops everything it leaves.
        self.keeper_fd = None  # Its pidfd while it runs: a stop then only signals it, never waits for it.
        self.attempted_sweep = None  # The sweep's last report tried, saved or not.
        self.lock_fds = []  # The job's, ship's, checkout's and fleet's lock descriptors, which the keeper holds too.
        self.job_lock = None  # The job's own, among them.
        self.attempted_event = None  # The (line, text) of the last step event tried, saved or not.
        self.stopping = None  # The stop signal, once one has arrived: whatever fails after it, the supervisor exits.
        self.ended = None  # The exit status, once an ending is published: nothing writes another after it.
        self.destination = None  # The checked push URL, as git push takes it and the reads name it.
        self.redirect_rules = None  # A private config file with the checked URL's own redirect rule.
        self.deadline = None if spec["timeout"] is None else time.monotonic() + spec["timeout"]

    def save(self, **changes):
        """Take changes into the record, then write it, as on main: a stop that lands during the write records them
        too, and a save that fails keeps them, the ending written next among them. A record that was renamed into
        place but whose directory did not sync is published: noted, never raised, so no fallback overwrites it."""
        self.record.update(changes)
        try:
            write_record(self.directory, self.record)
        except NotSynced as error:
            with contextlib.suppress(OSError):
                self.say(str(error))

    def say(self, message):
        print(f"{COMMAND}: {message}", file=sys.stderr, flush=True)

    def end(self, state, reason=None, code=None):
        """Record how the job ended; returns its exit status. A stop that comes meanwhile waits until the ending is
        published, synced and latched (self.ended), so it never overwrites the ending nor cuts its sync short."""
        code = EXIT[state] if code is None else code
        self.record.pop("sweeping", None)  # Ended: whatever the sweep still had, it waited for.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)
        try:
            self.save(state=state, reason=reason, exitStatus=code, endedAt=now(), waitingOn=None)
            self.ended = code  # save() returns once the ending is published (NotSynced, it notes).
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        with contextlib.suppress(OSError):  # Published: a log that cannot take the line (full) changes nothing.
            self.say(f"{self.record['job']} {state}" + (f" ({reason})" if reason else ""))
        return code

    def acquire(self, name, path):
        """Take one lock, waiting as the job asked. Returns an exit status when the job ends here."""
        if name == "fleet":
            fd = os.open(path, os.O_RDONLY)
        else:
            if not path.parent.is_dir():
                path.parent.mkdir(mode=0o750)
                os.chmod(path.parent, 0o750)
                os.chown(path.parent, -1, self.directory.stat().st_gid)
            fd = os.open(path, os.O_RDONLY | os.O_CREAT, 0o640)
            share(fd, path.parent)
        announced = False  # The descriptor stays open, and so the lock held, until the supervisor exits.
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.record["holding"] = [*self.record.get("holding", []), name]
                self.lock_fds.append(fd)
                return None
            except BlockingIOError:
                pass
            if not self.spec["wait"]:
                held_by = holder(self.root, name)
                self.save(holder=held_by or {"job": None})
                self.say(f"the {name} lock is held by " + (f"job {held_by['job']} ({held_by['officer']}, "
                         f"{held_by['label']})" if held_by else "a job outside the ledger"))
                return self.end("refused", "lock-busy")
            if not announced:
                self.save(waitingOn=name)
                self.say(f"queued for the {name} lock")
                announced = True
            if self.deadline is not None and time.monotonic() >= self.deadline:
                return self.end("left-queue", "timed-out")
            time.sleep(POLL)

    def git(self, *args, check=True):
        """One git command in the checkout, its output as raw bytes: no input or prompt, every untracked file
        shown whatever the configuration, no optional index write, and never longer than GIT_TIMEOUT."""
        try:
            result = subprocess.run(["git", "-c", "status.showUntrackedFiles=all", *self.git_options(),
                                     "--no-optional-locks", *args],
                                    cwd=self.spec["cwd"], stdin=subprocess.DEVNULL, capture_output=True,
                                    timeout=GIT_TIMEOUT,
                                    env=self.git_environment({**os.environ, "GIT_TERMINAL_PROMPT": "0"}, probe=True))
        except subprocess.TimeoutExpired as error:
            raise JobError(f"git {args[0]} timed out") from error
        if check and result.returncode:
            raise JobError(f"git {args[0]} failed")
        return result

    # The push's git policy, for every git command it runs, the push included: git_options() last on the command
    # line, git_environment() for the environment; the caller's own git configuration is otherwise left alone.

    def git_options(self):
        """The -c options that come last on every git command, after the caller's own (GIT_CONFIG_PARAMETERS)
        and any configuration file, so they outrank them: no HTTP redirect for any URL, and the checked URL's own
        rule, from a private file included here, which a URL-specific setting cannot outrank and which keeps the
        URL out of argv. So smart-HTTP discovery cannot move a read or the push to another repository."""
        return [*NO_REDIRECTS, *(["-c", f"include.path={self.redirect_rules}"] if self.redirect_rules else [])]

    def git_environment(self, base, probe=False):
        """base with GIT_ALLOW_PROTOCOL, which overrides every protocol.* setting. A probe also loses GIT_CONFIG,
        which moves `git config` alone to another file, so that it reads the settings the push will."""
        env = {**base, **ALLOW_PROTOCOL}
        if probe:
            env.pop("GIT_CONFIG", None)
        return env

    def adopt(self, destination):
        """Take the checked destination for the reads, the push and the rule file. The reads name it exactly as
        checked, from the push's own directory, so a relative path or `~` resolves as the push resolves it, and
        push_destination() refused a URL that is also a remote's name. The rule file is written as bytes: a URL
        holds its path's bytes as os.fsdecode() gave them."""
        self.destination = destination
        if transport(destination) == "https":
            quoted = os.fsencode(destination).replace(b"\\", b"\\\\").replace(b'"', b'\\"')
            rules = Path(self.record["log"]).with_suffix(".gitconfig")
            fd = os.open(rules, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as rule:
                rule.write(b'[http "' + quoted + b'"]\n\tfollowRedirects = false\n')
            self.redirect_rules = rules

    def lines(self, *args):
        return [os.fsdecode(line) for line in self.git(*args, check=False).stdout.splitlines()]

    def push_destination(self):
        """The one URL a push to the remote goes to (pushurl, pushInsteadOf and insteadOf applied once, as git
        push applies them), and why it cannot serve: none or several, a remote helper (`<helper>::` or any
        remote.<name>.vcs, whatever it names), a configuration that cannot be read, a transport other than
        https, ssh or file, or one that rewriting would change again when the checks read it directly."""
        urls = self.lines("remote", "get-url", "--push", "--all", "--end-of-options", self.spec["remote"])
        if len(urls) != 1:
            return None, "push-destination-ambiguous"
        vcs = self.git("config", "--get-all", "--end-of-options", f"remote.{self.spec['remote']}.vcs", check=False)
        if vcs.returncode not in (0, 1):  # 1 is a setting that is not there; anything else, a probe that failed.
            return None, "push-config-unreadable"
        if HELPER.match(urls[0]) or vcs.returncode == 0:
            return None, "push-destination-helper"
        if transport(urls[0]) is None:
            return None, "push-destination-transport"
        # A URL that is also a remote's name would read as that remote, with its URL, helper and settings.
        if urls[0] in self.lines("remote") or self.legacy_remote(urls[0]):
            return None, "push-destination-names-a-remote"
        if self.lines("ls-remote", "--get-url", "--end-of-options", urls[0]) != urls:
            return None, "push-destination-rewritten"
        return urls[0], None

    def legacy_remote(self, name):
        """Whether name, when git would take it for a remote's nickname (no `/`), has a legacy remote file:
        $GIT_DIR/remotes/<name> or branches/<name>, in a linked worktree's common directory, which git reads as
        that remote, refspecs and all, though `git remote` does not list it."""
        if name in ("", ".", "..") or "/" in name:
            return False
        return any(os.path.lexists(os.fsdecode(self.git("rev-parse", "--path-format=absolute", "--git-path",
                                                        f"{kind}/{name}").stdout.rstrip(b"\n")))
                   for kind in ("remotes", "branches"))

    def remote_sha(self):
        ref = f"refs/heads/{self.record['branch']}"
        out = self.lines("ls-remote", "--heads", "--end-of-options", self.destination, ref)
        return next((line.split("\t")[0] for line in out if line.endswith(f"\t{ref}")), None)

    def remote_check(self):
        """None to push, or an exit status: the head already landed, or the remote moved elsewhere."""
        self.save(step="remote-check")
        remote, head = self.remote_sha(), self.record["head"]
        self.save(remoteSha=remote)
        if remote == head:
            return self.end("skipped", "already-landed")
        if remote is None:
            return None
        if self.git("cat-file", "-e", "--end-of-options", commit(remote), check=False).returncode:
            # Objects only, into this repository: no local ref updated by a configured or legacy refspec (an empty
            # --refmap), no submodule fetched (fetch.recurseSubmodules, submodule.recurse), no FETCH_HEAD written.
            self.git("fetch", "--quiet", "--no-tags", "--refmap=", "--recurse-submodules=no", "--no-write-fetch-head",
                     "--end-of-options", self.destination,
                     f"refs/heads/{self.record['branch']}", check=False)
        if self.git("merge-base", "--is-ancestor", "--end-of-options", commit(remote), commit(head),
                    check=False).returncode:
            return self.end("refused", "remote-diverged", 1)
        return None

    def snapshot(self):
        """One read of the checkout as the push hooks will read it, raw: the branch checked out, HEAD, the
        branch's ref, the index and every tracked change and untracked file (ignored files aside). Returns the
        reads and their digest, the push's baseline."""
        reads = {
            "symbolic": self.git("symbolic-ref", "--quiet", "HEAD", check=False),
            "head": self.git("rev-parse", "--verify", "HEAD^{commit}", check=False),
            "branch": self.git("rev-parse", "--verify", "--end-of-options",
                               f"refs/heads/{self.record['branch']}^{{commit}}", check=False),
            "index": self.git("ls-files", "--stage", "-z", check=False),
            "status": self.git("status", "--porcelain=v2", "--untracked-files=all", "-z", check=False),
        }
        digest = hashlib.sha256()
        for result in reads.values():
            digest.update(f"{result.returncode}\0".encode() + result.stdout + b"\0")
        return reads, digest.hexdigest()

    def checkout_problem(self, reads):
        """Why a snapshot cannot publish the job's head: the branch checked out at that head, and nothing
        uncommitted or untracked, so the hooks check that commit."""
        head = f"{self.record['head']}\n".encode()
        if (reads["symbolic"].stdout != f"refs/heads/{self.record['branch']}\n".encode()
                or reads["head"].stdout != head or reads["branch"].stdout != head):
            return "checkout-mismatch"
        if reads["status"].returncode or reads["status"].stdout:
            return "worktree-dirty"
        return None

    def checkout_lock(self):
        """The lock that one `fleet-job push` from a checkout holds and any other `fleet-job push` from it waits
        for, and nothing else: a file in the checkout's own Git directory (a linked worktree's, not the
        repository's), named in the ledger by a digest of that directory, never its path."""
        directory = os.fsdecode(self.git("rev-parse", "--absolute-git-dir").stdout.rstrip(b"\n"))
        name = f"checkout:{hashlib.sha256(os.fsencode(directory)).hexdigest()[:12]}"
        return name, Path(directory) / "fleet-job-push.lock"

    def guard_hooks(self):
        """A private hooks directory for the push: GUARD_HOOK as pre-push, and every other hook of the checkout
        as it is. Returns it, and the environment GUARD_HOOK reads."""
        original = Path(self.lines("rev-parse", "--path-format=absolute", "--git-path", "hooks")[0])
        hooks = Path(self.record["log"]).with_suffix(".hooks")
        shutil.rmtree(hooks, ignore_errors=True)
        hooks.mkdir(mode=0o700)
        if original.is_dir():
            for entry in original.iterdir():
                if entry.name != "pre-push":
                    (hooks / entry.name).symlink_to(entry)
        guard = os.open(hooks / "pre-push", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
        with os.fdopen(guard, "w") as script:
            script.write(GUARD_HOOK)
        refused = Path(self.record["log"]).with_suffix(".refused")
        refused.unlink(missing_ok=True)
        caller = self.spec["env"].get("GIT_ALLOW_PROTOCOL")
        return hooks, {"FLEET_JOB_PUSH_URL": self.destination, "FLEET_JOB_PRE_PUSH": str(original / "pre-push"),
                       "FLEET_JOB_REFUSED": str(refused),
                       **({} if caller is None else {"FLEET_JOB_CALLER_ALLOW_PROTOCOL": caller})}

    def push_command(self, hooks):
        """The push of exactly the checked head and nothing else: git pushes the commit itself, by the remote's
        name so the hooks read it as an ordinary push to that remote, through the guard that refuses any URL but
        the checked one. The explicit refspec wins over remote.<name>.push and push.default; the rest of the
        configuration that would send more, or send it otherwise, is overridden here: tags that follow
        (push.followTags), submodules (push.recurseSubmodules, submodule.recurse), a signed push (push.gpgSign),
        push options for the server (push.pushOption), a mirror (remote.<name>.mirror) and a command run for
        the push (remote.<name>.receivepack). Its environment (git_environment()) rules out a remote helper
        (remote.<name>.vcs) and git_options() any HTTP redirect."""
        branch, head, remote = self.record["branch"], self.record["head"], self.spec["remote"]
        return ["git", "-c", f"core.hooksPath={hooks}", "-c", "push.pushOption=",
                "-c", f"remote.{remote}.mirror=false", *self.git_options(),
                "push", "--no-follow-tags", "--recurse-submodules=no", "--no-signed",
                "--receive-pack=git-receive-pack", "--end-of-options", remote, f"{commit(head)}:refs/heads/{branch}"]

    def stop(self, signum, _frame):
        """The stop signal's handler, which never waits. While the keeper runs it only signals the keeper, through
        its pidfd, and returns: the supervisor's own wait for the keeper sees it go and ends the job then
        (wait_for_keeper()). Otherwise it ends the job itself (stopped()). The first signal wins: a second one is
        ignored."""
        if self.stopping:
            return
        self.stopping = signum
        if self.keeper_fd is None:
            self.stopped()
        with contextlib.suppress(OSError):
            signal.pidfd_send_signal(self.keeper_fd, signal.SIGTERM)

    def stopped(self):
        """End the stopped job, unless its ending is published already; whatever recording it does, even failing,
        the supervisor exits as stopped (SystemExit), so a stop that lands in a step's save is never taken for that
        save failing."""
        try:
            if self.ended is None:
                self.take_sweep()
                self.end("interrupted" if self.record.get("startedAt") else "left-queue", "stopped")
        finally:
            sys.exit(128 + self.stopping)

    def run(self):
        """The job, then whatever is left of it stopped before the supervisor exits, which is when its locks are
        released."""
        try:
            return self.supervise()
        except (JobError, OSError, ValueError):
            if self.ended is not None and not self.stopping:  # An error after the ending was published: it stands.
                return self.ended
            # The job's processes stopped first, so the ending says what was swept; after a stop, it is the stop's.
            self.wait_for_keeper()
            try:
                return self.end("failed", "supervisor-error")
            except OSError:
                if self.stopping:  # A stop that landed in this ending, then an error that replaced it.
                    sys.exit(128 + self.stopping)
                raise
        finally:
            try:
                if self.child is not None:
                    terminate(self.child, self.see_sweep)
                if self.redirect_rules:
                    self.redirect_rules.unlink(missing_ok=True)
            except OSError:
                if not self.stopping:  # After a stop, its exit status wins over a cleanup that fails.
                    raise

    def supervise(self):
        job_lock = os.open(self.directory / f"{self.record['job']}.lock", os.O_RDONLY | os.O_CREAT, 0o640)
        share(job_lock, self.directory)
        fcntl.flock(job_lock, fcntl.LOCK_EX)
        self.lock_fds.append(job_lock)
        self.job_lock = job_lock
        for signum in STOPS:
            signal.signal(signum, self.stop)
        self.save(state="queued", queuedAt=now(), holding=[], waitingOn=None)
        is_push = self.record["kind"] == "push"
        if is_push:
            destination, problem = self.push_destination()
            if problem:
                return self.end("refused", problem, 1)
            self.adopt(destination)
            if (status := self.remote_check()) is not None:
                return status
        # Always the checkout lock, then the ship lock, then the fleet lock: a job never holds the fleet lock while
        # it waits for its ship, and a push waiting for its checkout holds nothing.
        locks = [("fleet", Path(self.spec["fleetLock"]))]
        if ship := self.spec.get("shipLock"):
            locks.insert(0, (f"ship:{ship}", self.directory / "locks" / f"{ship}.lock"))
        if is_push:
            locks.insert(0, self.checkout_lock())
        for name, path in locks:
            if (status := self.acquire(name, path)) is not None:
                return status
        self.save(state="started", startedAt=now(), waitingOn=None, step=None)
        self.say(f"{self.record['job']} started")
        if not is_push:
            return self.execute(self.spec["command"], {})
        if (status := self.remote_check()) is not None:
            return status
        # The baseline first, and every check of the checkout from it: a change after it shows when the push ends.
        reads, baseline = self.snapshot()
        if problem := self.checkout_problem(reads) or (
                "push-destination-changed" if self.push_destination() != (self.destination, None) else None):
            return self.end("refused", problem, 1)
        hooks, guard = self.guard_hooks()
        self.save(step="push")
        try:
            status = self.execute(self.push_command(hooks), guard, baseline)
        finally:
            shutil.rmtree(hooks, ignore_errors=True)
        return status

    def execute(self, command, extra_env, baseline=None):
        events = Path(self.record["log"]).with_suffix(".events")
        events.touch(mode=0o600)
        # The guard hook's saved allowlist is the supervisor's to give (guard_hooks()), never the caller's.
        inherited = {key: value for key, value in self.spec["env"].items() if key != "FLEET_JOB_CALLER_ALLOW_PROTOCOL"}
        env = {**inherited, **extra_env, "FLEET_JOB_EVENTS": str(events), "FLEET_JOB_ID": self.record["job"]}
        if baseline is not None:
            env = self.git_environment(env)
        # The keeper starts the job, holds the locks with the supervisor, and stops everything the job leaves.
        # It imports only the standard library, so it runs isolated (-I) from the caller's PYTHON* settings.
        # Once the supervisor is gone, the keeper writes its sweep and the ending down through these commands.
        own, log = [sys.executable, str(Path(__file__).resolve())], self.record["log"]
        keep = {"command": command, "locks": self.lock_fds, "jobLock": self.job_lock,
                "swept": str(fleet_job_keeper.swept_path(log)), "marker": str(fleet_job_keeper.marker_path(log)),
                "sweeping": [*own, "_sweeping", self.record["job"]], "ending": [*own, "_ended", self.record["job"]]}
        keeper = Path(fleet_job_keeper.__file__).resolve()
        with open(self.record["log"], "ab") as log:
            self.child = subprocess.Popen([sys.executable, "-I", str(keeper), str(os.getpid())],
                                          cwd=self.spec["cwd"], env=env, stdin=subprocess.PIPE, stdout=log,
                                          stderr=subprocess.STDOUT, start_new_session=True, pass_fds=self.lock_fds)
        self.keeper_fd = os.pidfd_open(self.child.pid)  # Not yet reaped: it can only be the keeper's.
        self.child.stdin.write(json.dumps(keep).encode())
        self.child.stdin.close()
        while (status := self.child.poll()) is None:
            self.follow_step(events)
            self.see_sweep()
            time.sleep(POLL)
        self.follow_step(events, final=True)
        self.wait_for_keeper()  # The keeper has swept by now: this takes in its report.
        if baseline is not None:
            self.save(remoteSha=self.remote_sha())
            if Path(extra_env["FLEET_JOB_REFUSED"]).exists():
                Path(extra_env["FLEET_JOB_REFUSED"]).unlink()
                return self.end("failed", "push-destination-changed")
            # The hooks ran in this checkout: changed meanwhile, they did not check the commit that was pushed.
            if self.snapshot()[1] != baseline:
                return self.end("failed", "checkout-changed-during-push")
            if status == 0 and self.record["remoteSha"] != self.record["head"]:
                return self.end("failed", "remote-not-at-head")
        if status == 0:
            return self.end("finished")
        return self.end("failed", "signal" if status < 0 else "exit-status", status if status > 0 else 128 - status)


    def see_sweep(self):
        """Record that the keeper is sweeping, once it says so (its marker): a job that has ended, or been stopped,
        and whose locks are held until what it left has gone; and what it reports meanwhile, signals it could not
        send among it. Advisory, like a step: each report is tried once, and a save that fails is noted."""
        if not fleet_job_keeper.marker_path(self.record["log"]).exists():
            return
        report = fleet_job_keeper.read_sweep(fleet_job_keeper.swept_path(self.record["log"]))
        if report == self.attempted_sweep and self.record.get("sweeping"):
            return
        self.attempted_sweep = report
        previous = {key: self.record.get(key) for key in ("sweeping", "swept")}
        try:
            self.save(sweeping=previous["sweeping"] or now(), **({"swept": report} if report else {}))
        except OSError as error:
            self.record.update(previous)
            with contextlib.suppress(OSError):
                self.say(f"the sweep was not recorded: {error}")

    def wait_for_keeper(self):
        """Have the keeper sweep, if it is still there, and wait for it however long that takes (terminate()), in
        the supervisor's own flow, never a handler's; take what it stopped into the record. A stop that came while
        the keeper ran (stop()) ends the job here, once the keeper's pidfd is closed."""
        if self.child is not None:
            with contextlib.suppress(OSError):
                terminate(self.child, self.see_sweep)
        if self.keeper_fd is not None:
            fd, self.keeper_fd = self.keeper_fd, None
            os.close(fd)
        if self.stopping:
            self.stopped()
        self.take_sweep()

    def take_sweep(self):
        """What the keeper's sweep stopped, as it reported it, into the record the ending writes."""
        if (swept := fleet_job_keeper.read_sweep(fleet_job_keeper.swept_path(self.record["log"]))) is not None:
            self.record["swept"] = swept

    def follow_step(self, events, final=False):
        """Record the last step the job reported: the last word of the events file that is a step name, as on main.
        While the job runs only whole lines count (a line feed ends each), as a word still being written could be
        the start of another name; once the job has ended (final) its last line counts too.
        A step only informs: an event is tried once, by its line and text, so the same name reported again is tried
        again; one the ledger cannot take (a full disk) is noted in the supervisor's own log, the record keeps its
        last step and the job runs on. Every other save still ends the job if it fails."""
        try:
            data = events.read_bytes()
        except OSError:
            return
        if not final:
            data = data[:data.rfind(b"\n") + 1]
        lines = data.decode(errors="replace").split("\n")
        if lines and lines[-1] == "":
            lines.pop()
        number, step = next(((number, word) for number in range(len(lines) - 1, -1, -1)
                             for word in reversed(lines[number].split()) if STEP.fullmatch(word)), (None, None))
        if number is None or (number, lines[number]) == self.attempted_event:
            return
        self.attempted_event = (number, lines[number])
        previous = self.record.get("step")
        if step == previous:
            return
        try:
            self.save(step=step)
        except OSError as error:  # The step's own save only: a stop that lands in it exits (stop()).
            if self.stopping:  # An error that replaced the stop while it unwound.
                raise SystemExit(128 + self.stopping) from error
            self.record["step"] = previous  # Not published: the record keeps its last step.
            with contextlib.suppress(OSError):
                self.say(f"the step {step} was not recorded: {error}")


def transport(url):
    """The transport git takes for url, as it decides (transport.c, connect.c): https, ssh (`ssh://`, the older
    `git+ssh://` and `ssh+git://`, or scp-like `[user@]host:path`), file (`file://` or a local path), or None for
    any other, a remote helper among them."""
    if url is None or HELPER.match(url):
        return None
    if scheme := SCHEME.match(url):
        return {"https": "https", "ssh": "ssh", "git+ssh": "ssh", "ssh+git": "ssh", "file": "file"}.get(
            scheme[1].lower())
    colon, slash = url.find(":"), url.find("/")
    return "file" if colon < 0 or 0 <= slash < colon else "ssh"


def commit(sha):
    """A full SHA as the commit it names, never as a ref named after it: a push's source matches a branch or tag
    of that name before the object, so a bare SHA could publish whatever that ref points at."""
    return f"{sha}^{{commit}}"


def terminate(process, waiting=lambda: None):
    """Stop the keeper: SIGTERM through its Popen, which signals nothing once the keeper has been reaped (so never a
    process that took its PID since), and which makes it sweep everything the job left; then wait until it is gone,
    however long its sweep takes, calling waiting each time round. It is never killed: the locks it holds stay held
    until its own wait has reaped every process, so a process that will not die keeps them, and the record shows the
    job sweeping, rather than freeing them. A supervisor that is killed meanwhile leaves the keeper holding them."""
    if process.poll() is not None:
        return
    with contextlib.suppress(ProcessLookupError):
        process.terminate()
    while process.poll() is None:
        waiting()
        time.sleep(POLL / 4)


def supervise():
    spec = json.loads(sys.stdin.read())
    sys.stdin.close()
    return Supervisor(spec).run()


def with_sweep(record):
    """record with the keeper's report of what it stopped (fleet_job_keeper.read_sweep()), where it reported one: the
    latest, whatever partial report the record has."""
    if record.get("log") and \
            (swept := fleet_job_keeper.read_sweep(fleet_job_keeper.swept_path(record["log"]))) is not None:
        return {**record, "swept": swept}
    return record


def called_by_keeper():
    """Whether this process's parent runs fleet_job_keeper.py. It reads a command line, which any process of the
    officer can set: it keeps _ended and _sweeping from being run by hand by accident, and proves no identity
    (holds_job_lock() is the check that does)."""
    try:
        parent = Path(f"/proc/{os.getppid()}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return False
    return os.fsencode(str(Path(fleet_job_keeper.__file__).resolve())) in parent


def holds_job_lock(fd, path):
    """Whether fd is the lock file at path (the same inode) and its holder may lock it now: on the keeper's own
    open file, which the keeper passed, that succeeds; on any other while the keeper holds the lock, it does not.
    With no holder at all it succeeds too, and the ending written then is the one a reader derives anyway."""
    try:
        held, lock = os.fstat(fd), os.stat(path)
        if (held.st_dev, held.st_ino) != (lock.st_dev, lock.st_ino):
            return False
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def keeper_writes(job, fd, change):
    """What a keeper writes down once its supervisor is gone (fleet_job_keeper.Keeper.record()): change applied to
    the job's record, written if it changes it. Only in the calling officer's own ledger directory, as its
    configuration (settings()) names it; only for a caller that runs as a keeper (called_by_keeper(), which guards
    against accidents) and passes, as fd, the job's lock it holds (holds_job_lock()). It grants nothing an officer
    cannot already do: it writes only the officer's own ledger, which the officer may write anyway."""
    config = settings(os.environ)
    if not JOB.fullmatch(job) or config["officer"] is None:
        print(f"{COMMAND}: a keeper writes only its own officer's job records", file=sys.stderr)
        return 2
    own = config["root"] / config["officer"]
    if not called_by_keeper():
        print(f"{COMMAND}: only a job's keeper writes its ending down", file=sys.stderr)
        return 2
    if not holds_job_lock(fd, own / f"{job}.lock"):
        print(f"{COMMAND}: only the holder of the job's lock writes its ending down", file=sys.stderr)
        return 2
    current = json.loads((own / f"{job}.json").read_text())
    if current.get("job") != job:
        print(f"{COMMAND}: the record of {job} names another job", file=sys.stderr)
        return 2
    if (changed := change(current)) != current:
        write_record(own, changed)
    return 0


def sweeping(record):
    """A keeper's sweep under way, its supervisor gone: an active record shows it, with what the keeper reports so
    far; any other is left as it is."""
    return with_sweep({**record, "sweeping": record.get("sweeping") or now()}) if record.get("state") in ACTIVE \
        else record


def ended(record):
    """A keeper's ending, its supervisor gone and its sweep done: an active record abandoned, with what the sweep
    stopped; an ended one keeps its ending as it is, with nothing added."""
    if record.get("state") not in ACTIVE:
        return record
    return with_sweep({**abandoned(record), "endedAt": now()})


# --- The launcher --------------------------------------------------------------------------------------------------


def job_spec(args, config, env):
    officer = config["officer"]
    if officer is None:
        raise JobError(f"{COMMAND}: run it as a fleet officer (ss-<id>)")
    if not (config["root"] / officer).is_dir():
        raise JobError(f"{COMMAND}: there is no job ledger for {officer} at {config['root'] / officer}")
    push = args.verb == "push"
    label = checked(args.label or (f"push:{args.repo}" if push else None), LABEL, "label (push|check|build|suite:NAME)")
    if label is None:
        raise JobError(f"{COMMAND}: run needs --label KIND:NAME")
    if push and not (args.repo and args.branch and args.head):
        raise JobError(f"{COMMAND}: push needs --repo, --branch and --head")
    command = list(args.command[1:] if args.command[:1] == ["--"] else args.command) if not push else []
    if not push and not command:
        raise JobError(f"{COMMAND}: run needs a command after --")
    job = f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{secrets.token_hex(4)}"
    log = config["logs"] / f"{job}.log"
    record = {
        "version": 1, "job": job, "kind": args.verb, "officer": officer,
        "crew": checked(args.crew, NAME, "crew ID"), "label": label,
        "repository": checked(args.repo, NAME, "repository key"), "branch": checked(args.branch, BRANCH, "branch"),
        "head": checked(args.head, SHA, "head (a full commit SHA)"), "log": str(log),
        "state": "queued", "step": None, "exitStatus": None, "remoteSha": None,
    }
    wait = config["policy"] == "flock" if args.wait is None else args.wait
    return {"record": record, "command": command, "cwd": os.getcwd(), "env": dict(env), "wait": wait,
            "timeout": args.timeout, "shipLock": checked(args.ship_lock, NAME, "ship lock name"),
            "remote": checked(args.remote, REMOTE, "remote name"),
            "root": str(config["root"]), "fleetLock": str(config["fleetLock"])}


def private_directory(path):
    """Make the log directory exactly 0700, whatever umask, inherited setgid or group bits it has, as the job's log
    and events files in it are the officer's alone (the README's private log). It acts on the resolved directory,
    through a descriptor: O_NOFOLLOW refuses a symbolic link as the last component only, and the directories above
    it are followed, as the mkdir before it follows them. The repair is best effort: a last component that is a
    symbolic link (ELOOP), a directory of another user's, or any error leaves it as it is and the launch goes on,
    and an error closing the descriptor does not undo a mode already changed."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return
    try:
        if os.fstat(fd).st_uid == os.getuid():
            os.fchmod(fd, 0o700)
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def launch(args, config, env):
    if env.get("FLEET_JOB_ID"):
        # The outer job holds the locks an inner one would wait for, forever: refuse, never run it inline.
        raise JobError(f"{COMMAND}: refused inside fleet job {env['FLEET_JOB_ID']}, which already holds the locks; "
                       "run the command directly")
    spec = job_spec(args, config, env)
    config["logs"].mkdir(mode=0o700, parents=True, exist_ok=True)
    private_directory(config["logs"])
    log = Path(spec["record"]["log"])
    log.touch(mode=0o600)
    record_path = config["root"] / config["officer"] / f"{spec['record']['job']}.json"
    with open(log, "ab") as output:
        supervisor = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "_supervise"],
                                      stdin=subprocess.PIPE, stdout=output, stderr=output, start_new_session=True,
                                      env=env)
    supervisor.stdin.write(json.dumps(spec).encode())
    supervisor.stdin.close()
    deadline = time.monotonic() + 30
    while not record_path.exists():
        if supervisor.poll() is not None or time.monotonic() > deadline:
            raise JobError(f"{COMMAND}: the supervisor did not start; see {log}")
        time.sleep(POLL)
    if args.detach:
        print(spec["record"]["job"])
        return 0
    return follow(supervisor, record_path, log)


def follow(supervisor, record_path, log):
    """Copy the job's log to standard output until it ends, then return its exit status. It stops only at an end
    of the log read after the supervisor had exited, so the job's last output, written just before, is copied."""
    with open(log, "rb") as source:
        while True:
            exited = supervisor.poll() is not None
            chunk = source.read(65536)
            if chunk:
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                continue
            if exited:
                break
            time.sleep(POLL)
    record = derive(json.loads(record_path.read_text()), record_path.parent)
    if record.get("derived") or record.get("exitStatus") is None:
        return EXIT.get(record["state"], 1)
    return record["exitStatus"]


# --- Status --------------------------------------------------------------------------------------------------------


def status(config, since_hours):
    at = datetime.now(timezone.utc)
    running, waiting, ended, now_stamp = [], [], [], at.strftime("%Y-%m-%dT%H:%M:%SZ")
    for record, _ in read_records(config["root"]):
        entry = {key: record.get(key) for key in ("job", "officer", "crew", "label", "repository", "branch", "head",
                                                    "state", "step", "sweeping", "swept", "waitingOn", "reason",
                                                    "exitStatus",
                                                    "remoteSha", "holder", "queuedAt", "startedAt", "endedAt")}
        if record["state"] == "started":
            entry["elapsedSeconds"] = seconds_since(record["startedAt"], at)
            running.append(entry)
        elif record["state"] == "queued":
            entry["waitedSeconds"] = seconds_since(record["queuedAt"], at) if record.get("queuedAt") else 0
            waiting.append(entry)
        elif record["state"] in ENDED:
            # One end time for both the window and the order. An ending derived now (its supervisor gone) has none
            # recorded, so it ended now.
            end = now_stamp if record.get("derived") else (
                record.get("endedAt") or record.get("startedAt") or record.get("queuedAt"))
            if end is None or seconds_since(end, at) <= since_hours * 3600:
                ended.append((end or "", entry))
    waiting.sort(key=lambda entry: entry.get("queuedAt") or "")
    ended = [entry for _, entry in sorted(ended, key=lambda pair: pair[0])]
    held = fleet_lock_held(config["fleetLock"])
    return {"running": running, "waiting": waiting, "ended": ended, "fleetLockHeld": held,
            "unrecordedHolder": bool(held) and not running}


def duration(seconds):
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h{minutes:02d}m" if hours else f"{minutes}m{seconds:02d}s"


def who(entry):
    return entry["officer"] + (f"/{entry['crew']}" if entry.get("crew") else "")


def status_text(report):
    lines = ["Running:"]
    lines += [f"  {e['job']}  {who(e)}  {e['label']}  for {duration(e['elapsedSeconds'])}"
              + (f"  step {e['step']}" if e.get("step") else "")
              + ("  sweeping what it left (locks held until it is gone)" if e.get("sweeping") else "")
              + (f", signals to {failed} of them failing" if (failed := (e.get("swept") or {}).get("signalFailed"))
                 else "")
              for e in report["running"]] or ["  none"]
    if report["unrecordedHolder"]:
        lines.append("  the fleet lock is held by a job outside the ledger")
    lines.append("Waiting, in the order they joined the queue:")
    lines += [f"  {e['job']}  {who(e)}  {e['label']}  waited {duration(e['waitedSeconds'])}"
              + (f"  for the {e['waitingOn']} lock" if e.get("waitingOn") else "") for e in report["waiting"]] \
        or ["  none"]
    lines.append("Ended, the most recent last:")
    left_out = max(0, len(report["ended"]) - ENDED_SHOWN)
    if left_out:
        lines.append(f"  {left_out} earlier {'one' if left_out == 1 else 'ones'} left out; --json lists every one")
    lines += [ended_line(e) for e in report["ended"][left_out:]] or ["  none"]
    return "\n".join(lines) + "\n"


def ended_line(e):
    """One ended job: its state and reason, its exit status, the step an interrupted job was at, the job that held
    a refused one's lock, and the remote's SHA as a push recorded it (its prefix), each when known and well formed."""
    code, sha = e.get("exitStatus"), e.get("remoteSha")
    return (f"  {e['job']}  {who(e)}  {e['label']}  {e['state']}" + (f" ({e['reason']})" if e.get("reason") else "")
            + (f"  exit {code}" if isinstance(code, int) and not isinstance(code, bool) else "")
            + (f"  at step {e['step']}" if e["state"] == "interrupted" and e.get("step") else "")
            + (f"  held by {e['holder']['job']}" if e["state"] == "refused" and (e.get("holder") or {}).get("job")
               else "")
            + (f"  remote {sha[:12]}" if isinstance(sha, str) and SHA.fullmatch(sha) else ""))


# --- Command line --------------------------------------------------------------------------------------------------


def parser():
    top = argparse.ArgumentParser(prog=COMMAND, description="Run heavy checks and pushes under the fleet lock.")
    verbs = top.add_subparsers(dest="verb", required=True)
    for verb in ("run", "push"):
        sub = verbs.add_parser(verb)
        sub.add_argument("--label")
        sub.add_argument("--crew")
        sub.add_argument("--ship-lock")
        sub.add_argument("--repo")
        sub.add_argument("--branch")
        sub.add_argument("--head")
        waiting = sub.add_mutually_exclusive_group()
        waiting.add_argument("--wait", dest="wait", action="store_true", default=None)
        waiting.add_argument("--no-wait", dest="wait", action="store_false")
        sub.add_argument("--timeout", type=float)
        sub.add_argument("--detach", action="store_true")
        if verb == "run":
            sub.add_argument("command", nargs=argparse.REMAINDER)
        else:
            sub.add_argument("--remote", default="origin")
            sub.add_argument("--signed", action="store_true", help="refused for now; see the module docstring")
    show = verbs.add_parser("status")
    show.add_argument("--json", action="store_true")
    show.add_argument("--since", type=float, default=24,
                      help="hours of ended jobs, however they ended, to show (default 24)")
    return top


def main(argv=None, env=None):
    env = dict(os.environ if env is None else env)
    if argv is None:
        argv = sys.argv[1:]
    if argv[:1] == ["_supervise"]:
        return supervise()
    if argv[:1] in (["_sweeping"], ["_ended"]) and len(argv) == 3 and argv[2].isdigit():
        return keeper_writes(argv[1], int(argv[2]), sweeping if argv[0] == "_sweeping" else ended)
    args = parser().parse_args(argv)
    if args.verb == "push" and args.signed:
        # Before any lock or record: the adapter would publish HEAD, not the checked head.
        print(f"{COMMAND}: signed pushes need a Stargate adapter that accepts an expected head; until then, use "
              "subspace-github-officer push directly", file=sys.stderr)
        return 2
    config = settings(env)
    try:
        persist_derived(config)
        if args.verb == "status":
            report = status(config, args.since)
            sys.stdout.write(json.dumps(report, indent=2) + "\n" if args.json else status_text(report))
            return 0
        if args.timeout is not None and args.timeout <= 0:
            raise JobError(f"{COMMAND}: --timeout must be positive")
        if args.verb == "run":
            args.remote = "origin"
        return launch(args, config, env)
    except JobError as error:
        print(error, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
