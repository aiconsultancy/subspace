#!/usr/bin/env python3
"""fleet-job's keeper: between a job's supervisor (lib/fleet_job.py) and the job, it starts the job and stops
everything the job leaves.

It is the job's subreaper (PR_SET_CHILD_SUBREAPER), so every process the job starts, whatever its process group
or session, becomes the keeper's child once its own parent has gone. It holds the lock descriptors the supervisor
passed, which the job never inherits, and gets SIGTERM if the supervisor dies (PR_SET_PDEATHSIG). When the job
ends, a stop reaches it or the supervisor dies, it sweeps: SIGTERM to each of its children, SIGKILL after
KEEP_GRACE seconds, each through a pidfd and only once that process's parent is checked to be the keeper, until
its own wait reports no child left (ECHILD). Only then does it exit, and with it its hold on the locks.

The supervisor starts it as `python3 -I fleet_job_keeper.py <supervisor PID>`, with its spec on standard input:
the job's command, the lock descriptors, the file the sweep's report goes to and the command that writes the
ending down if the supervisor is gone. It refuses to run, and starts nothing, unless its parent is that PID and
is fleet-job's supervisor (`fleet_job.py _supervise`, beside this file): run on its own it would run outside the
ledger and the locks. It imports only the standard library, and nothing of fleet_job."""

import contextlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

COMMAND = "fleet-job"
KEEP_GRACE = 10  # Seconds the keeper gives what a job left behind between SIGTERM and SIGKILL.
POLL = 0.05
PR_SET_PDEATHSIG, PR_SET_CHILD_SUBREAPER = 1, 36
SUPERVISOR = Path(__file__).resolve().with_name("fleet_job.py")


def prctl(option, value):
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(option, value, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, f"prctl({option}): {os.strerror(error)}")


def job_session(parent):
    """In the job, before it starts: a session and process group of its own, and SIGTERM if the keeper (parent)
    dies first. If the keeper is already gone, the job does not start."""
    os.setsid()
    prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
    if os.getppid() != parent:
        raise OSError(f"the keeper {parent} exited before the job started")


