"""The deploy executor's pre-apply driver (SUB-DOC-10 revision 6 §2 and §5): it takes one admitted deploy from queued
or deferred through quiescing and capturing to the durable applying boundary, and stops there. Applying, migrating,
verifying, resuming and recovery are a later change. It decides; engineer_deploys records, and nothing here writes the
journal another way.

    advance(db, deploy_id, ports, *, clock) -> Outcome

The ports are the injected local effects (Ports), each keyed by the quiesce entry:
- quiesce.apply(entry) pauses new assignments under a pause that entry owns and lets active work finish or
  checkpoint; quiesce.undo(entry) releases only that entry's pause, never another actor's; quiesce.observe(entry) says
  Pause.OWNED (the entry's pause is in place and work has drained), Pause.PARTIAL (paused but not drained, or partly
  released) or Pause.NONE (the entry owns no pause). Anything else is unknown.
- capture.apply(entry, components) takes a recovery point for those components under the entry, and
  capture.observe(entry) gives the Recovery taken under that entry, Absent.NONE if there is none, or anything else for
  unknown. A Recovery is typed proof: an opaque durable handle, the previous revision of every affected component,
  artefact references, the configuration digest, and a data point or an explicit stateless deploy, which the port has
  verified durable and restorable against the observed baseline.

The rules:
- No side effects for a deploy that has ended, is held, backs off (deferred with its due to come) or is already past
  capturing. A due, hold or back-off is never changed here: every move is a transition with the expected state.
- Each entry into quiescing has a fresh random identity, written in phase_inputs with the transition that enters it,
  so its steps (quiesce:<entry>, capture:<entry>, unwind:<entry>) are its own, even within one second. A reopened
  attempt enters afresh too, so a recovery point is reused only within the entry, and so the attempt, it was taken
  in, while that entry's pause has stayed in place: a release, retry or failure takes a fresh one.
- Every step observes before it acts, pending included. The entry's pause is observed owned before capturing, before
  adopting an observed capture and, last, before applying; the apply slice must observe it again before any effect.
- Leaving quiescing or capturing other than to applying is an unwind, recorded before any undo as a running
  unwind:<entry> step with a bounded reason and what follows: "failed", or "deferred" for a hold or supersede
  request. Every pass reconciles a recorded unwind before any forward work: it undoes the entry's pause, records the
  unwind done only once Pause.NONE is observed (else BLOCKED, and nothing moves), then settles. Settling at
  "deferred" becomes the requested state, or with the request withdrawn meanwhile, deferred, from which the deploy
  enters afresh. A failure takes priority over a request received while failing: failed clears it, as the store does.
- Nothing raw is journalled: steps hold typed records, the receipt column holds the opaque handle, and diagnostics
  are fixed reason codes, never port output.
- One driver per VM: a running step is a record, not a claim. Wiring this driver into a service needs a lease or lock
  first, so that no second driver advances the same deploy; until then, nothing calls it outside tests. Captures are
  retained by the capture port under their entry; disposing of them is a later change.
"""

from collections.abc import Mapping
from dataclasses import asdict, dataclass
from enum import Enum
import json
import re
import secrets
import time
from typing import Protocol

import engineer_deploys as deploys
from engineer_config import COMPONENT_NAME
from engineer_deploy_model import ENDING, REQUESTABLE, DeployState, Failure, StepState

S = DeployState
PASSES = 12  # store reads in one advance; each pass moves the deploy or returns
ENTRY = re.compile(r"[0-9a-f]{16}")
HANDLE = re.compile(r"[A-Za-z0-9_-]{8,64}")  # an opaque receipt handle: never a path or a file name
REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}")
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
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
    FAILED = "failed"  # failed closed, after the pause was released
    BLOCKED = "blocked"  # the pause's release is not proved, or the store kept refusing: nothing moved


class Pause(Enum):
    OWNED = "owned"
    PARTIAL = "partial"
    NONE = "none"


class Absent(Enum):
    NONE = "none"  # no recovery point was taken under this entry


@dataclass(frozen=True)
class Recovery:
    entry: str
    handle: str
    revisions: Mapping  # {component: commit | None}: every affected component's previous revision
    artefacts: tuple
    config_digest: str
    data_point: str | None  # None only when stateless
    stateless: bool
    verified: bool  # the port verified it durable and restorable against the observed baseline


class Quiesce(Protocol):
    def observe(self, entry: str) -> Pause: ...
    def apply(self, entry: str) -> None: ...
    def undo(self, entry: str) -> None: ...


class Capture(Protocol):
    def observe(self, entry: str) -> "Recovery | Absent": ...
    def apply(self, entry: str, components: tuple) -> None: ...


@dataclass(frozen=True)
class Ports:
    quiesce: Quiesce
    capture: Capture


class Unknown(Exception):
    """The step cannot be shown safe: unwind, then fail. Its argument is a fixed reason code."""


def affected(deploy):
    """The components this deploy changes: its scope's shared components, or every component its target selects."""
    scope = deploy["scope"]
    if scope.startswith("shared:"):
        return frozenset(scope.removeprefix("shared:").split(","))
    components = deploy["target"].get("components") if isinstance(deploy["target"], dict) else None
    return frozenset(components) if isinstance(components, dict) else frozenset()


