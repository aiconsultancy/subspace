#!/usr/bin/env python3
"""fleet-job's keeper: between a job's supervisor (lib/fleet_job.py) and the job, it starts the job and stops
everything the job leaves.

It is the job's subreaper (PR_SET_CHILD_SUBREAPER), so every process the job starts, whatever its process group
or session, becomes the keeper's child once its own parent has gone. It holds the lock descriptors the supervisor
passed, which the job never inherits, and gets SIGTERM if the supervisor dies (PR_SET_PDEATHSIG). Its stop
signals are blocked and taken in its one loop (Keeper.wait), never by a handler. When the job ends, a stop reaches
it or the supervisor dies, it sweeps: SIGTERM to each of its children, SIGKILL after KEEP_GRACE seconds, each
through a pidfd and only once that process's parent is checked to be the keeper, until its own wait reports no
child left (ECHILD), however long that takes. Only then does it exit, and with it its hold on the locks. A signal
it cannot send is logged and reported (signalFailed), so a sweep that cannot end shows why. Where pidfds cannot be
opened or signalled it starts no job.

The supervisor starts it as `python3 -I fleet_job_keeper.py <supervisor PID>`, with its spec on standard input:
the job's command, the lock descriptors and which of them is the job's lock, the file the sweep's report goes to
(swept_path(); read_sweep() reads it), the file it creates once its sweep has something to stop (marker_path(),
which the supervisor records), and the commands that record the sweep and write the ending down if the supervisor
is gone. It refuses to run, and starts nothing, unless its parent is that PID and is fleet-job's supervisor
(`fleet_job.py _supervise`, beside this file): run on its own it would run outside the ledger and the locks. It
imports only the standard library, and nothing of fleet_job."""

import contextlib
import errno
import json
import os
from pathlib import Path
import resource
import signal
import subprocess
import sys
import time

COMMAND = "fleet-job"
KEEP_GRACE = 10  # Seconds the keeper gives what a job left behind between SIGTERM and SIGKILL.
POLL = 0.05
PR_SET_PDEATHSIG, PR_SET_CHILD_SUBREAPER = 1, 36
STOPS = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}
SUPERVISOR = Path(__file__).resolve().with_name("fleet_job.py")


def swept_path(log):
    """Where the keeper reports what its sweep stopped: beside the job's private log."""
    return Path(log).with_suffix(".swept")


def marker_path(log):
    """The file the keeper creates once its sweep has something to stop, for the supervisor to record."""
    return Path(log).with_suffix(".sweeping")


def read_sweep(path):
    """The keeper's report of what its sweep stopped, as a record's `swept`, or None if there is none or it is not
    one the keeper writes (the job could write that file too). Written while the sweep goes on, it is not yet
    complete (complete: false); signalFailed counts the processes a signal could not be sent to."""
    try:
        swept = json.loads(Path(path).read_text())
        count, commands = swept["count"], swept["commands"]
        failed, complete = swept.get("signalFailed", 0), swept.get("complete", True)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    if any(type(number) is not int or number < 0 for number in (count, failed)) or type(complete) is not bool or \
            not isinstance(commands, list) or not all(isinstance(name, str) for name in commands):
        return None
    return {"count": count, "commands": commands, **({"signalFailed": failed} if failed else {}),
            **({} if complete else {"complete": False})}


def prctl(option, value):
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(option, value, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, f"prctl({option}): {os.strerror(error)}")


def unblock_stops():
    """In a process the keeper starts, before it runs: the stop signals the keeper blocks are its own again."""
    signal.pthread_sigmask(signal.SIG_UNBLOCK, STOPS)


def job_session(parent):
    """In the job, before it starts: its stop signals unblocked, a session and process group of its own, and
    SIGTERM if the keeper (parent) dies first. If the keeper is already gone, the job does not start."""
    unblock_stops()
    os.setsid()
    prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
    if os.getppid() != parent:
        raise OSError(f"the keeper {parent} exited before the job started")


