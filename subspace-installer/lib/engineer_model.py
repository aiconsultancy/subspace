"""The Chief Engineer's shared vocabulary: its units, the names of its checks, and the types of a pass and a repair.

The service (engineer.py), its probes (engineer_probes.py) and its journal (engineer_journal.py) all use these, so
none of them depends on another for them. Standard library, fleet_validate and systemd_show only.
"""

from collections import namedtuple
from dataclasses import dataclass, field, replace
from enum import Enum
import grp
import os
from pathlib import Path
import re
import stat
from types import MappingProxyType

import fleet_validate
from fleet_validate import UNIT, absolute, argument, mapping, require
from systemd_show import queued_job


SUDO = ("/usr/bin/sudo", "-n")
ETC = fleet_validate.ETC
APP = Path("/opt/subspace-fleet")
# The local IRC service's container: runtime.py's compose project subspace-fleet-irc pins it to its default name,
# and its image carries the IRC checkout's revision (render_irc), which the Engineer's survey observes.
IRC_CONTAINER = "subspace-fleet-irc-irc-1"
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
ENGINEER_SERVICE = "subspace-fleet-engineer.service"
FOLLOW = "subspace-fleet-engineer-follow.service"
FOLLOW_TIMER = "subspace-fleet-engineer-follow.timer"
DAILY_CHECK = "subspace-fleet-engineer-daily.service"
DAILY_TIMER = "subspace-fleet-engineer-daily.timer"
STATE = Path("/var/lib/subspace-fleet")
ENGINEER_RUNTIME = "subspace-fleet-engineer"
REQUEST_TEXT_LIMIT = 2000  # operator request text, in UTF-8 bytes, as every intake admits it
ATTEMPT_RECEIPT_BYTES = 4096
ANSWER_BYTES = (ATTEMPT_RECEIPT_BYTES - len(b'{"status":"verified","answer":""}')) // 2  # Allow for JSON escaping.
CAUSE_BYTES = 256  # A model job's stored cause, so that any valid receipt fits one local request frame.
MODEL_WORKER = "subspace-fleet-engineer-model.service"
# The source survey (engineer_survey.py), apart from repairs: at activation and with each daily check.
SURVEY = "subspace-fleet-engineer-survey.service"
UPDATE = "subspace-fleet-engineer-update.service"
UPDATE_START_TIMEOUT = 1200
UPDATE_SCRATCH = STATE / "engineer/pairs"
FORGE_CREDENTIAL = "engineer-forge-token"
DECISIONS_CREDENTIAL = "engineer-decisions-key"
DECISIONS_CERTIFICATE = "engineer-decisions-certificate"


def mount_unit_name(path):
    """Use systemd's byte-level path escaping for an absolute mount point."""
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("An absolute mount path is required")
    raw = os.fsencode(path).strip(b"/")
    safe = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:_."
    escaped = ["-" if char == ord("/") else chr(char) if char in safe and (index or char != ord("."))
               else f"\\x{char:02x}" for index, char in enumerate(raw)]
    return ("".join(escaped) or "-") + ".mount"


ENGINEER_PAIR_MOUNT = mount_unit_name(UPDATE_SCRATCH)
BAD_INPUT = (KeyError, TypeError, ValueError)
UNITS = (ENGINEER_SERVICE, MODEL_WORKER, DAILY_CHECK, DAILY_TIMER, FOLLOW, FOLLOW_TIMER, SURVEY, UPDATE)
MOUNTS = (ENGINEER_PAIR_MOUNT,)
INSTALLED_UNITS = (*UNITS, *MOUNTS)
PAIR_MEMORY_CEILING_MIB = 8192
RUNUSER = "/usr/sbin/runuser"
SELF = {ENGINEER_SERVICE, DAILY_CHECK, FOLLOW, REAPPLY, SURVEY, UPDATE}
INSTALLER_CHECK = "installer lock check"
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (acquire_install_lock), which runtime.py maintain() also holds for the maintenance timers' work, so
# it can stay held across several passes.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
# Both locks' cooperating writers, setup's first where one takes both, create them without truncating, never replace or
# remove them, and check protected_parents before opening and the path's identity once held (installer README,
# 'Installer locks'). That cannot stop root replacing a file out of band; a lock lasts for the boot.


