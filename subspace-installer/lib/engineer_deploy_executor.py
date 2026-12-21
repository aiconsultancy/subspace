"""The deploy executor's pre-apply driver (SUB-DOC-10 revision 6 §2 and §5): it takes one admitted deploy from queued
or deferred through quiescing and capturing to the durable applying boundary, and stops there. Applying, migrating,
verifying, resuming and recovery are a later change. It decides; engineer_deploys records, and nothing here writes the
journal another way.

    advance(db, deploy_id, ports, *, config, clock) -> Outcome
    revalidate(db, deploy_id, ports, *, config, clock) -> bool   the apply consumer's check before its first effect

The write set (WriteSet) is derived from the deploy's own target and scope and the Engineer settings, never guessed:
under the fleet scope, the selected components that are not shared (shared ones are verify-only there), and the
deployment repository and settings when the target selects them; under shared:a,b, exactly those components, each
one this fleet owns. A target that is empty or malformed, a key that the settings and target no longer give, or an
empty write set, is refused before any effect (failure "config").

The ports are the injected local effects (Ports), each keyed by the quiesce entry:
- quiesce.apply(entry) pauses new assignments under a pause that entry owns and lets active work finish or
  checkpoint; quiesce.undo(entry) releases only that entry's pause, never another actor's, and may be repeated;
  quiesce.observe(entry) says Owned(generation) (the entry's pause is in place and work has drained; a new generation
  means the pause was interrupted and taken again), Pause.PARTIAL (paused but not drained, or partly released) or
  Pause.NONE (the entry owns no pause). Anything else is unknown.
- capture.apply(entry, write_set) takes a recovery point for the write set under the entry's current pause, and
  capture.observe(entry) gives that Recovery, Absent.NONE if there is none, or anything else for unknown. A Recovery
  is typed proof, projected field by field: the pause generation it was taken under, recovery-store IDs (never paths
  or locators) for its handle, artefacts and data point, the previous revision of exactly the write set's components
  (and of the deployment repository when it is written) as a commit or Prior.ABSENT (confirmed not installed; an
  unknown revision is no proof), the configuration digest, and the port's verification that it is durable and
  restorable. Revision 6 has no stateless exception and no local policy grants one, so a verified data point is
  always required; a port cannot exempt itself. In previous, null means confirmed absent.

The rules:
- No side effects for a deploy that has ended, is held, backs off (deferred with its due to come) or is already past
  capturing. A due, hold or back-off is never changed here: every move is a transition with the expected state.
- Each entry into quiescing has a fresh random identity, written in phase_inputs with the transition that enters it,
  so its steps (quiesce:<entry>, capture:<entry>, unwind:<entry>) are its own. The quiesce step records the pause's
  generation; every later check, the capture's proof and the apply handover require that same generation, so a
  recovery point is used only while the pause it was taken under has stayed in place without interruption.
- Every step observes before it acts, pending included, and the unwind observes before undoing: an undo already
  done is never repeated, even after the journal is reopened.
- Leaving quiescing or capturing other than to applying is an unwind, recorded before any undo as a running
  unwind:<entry> step with a bounded reason and what follows: "deferred" for a hold or supersede request, else
  "failed"; a missing or unknown instruction fails. Every pass reconciles a recorded unwind before any forward work:
  once Pause.NONE is observed it is recorded done (else BLOCKED, and nothing moves), then settled. Settling at
  "deferred" becomes the requested state, or with the request withdrawn meanwhile, deferred, from which the deploy
  enters afresh. A failure takes priority over a request received while failing: failed clears it, as the store does.
- Nothing raw is journalled: steps hold typed records, the receipt column holds the recovery-store handle, and
  diagnostics are fixed reason codes, never port output.
- One driver per VM: a running step is a record, not a claim. Wiring this driver into a service needs a lease or lock
  first, so that no second driver advances the same deploy; until then, nothing calls it outside tests. Captures are
  retained by the capture port under their entry; disposing of them is a later change.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
import json
import re
import secrets
import time
from typing import NamedTuple, Protocol

from engineer_config import COMPONENT_NAME, CONFIG_PATH, read_inventory_config
import engineer_deploys as deploys
from engineer_deploy_model import ENDING, REQUESTABLE, DeployState, Failure, StepState
from engineer_plans import digest

S = DeployState
PASSES = 12  # store reads in one advance; each pass moves the deploy or returns
ENTRY = re.compile(r"[0-9a-f]{16}")
GENERATION = re.compile(r"[A-Za-z0-9_-]{8,64}")
STORE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_:-]{7,199}")  # a recovery-store ID: no path, host or URL
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
TARGET_KEYS = frozenset({"components", "deployment", "settings"})
ARTEFACTS = 16
FAILED, DEFERRED = "failed", "deferred"  # what follows an unwind


class Outcome(str, Enum):
    CLOSED = "closed"  # ended: nothing to do
    HELD = "held"  # held: resumes only on release
    WAITING = "waiting"  # deferred until its due
    LATER = "later"  # applying or beyond: a later change of the executor
    DRAINING = "draining"  # the entry's pause is in place, but active work has not finished yet
    APPLYING = "applying"  # reached the durable apply boundary, quiesced and captured
    HONOURED = "honoured"  # a hold or supersede request was carried out after the pause was released
    FAILED = "failed"  # failed closed, after the pause was released (or before any effect)
    BLOCKED = "blocked"  # the pause's release is not proved, or the store kept refusing: nothing moved


class Pause(Enum):
    PARTIAL = "partial"
    NONE = "none"


@dataclass(frozen=True)
class Owned:
    generation: str  # this pause instance: taken again after an interruption, it has another


class Absent(Enum):
    NONE = "none"  # no recovery point was taken under this entry


class Prior(Enum):
    ABSENT = "absent"  # confirmed not installed before: unlike an unknown revision (None), which is no proof


class WriteSet(NamedTuple):
    components: tuple  # sorted component names this deploy writes
    deployment: bool  # it writes the deployment repository
    settings: bool  # it applies settings


@dataclass(frozen=True)
class Recovery:
    entry: str
    pause: str  # the generation of the pause it was taken under
    handle: str
    revisions: Mapping  # {component: commit | Prior.ABSENT} for the write set's components
    deployment: "str | Prior | None"  # the deployment repository's: commit or Prior.ABSENT if written, else None
    artefacts: tuple
    config_digest: str
    data_point: str
    verified: bool  # the port verified it durable and restorable against the observed baseline


class Quiesce(Protocol):
    def observe(self, entry: str) -> "Owned | Pause": ...
    def apply(self, entry: str) -> None: ...
    def undo(self, entry: str) -> None: ...


class Capture(Protocol):
    def observe(self, entry: str) -> "Recovery | Absent": ...
    def apply(self, entry: str, write_set: WriteSet) -> None: ...


@dataclass(frozen=True)
class Ports:
    quiesce: Quiesce
    capture: Capture


class Unknown(Exception):
    """The step cannot be shown safe: unwind, then fail. Its argument is a fixed reason code."""


def pinned(value):
    return (isinstance(value, dict) and isinstance(value.get("repository"), str) and value["repository"]
            and isinstance(value.get("commit"), str) and COMMIT.fullmatch(value["commit"]) is not None)


def write_set(deploy, config):
    """The deploy's WriteSet (the module docstring), or None when its target, key or scope cannot give one."""
    target, scope = deploy["target"], deploy["scope"]
    try:
        fleet, shared = deploys.settings(config)
        if not isinstance(target, dict) or set(target) - TARGET_KEYS or not isinstance(scope, str):
            return None
        components, settings = target.get("components"), target.get("settings", {})
        if (not isinstance(components, dict) or not components or not isinstance(settings, dict)
                or "deployment" in target and not pinned(target["deployment"])
                or not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name) and pinned(pin)
                           for name, pin in components.items())
                or deploys.deploy_key(fleet, scope, digest(target)) != deploy["key"]):
            return None
    except (deploys.DeployRefused, ValueError, TypeError):
        return None
    if scope == "fleet":
        found = WriteSet(tuple(sorted(set(components) - set(shared))), "deployment" in target, bool(settings))
    elif scope.startswith("shared:"):
        names = scope.removeprefix("shared:").split(",")
        if not all(shared.get(name) == fleet and name in components for name in names):
            return None
        found = WriteSet(tuple(sorted(names)), False, False)  # The fleet's deployment and settings: its own scope.
    else:
        return None
    return found if found.components or found.deployment or found.settings else None


