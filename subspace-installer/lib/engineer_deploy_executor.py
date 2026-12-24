"""The deploy executor's pre-apply driver (SUB-DOC-10 revision 6 §2 and §5): it takes one admitted deploy from queued
or deferred through quiescing and capturing to the durable applying boundary, and stops there. Applying, migrating,
verifying, resuming and recovery are a later change. It decides; engineer_deploys records, and nothing here writes the
journal another way.

    advance(db, deploy_id, ports, *, config, clock) -> Outcome
    revalidate(db, deploy_id, ports, *, config, clock) -> bool   the boolean pre-effect check
    verified_capture(db, deploy, ports, *, admit, config, clock) -> Captured | Refusal   the guard's live proof
    recovered_capture(db, deploy, ports, *, clock) -> Captured | Refusal   the same proof at recovering
    write_set(deploy, config, target_digest) -> WriteSet | None   the admission rules without the plan row (pure)

Admission. A deploy starts only from a plan that is still ready with the same selection, a target that the planner's
own rules accept (full commits, repositories git_source.remote_key knows, settings that are dotted paths outside the
generated roots and hold no redacted value), and a key the Engineer settings still give. Its write set (WriteSet) is
the selected components the Engineer settings configure on this fleet and do not share (a shared component is
verify-only under the fleet scope; a pipeline always is), the deployment repository when selected, and the setting
paths selected. A selected component the settings neither configure nor share has no known classification and is
refused, and so is a shared scope: nothing local says whether a shared component is installed on a VM or built by a
pipeline (a wiring condition). The write set is frozen in phase_inputs with the entry when quiescing starts; on every
later pass the plan, the target and the settings must still give the same one.

The ports are the injected local effects (Ports), each keyed by the quiesce entry:
- quiesce.apply(entry) pauses new assignments under a pause that entry owns and lets active work finish or
  checkpoint; quiesce.undo(entry) releases only that entry's pause and may be repeated; quiesce.observe(entry) says
  Owned(generation) (in place and drained), Pause.PARTIAL or Pause.NONE. A generation is never repeated, not after an
  interruption nor a reboot; the driver refuses one an earlier entry of the deploy recorded.
- capture.apply(entry, generation, write_set) takes a recovery point only while that exact generation still holds the
  pause, checked atomically with taking it; capture.observe(entry) gives that Recovery, Absent.NONE, or anything else
  for unknown. Its two negative answers are confirmations: Absent.NONE that the store has confirmed it holds no point
  for that entry, and a Recovery with verified False that it has confirmed the point is damaged. Anything the port
  cannot confirm now is unknown: it raises, or gives an answer that is not a Recovery. A Recovery attests the exact
  write set it covers (its footprint, settings included) and the generation, carries recovery-store IDs (never paths or locators) for its handle, artefacts and data point, the
  previous revision of each written component (and of the deployment repository when written) as a commit or
  Prior.ABSENT (confirmed not installed; unknown is no proof), the deployment's remote (origin) when the checkout
  existed, and the configuration digest. revisions, deployment and origin are what the point stored when it was
  taken: observed at a later time, at recovering included, they are still those stored values, never a fresh look at
  what is installed or checked out now. Its verified says only
  that the port found the point intact, durable and restorable: never that it matches what is installed now, which
  the apply driver observes itself (apply.observe) and the apply effect checks atomically (intent.baseline), and
  which a partial apply has moved by the time a restore needs the point.
  Revision 6 has no stateless exception, so a data point is always required. Every value must be a plain str, bool,
  tuple, list or mapping of them, as stated; anything else is no proof.

The rules:
- No side effects for a deploy that has ended, is held, backs off or is already past capturing; every move is a
  transition with the expected state. Unreadable settings leave a queued or deferred deploy where it is (BLOCKED).
- Each entry into quiescing has a fresh identity, so its steps (quiesce:<entry>, capture:<entry>, unwind:<entry>)
  are its own. The quiesce step records the pause's generation; every later check, the capture and the handover
  require it unchanged, so a recovery point is used only under the uninterrupted pause it was taken under.
- Leaving quiescing or capturing other than to applying is an unwind, recorded before any undo as a running
  unwind:<entry> step with a reason code and what follows ("deferred" only for a request, else "failed"). Every pass
  reconciles it first, from the journal alone, before the settings are read: it observes, undoes only the entry's own
  pause if it is still there, and settles once Pause.NONE is observed (else BLOCKED, and nothing moves). One strict
  decoder reads the record: anything malformed (its JSON, shape, state or reason, or a done record whose pause is
  still there) is released the same way and fails, never going forward or honouring a request. Settling at
  "deferred" becomes the requested state, or with the request withdrawn, deferred, from which the deploy enters
  afresh. A failure takes priority over a request received while failing, as the store allows.
- A forward step found failed or skipped by another hand, or unreadable, unwinds.
- A recovery point too large for its restore is refused before applying ("capture-oversized"), newly taken or
  already journalled as captured, and the deploy unwinds and fails: once applied, a restore must always be able to
  save its intent's record as a step's evidence. Its size (restore_record_size) is worked out from what capture
  knows, in the shape engineer_deploy_restore gives the record (the restore tests pin the two together), encoded as
  mark_step encodes, and it must leave RESTORE_MARGIN to spare for what the restore driver adds. The check at
  recovering never makes it: there an existing point stays usable.
- Nothing raw is journalled: steps hold projected records, the receipt column the recovery-store handle, and
  diagnostics fixed reason codes, never port output or exception text.
- A target this executor cannot apply (unsupported: explicit settings, or a deployment with no local component to
  write) is admitted by submit, then fails at start, failure config, from queued or deferred once due, before any
  pause or capture; one already at quiescing or capturing unwinds and fails. Its report gives the reason code, as an
  unwind's failure gives its recorded reason. No run has reached applying or recovering this way: this executor has
  never run outside tests.
- Wiring gates: one driver per VM (a running step is a record, not a claim); a drain bound for PARTIAL; the apply
  effect's own fence (revalidate first, then hold the generation through the effect); real recovery storage and the
  disposal of captures, which the capture port retains under their entry; and the shared-component classification.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
import json
import re
import secrets
import time
from types import MappingProxyType
from typing import Protocol

from engineer_config import CONFIG_PATH, check_inventory, read_inventory_config
import engineer_deploys as deploys
from engineer_deploy_model import ENDING, REQUESTABLE, DeployState, Failure, Prior, StepState
from engineer_plan_model import PlanState
from engineer_plans import digest
from fleet_validate import COMMIT_SHA, Invalid
from git_source import remote_key

S = DeployState
PASSES = 12  # store reads in one advance; each pass moves the deploy or returns
ENTRY = re.compile(r"[0-9a-f]{16}")
GENERATION = re.compile(r"[A-Za-z0-9_-]{8,64}")
STORE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_:-]{7,199}")  # a recovery-store ID: no path, host or URL
DIGEST = re.compile(r"[0-9a-f]{64}")
ARTEFACTS = 16
FAILED, DEFERRED = "failed", "deferred"  # what follows an unwind
EMPTY = object()  # a step's evidence that is SQL NULL: nothing recorded
REASONS = frozenset({"request", "quiesce-unknown", "quiesce-interrupted", "capture-unknown", "capture-unproved",
                     "capture-changed", "capture-oversized", "admission", "step-unreadable", "settings-unsupported",
                     "deployment-only-unsupported"})
# The reasons a run fails with before anything is paused, given in its report (engineer_deploys.transition).
NOT_ADMITTED = "not-admitted"

# Bytes of a step's evidence the restore driver may add to its intent's record (engineer_deploy_restore.RestoreIntent).
RESTORE_MARGIN = 256


class Outcome(str, Enum):
    CLOSED = "closed"  # ended: nothing to do
    HELD = "held"  # held: resumes only on release
    WAITING = "waiting"  # deferred until its due
    LATER = "later"  # applying or beyond: a later change of the executor
    DRAINING = "draining"  # the entry's pause is in place, but active work has not finished yet
    APPLYING = "applying"  # reached the durable apply boundary, quiesced and captured
    HONOURED = "honoured"  # a hold or supersede request was carried out after the pause was released
    FAILED = "failed"  # failed closed, after the pause was released (or before any effect)
    BLOCKED = "blocked"  # nothing moved: the release is not proved, the settings are unreadable, or the store refused


class Pause(Enum):
    PARTIAL = "partial"
    NONE = "none"


@dataclass(frozen=True)
class Owned:
    generation: str  # this pause instance: never repeated


class Absent(Enum):
    NONE = "none"  # no recovery point was taken under this entry


class Refusal(Enum):
    # Never a handoff. LOST: the recovery point or its journal is really missing, contradictory or corrupt; for a
    # restore driver it may end recovery. REVOKED (apply only): the plan, target or settings no longer admit the
    # write set. (Unknown, raised, is neither: at recovering the deploy stays where it is and the driver reads again.)
    LOST = "lost"
    REVOKED = "revoked"


WriteSet = deploys.WriteSet


@dataclass(frozen=True)
class Recovery:
    entry: str
    pause: str  # the generation it was taken under
    footprint: WriteSet  # exactly what it covers
    handle: str
    revisions: Mapping  # {component: commit | Prior.ABSENT} for the footprint's components
    deployment: "str | Prior | None"  # commit or Prior.ABSENT when the footprint writes it, else None
    artefacts: tuple
    config_digest: str
    data_point: str
    verified: bool  # the port found it intact, durable and restorable (never a comparison with what is installed)
    origin: str | None = None  # the deployment remote the point recorded at capture, None for absent or unselected


@dataclass(frozen=True)
class Captured:
    entry: str
    generation: str
    writes: WriteSet
    previous: Mapping
    recovery: str
    deployment: str | Prior | None


class Quiesce(Protocol):
    def observe(self, entry: str) -> "Owned | Pause": ...
    def apply(self, entry: str) -> None: ...
    def undo(self, entry: str) -> None: ...


class Capture(Protocol):
    def observe(self, entry: str) -> "Recovery | Absent": ...
    def apply(self, entry: str, generation: str, write_set: WriteSet) -> None: ...


@dataclass(frozen=True)
class Ports:
    quiesce: Quiesce
    capture: Capture


class Unknown(Exception):
    """The state cannot be shown safe now. Before apply (advance) the step unwinds, then fails; at recovering
    (recovered_capture) the deploy stays where it is and the driver reads again. Its argument is a fixed reason
    code."""


class CorruptStep(Unknown):
    """The journal contains an undecodable step."""


class Contradiction(Unknown):
    """The port returned readable evidence inconsistent with the frozen capture."""


class Unreadable(Exception):
    """The Engineer settings cannot be read now."""


def plain(value, pattern):
    return type(value) is str and pattern.fullmatch(value) is not None


def ready_digest(db, deploy):
    """Check durable plan withdrawal independently of live inventory and the effect ports."""
    row = db.execute("SELECT state, selected FROM update_plans WHERE id=?", (deploy["plan"],)).fetchone() if (
        type(deploy["plan"]) is int) else None
    try:
        if row is None or row[0] != PlanState.READY.value:
            return None
        selected, target_digest = digest(json.loads(row[1])), digest(deploy["target"])
        if selected != target_digest:
            return None
    except (deploys.DeployRefused, ValueError, TypeError, RecursionError):
        return None
    return target_digest


def admitted(db, deploy, config):
    """The WriteSet from the still-ready plan, target and settings, or None."""
    target_digest = ready_digest(db, deploy)
    return write_set(deploy, config, target_digest) if target_digest is not None else None


def unsupported(target, writes):
    """Why this executor cannot apply target with write set writes, as a fixed reason code, or None: explicit
    settings, or a deployment with no local component to write. Driver.start fails such a run before any pause, the
    pre-apply check unwinds one admitted before that, and engineer_deploy_apply's own check is the second layer."""
    if target.get("settings"):
        return "settings-unsupported"
    if "deployment" in target and writes is not None and not writes.components:
        return "deployment-only-unsupported"
    return None


