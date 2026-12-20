"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service, its probes, journal, installer and engineer_settlement all use these. Standard library only.
"""

from dataclasses import asdict, dataclass, fields, replace
from enum import Enum
import json
import os
from pathlib import Path
import re
import stat

from fleet_validate import LINUX_USER, UNIT

ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
MODEL_AGENT = "engineer"
MODEL_STEPS = 8
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
ENGINEER_SERVICE = "subspace-fleet-engineer.service"
ENGINEER_USER = "ss-fleet-engineer"
ENGINEER_RUNTIME = "subspace-fleet-engineer"
REQUEST_TEXT_LIMIT = 2000  # operator request text, in UTF-8 bytes, as every intake admits it
# The local request grant: root and the engineer.requestUsers an install render resolved and checked, as
# {UID: account name}. Only an install writes it (root's, 0644: UIDs and names are not secret); the Engineer reads it
# for every connection, so a revocation applies as soon as it is written.
GRANT_LIMIT = 64 * 1024
GRANT_OWNER = 0
MODEL_WORKER = "subspace-fleet-engineer-model.service"
ENGINEER_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
DAILY_CHECK = "subspace-fleet-engineer-daily.service"
DAILY_TIMER = "subspace-fleet-engineer-daily.timer"
# Guided setup's copy of the setup payload: the installer tree a reapply runs unless engineer.json names another.
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SUDO = ("/usr/bin/sudo", "-n")
# The Engineer's IRC SASL account: an IRC account that is also a fleet slug, so lower case and no underscore.
IRC_ACCOUNT = re.compile(r"[a-z][a-z0-9-]{0,31}")
# Control units omitted from scans; observed units are scanned but never repaired.
SELF = {ENGINEER_SERVICE, DAILY_CHECK, REAPPLY}
OBSERVED_UNITS = {MODEL_WORKER}
BAD_INPUT = (KeyError, TypeError, ValueError)
# The names of a pass's checks, as the journal, status and reports show them.
CONFIG = "fleet config"
INSTALLER = "installer locks"
# A failed check of those locks, with its own record, so it never silences a later report of a held lock.
INSTALLER_CHECK = "installer lock check"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# Checks a unit is restored only once they pass, too: its own endpoint, and for the gateway the officers' requests.
DEPENDENT_CHECKS = {GATEWAY: (GATEWAY_CHECK, OFFICER_CHECK), PROXY: (PROXY_CHECK,)}


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"
    MODEL = "model"


# The systemctl verb for each action it carries out on a unit; reload reloads systemd's own definitions.
SYSTEMCTL_VERBS = {Action.RELOAD: "daemon-reload", Action.RESTART: "restart", Action.START: "start"}
# The repair ladder: the next action once an action has failed to restore its target. A failed reapply escalates to a
# novel fault.
LADDER = {Action.RELOAD: Action.REAPPLY, Action.RESTART: Action.REAPPLY, Action.START: Action.REAPPLY,
             Action.REAPPLY: Action.ESCALATE}
# Actions that only record and report: nothing is changed on the VM.
OBSERVED = {Action.OBSERVE, Action.ESCALATE}


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: Action = Action.OBSERVE


class Outcome(str, Enum):
    """How a run ended, as the journal stores it."""
    STARTED = "started"  # Not yet ended: a crash left it, and the next pass settles it.
    RESTORED = "restored"
    UNRESOLVED = "unresolved"
    OBSERVED = "observed"  # Recorded and reported only.
    DEFERRED = "deferred"  # An installer held its lock: nothing was done.
    ANSWERED = "answered"
    CLEARED = "cleared"
    BACKOFF = "backoff"
    HELD = "held"
    FAILED = "failed"


# What a report says comes next after each outcome.
REPORT_NEXT_STEP = {Outcome.STARTED: "wait for the run to settle", Outcome.RESTORED: "monitor",
                    Outcome.UNRESOLVED: "inspect after backoff", Outcome.OBSERVED: "check dependency",
                    Outcome.DEFERRED: "retry after installer exits", Outcome.CLEARED: "monitor",
                    Outcome.ANSWERED: "read the request result", Outcome.BACKOFF: "retry after model backoff",
                    Outcome.HELD: "inspect now", Outcome.FAILED: "inspect now"}


class JobKind(str, Enum):
    FAULT = "fault"  # an escalated fault, one open job per target
    REQUEST = "request"  # an operator request, one per caller and request ID


class JobState(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    HELD = "held"
    DONE = "done"
    FAILED = "failed"  # a request that cannot be answered; final, like DONE


FINAL = frozenset({JobState.DONE, JobState.FAILED})
OPEN = frozenset(JobState) - FINAL
RETIRABLE = OPEN - {JobState.RUNNING}
JOB_STATE = {Outcome.ANSWERED: JobState.DONE, Outcome.RESTORED: JobState.DONE, Outcome.CLEARED: JobState.DONE,
             Outcome.BACKOFF: JobState.QUEUED, Outcome.HELD: JobState.HELD, Outcome.FAILED: JobState.FAILED}


def valid_text(value, limit) -> bool:
    """Whether value is non-blank UTF-8 text (no lone surrogate), without NUL, of at most limit bytes."""
    try:
        return isinstance(value, str) and bool(value.strip()) and "\0" not in value and len(value.encode()) <= limit
    except UnicodeEncodeError:
        return False


@dataclass(frozen=True)
class Request:
    caller: str
    request_id: str
    text: str
    target: str | None = None

    def __post_init__(self):
        for field, value, limit in (("caller", self.caller, 128), ("ID", self.request_id, 128),
                                    ("text", self.text, REQUEST_TEXT_LIMIT)):
            if not valid_text(value, limit):
                raise ValueError(f"Invalid Engineer request {field}")
        if self.target is not None and (not isinstance(self.target, str) or not UNIT.fullmatch(self.target)):
            raise ValueError("Invalid Engineer request target")


@dataclass(frozen=True)
class Job:
    id: int
    kind: JobKind
    target: str | None
    request: str | None
    state: JobState
    attempts: int
    started: int | None
    scan_failures: int
    version: int


def encode_grant(grant):
    """The grant file's text for {UID: account name}, UIDs in order: the one encoder, which raises ValueError unless
    the text fits GRANT_LIMIT and reads back as exactly that grant."""
    text = json.dumps({str(uid): grant[uid] for uid in sorted(grant)}, indent=2) + "\n"
    if len(text.encode("utf-8")) > GRANT_LIMIT or decode_grant(text) != grant:
        raise ValueError("Malformed local request grant")
    return text


def request_grant_path(directory=ETC):
    return directory / "engineer-requests.json"


def load_grant(path):
    """Return the checked grant, or None if absent. Invalid and unreadable files raise ValueError."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise ValueError("Cannot open the local request grant") from error
    with os.fdopen(fd, "rb") as stream:
        try:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != GRANT_OWNER or info.st_mode & 0o022:
                raise ValueError("The local request grant must be a protected regular file owned by root")
            raw = stream.read(GRANT_LIMIT + 1)
        except OSError as error:
            raise ValueError("Cannot read the local request grant") from error
    if len(raw) > GRANT_LIMIT:
        raise ValueError("The local request grant is too large")
    return decode_grant(raw.decode("utf-8"))


