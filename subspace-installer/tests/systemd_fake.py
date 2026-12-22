"""systemctl as engineer_systemd.run_transient asks it, for tests that launch no real unit: each unit's verdict
(show), then its stop or reset, recorded. One fake for every launcher test."""

import subprocess
import sys

from engineer_systemd import REACHED, literal_argv

COLLECTED = None  # a unit systemd no longer has


class Units:
    """A run= callable. A unit's state is what ended(), running() or queued() recorded for it, else the default: a
    unit that ended with result and status (ExecMainCode code), one still active, or, with result None, one systemd
    has already collected. Like systemd, it collects a unit that ended with Result=success unless its client still
    holds it, and keeps a failed one. A stop leaves a unit stopped, and collected. The first unknown shows fail."""

    def __init__(self, result=None, status=0, *, active="failed", code="1", unknown=0, not_found_exit=0):
        self.default = COLLECTED if result is None else (active, "0", result, code, status)
        self.unknown = unknown
        self.not_found_exit = not_found_exit  # systemctl's status with a not-found reply: 0, or 4 on some versions
        self.units = {}
        self.verbs = []
        self.commands = []  # every systemctl command line in full

    def ended(self, unit, status, *, result=None, code="1", held=False):
        """Record that unit ended with exit status (or, with code 2 or 3, the signal), as systemd reports it. held:
        its client has not yet let go of it, so even a successful one is still there."""
        result = result or ("success" if status == 0 else "exit-code")
        if result == "success" and not held:
            self.units[unit] = COLLECTED
        else:
            self.units[unit] = ("inactive" if result == "success" else "failed", "0", result, code, status)

    def running(self, unit):
        """Record that unit is still running: systemd shows the default Result, success, until it ends."""
        self.units[unit] = ("active", "0", "success", "0", 0)

    def queued(self, unit):
        """Record that unit's start is still queued: inactive, never run, with the default Result, success."""
        self.units[unit] = ("inactive", "4242", "success", "0", 0)

    def cancelled(self, unit):
        """Record that unit's start was cancelled, or failed, before it ran: inactive with no job, the default
        Result, success, and no main process (ExecMainCode=0)."""
        self.units[unit] = ("inactive", "", "success", "0", 0)

    def stopped(self, verb):
        """The units a verb (stop, reset-failed, show) was run for, in order."""
        return [unit for name, unit in self.verbs if name == verb]

    def __call__(self, *argv, timeout=8, capture=False):
        verb, unit = argv[1], argv[-1]
        self.verbs.append((verb, unit))
        self.commands.append(argv)
        if verb == "stop":
            self.units[unit] = COLLECTED
        if verb != "show":
            return subprocess.CompletedProcess(argv, 0, "")
        if self.unknown > 0:
            self.unknown -= 1
            return subprocess.CompletedProcess(argv, 1, "")
        state = self.units.get(unit, self.default)
        if state is COLLECTED:
            reply = f"Id={unit}\nLoadState=not-found\nActiveState=inactive\nJob=\nResult=success\n"
            return subprocess.CompletedProcess(argv, self.not_found_exit, reply)
        active, job, result, code, status = state
        return subprocess.CompletedProcess(argv, 0, f"Id={unit}\nLoadState=loaded\nActiveState={active}\nJob={job}\n"
                                                    f"Result={result}\nExecMainCode={code}\n"
                                                    f"ExecMainStatus={status}\n")


def unit_command(argv):
    """The command a systemd-run command line (run_transient's) gives its unit, without the guard shell around it
    (engineer_systemd.REACHED), dollars still doubled."""
    command = tuple(argv[argv.index("--") + 1:])
    if command[:2] == ("/bin/sh", "-c") and command[2] in literal_argv((REACHED,)):
        return command[4:]
    return command


def client(argv, code=0, **options):
    """systemd-run's client for argv (run_transient's command line), as a real process: the unit's start line
    (engineer_systemd.REACHED), then exit code."""
    marker = argv[argv.index("-c", argv.index("--")) + 2]
    return subprocess.Popen((sys.executable, "-c", f"print({marker!r}); raise SystemExit({code})"), **options)