def same_deployment(target, config):
    origin = remote_key(config.get("deploymentRepositoryUrl"))
    return origin is not None and origin == remote_key(target["deployment"]["repository"])


def write_set(deploy, config, target_digest):
    """The WriteSet the admission rules give the deploy's target, scope and key under the Engineer settings config,
    or None; the plan row is the caller's to check. Pure: admitted() and the scoped re-proof share it.
    target_digest must be digest(deploy["target"]) as the caller computed it and matched to the ready selection it
    read; the key is checked against it, so the target is not encoded again."""
    target, scope = deploy["target"], deploy["scope"]
    try:
        if scope != "fleet" or not deploys.valid_target(target):
            return None
        if "deployment" in target and not same_deployment(target, config):
            return None
        fleet, shared = deploys.settings(config)
        components = target["components"]
        if deploys.deploy_key(fleet, scope, target_digest, excluded=shared.keys() & components.keys()) != deploy["key"]:
            return None
    except (deploys.DeployRefused, ValueError, TypeError):
        return None
    return deploys.fleet_writes(target, config.get("components"), shared)


def frozen(inputs):
    """(entry, WriteSet) decoded strictly from phase_inputs; either is None when absent or malformed."""
    inputs = inputs if isinstance(inputs, dict) else {}
    entry = inputs.get("entry") if plain(inputs.get("entry"), ENTRY) else None
    raw = inputs.get("writes")
    if (not isinstance(raw, dict) or set(raw) != set(WriteSet._fields) or type(raw["deployment"]) is not bool
            or not all(isinstance(raw[key], list) and all(type(item) is str for item in raw[key])
                       for key in ("components", "settings"))):
        return entry, None
    return entry, WriteSet(tuple(raw["components"]), raw["deployment"], tuple(raw["settings"]))