def decode_grant(text):
    """The grant file's {UID: account name}. Raises ValueError unless every key is a canonical decimal UID (at most
    10 digits, below 2**32 - 1), unique, and every name an account name."""
    def pairs(items):
        grant = {}
        for key, name in items:
            if not (isinstance(key, str) and re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 2**32 - 1
                    and int(key) not in grant and isinstance(name, str) and LINUX_USER.fullmatch(name)):
                raise ValueError("Malformed local request grant")
            grant[int(key)] = name
        return grant
    try:
        grant = json.loads(text, object_pairs_hook=pairs)
    except RecursionError:
        raise ValueError("Malformed local request grant") from None
    if not isinstance(grant, dict):
        raise ValueError("Malformed local request grant")
    return grant


def valid_request_number(value):
    return type(value) is int and 1 <= value < 2**63


@dataclass(frozen=True)
class Receipt:
    """A request's state as its caller sees it: the one rule for the journal's receipts and the client's."""
    id: int
    state: JobState
    attempts: int
    due: int | None
    answer: str | None
    cause: str | None

    def __post_init__(self):
        if not (valid_request_number(self.id) and isinstance(self.state, JobState)
                and type(self.attempts) is int and self.attempts >= 0
                and (self.due is None or type(self.due) is int and self.due >= 0)
                and all(value is None or isinstance(value, str) for value in (self.answer, self.cause))):
            raise ValueError("Invalid Engineer request receipt")

    @classmethod
    def from_wire(cls, value):
        """The receipt a reply carries; ValueError for any other shape."""
        if not isinstance(value, dict) or value.keys() != {field.name for field in fields(cls)}:
            raise ValueError("Invalid Engineer request receipt")
        return cls(**{**value, "state": JobState(value["state"])})

    def to_wire(self):
        return {**asdict(self), "state": self.state.value}