def protected_parents(path, owners):
    """Whether every directory above path is a real directory (no symlink) owned by one of owners (root), and
    writable by nobody else or sticky, like /run/lock, where a root-owned entry cannot be renamed or removed by
    another account. The installer locks' cooperating writers check it before they create or take a lock."""
    parent = os.path.dirname(os.path.abspath(path))
    while True:
        info = os.lstat(parent)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in owners
                or info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            return False
        if parent == os.path.dirname(parent):
            return True
        parent = os.path.dirname(parent)
# The exit status of install.sh --no-wait, flock -E and the reapply unit when another installer holds a lock.
BUSY = 75
BUSY_REASON = "installer busy"
# The reapply unit's other refusals (engineer_reapply_unit.py), by exit status, as reports name them.
UNPROTECTED, MISMATCH, UNRECORDED, UNSTAGED, UNCONFIGURED, OVERSIZED = 3, 4, 5, 6, 7, 8
# The helper could not confirm discovery, unloading or staging cleanup. The Engineer retries on a later free pass.
SWEEP_INCOMPLETE = 9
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
SWEEP_CHECK = "reapply staging sweep"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# The systemd fields used for health, repair verification and transient reapply units.
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,NeedDaemonReload,"
              "UnitFileState,TimeoutStartUSec,TriggeredBy,Result,ExecMainExitTimestampMonotonic,ExecMainCode,"
              "ExecMainStatus,Job,Transient")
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


def clip(text, limit):
    """text cut to at most limit UTF-8 bytes, never mid-character; None stays None."""
    return None if text is None else text.encode()[:limit].decode("utf-8", errors="ignore")


def printable(text, limit):
    """text for one IRC line: each unprintable character (CR, LF, NUL among them) a space, cut to limit bytes."""
    return clip("".join(char if char.isprintable() else " " for char in text), limit)


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"
    MODEL = "model"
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


class Run(namedtuple("Run", "id started fault units launch_at", defaults=(None,))):
    """A run the journal recorded: its ID, when it started, the fault it is for and the units it covers, one for any
    run but a fleet-wide one. A reapply also records its boot clock at launch (launch_at)."""
    __slots__ = ()

    @property
    def fleet_wide(self):
        return self.fault.key == FLEET


# What settling a run writes besides the run itself: a ladder row (Journal.settle's climbs), and a target whose
# repair rows are dropped, keeping the action that restored it (its clears).
Climb = namedtuple("Climb", "target action attempts after outcome")
Clear = namedtuple("Clear", "target kept")
# A recheck's intended outcome for a ladder row, which the journal applies only to a row still pending from its run.
Change = namedtuple("Change", "target action outcome")
# How a run is settled: its outcome, the verification and report stored with it, and its ladder rows; results, each
# unit's Outcome, decide what follows (Engineer.accept) and are not stored apart from the verification.
# deadline_faults, the confirmed failures its verification deadline added (verification_scan), are not stored either:
# the pass folds them into its status once the settlement commits (Engineer.accept). A recheck has changes (Change)
# instead of climbs.
Settlement = namedtuple("Settlement", "outcome verification report climbs clears results deadline_faults changes",
                        defaults=((), (), None, MappingProxyType({}), ()))


class Outcome(str, Enum):
    """How a run ended, as the journal stores it."""
    STARTED = "started"  # Not yet ended: a crash left it, and the next pass settles it.
    RESTORED = "restored"
    UNRESOLVED = "unresolved"
    ANSWERED = "answered"
    CLEARED = "cleared"
    BACKOFF = "backoff"
    HELD = "held"
    FAILED = "failed"
    PENDING = "verification pending"  # Attempt charged, evidence incomplete; recheck without replay.
    OBSERVED = "observed"  # Recorded and reported only.
    REMOVED = "removed"  # A run's unit the readable inventory no longer lists: no ladder row, no escalation.
    DEFERRED = "deferred"  # An installer held its lock: nothing was done.
    # Verification ran out (VERIFICATION_LIMIT) without the evidence to decide: neither restored nor a confirmed
    # failure, so no restore credit, no climb and no escalation.
    UNVERIFIED = "not verified"


class Evidence(Enum):
    """What a scan can settle: terminal stops, incidental failures, full verification, or a busy repair."""
    TERMINAL = "terminal"
    FAILURES = "failures"
    FULL = "full"
    INTERRUPTED = "interrupted"  # A new boot cannot verify a repair from the previous boot.
    DEFERRED = "deferred"