def proof(seen, entry, generation, writes):
    """seen projected into the record to journal, if it is a verified Recovery taken under this entry's pause for
    exactly the write set; Unknown otherwise, whatever the port's objects do while they are read."""
    try:
        return projected(seen, entry, generation, writes)
    except Unknown:
        raise
    except Exception:  # noqa: BLE001 - port objects: a value that cannot be read is no proof
        raise Unknown("capture-unproved") from None


def projected(seen, entry, generation, writes):
    if (type(seen) is not Recovery or seen.entry != entry or seen.pause != generation or seen.verified is not True
            or not isinstance(seen.revisions, Mapping)):
        raise Unknown("capture-unproved")
    # Only the write set, nothing unrelated. A confirmed absence is journalled as null; an unknown never is.
    revisions = {name: prior(seen.revisions[name]) for name in writes.components}
    deployment = prior(seen.deployment) if writes.deployment else seen.deployment
    artefacts = list(seen.artefacts) if isinstance(seen.artefacts, (tuple, list)) else []
    record = {"entry": entry, "pause": generation, "handle": seen.handle, "revisions": revisions,
              **({"deployment": deployment} if writes.deployment else {}), "artefacts": artefacts,
              "configDigest": seen.config_digest, "dataPoint": seen.data_point}
    if (not store_id(seen.handle) or not store_id(seen.data_point)
            or not writes.deployment and deployment is not None
            or not 0 < len(artefacts) <= ARTEFACTS or not all(store_id(item) for item in artefacts)
            or not isinstance(seen.config_digest, str) or not DIGEST.fullmatch(seen.config_digest)
            or len(json.dumps(record).encode()) > deploys.EVIDENCE_LIMIT):
        raise Unknown("capture-unproved")
    return record


