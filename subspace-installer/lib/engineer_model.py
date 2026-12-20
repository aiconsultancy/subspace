"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes, its journal and the installer's side (engineer_install.py) all use these, so
none of them depends on another for them. Standard library only.
"""

from dataclasses import dataclass, replace
from enum import Enum
from pathlib import Path
import re


ETC = Path("/etc/subspace-fleet")
ENGINEER_CONFIG = "engineer.json"
APP = Path("/opt/subspace-fleet")
STARGATE_REPO = "https://github.com/aiconsultancy/stargate.git"
SUBSPACE_REPO = "https://github.com/aiconsultancy/subspace.git"
GATEWAY_ACCOUNT = "ss-fleet-gateway"
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
ENGINEER_SERVICE = "subspace-fleet-engineer.service"
DAILY_CHECK = "subspace-fleet-engineer-daily.service"
DAILY_TIMER = "subspace-fleet-engineer-daily.timer"
# Guided setup's copy of the setup payload: the installer tree a reapply runs unless engineer.json names another.
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SUDO = ("/usr/bin/sudo", "-n")
# The Engineer's IRC SASL account: an IRC account that is also a fleet slug, so lower case and no underscore.
IRC_ACCOUNT = re.compile(r"[a-z][a-z0-9-]{0,31}")
# The Engineer's own units, which it never repairs.
SELF = {ENGINEER_SERVICE, DAILY_CHECK, REAPPLY}
# The names of a pass's checks, as the journal, status and reports show them.
CONFIG = "fleet config"
INSTALLER = "installer locks"
INSTALLER_HELD = "installer lock held"
# A failed check of those locks, with its own record, so it never silences a later report of a held lock.
INSTALLER_CHECK = "installer lock check"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# Checks a unit is restored only once they pass, too: the gateway serves the officers' requests.
DEPENDENT_CHECKS = {GATEWAY: (OFFICER_CHECK,)}
KNOWN_UNITS = SELF | {GATEWAY, PROXY, DAILY_TIMER}
KNOWN_CHECKS = KNOWN_UNITS | set(REPORTED_CHECKS) | {CONFIG, INSTALLER, INSTALLER_CHECK, GATEWAY_CHECK, PROXY_CHECK}


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"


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


class ReportState(str, Enum):
    """The journal's delivery state for an IRC report."""

    QUEUED = "queued"
    SENDING = "sending"
    SENT = "sent"
    UNCERTAIN = "uncertain"


class OfficerRoute(str, Enum):
    """How a pass reaches the Subspace API as the rear admiral."""

    ENROLMENT = "enrolment"
    AGENT_URL = "agent-url"


class Outcome(str, Enum):
    """How a run ended, as the journal stores it."""
    STARTED = "started"  # Not yet ended: a crash left it, and the next pass settles it.
    RESTORED = "restored"
    UNRESOLVED = "unresolved"
    OBSERVED = "observed"  # Recorded and reported only.
    DEFERRED = "deferred"  # An installer held its lock: nothing was done.


# What a report says comes next after each outcome.
REPORT_NEXT_STEP = {Outcome.STARTED: "wait for the run to settle", Outcome.RESTORED: "monitor",
                    Outcome.UNRESOLVED: "inspect after backoff", Outcome.OBSERVED: "check dependency",
                    Outcome.DEFERRED: "retry after installer exits"}


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.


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
class LastPass:
    """lastPass stores Unix seconds, check booleans and fault names. A deferred pass may omit observations."""

    at: int
    checks: dict[str, bool] | None = None
    faults: tuple[str, ...] | None = None
    deferred: str | None = None
    held_since: int | None = None
    run_id: int | None = None

    # Attribute, wire key, accepted wire value. Faults are tuples in memory and JSON arrays on disk.
    FIELDS = (
        ("at", "at", lambda value: type(value) is int),
        ("checks", "checks", lambda value: isinstance(value, dict) and all(type(v) is bool for v in value.values())),
        ("faults", "faults", lambda value: isinstance(value, list) and all(isinstance(v, str) for v in value)),
        ("deferred", "deferred", lambda value: isinstance(value, str)),
        ("held_since", "heldSince", lambda value: type(value) is int),
        ("run_id", "lastRunID", lambda value: type(value) is int and value >= 0),
    )

    @classmethod
    def completed(cls, at, scan, run_id):
        return cls(at, scan.checks(), tuple(scan.faults), run_id=run_id)

    @classmethod
    def held(cls, at, since):
        return cls(at, deferred=INSTALLER_HELD, held_since=since)

    def to_status(self):
        return {key: list(value) if attr == "faults" else value for attr, key, _ in self.FIELDS
                if (value := getattr(self, attr)) is not None}

    @classmethod
    def from_status(cls, status):
        if status is None:
            return None
        if not isinstance(status, dict) or "at" not in status:
            raise ValueError("lastPass must be an object with an at field")
        fields = {}
        for attr, key, valid in cls.FIELDS:
            if key not in status:
                continue
            value = status[key]
            if not valid(value):
                raise ValueError(f"Invalid lastPass field: {key}")
            fields[attr] = tuple(value) if attr == "faults" else value
        return cls(**fields)

    def healthy(self, key, run_id):
        return (self.run_id is not None and self.run_id >= run_id and self.deferred is None
                and (self.checks or {}).get(key) is True)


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