# What a report says comes next after each outcome.
REPORT_NEXT_STEP = {Outcome.STARTED: "wait for the run to settle", Outcome.RESTORED: "monitor",
                    Outcome.UNRESOLVED: "inspect after backoff", Outcome.OBSERVED: "check dependency",
                    Outcome.PENDING: "recheck without repeating the repair",
                    Outcome.CLEARED: "monitor", Outcome.ANSWERED: "read the request result",
                    Outcome.BACKOFF: "retry after model backoff", Outcome.HELD: "inspect now", Outcome.FAILED: "inspect now",
                    Outcome.DEFERRED: "retry after installer exits", Outcome.REMOVED: "none: no repair needed",
                    Outcome.UNVERIFIED: "check again after backoff"}


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.
    UNCONFIRMED = "unconfirmed"  # systemd never showed the reapply's unit and it left no receipt: nothing known done.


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
    may_have_changed: bool = False  # A failed or interrupted command may still have changed the fleet.

    @property
    def needs_stability_check(self):
        return self.status is RepairStatus.APPLIED or self.may_have_changed


STOPPED_ON_PURPOSE = "stopped on purpose"


class Transition(str, Enum):
    """A unit starting or stopping, or a job queued for it even if it is still active. QUEUED is a job of
    unknown direction: without other evidence the unit is unverified, never failed or stopped on purpose."""
    STARTING = "starting"
    STOPPING = "stopping"
    QUEUED = "waiting on a queued job"


@dataclass(frozen=True)
class UnitAssessment:
    """What one systemd sample of a unit says (engineer_probes.classify): its fault, if any, whether it was stopped on
    purpose (skipped), its transition in progress, kept beside a fault seen mid-transition, whether a start was past
    systemd's own deadline when sampled (overdue), and whether systemd gave nothing usable (unread)."""
    fault: Fault | None = None
    skipped: bool = False
    transition: Transition | None = None
    overdue: bool = False
    unread: bool = False