def proof(seen, entry, generation, writes, target):
    """seen projected into the record to journal, if it is a verified Recovery taken under this entry's generation for
    exactly the frozen write set; Unknown otherwise, whatever the port's objects do while they are read."""
    try:
        return projected(seen, entry, generation, writes, target)
    except Unknown:
        raise
    except Exception:  # noqa: BLE001 - port objects: a value that cannot be read is no proof
        raise Unknown("capture-unproved") from None


def projected(seen, entry, generation, writes, target):
    footprint = seen.footprint if type(seen) is Recovery else None
    if (type(seen) is not Recovery or not plain(seen.entry, ENTRY) or not plain(seen.pause, GENERATION)
            or type(seen.verified) is not bool or type(footprint) is not WriteSet
            or type(footprint.components) is not tuple or type(footprint.settings) is not tuple
            or type(footprint.deployment) is not bool
            or not all(type(item) is str for item in (*footprint.components, *footprint.settings))
            or not isinstance(seen.revisions, Mapping) or not all(type(name) is str for name in seen.revisions)):
        raise Unknown("capture-unproved")
    # First validate the response against its own declared footprint. An incomplete
    # observation cannot establish loss, even if it includes a negative verdict.
    if (set(seen.revisions) != set(footprint.components)
            or footprint.deployment != (seen.deployment is not None)):
        raise Unknown("capture-unproved")
    revisions = {name: prior(seen.revisions[name]) for name in footprint.components}
    deployment = {"deployment": prior(seen.deployment)} if footprint.deployment else {}
    if deployment.get("deployment") is not None:
        origin = remote_key(seen.origin)
        if origin is None:
            raise Unknown("capture-unproved")
        deployment["deploymentOrigin"] = digest(origin)
    elif seen.origin is not None:
        raise Unknown("capture-unproved")
    artefacts = list(seen.artefacts) if type(seen.artefacts) in (tuple, list) else []
    if (not plain(seen.handle, STORE_ID) or not plain(seen.data_point, STORE_ID)
            or not plain(seen.config_digest, DIGEST) or not 0 < len(artefacts) <= ARTEFACTS
            or not all(plain(item, STORE_ID) for item in artefacts)):
        raise Unknown("capture-unproved")
    record = {"handle": seen.handle, "revisions": revisions, **deployment, "artefacts": artefacts,
              "configDigest": seen.config_digest, "dataPoint": seen.data_point}
    if len(json.dumps(record).encode()) > deploys.EVIDENCE_LIMIT:
        raise Unknown("capture-unproved")  # A deterministic refusal, never a truncated proof.
    if seen.entry != entry or seen.pause != generation or not seen.verified or footprint != writes:
        raise Contradiction("capture-unproved")
    if "deploymentOrigin" in deployment and origin != remote_key(target["deployment"]["repository"]):
        raise Contradiction("capture-unproved")
    return record


