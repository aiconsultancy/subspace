"""Share only typed acceptance observations. Raw command output stays in a separate private folder."""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import stat
import tempfile

import engineer_model as model

KNOWN_UNITS = model.SELF | {model.GATEWAY, model.PROXY, model.DAILY_TIMER}
KNOWN_CHECKS = {model.FLEET} | KNOWN_UNITS | set(model.REPORTED_CHECKS) | {
    model.CONFIG, model.INSTALLER, model.INSTALLER_CHECK, model.GATEWAY_CHECK, model.PROXY_CHECK,
}

class Failure(Exception):
    """A check failed, with a harness-authored, shareable message."""


class Skipped(Exception):
    """An optional scenario was not applicable."""


@contextmanager
def interrupt_on_termination():
    """Unwind the scenario's cleanup on a job stop or SSH disconnect."""
    def interrupt(*_):
        raise KeyboardInterrupt

    previous = {}
    try:
        for sig in (signal.SIGTERM, signal.SIGHUP):
            previous[sig] = signal.signal(sig, interrupt)
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


@contextmanager
def defer_interrupts():
    """Defer handled signals while arming cleanup; SIGKILL cannot be deferred."""
    old = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM, signal.SIGHUP})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)


class Evidence:
    def __init__(self, root, scenario, run, clock):
        self.root, self.scenario, self.command, self.clock = root, scenario, run, clock
        self.failures = []

    def __enter__(self):
        private_root = self.root.with_name(self.root.name + "-private")
        private_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = private_root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise Failure("the private diagnostics directory is not owner-only")
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.out = Path(tempfile.mkdtemp(prefix=f"{stamp}-{self.scenario}.", dir=self.root))
        self.private = private_root / self.out.name
        self.private.mkdir(mode=0o700)
        return self

    def __exit__(self, kind, error, _traceback):
        with defer_interrupts():
            outcome = f"skipped: {error}" if isinstance(error, Skipped) else "passed"
            if error is not None and not isinstance(error, Skipped):
                self.failure(error)
            if self.failures:
                outcome = f"failed: {'; '.join(self.failures)}"
            (self.out / "outcome.txt").write_text(outcome + "\n")
            self.log(f"{self.scenario}: {outcome}")
        print(f"{self.scenario}: {outcome}\nEvidence: {self.out}\nPrivate diagnostics (do not share): {self.private}")
        return isinstance(error, (Exception, KeyboardInterrupt))

    def guarded(self, operation, prefix):
        try:
            operation()
        except (Exception, KeyboardInterrupt) as error:
            self.failure(error, prefix)

    def failure(self, error, prefix=""):
        reason = "interrupted" if isinstance(error, KeyboardInterrupt) else (
            str(error) if isinstance(error, Failure) else type(error).__name__)
        self.failures.append(prefix + reason)

    def run(self, *args, **kwargs):
        started = self.clock()
        status = "interrupted"
        try:
            result = self.command(*args, **kwargs)
            status = f"exit {result.returncode}"
            return result
        finally:
            try:
                with (self.private / "commands.tsv").open("a") as commands:
                    commands.write(f"{' '.join(map(str, args))}\t{status}\t{int(self.clock() - started)}s\n")
            except OSError as error:
                self.failure(error, "diagnostic: ")

    def log(self, message):
        """Only call with a harness-authored message, never raw command output."""
        with (self.out / "log.txt").open("a") as log:
            log.write(f"{datetime.now(timezone.utc):%H:%M:%SZ} {message}\n")

    def record(self, filename, result):
        self.private_text(filename, result.stdout or "")
        self.private_text(str(Path(filename).with_suffix(".err")), getattr(result, "stderr", "") or "")
        return result

    def private_text(self, filename, text):
        (self.private / filename).write_text(text)

    def diagnostic(self, filename, result):
        try:
            self.record(filename, result)
        except OSError as error:
            self.failure(error, "diagnostic: ")

    def read_baseline(self):
        with os.fdopen(os.open(self.private.parent / "boot-baseline.json", os.O_RDONLY | os.O_NOFOLLOW)) as source:
            return json.load(source)

    def write_baseline(self, value):
        with tempfile.NamedTemporaryFile(mode="w", dir=self.private, delete=False) as staged:
            try:
                json.dump(value, staged)
                staged.flush()
                os.replace(staged.name, self.private.parent / "boot-baseline.json")
            finally:
                Path(staged.name).unlink(missing_ok=True)

    def write(self, filename, value):
        (self.out / filename).write_text(json.dumps(value, indent=1))


def known(value, choices):
    return value if isinstance(value, str) and value in choices else "<other>"


def enum_text(enum, value):
    return known(value, {item.value for item in enum})


def checked(checks):
    return {key: value for key, value in checks.items() if key in KNOWN_CHECKS and type(value) is bool} \
        if isinstance(checks, dict) else {}


@dataclass(frozen=True)
class PassObservation:
    at: int
    lastRunID: int | None
    deferred: bool
    checks: dict[str, bool]
    faults: tuple[str, ...]

    @classmethod
    def from_pass(cls, last):
        completed = isinstance(last, model.CompletedPass)
        return cls(last.at, last.run_id if completed else None, not completed, checked(last.checks),
                   tuple(known(key, KNOWN_CHECKS) for key in last.faults))


def run_evidence(row):
    verification = row["verification"]
    return {"id": row["id"], "started": row["started"] if type(row["started"]) is int else None,
            "action": enum_text(model.Action, row["action"]), "outcome": enum_text(model.Outcome, row["outcome"]),
            "target": known(row["target"], KNOWN_CHECKS),
            "checks": checked(verification.get("checks") if isinstance(verification, dict) else None)}