BootTime = namedtuple("BootTime", "boot_id seconds")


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
    required: dict[str, tuple[str, ...]] = field(default_factory=dict)
    properties: dict = field(default_factory=dict)
    stability_failures: dict = field(default_factory=dict)
    verified_units: frozenset = frozenset()  # Successful stability samples, or a valid timer-job definition.
    repair_units: frozenset = frozenset()
    # Each unit's own systemd assessment, the one per-unit record: transitioning, unread, stopped and overdue derive
    # from it.
    assessments: dict = field(default_factory=dict)
    # {unit: why} still awaiting verification: a verify scan's evidence for its own run (after_repair), or the
    # journal's pending participants in the status view (PassResult.to_status). Never planning, which reads the journal.
    verification_pending: dict[str, str] = field(default_factory=dict)
    endpoint_faults: dict = field(default_factory=dict)
    unavailable: dict[str, str] = field(default_factory=dict)  # Checks that could not be made here, and why.
    # Boot clock just before the systemd batch, for verification; None for an observation (observation()).
    sampled_at: BootTime | None = field(kw_only=True)
    verifying_since: int | None = None  # Wall time for display only, persisted with pending verification.
    verification_start: BootTime | None = None  # Boot clock at the start of this run's verification.

    @classmethod
    def observation(cls, fault):
        """A scan that records fault alone, made without any I/O: nothing was sampled, so it has no sample time."""
        return cls({}, {}, None, {fault.key: fault}, sampled_at=None)

    def _where(self, test):
        return frozenset(unit for unit, assessment in self.assessments.items() if test(assessment))

    @property
    def transitioning(self):
        """{unit: Transition} for units moving or with a queued job, including still-active units: never probed."""
        return {unit: assessment.transition for unit, assessment in self.assessments.items() if assessment.transition}

    @property
    def unread(self):
        """Units without usable systemd observations in this scan."""
        return self._where(lambda assessment: assessment.unread)

    @property
    def stopped(self):
        """Units systemd positively showed as intentionally inactive."""
        return self._where(lambda assessment: assessment.skipped)

    @property
    def overdue(self):
        """Starts past systemd's own deadline when sampled."""
        return self._where(lambda assessment: assessment.overdue)

    @property
    def faults(self):
        """Repair diagnoses: systemd's, then each endpoint's for a key systemd has none for. A transitioning unit was
        never probed, so has no endpoint diagnosis."""
        return {**self.system_faults, **{key: fault for key, fault in self.endpoint_faults.items()
                                        if key not in self.system_faults}}

    def unobserved(self, unit):
        """Whether this sample gives unit no health of its own yet: transitioning or unread."""
        assessment = self.assessments.get(unit)
        return assessment is not None and bool(assessment.transition or assessment.unread)

    def health(self, unit):
        """True for a pass, False only for a confirmed failure, None for missing or pending evidence."""
        if self.fault_of(unit, include_unread=False) is not None:
            return False
        if self.unobserved(unit) or unit in self.verification_pending or self.failing_dependents(unit):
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
                  if (view := self.assessments.get(unit)) is not None and view.unread and self.health(unit) is None}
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
            if (self.terminal_reason(unit) is not None or unit in failures
                    or self.fault_of(unit, include_unread=False) is not None):
                continue
            if (view := self.assessments.get(unit)) is not None and view.transition:
                transition = f"still {view.transition.value}"
                pending[unit] = transition if verified is None else f"{transition} after the repair"
            else:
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

    def carrying(self, previous=None):
        """This scan as the pass goes on with it, with previous's stability failures carried forward, the one
        carry-forward: an earlier failure stays, for the pass's status and expiry, unless this scan positively verified
        its restoration. Its pending evidence is its own run's and stays behind: the journal is the one source of
        pending status (PassResult.to_status)."""
        failures = {} if previous is None else previous.stability_failures
        return replace(self.carried(failures), verification_pending={})

    def carried(self, failures):
        """Keep earlier stability failures unless this scan verified restoration or found a terminal state."""
        kept = {unit: fault for unit, fault in failures.items()
                if not (unit in self.verified_units and self.restored(unit))}
        return self.with_stability_failures({**kept, **self.stability_failures})

    def fault_of(self, key, *, include_unread):
        """One fault assessment: terminal and starting units do not fail without positive evidence."""
        if self.terminal_reason(key) is not None:
            return None
        # Pending verification (the journal's, in the status view) is metadata: it can leave a pass unknown (health),
        # never erase a confirmed failure.
        stability = self.stability_failures.get(key)
        view = self.assessments.get(key)
        system = None if view and view.unread else self.system_faults.get(key)
        if view and view.transition:  # A fault seen mid-transition (an activation loop) stands; nothing else yet.
            return system or stability
        if fault := system or self.endpoint_faults.get(key) or stability:
            return fault
        failed = [check for check in self.failing_dependents(key) if self.endpoints.get(check) is False]
        if failed:
            return Fault(key, ", ".join(f"{check} failing" for check in failed), "dependent endpoint failed")
        return self.system_faults.get(key) if include_unread else None

    def gone(self, key):
        """Whether key is a unit, or its runs, that the readable live inventory no longer lists."""
        unit = unit_of(key)
        return self.listed is not None and bool(UNIT.fullmatch(unit)) and unit not in self.listed

    def terminal_reason(self, key):
        """The positive observation that ends a participant without a failure, if any."""
        if self.gone(key):
            return "removed"
        if (view := self.assessments.get(unit_of(key))) is not None and view.skipped:
            return STOPPED_ON_PURPOSE
        return None

    def failing_dependents(self, key):
        """The required checks for key that failed or were not made."""
        return [check for check in self.required.get(key, ()) if self.endpoints.get(check) is not True]

    def restored(self, key):
        """Whether this pass saw key, a unit, its runs or a check, healthy, with every check it depends on passed: the
        one assessment a settlement, an escalation, a report and a ladder's expiry all make. A key it did not observe
        is never restored."""
        return self.health(key) is True and (key not in self.repair_units or key in self.verified_units)

    def fleet_restored(self):
        """The fleet ladder can end only when its inputs and remaining units are verified."""
        return (self.config_ok is True and self.listed is not None and not self.stability_failures
                and all(self.terminal_reason(unit) is not None or self.restored(unit) for unit in self.units))