def supervised_by(supervisor):
    """Whether this process's parent is supervisor, and is fleet-job's supervisor beside this file."""
    if os.getppid() != supervisor:
        return False
    try:
        argv = Path(f"/proc/{supervisor}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return False
    return argv[1:3] == [os.fsencode(str(SUPERVISOR)), b"_supervise"]


class Stopping(Exception):
    """A stop signal reached the keeper while it waited for the job."""


class Keeper:
    """The job's subreaper, sweep and report, as the module's docstring describes."""

    def __init__(self, spec, supervisor):
        self.spec, self.supervisor = spec, supervisor
        self.job = self.status = self.stopping = None
        self.sweeping = self.unstarted = False
        self.killed = {}  # The command name of each process the sweep signalled, by PID.

    def stop(self, signum, _frame):
        if self.sweeping or self.stopping:
            return
        self.stopping = signum
        raise Stopping

    def run(self):
        for fd in self.spec["locks"]:
            os.set_inheritable(fd, False)  # pass_fds made them inheritable: the job must never hold a lock.
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(signum, self.stop)
        try:
            prctl(PR_SET_CHILD_SUBREAPER, 1)
            prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
            # After the death signal is set: a supervisor that died before then could not signal the keeper.
            if not supervised_by(self.supervisor):
                print(f"{COMMAND}: the keeper runs only under fleet-job's supervisor {self.supervisor}, which is not "
                      "its parent: use fleet-job run", file=sys.stderr, flush=True)
                return 2
            keeper = os.getpid()
            try:
                self.job = subprocess.Popen(self.spec["command"], stdin=subprocess.DEVNULL, close_fds=True,
                                            preexec_fn=lambda: job_session(keeper))
            except (OSError, subprocess.SubprocessError) as error:
                self.unstarted = True
                print(f"{COMMAND}: the job did not start: {error}", file=sys.stderr, flush=True)
            while self.job is not None and self.status is None and self.reap(0):
                pass
        except Stopping:
            pass
        self.sweeping = True
        self.sweep()
        self.report()
        return self.exit_status()

    def reap(self, flags):
        """Reap one exited child, noting the job's status. False once the keeper has no child left (ECHILD)."""
        try:
            pid, status = os.waitpid(-1, flags)
        except ChildProcessError:
            return False
        if pid and self.job is not None and pid == self.job.pid and self.status is None:
            self.status = status
            self.job.returncode = os.waitstatus_to_exitcode(status)  # Reaped here: Popen must not wait for it.
        return True

    def children(self):
        """The keeper's own children: its task's children list, or a scan of /proc where that list is missing."""
        pids = []
        try:
            for task in Path("/proc/self/task").iterdir():
                pids += [int(pid) for pid in (task / "children").read_text().split()]
            if pids:
                return pids
        except OSError:
            pass
        me = os.getpid()
        for entry in Path("/proc").iterdir():
            if entry.name.isdigit():
                with contextlib.suppress(OSError, ValueError, IndexError):
                    if int((entry / "stat").read_text().rsplit(")", 1)[1].split()[1]) == me:
                        pids.append(int(entry.name))
        return pids

    def signal(self, pid, signum):
        """Signal pid through a pidfd, and only if, with the pidfd held, its parent is this keeper: never a bare
        PID. Returns its command name, or None when it was not signalled."""
        try:
            fd = os.pidfd_open(pid)
        except OSError:
            return None
        try:
            stat = Path(f"/proc/{pid}/stat").read_text()
            if int(stat.rsplit(")", 1)[1].split()[1]) != os.getpid():
                return None
            signal.pidfd_send_signal(fd, signum)
            return stat[stat.index("(") + 1:stat.rindex(")")]
        except (OSError, ValueError, IndexError):
            return None
        finally:
            os.close(fd)

    def sweep(self):
        """SIGTERM each child, SIGKILL after KEEP_GRACE seconds, until the keeper's own wait reports no child left
        (ECHILD): an empty scan never ends it."""
        deadline, sent = time.monotonic() + KEEP_GRACE, {}
        while True:
            while True:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    return
                if not pid:
                    break
                if self.job is not None and pid == self.job.pid and self.status is None:
                    self.status = status
                    self.job.returncode = os.waitstatus_to_exitcode(status)
            signum = signal.SIGKILL if time.monotonic() >= deadline else signal.SIGTERM
            for pid in self.children():
                if sent.get(pid) != signum and (name := self.signal(pid, signum)) is not None:
                    sent[pid] = signum
                    self.killed.setdefault(pid, name)
            time.sleep(POLL)

    def report(self):
        """What the sweep stopped, in the log and in the report file the supervisor's ending reads. If the
        supervisor is gone, the keeper runs the command it was given to write the ending down, still holding the
        job's lock."""
        swept = {"count": len(self.killed), "commands": sorted(set(self.killed.values()))}
        with contextlib.suppress(OSError):
            if swept["count"]:
                print(f"{COMMAND}: stopped {swept['count']} process(es) the job left: {', '.join(swept['commands'])}",
                      file=sys.stderr, flush=True)
            Path(self.spec["swept"]).write_text(json.dumps(swept))
        if os.getppid() == self.supervisor or not self.spec.get("ending"):
            return
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(self.spec["ending"], stdin=subprocess.DEVNULL, close_fds=True, timeout=60, check=False)

    def exit_status(self):
        """The job's own: its exit code, or the signal that ended it, re-raised so the supervisor sees a signal."""
        if self.unstarted:
            return 127
        if self.status is None:
            return 128 + (self.stopping or signal.SIGTERM)
        if os.WIFEXITED(self.status):
            return os.WEXITSTATUS(self.status)
        signum = os.WTERMSIG(self.status)
        with contextlib.suppress(OSError, ValueError):  # SIGKILL's disposition cannot change, nor need it.
            signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)
        return 128 + signum


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1 or not argv[0].isdigit() or sys.stdin.isatty():
        print(f"{COMMAND}: the keeper runs only under fleet-job's supervisor: use fleet-job run", file=sys.stderr)
        return 2
    spec = json.loads(sys.stdin.read())
    sys.stdin.close()
    return Keeper(spec, int(argv[0])).run()


if __name__ == "__main__":
    sys.exit(main())
