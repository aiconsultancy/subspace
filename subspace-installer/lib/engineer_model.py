"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes (engineer_probes.py) and its journal (engineer_journal.py) all use these, so
none of them depends on another for them. Standard library and fleet_validate only.
"""

from collections import namedtuple
from dataclasses import dataclass, field, replace
from enum import Enum
from pathlib import Path
import re

from fleet_validate import UNIT, absolute, argument, mapping, require


SUDO = ("/usr/bin/sudo", "-n")
ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
ENGINEER_CONFIG = ETC / "engineer.json"
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SYSTEMCTL = "/usr/bin/systemctl"
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
# Each reapply runs in its own transient unit, named for its run (engineer_reapplier.py), so a leftover never blocks
# the next.
REAPPLY = "subspace-fleet-engineer-reapply"
REAPPLY_UNIT = re.compile(rf"{REAPPLY}-[1-9][0-9]*-[0-9]+\.service")
# The Engineer's own service, which it never repairs. Its reapply units are transient and never listed.
SELF = {"subspace-fleet-engineer.service"}
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (acquire_install_lock), which runtime.py maintain() also holds for the maintenance timers' work, so
# it can stay held across several passes.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
# The exit status of install.sh --no-wait, flock -E and the reapply unit when another installer holds a lock.
BUSY = 75
BUSY_REASON = "installer busy"
# The reapply unit's other refusals (engineer_reapply_unit.py), by exit status, as reports name them.
UNPROTECTED, MISMATCH, UNRECORDED, UNSTAGED, UNCONFIGURED, OVERSIZED = 3, 4, 5, 6, 7, 8
ERRORS = {UNPROTECTED: "installer checkout file is not a root-owned regular file",
          MISMATCH: "installer checkout does not match the installed payload",
          UNRECORDED: "installer reapply could not record its run",
          UNSTAGED: "installer reapply could not copy the checkout",
          UNCONFIGURED: "installer reapply could not read engineer.json",
          OVERSIZED: "installer reapply payload exceeds the staging size limits"}
# The root lease broker's protocol (engineer_reapply_unit.py --lease, engineer_reapplier.Lease): one byte, GRANTED
# with LEASE_DESCRIPTORS locked descriptors (setup's lock, then the installer's), or REFUSED with none.
LEASE_GRANTED, LEASE_REFUSED, LEASE_DESCRIPTORS = b"L", b"B", 2
MANIFEST = APP / "lib/installer-payload.sha256"  # install.sh's list of the installed payload, as sha256sum writes it
# The names of a pass's checks, as the journal, status and reports show them.
CONFIG = "fleet config"
INSTALLER = "installer locks"
PASS_CHECK = "Engineer pass"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# Checks a unit is restored only once they pass, too: the gateway serves the officers' requests.
DEPENDENT_CHECKS = {GATEWAY: (GATEWAY_CHECK, OFFICER_CHECK), PROXY: (PROXY_CHECK,)}
# The target of a fleet-wide run, whose one backoff row covers every unit it was run for.
FLEET = "fleet"
RUNS = " runs"  # A timer job's runs are their own target, apart from its definition (runs()).


# The status of a command that timed out or could not be started (engineer.command).
COMMAND_TIMEOUT = 125


@dataclass(frozen=True)
class CommandResult:
    """A command's exit status and output; started is False when it could not be started at all."""
    returncode: int
    stdout: str | bytes | None
    started: bool = True


ReapplyPaths = namedtuple("ReapplyPaths", "state config checkout components")


def reapply_paths(data):
    """The installed state, fleet config and checkout used by both the Engineer and the locked helper."""
    state = Path(argument(absolute(data.get("stateDir"), "stateDir")))
    config = argument(absolute(data.get("fleetConfig"), "fleetConfig"))
    components = mapping(data.get("components"), "components")
    require("subspace" in components, "components must include subspace")
    components = {name: mapping(component, f"components.{name}") for name, component in components.items()}
    checkout = components["subspace"].get("checkout")
    if checkout is not None:
        checkout = Path(argument(absolute(checkout, "components.subspace.checkout")))
        require(checkout != checkout.parent and ".." not in checkout.parts,
                "components.subspace.checkout must name a non-root directory without '..'")
    return ReapplyPaths(state, config, checkout, components)


def receipt_path(state_dir, name):
    return state_dir / "reapply" / f"{name}.json"