# A run's verification ends here (verification_scan), however much evidence it has: an overdue transition fails, a
# participant still without evidence is UNVERIFIED (NOT_VERIFIED).
VERIFICATION_LIMIT = 5 * 60
STARTUP_OVERDUE = "still starting past the verification deadline"
STOP_OVERDUE = "still stopping past the verification deadline"
OVERDUE = {Transition.STARTING: STARTUP_OVERDUE, Transition.STOPPING: STOP_OVERDUE}
NOT_VERIFIED = "not verified before the deadline"
REPAIR_NOT_RUN = "repair not run"


def number(value):
    return int(value) if value and value.isascii() and value.isdecimal() and len(value) < 20 else None


def restored_count(units):
    """How many of units ({unit: Outcome}) a run restored, as "restored/all", leaving out those REMOVED."""
    present = [result for result in units.values() if result is not Outcome.REMOVED]
    return f"{sum(result is Outcome.RESTORED for result in present)}/{len(present)}"


def failure_reason(unit, scan):
    """The failed observation, or the check which could not be made."""
    found = scan.fault_of(unit, include_unread=True)
    if found:
        return found.observed
    failing = [f"{check} {'failing' if scan.endpoints.get(check) is False else 'not checked'}"
               for check in scan.failing_dependents(unit)]
    return ", ".join(failing) or "not checked"


def exponential(tries):
    """A minute, doubling with each earlier try, up to an hour: every backoff the Engineer sets."""
    return min(3600, 60 * 2 ** min(tries, 6))


def not_restored(action):
    return f"{action.value} did not restore the unit"


def refused_sign_in(previous: dict | None, now: int) -> dict:
    """The status value after IRC refused the Engineer's sign-in: the refusals in a row, and when to try again."""
    failures = (previous or {}).get("failures", 0) + 1
    return {"at": now, "failures": failures, "retryAfter": now + exponential(failures - 1)}


def ladder_rows(run, outcome, results, attempts, now, recovered=False):
    """The (climbs, clears) a settled run writes; attempts counts earlier tries for its target and units.
    A deferred run charges no attempts. Each remaining participant apart from the target gets a row due at once;
    the target (a unit or the fleet) backs off by exponential(attempts), or a minute after a crash. A restored unit
    clears its rows for other actions; removals are handled by accepting the scan."""
    target, action = run.fault.key, run.fault.action
    prior = attempts.get(target, 0)
    if outcome is Outcome.DEFERRED:
        return [], []
    climbs = [Climb(unit, action, attempts.get(unit, 0) + 1, now, result)
              for unit, result in results.items() if unit != target and result is not Outcome.REMOVED]
    if run.fleet_wide or outcome is not Outcome.REMOVED:
        climbs.append(Climb(target, action, prior + 1, now + (60 if recovered else exponential(prior)), outcome))
    clears = [Clear(unit, action) for unit, result in results.items()
              if result is Outcome.RESTORED and outcome is not Outcome.OBSERVED]
    return climbs, clears


def recheck_changes(run, resolved, outcome):
    """The ladder outcomes a recheck intends (Change), and the older rows a restoration would clear (Clear): the
    journal applies each only to a row still pending from this run (Journal.write_update)."""
    updates = {**resolved, FLEET: outcome} if run.fleet_wide else resolved
    changes = tuple(Change(target, run.fault.action, result) for target, result in updates.items())
    clears = tuple(Clear(target, run.fault.action) for target, result in updates.items()
                   if result is Outcome.RESTORED and target != FLEET)
    return changes, clears


def cooldown_row(run, attempts, now):
    """A reapply that never launched waits one minute without charging an attempt."""
    return Climb(run.fault.key, run.fault.action, attempts, now + 60, Outcome.DEFERRED)


def observed_settlement(run, after, verification, report, *, climbs=(), outcome=Outcome.OBSERVED):
    """An observation (or an unconfirmed launch), with no participants waiting for verification, and the ladder rows
    the caller gives it (climbs): its target's (ladder_rows), a launch's cooldown (cooldown_row) or none."""
    results = dict.fromkeys(run.units, outcome)
    record = {**verification, "after": after, "units": {unit: result.value for unit, result in results.items()}}
    return Settlement(outcome, record, report, tuple(climbs), results=results)