def stat_of(pid):
    """(parent PID, command name) from /proc/<pid>/stat, read as bytes: the name is whatever the process set, so it
    may hold a ")" or invalid or truncated UTF-8. The fields after it follow its last ")", and only the name is
    decoded, with replacement, so no name can keep a process from being signalled."""
    data = Path(f"/proc/{pid}/stat").read_bytes()
    close = data.rindex(b")")
    return int(data[close + 1:].split()[1]), data[data.index(b"(") + 1:close].decode(errors="replace")


def supervised_by(supervisor):
    """Whether this process's parent is supervisor, and is fleet-job's supervisor beside this file."""
    if os.getppid() != supervisor:
        return False
    try:
        argv = Path(f"/proc/{supervisor}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return False
    return argv[1:3] == [os.fsencode(str(SUPERVISOR)), b"_supervise"]


class Keeper:
    """The job's subreaper, sweep and report, as the module's docstring describes."""

    def __init__(self, spec, supervisor):
        self.spec, self.supervisor = spec, supervisor
        self.job = self.status = None
        self.killed = []  # The command name of each process the sweep signalled, once each.
        self.failed, self.failures = set(), 0  # The children a signal fails to reach now, and how many ever did.
        self.shown = None  # Who shows the sweep in the record: "supervisor" (through the marker) or "keeper".

    def run(self):
        for fd in self.spec["locks"]:
            os.set_inheritable(fd, False)  # pass_fds made them inheritable: the job must never hold a lock.
        signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)  # Taken in wait(), so none can land between two steps.
        prctl(PR_SET_CHILD_SUBREAPER, 1)
        prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
        # After the death signal is set: a supervisor that died before then could not signal the keeper.
        if not supervised_by(self.supervisor):
            print(f"{COMMAND}: the keeper runs only under fleet-job's supervisor {self.supervisor}, which is not "
                  "its parent: use fleet-job run", file=sys.stderr, flush=True)
            return 2
        if not signal.sigpending() & STOPS:  # A stop already here: the job never starts.
            self.start()
        self.wait(sweeping=self.job is None)
        self.report()
        return self.exit_status()

    def start(self):
        """Start the job, unless the keeper could not stop what it leaves: with no pidfds here to open and signal
        (signal 0, to itself), it fails closed."""
        try:
            fd = os.pidfd_open(os.getpid())
            try:
                signal.pidfd_send_signal(fd, 0)
            finally:
                os.close(fd)
        except (AttributeError, OSError) as error:
            reason = f"this system gives the keeper no pidfds to stop what it leaves with ({error})"
        else:
            keeper = os.getpid()
            try:
                self.job = subprocess.Popen(self.spec["command"], stdin=subprocess.DEVNULL, close_fds=True,
                                            preexec_fn=lambda: job_session(keeper))
                return
            except (OSError, subprocess.SubprocessError) as error:
                reason = str(error)
        print(f"{COMMAND}: the job did not start: {reason}", file=sys.stderr, flush=True)

    def wait(self, sweeping=False):
        """The keeper's one loop: reap whatever has exited, noting the job's status, and wait up to POLL for a stop
        signal (the supervisor's, or its death's). Once the job has ended or a stop has come (sweeping), it sweeps:
        SIGTERM each child, SIGKILL after KEEP_GRACE seconds, until its own wait reports no child left (ECHILD),
        however long that takes: an empty scan never ends it. Once it has something to stop, the record shows it
        (show_sweep())."""
        deadline, sent = None, {}  # The signal last sent to each child, by PID, until that child is reaped.
        while True:
            while True:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    return
                if not pid:
                    break
                sent.pop(pid, None)  # Reaped: a process that takes its PID next is another, to signal afresh.
                self.failed.discard(pid)
                if self.job is not None and pid == self.job.pid and self.status is None:
                    self.status, sweeping = status, True
                    self.job.returncode = os.waitstatus_to_exitcode(status)  # Reaped here: Popen must not wait.
            if sweeping:
                if deadline is None:
                    deadline = time.monotonic() + KEEP_GRACE
                signum = signal.SIGKILL if time.monotonic() >= deadline else signal.SIGTERM
                for pid in self.children():
                    if sent.get(pid) != signum and (name := self.signal(pid, signum)) is not None:
                        if pid not in sent:
                            self.killed.append(name)
                        sent[pid] = signum
                self.show_sweep()
            if signal.sigtimedwait(STOPS, POLL) is not None:
                sweeping = True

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
                    if stat_of(entry.name)[0] == me:
                        pids.append(int(entry.name))
        return pids

    def signal(self, pid, signum):
        """Signal pid through a pidfd, and only if, with the pidfd held, its parent is this keeper: never a bare
        PID. Returns its command name, or None when it was not signalled."""
        try:
            fd = os.pidfd_open(pid)
        except OSError as error:
            return self.failure(pid, error)
        try:
            parent, name = stat_of(pid)
            if parent != os.getpid():
                return None
            signal.pidfd_send_signal(fd, signum)
            return name
        except (OSError, ValueError, IndexError) as error:
            return self.failure(pid, error)
        finally:
            os.close(fd)

    def failure(self, pid, error):
        """A signal that could not reach pid: nothing for a process already gone (ESRCH), else logged once for it and
        counted, for the report and the record (show_sweep()). Returns None, as signal() does."""
        if getattr(error, "errno", None) != errno.ESRCH and pid not in self.failed:
            self.failed.add(pid)
            self.failures += 1
            print(f"{COMMAND}: could not signal process {pid} the job left: {error}", file=sys.stderr, flush=True)

    def swept(self, complete=True):
        """What the sweep has stopped, and failed to signal, as read_sweep() reads it."""
        return {"count": len(self.killed), "commands": sorted(set(self.killed)),
                **({"signalFailed": self.failures} if self.failures else {}),
                **({} if complete else {"complete": False})}

    def record(self, command):
        """Run one of the commands that write the record once the supervisor is gone, with the job's lock
        descriptor, which it checks the keeper holds (fleet_job.keeper_writes())."""
        fd = self.spec["jobLock"]
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run([*command, str(fd)], stdin=subprocess.DEVNULL, close_fds=True, pass_fds=(fd,),
                           preexec_fn=unblock_stops, timeout=KEEP_GRACE, check=False)

    def show_sweep(self):
        """Once the sweep has something to stop, and again each time a signal newly fails, make it visible in the
        record, with the report so far: through the supervisor while it is there (the marker file it watches),
        else, as the supervisor is gone, through the keeper's own command."""
        shown = ("supervisor" if os.getppid() == self.supervisor else "keeper", self.failures)
        if not (self.killed or self.failures) or shown == self.shown:
            return
        self.shown = shown
        with contextlib.suppress(OSError):
            Path(self.spec["swept"]).write_text(json.dumps(self.swept(complete=False)))
            if shown[0] == "supervisor":
                Path(self.spec["marker"]).touch()
        if shown[0] == "keeper" and self.spec.get("sweeping"):
            self.record(self.spec["sweeping"])

    def report(self):
        """What the sweep stopped, in the log and in the report file (read_sweep()) the supervisor's ending reads.
        If the supervisor is gone, the keeper runs the command it was given to write the ending down, still holding
        the job's lock."""
        swept = self.swept()
        with contextlib.suppress(OSError):
            if swept["count"]:
                print(f"{COMMAND}: stopped {swept['count']} process(es) the job left: {', '.join(swept['commands'])}",
                      file=sys.stderr, flush=True)
            Path(self.spec["swept"]).write_text(json.dumps(swept))
        if os.getppid() != self.supervisor and self.spec.get("ending"):
            self.record(self.spec["ending"])

    def exit_status(self):
        """The job's own: its exit code, or the signal that ended it, re-raised so the supervisor sees a signal (with
        no core dump, which would hold the job's command); 127 if it never started."""
        if self.status is None:
            return 127
        if os.WIFEXITED(self.status):
            return os.WEXITSTATUS(self.status)
        signum = os.WTERMSIG(self.status)
        with contextlib.suppress(OSError, ValueError):
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        with contextlib.suppress(OSError, ValueError):  # SIGKILL's disposition cannot change, nor need it.
            signal.signal(signum, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signum})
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