def prior(value):
    """A previous revision as journalled: its commit, or null for Prior.ABSENT; Unknown for anything else."""
    if value is Prior.ABSENT:
        return None
    if plain(value, COMMIT_SHA):
        return value
    raise Unknown("capture-unproved")


RECORD = ("plan", "key", "scope", "target", "previous", "recovery", "state", "attempts", "phase_inputs")


def unchanged(fresh, deploy):
    """Whether a fresh read of the deploy has the record the check began with."""
    return all(fresh[key] == deploy[key] for key in RECORD)


def origin_recorded(deploy, writes):
    """Whether a capture that writes the deployment recorded its original origin. A legacy proof for an existing
    checkout lacks it, and neither the current config nor a live read can establish it retrospectively."""
    if not writes.deployment:
        return True
    recovery = deploy["recovery"]
    return (isinstance(recovery, dict) and "deployment" in recovery
            and (recovery["deployment"] is None or plain(recovery.get("deploymentOrigin"), DIGEST)))


def captured(seen, entry, generation, writes):
    """The Captured a matched capture record gives."""
    previous = {key: Prior.ABSENT if value is None else value for key, value in seen["revisions"].items()}
    deployment = (seen["deployment"] or Prior.ABSENT) if writes.deployment else None
    return Captured(entry, generation, writes, MappingProxyType(previous), seen["handle"], deployment)


def restore_record_size(scope, writes, record):
    """The bytes of the restore intent's record (engineer_deploy_restore.RestoreIntent.record) for a capture record,
    as mark_step encodes it: its fixed-size values (the intent ID, target digest and projection) at their length.
    engineer_deploy_restore imports this module, so it cannot be imported here: the restore tests compare the two."""
    shaped = {"intent": "0" * 32, "operation": "restore", "scope": scope, "target": "0" * 64,
              "recovery": record["handle"], "dataPoint": record["dataPoint"], "artefacts": record["artefacts"],
              "configDigest": record["configDigest"], "components": list(writes.components),
              "pins": record["revisions"], "revisions": "0" * 64}
    return len(json.dumps(shaped, sort_keys=True, separators=(",", ":")).encode())


def handover(record):
    """(previous, recovery) the applying transition commits for a capture record."""
    return record["revisions"], {key: value for key, value in record.items() if key != "revisions"}


def owned(seen):
    """seen is exactly an Owned with a well-formed generation: nothing a port object could override."""
    return type(seen) is Owned and plain(seen.generation, GENERATION)


def observe(port, entry):
    """port.observe(entry), or None (unknown) if it raised."""
    try:
        return port.observe(entry)
    except Exception:  # noqa: BLE001 - an injected effect: anything it raises leaves its state unknown
        return None


def attempt(effect, *args):
    """Run an injected effect; what it did is decided only by observing afterwards."""
    try:
        effect(*args)
    except Exception:  # noqa: BLE001 - confirmed only by the observation that follows
        pass