def aggregate(results, *, evidence=Evidence.FULL):
    """The outcome of a run's participants, results ({unit: Outcome}): DEFERRED for an installer lock, REMOVED once
    every participant is, OBSERVED for observations, UNRESOLVED if any failed, PENDING while any awaits verification,
    UNVERIFIED if any ran out of time without evidence, else RESTORED. The same rule is used for settlement
    (Engineer.verdict) and every later recheck (Engineer.recheck); seen_after says what was seen after."""
    present = [result for result in results.values() if result is not Outcome.REMOVED]
    return (Outcome.DEFERRED if evidence is Evidence.DEFERRED or Outcome.DEFERRED in present else
            Outcome.REMOVED if results and not present else
            Outcome.OBSERVED if Outcome.OBSERVED in present else
            Outcome.UNRESOLVED if Outcome.UNRESOLVED in present else
            Outcome.PENDING if Outcome.PENDING in present else
            Outcome.UNVERIFIED if Outcome.UNVERIFIED in present else Outcome.RESTORED)


def sample_stability(baseline, final, units, assessments):
    """Units that stayed up and confirmed failures, judged with each unit's final UnitAssessment (assessments): a
    unit in transition (starting, stopping or waiting on a queued job) is not failed by a raw state change, though
    independent evidence, a changed restart counter, still counts. Stability is credited only when neither sample was
    in transition: the baseline neither starting nor stopping nor with a queued job, nor the final assessment. A
    changed timestamp alone proves neither."""
    stable, failures = set(), {}
    stamp, restarts = "StateChangeTimestampMonotonic", "NRestarts"
    for unit in units:
        old, fresh = baseline.get(unit, {}), final.get(unit, {})
        service = unit.endswith(".service")
        then, now = (number(props.get(stamp)) for props in (old, fresh))
        first, last = (number(props.get(restarts)) for props in (old, fresh))
        before_state, final_state = old.get("ActiveState"), fresh.get("ActiveState")
        counted = first is not None and last is not None
        moving = (assessment := assessments.get(unit)) is not None and assessment.transition is not None
        settled_before = before_state == "active" and not queued_job(old)
        if before_state == "active" and final_state in {"failed", "inactive"} and not moving:
            failures[unit] = final_state
        elif service and before_state and final_state and counted and first != last:
            failures[unit] = "restarted again"
        elif (not moving and settled_before and final_state == "active" and then and then == now
              and (not service or counted)):
            stable.add(unit)
    return stable, failures


def seen_after(run, outcome, results, pending, reasons, *, repair_ran=True):
    """What was seen after run, from its recorded participant results, reasons and those still pending, never a later
    observation: the one owner of that text, at settlement and every recheck. A repair that did not run says so; a
    fleet-wide run counts its restored units and those awaiting verification; any other's own target describes it."""
    if not repair_ran:
        return REPAIR_NOT_RUN
    if outcome is Outcome.REMOVED:
        return (STOPPED_ON_PURPOSE if all(reasons.get(unit) == STOPPED_ON_PURPOSE for unit in run.units)
                else "removed")
    if run.fleet_wide:
        return f"{restored_count(results)} restored" + (f"; {len(pending)} awaiting verification" if pending else "")
    return pending.get(run.fault.key) or reasons.get(run.fault.key, "not checked")


def participant(scan, unit, *, evidence=Evidence.FULL, expired=False) -> Outcome | None:
    """The verdict supported by this evidence, or None when verification still needs evidence. Once verification
    has expired (verification_scan), one still without enough evidence is UNVERIFIED: the run ends, unconfirmed."""
    if evidence is Evidence.INTERRUPTED:
        return Outcome.UNVERIFIED
    if scan.terminal_reason(unit) is not None:
        return Outcome.REMOVED
    if evidence is Evidence.DEFERRED:
        return Outcome.DEFERRED
    if evidence is not Evidence.TERMINAL and scan.fault_of(unit, include_unread=False) is not None:
        return Outcome.UNRESOLVED
    if evidence is Evidence.FULL:
        if scan.restored(unit):
            return Outcome.RESTORED
        if expired:
            return Outcome.UNVERIFIED
    return None


def participant_reason(scan, unit, result):
    if result is Outcome.REMOVED:
        return scan.terminal_reason(unit)
    if result is Outcome.DEFERRED:
        return REPAIR_NOT_RUN
    if result is Outcome.UNRESOLVED:
        return failure_reason(unit, scan)
    if result is Outcome.UNVERIFIED:
        return NOT_VERIFIED
    return "responding"