@dataclass(frozen=True)
class Settlement:
    """A model run's outcome and retry delay, observation, cause and optional answer."""
    delay: int
    outcome: Outcome
    observed: str
    cause: str
    answer: str | None = None

    def __post_init__(self):
        if self.outcome not in JOB_STATE:
            raise ValueError("Invalid model settlement outcome")

    @property
    def state(self):
        return JOB_STATE[self.outcome]


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.


class ModelStatus(str, Enum):
    VERIFIED = "verified"  # The session ended normally and its exported model matches.
    UNVERIFIED = "unverified"  # A receipt or model result could not be verified.
    UNAVAILABLE = "unavailable"  # Required settings or credentials were unavailable before inference.
    PROVIDER_UNAVAILABLE = "provider_unavailable"  # The provider failed before any output or tool use.
    SYSTEMD_FAILED = "systemd_failed"  # Recovery proved no child claimed the attempt.
    CONFLICT = "conflict"  # A conflicting project or managed configuration prevents isolation.
    STOPPED = "stopped"  # The child claimed the attempt but left no receipt.
    INTERRUPTED = "interrupted"  # An attempt that left nothing to recover; never replayed.

    @property
    def retryable(self):
        return self in {ModelStatus.UNAVAILABLE, ModelStatus.PROVIDER_UNAVAILABLE, ModelStatus.SYSTEMD_FAILED}


class LockState(Enum):
    """Whether an installer holds its lock, so the Engineer leaves the VM alone."""
    FREE = "free"
    HELD = "held"
    UNKNOWN = "unknown"  # The check itself failed, for example sudo refused or timed out.


@dataclass(frozen=True)
class Repair:
    status: RepairStatus
    reason: str | None = None


@dataclass(frozen=True)
class ScanResult:
    """One pass's observations: each monitored unit's health, each endpoint check, the installed inputs, faults."""
    units: dict
    endpoints: dict
    config_ok: bool | None
    faults: dict

    def checks(self):
        return {**self.units, **self.endpoints, **({CONFIG: self.config_ok} if self.config_ok is not None else {})}

    def with_fault(self, fault):
        """This pass with fault found as well, its unit, if it watched one, unhealthy."""
        units = {**self.units, fault.key: False} if fault.key in self.units else self.units
        return replace(self, units=units, faults={**self.faults, fault.key: fault})

    def covers(self, key):
        """Whether this pass looked at key, so a key it did not see is reported as not checked."""
        if key == CONFIG:
            return self.config_ok is not None
        return key in self.units or key in self.endpoints or key in self.faults

    def restored(self, key):
        """Require health plus a pass for each applicable dependent check."""
        return (key not in self.faults and self.checks().get(key) is True
                and all(self.endpoints.get(check, True) is True for check in DEPENDENT_CHECKS.get(key, ())))

    def after(self, key):
        """What this pass saw of key, in a report's words."""
        if key in self.faults:
            return self.faults[key].observed
        if not self.covers(key):
            return "not checked"
        if self.restored(key):
            return "responding"
        return "dependent checks not passing"

    def unverified(self, key):
        return [check for check in DEPENDENT_CHECKS.get(key, ()) if self.endpoints.get(check, True) is None]