def proof(seen, entry, deploy):
    """seen as the record to journal, if it is a verified Recovery taken under entry for every affected component;
    Unknown otherwise."""
    if not isinstance(seen, Recovery) or seen.entry != entry or seen.verified is not True:
        raise Unknown("capture-unproved")
    revisions, artefacts = seen.revisions, seen.artefacts
    if (not isinstance(seen.handle, str) or not HANDLE.fullmatch(seen.handle)
            or not isinstance(revisions, Mapping) or len(revisions) > 64 or not affected(deploy) <= set(revisions)
            or not all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name)
                       and (commit is None or isinstance(commit, str) and COMMIT.fullmatch(commit))
                       for name, commit in revisions.items())
            or not isinstance(artefacts, (tuple, list)) or not 0 < len(artefacts) <= ARTEFACTS
            or not all(reference(item) for item in artefacts)
            or not isinstance(seen.config_digest, str) or not DIGEST.fullmatch(seen.config_digest)
            or not isinstance(seen.stateless, bool)
            or (seen.data_point is not None if seen.stateless else not reference(seen.data_point))):
        raise Unknown("capture-unproved")
    record = {**asdict(seen), "revisions": dict(revisions), "artefacts": list(artefacts)}
    if len(json.dumps(record, sort_keys=True).encode()) > deploys.EVIDENCE_LIMIT:
        raise Unknown("capture-unproved")
    return record


def reference(value):
    return isinstance(value, str) and REFERENCE.fullmatch(value) is not None and "//" not in value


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
    def __init__(self, db, deploy_id, ports, clock):
        self.db, self.id, self.ports, self.clock = db, deploy_id, ports, clock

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

    def owned(self, entry, reason):
        if observe(self.ports.quiesce, entry) is not Pause.OWNED:
            raise Unknown(reason)

    def enter(self, deploy):
        """Enter quiescing with a fresh entry identity."""
        inputs = deploy["phase_inputs"] if isinstance(deploy["phase_inputs"], dict) else {}
        self.move(deploy, S.QUIESCING, phase_inputs={**inputs, "entry": secrets.token_hex(8)})

    def quiesce(self, deploy, entry):
        """True once the entry's pause is in place and drained; False while it drains."""
        state, _ = self.step("quiesce", entry)
        if state is StepState.DONE:
            self.owned(entry, "quiesce-lost")
            return True
        seen = observe(self.ports.quiesce, entry)
        if not isinstance(seen, Pause):
            raise Unknown("quiesce-unknown")
        self.running("quiesce", entry, state)
        if seen is Pause.NONE:
            attempt(self.ports.quiesce.apply, entry)
            seen = observe(self.ports.quiesce, entry)
        if seen is Pause.PARTIAL:
            return False
        if seen is not Pause.OWNED:
            raise Unknown("quiesce-unknown")
        self.mark("quiesce", entry, StepState.DONE, {"pause": Pause.OWNED.value})
        return True

    def capture(self, deploy, entry):
        """Take or adopt the entry's recovery point while its pause stays owned, then hand over to applying."""
        self.owned(entry, "quiesce-lost")
        state, row = self.step("capture", entry)
        if state is StepState.DONE:
            record = row["evidence"]
        else:
            seen = observe(self.ports.capture, entry)
            if not isinstance(seen, (Recovery, Absent)):
                raise Unknown("capture-unknown")
            self.running("capture", entry, state)
            if seen is Absent.NONE:
                attempt(self.ports.capture.apply, entry, tuple(sorted(affected(deploy))))
                seen = observe(self.ports.capture, entry)
            record = proof(seen, entry, deploy)
            self.owned(entry, "quiesce-lost")
            self.mark("capture", entry, StepState.DONE, record, record["handle"])
        if proof(observe(self.ports.capture, entry), entry, deploy) != record:
            raise Unknown("capture-changed")
        self.owned(entry, "quiesce-lost")  # Last: the apply slice observes it again before any effect.
        recovery = {key: record[key] for key in ("handle", "artefacts", "config_digest", "data_point", "stateless")}
        return Outcome.APPLYING if self.move(deploy, S.APPLYING, previous=record["revisions"],
                                             recovery=recovery) else None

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
        if state is StepState.RUNNING:
            attempt(self.ports.quiesce.undo, entry)
            if observe(self.ports.quiesce, entry) is not Pause.NONE:
                return Outcome.BLOCKED
            self.mark("unwind", entry, StepState.DONE)
        then = (row["evidence"] or {}).get("then")
        if then == FAILED:
            return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value) else None
        if self.move(deploy, S.DEFERRED):  # The requested state; deferred if the request was withdrawn.
            return Outcome.HONOURED if self.read()["state"] in (S.HELD.value, S.SUPERSEDED.value) else None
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
                self.enter(deploy)
                continue
            if state not in REQUESTABLE:
                return Outcome.LATER
            entry = deploy["phase_inputs"].get("entry") if isinstance(deploy["phase_inputs"], dict) else None
            if not isinstance(entry, str) or not ENTRY.fullmatch(entry):
                # No entry: none of this driver's pauses can exist for it.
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
                outcome = self.forward(deploy, state, entry)
            except Unknown as error:
                self.unwind(entry, str(error), FAILED)
                continue
            if outcome is not None:
                return outcome
        return Outcome.BLOCKED

    def forward(self, deploy, state, entry):
        if state is S.CAPTURING:
            return self.capture(deploy, entry)
        if not self.quiesce(deploy, entry):
            return Outcome.DRAINING
        self.move(deploy, S.CAPTURING)  # Refused under a request: the next pass unwinds for it.
        return None


def advance(db, deploy_id, ports, *, clock=time.time):
    """Drive deploy_id towards its applying boundary (the module docstring) and say where it stopped."""
    return Driver(db, deploy_id, ports, clock).advance()