def verification_scan(scan, since, participants):
    """(scan with each overdue transition of participants as a confirmed failure, whether verification has expired):
    the same-boot deadline rule, against the time of the systemd sample, for a run's own participants (its units at
    settlement, those still pending at a recheck) and never an incidental observation. A start the
    sample saw past systemd's own deadline (overdue) is overdue at once; any transition still in progress in a sample
    taken VERIFICATION_LIMIT after verification began is overdue too. Once expired, a participant still without
    enough evidence is UNVERIFIED (participant), not a failure."""
    sampled = scan.sampled_at
    expired = sampled.boot_id == since.boot_id and sampled.seconds - since.seconds >= VERIFICATION_LIMIT
    failures = dict(scan.stability_failures)
    for unit in participants:
        view = scan.assessments.get(unit)
        if (view and view.transition in OVERDUE and (view.overdue or expired)
                and scan.fault_of(unit, include_unread=False) is None):
            failures[unit] = Fault(unit, OVERDUE[view.transition], "verification deadline elapsed")
    return scan.with_stability_failures(failures), expired


def verification_record(run, scan, pending, results=None, reasons=None, *, evidence=Evidence.FULL, expired=False,
                        repair_ran=True):
    """(outcome, results, reasons, after, pending) of run once scan has decided what it can of pending ({unit: why}),
    from earlier results and reasons ({unit: Outcome}, {unit: why}): the one verification-record builder. A verdict
    is a recheck that starts with every participant pending. Only FULL evidence can restore a participant or refresh
    its pending reason; a reboot expires it without a verdict. repair_ran says whether the repair ran (seen_after)."""
    results, reasons, pending = dict(results or {}), dict(reasons or {}), dict(pending)
    for unit in list(pending):
        result = participant(scan, unit, evidence=evidence, expired=expired)
        if result is None:
            results[unit] = Outcome.PENDING
            if evidence is Evidence.FULL and unit in scan.verification_pending:
                pending[unit] = scan.verification_pending[unit]
            continue
        results[unit], reasons[unit] = result, participant_reason(scan, unit, result)
        del pending[unit]
    outcome = aggregate(results, evidence=evidence)
    after = seen_after(run, outcome, results, pending, reasons, repair_ran=repair_ran)
    return outcome, results, reasons, after, pending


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

    def to_status(self, *, pending=MappingProxyType({})):
        """The pass as status shows it, with the journal's pending participants even if no scan ran."""
        status = {"installerLock": self.checked.value}
        if pending:
            status["verificationPending"] = pending
        if self.scan is not None:
            scan = replace(self.scan, verification_pending=pending)
            checks = scan.checks()
            status.update(checks=checks, faults=[key for key, healthy in checks.items() if healthy is False])
            if stopped := scan.stopped:
                status["stoppedUnits"] = dict.fromkeys(sorted(stopped), STOPPED_ON_PURPOSE)
            if unavailable := scan.unavailable_checks():
                status["unavailable"] = unavailable
        if self.reapply_run is not None:
            status["reapplyRun"] = self.reapply_run.id
        if self.stopped is not None:
            status["deferred"] = self.stopped
        return status

MODEL_AGENT = "engineer"
MODEL_STEPS = 30
ENGINEER_USER = "ss-fleet-engineer"
ENGINEER_CHECK_GROUP = "ss-fleet-engineer-check"
ENGINEER_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


# The Engineer's Git commit identity (name, email): its integration and deployment commits carry it.
ENGINEER_IDENTITY = ("Subspace Engineer", "engineer@example.com")


def check_group_id():
    """The ID of ENGINEER_CHECK_GROUP, or None when it is not installed."""
    try:
        return grp.getgrnam(ENGINEER_CHECK_GROUP).gr_gid
    except KeyError:
        return None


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
        for label, value, limit in (("caller", self.caller, 128), ("ID", self.request_id, 128), ("text", self.text, REQUEST_TEXT_LIMIT)):
            if not valid_text(value, limit):
                raise ValueError(f"Invalid Engineer request {label}")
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


@dataclass(frozen=True)
class ModelSettlement:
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


INSTALLER_HELD = LOCK_HELD