def runs(unit):
    """The target of a timer job's runs: watched, never repaired, and never its definition's ladder."""
    return unit + RUNS


def unit_of(target):
    """The unit a target names: itself, or the timer job whose runs it is."""
    return target.removesuffix(RUNS)


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"
    WATCH = "watch"  # Observe, never repair: a timer job's failing runs, which its timer runs again.


# The systemctl verb for each action it carries out on a unit; reload reloads systemd's own definitions.
SYSTEMCTL_VERBS = {Action.RELOAD: "daemon-reload", Action.RESTART: "restart", Action.START: "start"}
# The repair ladder: the next action once an action has failed to restore its target. A failed reapply ends it
# (Engineer.next_fault).
LADDER = {Action.RELOAD: Action.REAPPLY, Action.RESTART: Action.REAPPLY, Action.START: Action.REAPPLY}
# Actions that only record and report: nothing is changed on the VM.
OBSERVED = {Action.OBSERVE, Action.ESCALATE, Action.WATCH}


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
# repair rows are dropped, keeping the action that restored it (its clears).
Climb = namedtuple("Climb", "target action attempts after outcome")
Clear = namedtuple("Clear", "target kept")
# How a run is settled: its outcome, the verification and report stored with it, and its ladder rows; results, each
# unit's Outcome, decide what follows (Engineer.write_result) and are not stored apart from the verification.
Settlement = namedtuple("Settlement", "outcome verification report climbs clears results", defaults=((), (), None))


class Outcome(str, Enum):
    """How a run ended, as the journal stores it."""
    STARTED = "started"  # Not yet ended: a crash left it, and the next pass settles it.
    RESTORED = "restored"
    UNRESOLVED = "unresolved"
    PENDING = "verification pending"  # Attempt charged, evidence incomplete; recheck without replay.
    OBSERVED = "observed"  # Recorded and reported only.
    REMOVED = "removed"  # A run's unit the readable inventory no longer lists: no ladder row, no escalation.
    DEFERRED = "deferred"  # An installer held its lock: nothing was done.


# What a report says comes next after each outcome.
REPORT_NEXT_STEP = {Outcome.STARTED: "wait for the run to settle", Outcome.RESTORED: "monitor",
                    Outcome.UNRESOLVED: "inspect after backoff", Outcome.OBSERVED: "check dependency",
                    Outcome.PENDING: "recheck without repeating the repair",
                    Outcome.DEFERRED: "retry after installer exits", Outcome.REMOVED: "none: no repair needed"}


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.
    UNCONFIRMED = "unconfirmed"  # systemd never showed the reapply's unit and it left no receipt: nothing known done.


class LockState(Enum):
    """Whether an installer holds its lock, so the Engineer leaves the VM alone."""
    FREE = "free"
    HELD = "held"
    UNKNOWN = "unknown"  # The check itself failed, for example sudo refused or timed out.


@dataclass(frozen=True)
class Repair:
    status: RepairStatus
    reason: str | None = None
    may_have_changed: bool = False  # A failed or interrupted command may still have changed the fleet.

    @property
    def needs_stability_check(self):
        return self.status is RepairStatus.APPLIED or self.may_have_changed


STOPPED_ON_PURPOSE = "stopped on purpose"