class Driver:
    def __init__(self, db, deploy_id, ports, config, clock):
        self.db, self.id, self.ports, self.clock, self.given = db, deploy_id, ports, clock, config

    def settings(self):
        """The Engineer settings, checked; Unreadable when they cannot be read. Read only after cleanup."""
        try:
            return check_inventory(read_inventory_config(CONFIG_PATH) if self.given is None else self.given)
        except (Invalid, OSError, ValueError):
            raise Unreadable from None

    def read(self):
        deploy = deploys.get(self.db, id=self.id, clock=self.clock)
        if deploy is None:
            raise LookupError(f"No deploy {self.id}")
        return deploy

    def move(self, deploy, state, **fields):
        """transition from the state read; False when the store refuses (a request, a hold or another writer)."""
        try:
            deploys.transition(self.db, self.id, state, expected=deploy["state"], clock=self.clock, **fields)
            return True
        except deploys.DeployRefused:
            return False

    def row(self, name, entry):
        state, evidence, _ = self.step_record(name, entry)
        return state, evidence

    def step_record(self, name, entry):
        """(state, evidence, receipt) of a step, read without writing: state is None when absent, or a StepState; evidence
        is decoded JSON, or EMPTY for SQL NULL (unlike the JSON text null, which decodes to None).
        Unknown("step-unreadable") for an unknown state or undecodable evidence."""
        found = self.db.execute("SELECT state, evidence, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                                (self.id, f"{name}:{entry}")).fetchone()
        if found is None:
            return None, None, None
        try:
            return StepState(found[0]), EMPTY if found[1] is None else json.loads(found[1]), found[2]
        except (ValueError, TypeError, RecursionError):  # RecursionError: nested too deeply to decode
            raise CorruptStep("step-unreadable") from None

    def forward_step(self, name, entry):
        """A forward step's (state, evidence), created pending when absent; Unknown if another hand failed or
        skipped it, or it cannot be read."""
        state, evidence = self.row(name, entry)
        if state is None:
            deploys.step(self.db, self.id, f"{name}:{entry}", clock=self.clock)
            return StepState.PENDING, None
        if state in (StepState.FAILED, StepState.SKIPPED):
            raise Unknown("step-unreadable")
        return state, evidence

    def mark(self, name, entry, state, evidence=None, receipt=None):
        deploys.mark_step(self.db, self.id, f"{name}:{entry}", state, evidence=evidence, receipt=receipt,
                          clock=self.clock)

    def generation(self, entry):
        """The generation the entry's done quiesce step recorded, or None."""
        state, evidence = self.row("quiesce", entry)
        generation = evidence.get("generation") if state is StepState.DONE and isinstance(evidence, dict) else None
        return generation if plain(generation, GENERATION) else None

    def fenced(self, entry, generation):
        """Unknown unless the entry's pause is in place now, as the same uninterrupted generation."""
        seen = observe(self.ports.quiesce, entry)
        if generation is None or not (owned(seen) and seen.generation == generation):
            raise Unknown("quiesce-interrupted")

    def used(self, generation):
        """Whether another entry of this deploy recorded generation."""
        for evidence, in self.db.execute("SELECT evidence FROM deploy_steps WHERE deploy=? AND step LIKE 'quiesce:%' "
                                         "AND state='done'", (self.id,)):
            try:
                recorded = json.loads(evidence)
            except (TypeError, ValueError, RecursionError):
                return True  # Unreadable: it might have been this one.
            if not isinstance(recorded, dict) or recorded.get("generation") == generation:
                return True
        return False

    def quiesce(self, entry):
        """True once the entry's pause is in place and drained, recording its generation; False while it drains."""
        state, _ = self.forward_step("quiesce", entry)
        if state is StepState.DONE:
            self.fenced(entry, self.generation(entry))
            return True
        seen = observe(self.ports.quiesce, entry)
        if not (owned(seen) or seen is Pause.PARTIAL or seen is Pause.NONE):
            raise Unknown("quiesce-unknown")
        if state is StepState.PENDING:
            self.mark("quiesce", entry, StepState.RUNNING)
        if seen is Pause.NONE:
            attempt(self.ports.quiesce.apply, entry)
            seen = observe(self.ports.quiesce, entry)
        if seen is Pause.PARTIAL:
            return False
        if not owned(seen) or self.used(seen.generation):
            raise Unknown("quiesce-unknown")
        self.mark("quiesce", entry, StepState.DONE, {"pause": "owned", "generation": seen.generation})
        return True

    def recorded_capture(self, entry, generation, record):
        return (self.generation(entry) == generation and
                self.step_record("capture", entry) == (StepState.DONE, record, record["handle"]))

    def capture(self, deploy, entry, writes):
        """Take or adopt the entry's recovery point under its uninterrupted pause, then hand over to applying."""
        generation = self.generation(entry)
        self.fenced(entry, generation)
        state, record = self.forward_step("capture", entry)
        if state is not StepState.DONE:
            seen = observe(self.ports.capture, entry)
            if not (type(seen) is Recovery or seen is Absent.NONE):
                raise Unknown("capture-unknown")
            if state is StepState.PENDING:
                self.mark("capture", entry, StepState.RUNNING)
            if seen is Absent.NONE:
                attempt(self.ports.capture.apply, entry, generation, writes)
                seen = observe(self.ports.capture, entry)
            record = proof(seen, entry, generation, writes, deploy["target"])
            self.fenced(entry, generation)
            self.mark("capture", entry, StepState.DONE, record, record["handle"])
        self.roomy(deploy, writes, record)  # A point just taken, or one journalled before this check existed.
        if proof(observe(self.ports.capture, entry), entry, generation, writes, deploy["target"]) != record:
            raise Unknown("capture-changed")
        self.fenced(entry, generation)  # The apply consumer checks again (revalidate) before any effect.
        # Last, after every capture effect and observation: the same accepted plan, selection, scope and write set,
        # and the same entry and attempt, read afresh. Revoked meanwhile, the deploy unwinds and fails instead.
        self.readmitted(deploy, entry, writes, S.CAPTURING)
        if not self.recorded_capture(entry, generation, record):
            raise Unknown("capture-changed")
        previous, recovery = handover(record)
        return Outcome.APPLYING if self.move(deploy, S.APPLYING, previous=previous, recovery=recovery) else None

    def roomy(self, deploy, writes, record):
        """Unknown("capture-oversized") unless the restore intent's record for this point leaves RESTORE_MARGIN of a
        step's evidence to spare."""
        try:
            size = restore_record_size(deploy["scope"], writes, record)
        except (KeyError, TypeError, ValueError):
            raise Unknown("capture-unproved") from None
        if size + RESTORE_MARGIN > deploys.EVIDENCE_LIMIT:
            raise Unknown("capture-oversized")

    def readmitted(self, deploy, entry, writes, state):
        """Unknown("admission") unless a fresh read still shows the deploy at state with this entry, write set and
        attempt, and its plan, target and settings still admit that same write set."""
        fresh = self.read()
        try:
            same = (fresh["state"] == state.value and frozen(fresh["phase_inputs"]) == (entry, writes)
                    and fresh["attempts"] == deploy["attempts"]
                    and admitted(self.db, fresh, self.settings()) == writes)
        except Unreadable:
            same = False
        if not same:
            raise Unknown("admission")
        return fresh

    def unwind(self, entry, reason, then):
        """Record the decision to unwind before undoing anything (only over an absent or pending record)."""
        state, _ = self.row("unwind", entry)
        if state is None:
            deploys.step(self.db, self.id, f"unwind:{entry}", clock=self.clock)
        if state in (None, StepState.PENDING):
            self.mark("unwind", entry, StepState.RUNNING, {"reason": reason, "then": then})

    def decoded(self, entry):
        """(state, then, reason) of the entry's unwind record, strictly: (None, None, None) with none; then and reason
        are None for a malformed record, which can only fail."""
        try:
            state, evidence = self.row("unwind", entry)
        except Unknown:
            return "malformed", None, None
        if state is None or state is StepState.PENDING and evidence is EMPTY:
            return None, None, None
        valid = (state in (StepState.RUNNING, StepState.DONE) and isinstance(evidence, dict)
                 and set(evidence) == {"reason", "then"} and type(evidence["reason"]) is str
                 and type(evidence["then"]) is str and evidence["reason"] in REASONS
                 and evidence["then"] in (FAILED, DEFERRED) and (evidence["then"] == DEFERRED) == (
                     evidence["reason"] == "request"))
        if not valid:
            return "malformed", None, None
        return state, evidence["then"], evidence["reason"]

    def released(self, entry):
        """Whether the entry's own pause is observed released, undoing it only if it is still there."""
        if observe(self.ports.quiesce, entry) is Pause.NONE:  # Observe first: never undo twice.
            return True
        attempt(self.ports.quiesce.undo, entry)
        return observe(self.ports.quiesce, entry) is Pause.NONE

    def reconcile(self, deploy, entry):
        """Carry a recorded unwind through: None to read again, an Outcome to stop, or False with none recorded."""
        try:
            cleanup, _ = self.row("cleanup", entry)
        except Unknown:
            cleanup = "unreadable"
        if cleanup is not None:  # A fail-only cleanup, recorded before a release: it only ever fails.
            if not self.released(entry):
                return Outcome.BLOCKED
            return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value) else None
        state, then, reason = self.decoded(entry)
        if state is None:
            return False
        if state is StepState.DONE:
            # A done unwind is never undone again: its pause seen back, now or at the second look just before it
            # settles, makes it stale. Its record stays as it is; a separate fail-only cleanup is recorded before
            # anything is released, so a crash after the release can never honour the old defer.
            if any(observe(self.ports.quiesce, entry) is not Pause.NONE for _ in range(2)):
                return self.cleanup(entry)
        elif not self.released(entry):
            return Outcome.BLOCKED
        if state is StepState.RUNNING:
            self.mark("unwind", entry, StepState.DONE)
        if then == DEFERRED:
            if self.move(deploy, S.DEFERRED):  # The requested state; deferred if the request was withdrawn.
                return Outcome.HONOURED if self.read()["state"] in (S.HELD.value, S.SUPERSEDED.value) else None
            return None
        return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value, reason=reason) else None

    def cleanup(self, entry):
        """Record the fail-only cleanup before any release; the next pass releases and fails from it."""
        deploys.step(self.db, self.id, f"cleanup:{entry}", clock=self.clock)
        self.mark("cleanup", entry, StepState.RUNNING, {"reason": "stale-unwind", "then": FAILED})
        return None

    def start(self, deploy):
        """Admit a queued or deferred deploy and enter quiescing with a fresh entry and the frozen write set."""
        try:
            writes = admitted(self.db, deploy, self.settings())
        except Unreadable:
            return Outcome.BLOCKED
        reason = NOT_ADMITTED if writes is None else unsupported(deploy["target"], writes)
        if reason is not None:  # Before any pause or capture: the run fails, and its report says why.
            return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.CONFIG.value, reason=reason) else None
        inputs = deploy["phase_inputs"] if isinstance(deploy["phase_inputs"], dict) else {}
        self.move(deploy, S.QUIESCING, phase_inputs={**inputs, "entry": secrets.token_hex(8),
                                                     "writes": {key: list(value) if isinstance(value, tuple) else value
                                                                for key, value in writes._asdict().items()}})
        return None

    def advance(self):
        for _ in range(PASSES):
            deploy = self.read()
            state = S(deploy["state"])
            if state in ENDING:
                return Outcome.CLOSED
            if state is S.HELD:
                return Outcome.HELD
            if state is S.DEFERRED and deploy["due"] > int(self.clock()):
                return Outcome.WAITING
            if state in (S.QUEUED, S.DEFERRED):
                outcome = self.start(deploy)
            elif state in REQUESTABLE:
                outcome = self.preapply(deploy, state)
            else:
                return Outcome.LATER
            if outcome is not None:
                return outcome
        return Outcome.BLOCKED

    def preapply(self, deploy, state):
        """One pass at quiescing or capturing: cleanup first, from the journal alone, then forward work."""
        entry, writes = frozen(deploy["phase_inputs"])
        if entry is None:  # None of this driver's pauses can exist without an entry.
            return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value) else None
        outcome = self.reconcile(deploy, entry)
        if outcome is not False:
            return outcome
        if deploy["control"].get("request"):
            self.unwind(entry, "request", DEFERRED)
            return None
        try:
            try:
                same = writes is not None and admitted(self.db, deploy, self.settings()) == writes
            except Unreadable:
                same = False
            if not same:
                raise Unknown("admission")
            if (reason := unsupported(deploy["target"], writes)) is not None:
                raise Unknown(reason)  # Admitted before start refused it: unwind, releasing the pause, and fail.
            if state is S.CAPTURING:
                return self.capture(deploy, entry, writes)
            if not self.quiesce(entry):
                return Outcome.DRAINING
            self.move(deploy, S.CAPTURING)  # Refused under a request: the next pass unwinds for it.
        except Unknown as error:
            self.unwind(entry, str(error), FAILED)
        return None

    def point(self, deploy, capture, entry, generation, writes):
        """The live recovery point capture projected into its record (entry, generation, frozen write set, component
        revisions, deployment and origin, handle, data point, artefacts in order, config digest). Refusal.LOST when
        it is missing or contradicts what the entry froze; Unknown for an answer that is not a Recovery or cannot be
        read."""
        if capture is Absent.NONE:
            return Refusal.LOST
        if type(capture) is not Recovery:
            raise Unknown("capture-unknown")
        try:
            return proof(capture, entry, generation, writes, deploy["target"])
        except Contradiction:
            return Refusal.LOST

    def journalled(self, seen, fresh, entry, generation):
        """Whether the projected record seen is the done capture step's and gives fresh's previous and recovery."""
        return handover(seen) == (fresh["previous"], fresh["recovery"]) and self.recorded_capture(entry, generation,
                                                                                                  seen)

    def verified_capture(self, deploy, *, admit):
        """Under the caller's lease. Only new effects need live admission. A receipt needs its original proof."""
        entry, writes = frozen(deploy["phase_inputs"])
        if deploy["state"] != S.APPLYING.value or entry is None or writes is None:
            return Refusal.LOST
        generation = self.generation(entry)
        if generation is None or not origin_recorded(deploy, writes):
            return Refusal.LOST
        capture = observe(self.ports.capture, entry)
        pause = observe(self.ports.quiesce, entry)
        if (pause is Pause.NONE or pause is Pause.PARTIAL or owned(pause) and pause.generation != generation
                or capture is Absent.NONE):
            return Refusal.LOST
        seen = self.point(deploy, capture, entry, generation, writes)
        if isinstance(seen, Refusal):
            return seen
        fresh = self.read()
        if not unchanged(fresh, deploy) or not self.journalled(seen, fresh, entry, generation):
            return Refusal.LOST
        if not owned(pause):
            raise Unknown("pause-unknown")
        # A receipt survives plan withdrawal, never a change of installation origin.
        if admit or writes.deployment:
            config = self.settings()
            if admit:
                if admitted(self.db, fresh, config) != writes:
                    return Refusal.REVOKED
            elif not same_deployment(fresh["target"], config):
                return Refusal.LOST
        return captured(seen, entry, generation, writes)

    def recovered_capture(self, deploy):
        """verified_capture's proof for a deploy at recovering, under the caller's lease, after a restart included.

        It never observes the quiesce port and needs no live pause: the generation is the one the entry's done
        quiesce step recorded, which the recovery point must also carry. It reads no settings: a broken or changed
        configuration never blocks its own repair. The origin is proved by the point, the journal and the frozen
        target alone: a present checkout's captured origin must be the target's repository, and its digest the
        recovery record's deploymentOrigin; an absent one has no origin to prove. No admission: a withdrawn or
        superseded plan never stops a restore. The answer is worked out first (steps, point, comparison); the deploy
        record is read once more as the very last step. Its answers, for the future restore driver:
        - Unknown, raised (the deploy stays where it is; read again and retry): the deploy given is not at
          recovering ("restore-state"); the last read of the record differs from it, state included, or its version
          moved, so any write to the record during the check counts even if it was undone ("record-changed"),
          whatever the answer would have been, so a changed record is never LOST; the capture
          port raised or did not answer a Recovery ("capture-unknown"), or answered one that cannot be read
          ("capture-unproved").
        - Refusal.LOST (it may end recovery): with the record unchanged, the entry or frozen write set is missing or
          malformed, the done quiesce step or the done capture step is missing or corrupt, a deployment capture
          lacks its recorded origin, the store confirmed no point (Absent.NONE) or a damaged one (not verified),
          the point contradicts the entry (its own entry, generation, write set, or an origin that is not the
          target's repository), or it is not the journal's in full (the capture step, previous and recovery).
          Nothing compares it with what is installed now.
        - Otherwise its Captured."""
        if deploy["state"] != S.RECOVERING.value:
            raise Unknown("restore-state")
        try:
            answer = self.recovered(deploy)
        except CorruptStep:
            answer = Refusal.LOST
        except Unknown as error:
            answer = error
        fresh = self.read()
        if not unchanged(fresh, deploy) or fresh["version"] != deploy["version"]:
            raise Unknown("record-changed")  # Last, after every read: never a lost point for a moved record.
        if isinstance(answer, Unknown):
            raise answer
        return answer

    def recovered(self, deploy):
        """recovered_capture's answer before its final record check: LOST, Captured, or Unknown raised."""
        entry, writes = frozen(deploy["phase_inputs"])
        generation = self.generation(entry) if entry is not None else None
        if entry is None or writes is None or generation is None or not origin_recorded(deploy, writes):
            return Refusal.LOST
        seen = self.point(deploy, observe(self.ports.capture, entry), entry, generation, writes)
        if isinstance(seen, Refusal):
            return seen
        if not self.journalled(seen, deploy, entry, generation):
            return Refusal.LOST
        return captured(seen, entry, generation, writes)

    def revalidate(self):
        """Boolean check for callers that do not need the captured write set."""
        try:
            return isinstance(self.verified_capture(self.read(), admit=True), Captured)
        except (Unknown, Unreadable):
            return False


def verified_capture(db, deploy, ports, *, admit, config=None, clock=time.time):
    """The apply guard's read-only check, with the caller holding the driver lease."""
    try:
        return Driver(db, deploy["id"], ports, config, clock).verified_capture(deploy, admit=admit)
    except CorruptStep:
        return Refusal.LOST


def recovered_capture(db, deploy, ports, *, clock=time.time):
    """The restore guard's read-only check of a recovering deploy, with the caller holding the driver lease
    (Driver.recovered_capture). It reads no settings."""
    return Driver(db, deploy["id"], ports, None, clock).recovered_capture(deploy)


def advance(db, deploy_id, ports, *, config=None, clock=time.time):
    """Drive deploy_id towards its applying boundary (the module docstring) and say where it stopped."""
    return Driver(db, deploy_id, ports, config, clock).advance()


def revalidate(db, deploy_id, ports, *, config=None, clock=time.time):
    """The apply consumer's fence check before its first effect (Driver.revalidate)."""
    return Driver(db, deploy_id, ports, config, clock).revalidate()