class ReportState(str, Enum):
    """The journal's delivery state for an IRC report."""

    QUEUED = "queued"
    SENDING = "sending"
    SENT = "sent"
    UNCERTAIN = "uncertain"


def check_state(value):
    """Whether value is a check's recorded state (ScanResult.checks): True, False, or None for unavailable, which
    never counts as healthy (CompletedPass.healthy)."""
    return value is None or type(value) is bool


PASS_TIME_LIMIT = 2**63 - 1  # the largest time a pass records (SQLite's largest integer)


def pass_time(value):
    """value if it is a time a pass can record (an int, never a bool, from 0 to PASS_TIME_LIMIT), else None."""
    return value if type(value) is int and 0 <= value <= PASS_TIME_LIMIT else None


class PassRead(namedtuple("PassRead", "at checks decoded")):
    """A lenient read of a stored last pass (read_pass), for display: what each part says on its own.

    at is the pass's time if pass_time accepts it, else None. checks is its raw {name: verdict} mapping, None when
    it has none that is a mapping. decoded is LastPass.from_status's strict decode, None for no pass or a malformed
    one. A check whose verdict is False is a failure whatever else is wrong with the record (failed), even its time.
    A fault the decoder accepted (a list of strings) is a recorded failure of a completed pass; faults that are not
    such a list make the whole pass malformed, so decoded is None and they say nothing either way: unknown."""

    @property
    def failed(self):
        return self.checks is not None and any(value is False for value in self.checks.values())


def read_pass(status):
    """The PassRead of a stored last pass, whatever it holds: it never raises."""
    raw = status if isinstance(status, dict) else {}
    checks = raw.get("checks")
    try:
        decoded = LastPass.from_status(status)
    except ValueError:  # The decoder's one failure for a malformed record (LastPass.from_status).
        decoded = None
    return PassRead(pass_time(raw.get("at")), checks if isinstance(checks, dict) else None, decoded)


class LastPass:
    """Decode the journal's pass records, keeping held observations distinct from recovery evidence."""

    @classmethod
    def completed(cls, at, scan, run_id):
        return CompletedPass(at, scan.checks(), tuple(scan.faults), run_id)

    @classmethod
    def held(cls, at, since, scan=None):
        return HeldPass(at, since, scan.checks() if scan else {}, tuple(scan.faults) if scan else ())

    @classmethod
    def from_status(cls, status):
        """The pass a stored record holds: None for no record, a HeldPass or CompletedPass, and ValueError, never
        another exception, for any other value or a malformed one (read_pass relies on that)."""
        if status is None:
            return None
        if not isinstance(status, dict) or type(status.get("at")) is not int:
            raise ValueError("lastPass must be an object with an at field")
        at, checks, faults = status["at"], status.get("checks", {}), status.get("faults", [])
        if not isinstance(checks, dict) or not all(map(check_state, checks.values())):
            raise ValueError("Invalid lastPass checks")
        if not isinstance(faults, list) or any(not isinstance(value, str) for value in faults):
            raise ValueError("Invalid lastPass faults")
        if "deferred" in status:
            if not isinstance(status["deferred"], str) or type(status.get("heldSince", at)) is not int:
                raise ValueError("Invalid held pass")
            return HeldPass(at, status.get("heldSince", at), checks, tuple(faults), status["deferred"])
        run_id = status.get("lastRunID", 0)  # Older completed passes prove no particular run.
        if type(run_id) is not int or run_id < 0 or "heldSince" in status:
            raise ValueError("Invalid completed pass")
        return CompletedPass(at, checks, tuple(faults), run_id)


@dataclass(frozen=True)
class CompletedPass(LastPass):
    at: int
    checks: dict[str, bool | None]
    faults: tuple[str, ...]
    run_id: int

    def to_status(self):
        return {"at": self.at, "checks": self.checks, "faults": list(self.faults), "lastRunID": self.run_id}

    def healthy(self, key, run_id):
        return self.run_id >= run_id and self.checks.get(key) is True


@dataclass(frozen=True)
class HeldPass(LastPass):
    at: int
    held_since: int
    checks: dict[str, bool | None]
    faults: tuple[str, ...]

    reason: str = LOCK_HELD

    def to_status(self):
        return {"at": self.at, "deferred": self.reason, "heldSince": self.held_since,
                "checks": self.checks, "faults": list(self.faults)}