@dataclass(frozen=True)
class ScanResult:
    """One pass's observations: each monitored unit's health, each endpoint check, the installed inputs, faults, the
    timer jobs among the units, healthy while loaded and valid and never expected to stay active, the runs() targets
    of those whose last run was seen to complete (runs_read), the units the live inventory lists (None unless
    /etc/subspace-fleet/units itself was read: then removal is never proven), and the dependent checks that apply to
    this fleet (required): one that applies but was not made is not a pass."""
    units: dict
    endpoints: dict
    config_ok: bool | None
    system_faults: dict  # Systemd and installed-state diagnoses, independent of endpoint probes.
    jobs: frozenset = frozenset()
    listed: frozenset | None = None
    runs_read: frozenset = frozenset()
    required: frozenset = frozenset()
    properties: dict = field(default_factory=dict)
    stability_failures: dict = field(default_factory=dict)
    verified_units: frozenset = frozenset()  # Successful stability samples, or a valid timer-job definition.
    repair_units: frozenset = frozenset()
    starting: frozenset = frozenset()
    unread: frozenset = frozenset()  # Units without usable systemd observations in this scan.
    verification_pending: dict[str, str] = field(default_factory=dict)
    endpoint_faults: dict = field(default_factory=dict)
    unavailable: dict[str, str] = field(default_factory=dict)  # Checks that could not be made here, and why.
    stopped: frozenset = frozenset()  # Units systemd positively showed as intentionally inactive.
    stopping: frozenset = frozenset()
    observed_at: float | None = None  # Monotonic, like systemd's transition timestamps.
    verifying_since: int | None = None  # Journal time, persisted with pending verification.

    @property
    def faults(self):
        """Repair diagnoses keep systemd precedence; a transitioning unit gets no endpoint diagnosis."""
        return {**self.system_faults, **{key: fault for key, fault in self.endpoint_faults.items()
                                        if key not in self.system_faults and key not in self.starting
                                        and key not in self.stopping}}

    def health(self, unit):
        """True for a pass, False only for a confirmed failure, None for missing or pending evidence."""
        if self.fault_of(unit, include_unread=False) is not None:
            return False
        if (unit in self.starting or unit in self.stopping or unit in self.unread or unit in self.verification_pending
                or self.failing_dependents(unit)):
            return None
        if unit == CONFIG:
            return self.config_ok
        if unit in self.endpoints:
            return self.endpoints[unit]
        return True if self.units.get(unit) is True or unit in self.runs_read else None

    def confirmed_faults(self):
        """The failures this pass confirmed, even if an endpoint is the only usable evidence."""
        return [key for key, healthy in self.checks().items() if healthy is False]

    def unavailable_checks(self):
        """{check or unit: why} for each this pass could not assess."""
        unread = {unit: fault.observed for unit, fault in self.system_faults.items()
                  if unit in self.unread and self.health(unit) is None}
        return {**unread, **self.unavailable}

    def checks(self):
        """Every check this pass made or could not make: True, False (a confirmed failure) or None (unavailable)."""
        targets = dict.fromkeys((*self.units, *self.faults, *self.stability_failures, *self.verification_pending,
                                 *sorted(self.runs_read), *self.unavailable, *self.endpoints))
        if self.config_ok is not None:
            targets[CONFIG] = None
        return {target: self.health(target) for target in targets}

    def with_stability_failures(self, failures):
        """Keep failed settle checks without changing the later scan's diagnoses or raw observations."""
        remaining = {unit: fault for unit, fault in failures.items() if self.terminal_reason(unit) is None}
        return replace(self, stability_failures=remaining)

    def stability_candidates(self, units):
        """Compare all non-terminal daemons and timers; a timer's job only needs a healthy definition."""
        present = {unit for unit in units if self.terminal_reason(unit) is None}
        return sorted(present - self.jobs), {unit for unit in present & self.jobs if self.health(unit) is True}

    def after_repair(self, units, verified, failures):
        """Record evidence for this repair's participants. None means it did not run, so no stability was tested."""
        pending = {}
        for unit in units:
            if self.terminal_reason(unit) is not None or unit in failures:
                continue
            if unit in self.starting or unit in self.stopping:
                transition = "still stopping" if unit in self.stopping else "still starting"
                pending[unit] = transition if verified is None else f"{transition} after the repair"
            elif self.fault_of(unit, include_unread=False) is None:
                if verified is None:
                    pending[unit] = "stability not checked; repair did not run"
                elif unit not in verified:
                    pending[unit] = "stability sample unavailable after the repair"
                elif self.failing_dependents(unit):
                    pending[unit] = "dependent check unavailable after the repair"
                elif self.health(unit) is None:
                    pending[unit] = "unit health unavailable after the repair"
        faults = {unit: Fault(unit, seen, "unit did not stay up after the repair") for unit, seen in failures.items()}
        return replace(self.with_stability_failures(faults), repair_units=frozenset(units),
                       verified_units=frozenset(verified or ()), verification_pending=pending)

    def carrying(self, previous):
        """This scan with previous's stability failures carried forward through the pass, the one carry-forward: an
        earlier failure stays, for the pass's status and expiry, unless this scan positively verified its restoration."""
        kept = {unit: fault for unit, fault in previous.stability_failures.items()
                if not (unit in self.verified_units and self.restored(unit))}
        pending = {unit: reason for unit, reason in previous.verification_pending.items()
                   if self.terminal_reason(unit) is None and unit not in self.repair_units
                   and self.fault_of(unit, include_unread=False) is None}
        return replace(self.with_stability_failures({**kept, **self.stability_failures}),
                       verification_pending={**pending, **self.verification_pending})

    def fault_of(self, key, *, include_unread):
        """One fault assessment: terminal, pending and starting units do not fail without positive evidence."""
        if self.terminal_reason(key) is not None:
            return None
        stability = self.stability_failures.get(key)
        if key in self.starting or key in self.stopping or key in self.verification_pending:
            return stability
        system = self.system_faults.get(key) if key not in self.unread else None
        if fault := system or self.endpoint_faults.get(key) or stability:
            return fault
        failed = [check for check in self.failing_dependents(key) if self.endpoints.get(check) is False]
        if failed:
            return Fault(key, ", ".join(f"{check} failing" for check in failed), "dependent endpoint failed")
        return self.system_faults.get(key) if include_unread else None

    def covers(self, key):
        """Whether this pass looked at key, so a key it did not see is reported as not checked: a timer job's runs
        only if their state was read."""
        if key == CONFIG:
            return self.config_ok is not None
        return (key in self.units or key in self.endpoints or key in self.faults or key in self.runs_read
                or unit_of(key) in self.stopped)

    def gone(self, key):
        """Whether key is a unit, or its runs, that the readable live inventory no longer lists."""
        unit = unit_of(key)
        return self.listed is not None and bool(UNIT.fullmatch(unit)) and unit not in self.listed

    def terminal_reason(self, key):
        """The positive observation that ends a participant without a failure, if any."""
        if self.gone(key):
            return "removed"
        if unit_of(key) in self.stopped:
            return STOPPED_ON_PURPOSE
        return None

    def failing_dependents(self, key):
        """The checks key depends on (DEPENDENT_CHECKS) that apply here and did not pass: failed, or not made."""
        return [check for check in DEPENDENT_CHECKS.get(key, ())
                if check in self.required and self.endpoints.get(check) is not True]

    def restored(self, key):
        """Whether this pass saw key, a unit, its runs or a check, healthy, with every check it depends on passed: the
        one assessment a settlement, an escalation, a report and a ladder's expiry all make. A key it did not observe
        is never restored."""
        return self.health(key) is True and (key not in self.repair_units or key in self.verified_units)

    def fleet_restored(self):
        """The fleet ladder can end only when its inputs and remaining units are verified."""
        return (self.config_ok is True and self.listed is not None and not self.stability_failures
                and not self.verification_pending
                and all(self.terminal_reason(unit) is not None or self.restored(unit) for unit in self.units))