def handover(record):
    """(previous, recovery) the applying transition commits for a capture record."""
    return record["revisions"], {key: record[key] for key in ("handle", "deployment", "artefacts", "configDigest",
                                                              "dataPoint") if key in record}


def owned(seen):
    """seen is exactly an Owned with a well-formed generation: nothing a port object could override."""
    return type(seen) is Owned and type(seen.generation) is str and GENERATION.fullmatch(seen.generation) is not None


def prior(value):
    """A previous revision as journalled: its commit, or null for Prior.ABSENT; Unknown for anything else."""
    if value is Prior.ABSENT:
        return None
    if type(value) is str and COMMIT.fullmatch(value):
        return value
    raise Unknown("capture-unproved")


def store_id(value):
    return isinstance(value, str) and STORE_ID.fullmatch(value) is not None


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


def entry_of(deploy):
    entry = deploy["phase_inputs"].get("entry") if isinstance(deploy["phase_inputs"], dict) else None
    return entry if isinstance(entry, str) and ENTRY.fullmatch(entry) else None


class Driver:
    def __init__(self, db, deploy_id, ports, config, clock):
        self.db, self.id, self.ports, self.clock = db, deploy_id, ports, clock
        self.config = read_inventory_config(CONFIG_PATH) if config is None else config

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

    def step(self, name, entry):
        row = deploys.step(self.db, self.id, f"{name}:{entry}", clock=self.clock)
        return StepState(row["state"]), row

    def mark(self, name, entry, state, evidence=None, receipt=None):
        deploys.mark_step(self.db, self.id, f"{name}:{entry}", state, evidence=evidence, receipt=receipt,
                          clock=self.clock)

    def running(self, name, entry, state):
        if state is not StepState.RUNNING:
            self.mark(name, entry, StepState.RUNNING)

    def recorded(self, name, entry):
        """A done step's evidence, read without writing (no transaction, no row created); None otherwise."""
        row = self.db.execute("SELECT state, evidence FROM deploy_steps WHERE deploy=? AND step=?",
                              (self.id, f"{name}:{entry}")).fetchone()
        try:
            return json.loads(row[1]) if row and row[0] == StepState.DONE.value and row[1] else None
        except ValueError:
            return None

    def generation(self, entry):
        """The generation the entry's done quiesce step recorded, or None."""
        evidence = self.recorded("quiesce", entry)
        generation = evidence.get("generation") if isinstance(evidence, dict) else None
        return generation if isinstance(generation, str) and GENERATION.fullmatch(generation) else None

    def fenced(self, entry, generation):
        """Unknown unless the entry's pause is in place now, as the same uninterrupted generation."""
        seen = observe(self.ports.quiesce, entry)
        if generation is None or not (owned(seen) and seen.generation == generation):
            raise Unknown("quiesce-interrupted")

    def quiesce(self, entry):
        """True once the entry's pause is in place and drained, recording its generation; False while it drains."""
        state, _ = self.step("quiesce", entry)
        if state is StepState.DONE:
            self.fenced(entry, self.generation(entry))
            return True
        seen = observe(self.ports.quiesce, entry)
        if not (owned(seen) or seen is Pause.PARTIAL or seen is Pause.NONE):
            raise Unknown("quiesce-unknown")
        self.running("quiesce", entry, state)
        if seen is Pause.NONE:
            attempt(self.ports.quiesce.apply, entry)
            seen = observe(self.ports.quiesce, entry)
        if seen is Pause.PARTIAL:
            return False
        if not owned(seen):
            raise Unknown("quiesce-unknown")
        self.mark("quiesce", entry, StepState.DONE, {"pause": "owned", "generation": seen.generation})
        return True

    def capture(self, deploy, entry, writes):
        """Take or adopt the entry's recovery point under its uninterrupted pause, then hand over to applying."""
        generation = self.generation(entry)
        self.fenced(entry, generation)
        state, row = self.step("capture", entry)
        if state is StepState.DONE:
            record = row["evidence"]
        else:
            seen = observe(self.ports.capture, entry)
            if not (type(seen) is Recovery or seen is Absent.NONE):
                raise Unknown("capture-unknown")
            self.running("capture", entry, state)
            if seen is Absent.NONE:
                attempt(self.ports.capture.apply, entry, writes)
                seen = observe(self.ports.capture, entry)
            record = proof(seen, entry, generation, writes)
            self.fenced(entry, generation)
            self.mark("capture", entry, StepState.DONE, record, record["handle"])
        if proof(observe(self.ports.capture, entry), entry, generation, writes) != record:
            raise Unknown("capture-changed")
        self.fenced(entry, generation)  # Last; the apply consumer checks again (revalidate) before any effect.
        previous, recovery = handover(record)
        return Outcome.APPLYING if self.move(deploy, S.APPLYING, previous=previous, recovery=recovery) else None

    def unwind(self, entry, reason, then):
        """Record the decision to unwind before undoing anything."""
        state, _ = self.step("unwind", entry)
        if state is StepState.PENDING:
            self.mark("unwind", entry, StepState.RUNNING, {"reason": reason, "then": then})

    def reconcile(self, deploy, entry):
        """Carry a recorded unwind through: None to read again, an Outcome to stop, or False with none recorded."""
        state, row = self.step("unwind", entry)
        if state is StepState.PENDING:
            return False
        if state is not StepState.DONE:  # Running, or failed or skipped by another hand: confirm the release first.
            if observe(self.ports.quiesce, entry) is not Pause.NONE:  # Observe first: never undo twice.
                attempt(self.ports.quiesce.undo, entry)
                if observe(self.ports.quiesce, entry) is not Pause.NONE:
                    return Outcome.BLOCKED
            if state is StepState.FAILED:
                self.mark("unwind", entry, StepState.RUNNING)
            if state is not StepState.SKIPPED:  # A skipped step never moves: it is confirmed again on every pass.
                self.mark("unwind", entry, StepState.DONE)
        evidence = row["evidence"]
        if isinstance(evidence, dict) and evidence.get("then") == DEFERRED:
            if self.move(deploy, S.DEFERRED):  # The requested state; deferred if the request was withdrawn.
                return Outcome.HONOURED if self.read()["state"] in (S.HELD.value, S.SUPERSEDED.value) else None
            return None
        return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value) else None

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
            if state not in (S.QUEUED, S.DEFERRED, *REQUESTABLE):
                return Outcome.LATER
            writes, entry = write_set(deploy, self.config), entry_of(deploy)
            if state in (S.QUEUED, S.DEFERRED) and writes is None:
                if self.move(deploy, S.FAILED, failure=Failure.CONFIG.value):  # Before any effect.
                    return Outcome.FAILED
                continue
            if state in (S.QUEUED, S.DEFERRED):
                inputs = deploy["phase_inputs"] if isinstance(deploy["phase_inputs"], dict) else {}
                self.move(deploy, S.QUIESCING, phase_inputs={**inputs, "entry": secrets.token_hex(8)})
                continue
            if entry is None:  # None of this driver's pauses can exist without an entry.
                if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value):
                    return Outcome.FAILED
                continue
            outcome = self.reconcile(deploy, entry)
            if outcome is not False:
                if outcome is not None:
                    return outcome
                continue
            if deploy["control"].get("request"):
                self.unwind(entry, "request", DEFERRED)
                continue
            try:
                if writes is None:
                    raise Unknown("target-invalid")
                outcome = self.forward(deploy, state, entry, writes)
            except Unknown as error:
                self.unwind(entry, str(error), FAILED)
                continue
            if outcome is not None:
                return outcome
        return Outcome.BLOCKED

    def forward(self, deploy, state, entry, writes):
        if state is S.CAPTURING:
            return self.capture(deploy, entry, writes)
        if not self.quiesce(entry):
            return Outcome.DRAINING
        self.move(deploy, S.CAPTURING)  # Refused under a request: the next pass unwinds for it.
        return None

    def revalidate(self):
        """True only for a deploy at applying whose recovery point is observed as its capture step and its applying
        transition journalled it, and whose entry's pause is then still the same uninterrupted generation: what the
        apply consumer checks before its first effect. It only reads the journal."""
        deploy = self.read()
        entry, writes = entry_of(deploy), write_set(deploy, self.config)
        if deploy["state"] != S.APPLYING.value or entry is None or writes is None:
            return False
        record, generation = self.recorded("capture", entry), self.generation(entry)
        try:
            seen = proof(observe(self.ports.capture, entry), entry, generation, writes)
            committed = handover(seen) == (deploy["previous"], deploy["recovery"])
            self.fenced(entry, generation)  # Last, after the recovery point is observed, as at the handover.
            return record is not None and seen == record and committed
        except Unknown:
            return False


def advance(db, deploy_id, ports, *, config=None, clock=time.time):
    """Drive deploy_id towards its applying boundary (the module docstring) and say where it stopped."""
    return Driver(db, deploy_id, ports, config, clock).advance()


def revalidate(db, deploy_id, ports, *, config=None, clock=time.time):
    """The apply consumer's fence check before its first effect (Driver.revalidate)."""
    return Driver(db, deploy_id, ports, config, clock).revalidate()
