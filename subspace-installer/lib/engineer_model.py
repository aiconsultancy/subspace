"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes (engineer_probes.py) and its journal (engineer_journal.py) all use these, so
none of them depends on another for them. Standard library only.
"""

from dataclasses import dataclass, replace
from enum import Enum
from pathlib import Path


ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
# Each reapply runs in its own transient unit, named for its run (reapply_unit), so a leftover never blocks the next.
REAPPLY = "subspace-fleet-engineer-reapply"
# The Engineer's own service, which it never repairs. Its reapply units are transient and never listed.
SELF = {"subspace-fleet-engineer.service"}
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (acquire_install_lock), which runtime.py maintain() also holds for the maintenance timers' work, so
# it can stay held across several passes.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
# The exit status of install.sh --no-wait, flock -E and the reapply unit when another installer holds a lock.
BUSY = 75
# The reapply unit's other refusals (engineer_reapply.py), by exit status, as reports name them.
UNPROTECTED, MISMATCH = 3, 4
ERRORS = {UNPROTECTED: "installer checkout is not a protected root-owned tree",
          MISMATCH: "installer checkout does not match the installed payload"}
MANIFEST = APP / "lib/installer-payload.sha256"  # install.sh's list of the installed payload, as sha256sum writes it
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
DEPENDENT_CHECKS = {GATEWAY: (OFFICER_CHECK,)}
# The target of a fleet-wide run, whose one attempt and cooldown cover every unit it was run for.
FLEET = "fleet"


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
# Actions that act on the whole fleet, not one unit: configuration first, then systemd's definitions.
FLEET_WIDE = (Action.REAPPLY, Action.RELOAD)


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: Action = Action.OBSERVE
    ladder: bool = True  # False for a fault that is only ever observed, such as a failed timer job.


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


class UnitState(Enum):
    """What systemd says of a reapply unit that has not finished (a finished one gives its Repair instead)."""
    ABSENT = "absent"  # Not loaded: never started, or already unloaded.
    QUEUED = "queued"  # Its start job waits.
    RUNNING = "running"
    UNREADABLE = "unreadable"  # systemctl did not answer: assume it may still run.


# The states in which the Engineer leaves a reapply to run.
WAITING = {UnitState.QUEUED, UnitState.RUNNING, UnitState.UNREADABLE}


def reapply_unit(run):
    return f"{REAPPLY}-{run}.service"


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