# Why a pass stopped before its repairs were done, as status shows it (PassResult.stopped).
REAPPLY_RUNNING, LOCK_HELD, LOCK_UNAVAILABLE = ("installer reapply running", "installer lock held",
                                                "installer lock unavailable")


@dataclass(frozen=True)
class PassResult:
    """How a pass ended: the lock its first check saw (checked), the lock it last confirmed (HELD only for another
    installer), which alone moves the held time, what it scanned, the reapply holding it, and whether any step saw
    the lock free (freed), as a settlement's lease does, which ends a held episode."""
    checked: LockState
    lock: LockState
    scan: ScanResult | None = None
    reapply_run: Run | None = None
    freed: bool = False
    reapply_error: str | None = None

    @property
    def stopped(self):
        """Why the pass stopped before its repairs were done, if it did."""
        if self.reapply_run is not None:
            return self.reapply_error or REAPPLY_RUNNING
        return {LockState.HELD: LOCK_HELD, LockState.UNKNOWN: LOCK_UNAVAILABLE}.get(self.lock)

    def to_status(self):
        """The pass as status shows it, but for when it was recorded and how long the lock has been held."""
        status = {"installerLock": self.checked.value}
        if self.scan is not None:
            status.update(checks=self.scan.checks(), faults=self.scan.confirmed_faults())
            if self.scan.stopped:
                status["stoppedUnits"] = dict.fromkeys(sorted(self.scan.stopped), STOPPED_ON_PURPOSE)
            if self.scan.verification_pending:
                status["verificationPending"] = self.scan.verification_pending
            if unavailable := self.scan.unavailable_checks():
                status["unavailable"] = unavailable
        if self.reapply_run is not None:
            status["reapplyRun"] = self.reapply_run.id
        if self.stopped is not None:
            status["deferred"] = self.stopped
        return status
