"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes (engineer_probes.py) and its journal (engineer_journal.py) all use these, so
none of them depends on another for them. Standard library only.
"""

from dataclasses import dataclass
from enum import Enum
from pathlib import Path
import re


ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
ENGINEER_SERVICE = "subspace-fleet-engineer.service"
ENGINEER_USER = "ss-fleet-engineer"
ENGINEER_RUNTIME = "subspace-fleet-engineer"
MODEL_WORKER = "subspace-fleet-engineer-model.service"
MODEL_AGENT = "engineer"
MODEL_STEPS = 8
TOOL_OUTPUT = {"max_lines": 200, "max_bytes": 16384}
# The Engineer's IRC SASL account: an IRC account that is also a fleet slug, so lower case and no underscore.
IRC_ACCOUNT = re.compile(r"[a-z][a-z0-9-]{0,31}")
# Control units omitted from the scan. The model worker is observed, never repaired by the health loop.
SELF = {ENGINEER_SERVICE, REAPPLY}
# The names of a pass's checks, as the journal, status and reports show them.
CONFIG = "fleet config"
INSTALLER = "installer locks"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# Checks a unit is restored only once they pass, too: the gateway serves the officers' requests.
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
# The next action once an action has failed to restore its target. A failed reapply escalates to a novel fault.
NEXT_STEP = {Action.RELOAD: Action.REAPPLY, Action.RESTART: Action.REAPPLY, Action.START: Action.REAPPLY,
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


# What a report says comes next after each outcome.
NEXT_STEPS = {Outcome.STARTED: "wait for the run to settle", Outcome.RESTORED: "monitor",
              Outcome.UNRESOLVED: "inspect after backoff", Outcome.OBSERVED: "check dependency",
              Outcome.DEFERRED: "retry after installer exits", Outcome.CLEARED: "monitor",
              Outcome.ANSWERED: "read the request result", Outcome.BACKOFF: "retry after model backoff"}


class JobState(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    HELD = "held"
    DONE = "done"


@dataclass(frozen=True)
class Job:
    id: int
    target: str | None
    request: str | None
    state: JobState
    attempts: int
    started: int | None

    @classmethod
    def row(cls, cursor, values):
        fields = dict(zip((column[0] for column in cursor.description), values))
        return cls(**{**fields, "state": JobState(fields["state"])})


@dataclass(frozen=True)
class Settlement:
    state: JobState
    delay: int
    outcome: Outcome
    message: str


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.


class ModelStatus(str, Enum):
    VERIFIED = "verified"
    UNVERIFIED = "unverified"
    UNAVAILABLE = "unavailable"
    PROVIDER_UNAVAILABLE = "provider_unavailable"
    SYSTEMD_FAILED = "systemd_failed"
    CONFLICT = "conflict"
    STOPPED = "stopped"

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

    def covers(self, key):
        """Whether this pass looked at key, so a key it did not see is reported as not checked."""
        if key == CONFIG:
            return self.config_ok is not None
        return key in self.units or key in self.endpoints or key in self.faults

    def restored(self, key):
        return (key not in self.faults and self.checks().get(key) is True
                and all(self.endpoints.get(check) is not False for check in DEPENDENT_CHECKS.get(key, ())))
