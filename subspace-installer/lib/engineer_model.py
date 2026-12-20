"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes (engineer_probes.py) and its journal (engineer_journal.py) all use these, so
none of them depends on another for them. Standard library only.
"""

from collections import namedtuple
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
# The target of a fleet-wide run, whose one backoff row covers every unit it was run for.
FLEET = "fleet"
# Why a repair did not do what it should, as reports name it.
BUSY_REASON = "installer busy"
INCOMPLETE = "installer reapply did not complete"
# The journal's status keys.
LAST_PASS = "lastPass"
HELD_SINCE = "installerHeldSince"  # When another installer was first seen holding its lock across passes.
REJECTED = "ircRejected"  # IRC's last refusal of the Engineer's sign-in, and when to try again.
UNCONFIRMED = "reapplyUnconfirmed"  # The unconfirmed reapply launches in a row.
# Each condition reported once (Journal.alert_once) keeps the episode it was reported for: the time another installer
# was first seen holding its lock, or the reapply run that has not finished.
HELD_ALERTED, REAPPLY_ALERTED = "installerHeldAlerted", "reapplyAlerted"
# After this long held, by another installer or the Engineer's own reapply, a pass reports it once.
HELD_LIMIT = 30 * 60
UNCONFIRMED_LIMIT = 3  # Unconfirmed reapply launches in a row before one is reported.


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"
    WATCH = "watch"  # A failed timer job: its timer runs it again, so it never enters the ladder.


# The systemctl verb for each action it carries out on a unit; reload reloads systemd's own definitions.
SYSTEMCTL_VERBS = {Action.RELOAD: "daemon-reload", Action.RESTART: "restart", Action.START: "start"}
# The repair ladder: the next action once an action has failed to restore its target. A failed reapply escalates to a
# novel fault.
LADDER = {Action.RELOAD: Action.REAPPLY, Action.RESTART: Action.REAPPLY, Action.START: Action.REAPPLY,
             Action.REAPPLY: Action.ESCALATE}
# Actions that only record and report: nothing is changed on the VM.
OBSERVED = {Action.OBSERVE, Action.ESCALATE, Action.WATCH}
# Actions that act on the whole fleet, not one unit: configuration first, then systemd's definitions.
FLEET_WIDE = (Action.REAPPLY, Action.RELOAD)


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: Action = Action.OBSERVE


class Run(namedtuple("Run", "id started fault units")):
    """A run the journal recorded: its ID, when it started, the fault it is for and the units it covers, one for any
    run but a fleet-wide one."""
    __slots__ = ()

    @property
    def fleet_wide(self):
        return self.fault.key == FLEET


# What settling a run writes besides the run itself: a ladder row (Journal.settle's climbs), and a target whose
# other rows are dropped, keeping the row for the action that restored it (its clears).
Climb = namedtuple("Climb", "target action attempts after outcome")
Clear = namedtuple("Clear", "target kept")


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
    """What systemd says of a reapply unit."""
    ABSENT = "absent"  # Not loaded: never started, or already unloaded.
    QUEUED = "queued"  # Its start job waits.
    RUNNING = "running"
    UNREADABLE = "unreadable"  # systemctl did not answer: assume it may still run.
    FINISHED = "finished"  # Done, with the Repair it made.


# The states in which the Engineer leaves a reapply to run.
WAITING = {UnitState.QUEUED, UnitState.RUNNING, UnitState.UNREADABLE}


def reapply_unit(run_id, started):
    """A run's reapply unit, named for its ID and start, so no leftover from an earlier journal shares the name."""
    return f"{REAPPLY}-{run_id}-{started}.service"


class Turn(Enum):
    """How a pass goes on after a step: on, held off by another installer, held by the Engineer's own reapply, or
    stopped without repairing anything (the lock could not be checked, or the input was invalid)."""
    CONTINUE = "continue"
    DEFER = "defer"
    HOLD = "hold"
    STOP = "stop"


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.
    UNCONFIRMED = "unconfirmed"  # systemd never showed the reapply's unit: nothing known done, no attempt is used.


class LockState(Enum):
    """Whether an installer holds its lock, so the Engineer leaves the VM alone."""
    FREE = "free"
    HELD = "held"
    UNKNOWN = "unknown"  # The check itself failed, for example sudo refused or timed out.


@dataclass(frozen=True)
class Repair:
    status: RepairStatus
    reason: str | None = None


# A reapply unit's state, with the Repair it made once FINISHED.
ReapplyUnit = namedtuple("ReapplyUnit", "state repair", defaults=(None,))
# What the Reapplier says of the pending reapply: how the pass goes on, the run, and the Repair to settle it with.
Pending = namedtuple("Pending", "turn run repair", defaults=(None, None))


@dataclass(frozen=True)
class ScanResult:
    """One pass's observations: each monitored unit's health, each endpoint check, the installed inputs, faults,
    and the timer jobs among the units, healthy while loaded and valid and never expected to stay active."""
    units: dict
    endpoints: dict
    config_ok: bool | None
    faults: dict
    jobs: frozenset = frozenset()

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


@dataclass(frozen=True)
class PassResult:
    """How a pass ended (turn), the installer lock it last saw, what it scanned and the reapply holding it."""
    turn: Turn
    lock: LockState
    scan: ScanResult | None = None
    reapply_run: Run | None = None

    def to_status(self):
        """The pass as status shows it, but for when it was recorded and how long the lock has been held."""
        status = {"installerLock": self.lock.value}
        if self.scan is not None:
            status.update(checks=self.scan.checks(), faults=list(self.scan.faults))
        if self.reapply_run is not None:
            status.update(deferred="installer reapply running", reapplyRun=self.reapply_run.id)
        elif self.turn is Turn.DEFER:
            status["deferred"] = "installer lock held"
        elif self.turn is Turn.STOP and self.lock is LockState.UNKNOWN:
            status["deferred"] = "installer lock unavailable"
        return status
