"""The deploy executor's pre-apply driver (SUB-DOC-10 revision 6 §2 and §5): it takes one admitted deploy from queued
or deferred through quiescing and capturing to the durable applying boundary, and stops there. Applying, migrating,
verifying, resuming and recovery are a later change. It decides; engineer_deploys records, and nothing here writes the
journal another way.

    advance(db, deploy_id, ports, *, clock) -> Outcome

The ports are the injected local effects (Ports): quiesce pauses new assignments and lets active work finish or
checkpoint, undo resumes dispatch, and capture keeps the previous artefacts, configuration and data recovery point.
Each port can observe whether its effect is in place: True, False or None for unknown.

The rules:
- No side effects for a deploy that has ended, is held, backs off (deferred with its due to come) or is already past
  capturing. A due, hold or back-off is never changed here: every move is a transition with the expected state.
- Every step is observed before its effect, whether it is pending (a reopened attempt's steps are pending again), or
  running or failed after an interruption: in place, it is recorded done from the observation without running; not
  in place, it is recorded running and its effect runs; unknown, or an observation that is not a bool or None, the
  deploy fails closed. A port's observe answers for this deploy attempt, which the record it is given names.
- Each entry into quiescing has its own pair of steps, named by that entry's phase time: a release keeps the steps
  and a done step never moves, so steps left by an entry that a hold ended stay as they were. A done quiesce step
  only says quiesce was once in place, so it is observed in place again before capturing and before applying.
- Two limits of the store are met by failing closed until the store changes: transition compares the state but not
  the request, so a request withdrawn after its undo leaves quiescing without quiesce; and the phase time is the only
  identity of an entry, so two entries in one second share steps. Either way quiesce is not observed in place, and
  the deploy fails before capturing.
- A hold or supersede request is honoured only at a step boundary, after quiesce has been undone and the undo
  observed. An unconfirmed undo moves nothing (BLOCKED), and the next pass tries again.
- Before applying, the quiesce and the recovery point are observed again. Anything unknown, missing or unexpected,
  including evidence that may hold a secret, fails the deploy closed (failure "outside"), after undoing quiesce.
- Evidence and receipts are small, redacted JSON and paths. Secrets are referenced, never stored.
- One driver per VM: a running step is a record, not a claim. Wiring this driver into a service needs a lease or lock
  first, so that no second driver advances the same deploy; until then, nothing calls it outside tests.
"""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import Enum
import json
import re
import time
from typing import Protocol

import engineer_deploys as deploys
from engineer_config import COMPONENT_NAME
from engineer_deploy_model import ENDING, REQUESTABLE, DeployState, Failure, StepState
from engineer_inventory import redact

S = DeployState
QUIESCE, CAPTURE = "quiesce", "capture"
PASSES = 8  # store reads in one advance; each pass moves the deploy or returns
FIELD = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
SECRET_FIELD = re.compile(r"(?i)pass|secret|token|credential|cookie|auth|private|session")
TEXT = re.compile(r"[A-Za-z0-9 ._/@+:,()-]{0,140}")
REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}")
RECEIPT = re.compile(r"/[A-Za-z0-9._/-]{1,1000}")
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
ARTEFACTS = 16


class Outcome(str, Enum):
    CLOSED = "closed"  # ended: nothing to do
    HELD = "held"  # held: resumes only on release
    WAITING = "waiting"  # deferred until its due
    LATER = "later"  # applying or beyond: a later change of the executor
    APPLYING = "applying"  # reached the durable apply boundary, quiesced and captured
    HONOURED = "honoured"  # a hold or supersede request was carried out after undoing quiesce
    FAILED = "failed"  # failed closed, after undoing quiesce
    BLOCKED = "blocked"  # the undo of quiesce was not confirmed, or the store kept refusing: nothing moved


@dataclass(frozen=True)
class Observed:
    """What a port did or found: done is True (in effect), False (not in effect) or None (unknown); evidence a small
    JSON object without secrets; receipt the absolute path of the reversible receipt the port keeps, if any."""
    done: bool | None
    evidence: Mapping = field(default_factory=dict)
    receipt: str | None = None


class Quiesce(Protocol):
    def observe(self, deploy: Mapping) -> Observed: ...
    def apply(self, deploy: Mapping) -> Observed: ...
    def undo(self, deploy: Mapping) -> None: ...  # confirmed only by observe


class Capture(Protocol):
    def observe(self, deploy: Mapping) -> Observed: ...
    def apply(self, deploy: Mapping) -> Observed: ...


@dataclass(frozen=True)
class Ports:
    quiesce: Quiesce
    capture: Capture


class Unknown(Exception):
    """The evidence cannot show the step's effect: fail closed."""


def safe(value, depth=0):
    """value, refused (Unknown) unless it is small JSON with no field or text that may hold a secret or a URL."""
    if value is None or isinstance(value, bool) or type(value) is int:
        return value
    if isinstance(value, str):
        if not TEXT.fullmatch(value) or "//" in value or redact(value) != value:
            raise Unknown("evidence text is not plain")
        return value
    if depth < 3 and isinstance(value, (list, tuple)) and len(value) <= ARTEFACTS:
        return [safe(item, depth + 1) for item in value]
    if depth < 3 and isinstance(value, Mapping) and len(value) <= 32:
        for name in value:
            if not isinstance(name, str) or not FIELD.fullmatch(name) or SECRET_FIELD.search(name):
                raise Unknown("evidence names a field that may hold a secret")
        return {name: safe(item, depth + 1) for name, item in value.items()}
    raise Unknown("evidence is not small JSON")


def checked(seen):
    """seen (an Observed from a port) with its evidence and receipt checked; Unknown otherwise."""
    if not isinstance(seen, Observed) or not (seen.done is None or isinstance(seen.done, bool)):  # never 0 or 1
        raise Unknown("the port gave no observation")
    receipt = seen.receipt
    if receipt is not None and (not isinstance(receipt, str) or not RECEIPT.fullmatch(receipt)
                                or "/../" in receipt + "/" or "//" in receipt):
        raise Unknown("the receipt is not a plain absolute path")
    evidence = safe(dict(seen.evidence))
    if len(json.dumps(evidence, sort_keys=True, separators=(",", ":")).encode()) > deploys.EVIDENCE_LIMIT:
        raise Unknown("the evidence exceeds its stored limit")
    return Observed(seen.done, evidence, receipt)


def recovery_point(evidence):
    """(previous, recovery) from capture's evidence: {"previous": {component: commit|None}, "recovery": {"artefacts":
    [reference], "configDigest": sha256, "dataPoint": reference|None}}; Unknown for anything else."""
    previous, recovery = evidence.get("previous"), evidence.get("recovery")
    if not isinstance(previous, dict) or not previous or not all(
            COMPONENT_NAME.fullmatch(name) and (commit is None or isinstance(commit, str) and COMMIT.fullmatch(commit))
            for name, commit in previous.items()):
        raise Unknown("the capture names no previous revisions")
    if not isinstance(recovery, dict) or set(recovery) != {"artefacts", "configDigest", "dataPoint"}:
        raise Unknown("the capture's recovery point is incomplete")
    artefacts, config, point = recovery["artefacts"], recovery["configDigest"], recovery["dataPoint"]
    if (not isinstance(artefacts, list) or not artefacts or not all(isinstance(ref, str) and REFERENCE.fullmatch(ref)
                                                                    for ref in artefacts)
            or not isinstance(config, str) or not DIGEST.fullmatch(config)
            or point is not None and not (isinstance(point, str) and REFERENCE.fullmatch(point))):
        raise Unknown("the capture's recovery point is not references and a digest")
    return previous, recovery


def call(port, deploy):
    """port(deploy) checked; an exception or bad evidence reads as unknown (None)."""
    try:
        return checked(port(deploy))
    except Exception:  # noqa: BLE001 - an injected effect: anything it raises leaves its outcome unknown
        return None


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

    def name(self, deploy, step):
        return f"{step}@{deploy['phase'].get(S.QUIESCING.value, 0)}"

    def mark(self, name, state, seen=None):
        deploys.mark_step(self.db, self.id, name, state, evidence=None if seen is None else dict(seen.evidence),
                          receipt=None if seen is None else seen.receipt, clock=self.clock)

    def run_step(self, deploy, step, effect: Callable, observe: Callable):
        """The step's Observed once it is in effect: from its record, from observing it in place, or from its effect,
        recorded running first. Unknown when that cannot be shown."""
        name = self.name(deploy, step)
        row = deploys.step(self.db, self.id, name, clock=self.clock)
        state = StepState(row["state"])
        if state is StepState.DONE:
            return Observed(True, row["evidence"] or {}, row["receipt"])
        if state not in (StepState.PENDING, StepState.RUNNING, StepState.FAILED):
            raise Unknown(f"{step} is {state.value}")
        # Observe before acting, pending included: a reopened attempt's steps are pending again (engineer_deploys
        # resets them) while their effect may already be in place, and an interrupted one may have run.
        seen = call(observe, deploy)
        if seen is None or seen.done is None:
            raise Unknown(f"{step}'s effect is unknown before it runs")
        if state is not StepState.RUNNING:
            self.mark(name, StepState.RUNNING)
        if seen.done:
            self.mark(name, StepState.DONE, seen)
            return seen
        seen = call(effect, deploy)
        if seen is None or seen.done is not True:  # Raised or not shown in effect: look again before deciding.
            seen = call(observe, deploy)
            if seen is None or seen.done is not True:
                raise Unknown(f"{step} could not be shown in effect")
        self.mark(name, StepState.DONE, seen)
        return seen

    def undone(self, deploy):
        """True once quiesce is observed undone, or was never started for this entry."""
        row = deploys.step(self.db, self.id, self.name(deploy, QUIESCE), clock=self.clock)
        if row["state"] == StepState.PENDING.value:
            return True
        try:
            self.ports.quiesce.undo(deploy)
        except Exception:  # noqa: BLE001 - confirmed only by the observation below
            pass
        seen = call(self.ports.quiesce.observe, deploy)
        return seen is not None and seen.done is False

    def honour(self, deploy):
        """Carry out the pending request at this boundary, after undoing quiesce; None to read again."""
        if not self.undone(deploy):
            return Outcome.BLOCKED
        return Outcome.HONOURED if self.move(deploy, deploy["control"]["request"]) else None

    def fail(self, deploy, why):
        """Fail closed: undo quiesce, record the open step failed and the deploy failed ("outside"); BLOCKED if the
        undo is not confirmed. None to read again when the store refuses."""
        if not self.undone(deploy):
            return Outcome.BLOCKED
        for step in (QUIESCE, CAPTURE):
            name = self.name(deploy, step)
            if deploys.step(self.db, self.id, name, clock=self.clock)["state"] in ("pending", "running"):
                self.mark(name, StepState.FAILED, Observed(False, {"why": why}))
                break
        return Outcome.FAILED if self.move(deploy, S.FAILED, failure=Failure.OUTSIDE.value) else None

    def quiesced(self, deploy, before):
        """Unknown unless quiesce is observed in place now: a done step only records that it once was (an undo for a
        request that was then withdrawn, or an entry sharing its phase second with an earlier one)."""
        held = call(self.ports.quiesce.observe, deploy)
        if held is None or held.done is not True:
            raise Unknown(f"quiesce is not observed in place before {before}")

    def capture(self, deploy):
        """Capture while quiesced, then observe quiesce and the recovery point again and move to applying with them."""
        self.quiesced(deploy, "capturing")
        seen = self.run_step(deploy, CAPTURE, self.ports.capture.apply, self.ports.capture.observe)
        previous, recovery = recovery_point(seen.evidence)
        self.quiesced(deploy, "applying")
        again = call(self.ports.capture.observe, deploy)
        if again is None or again.done is not True or again.receipt != seen.receipt or recovery_point(
                again.evidence) != (previous, recovery):
            raise Unknown("the recovery point is not observed as captured before applying")
        return Outcome.APPLYING if self.move(deploy, S.APPLYING, previous=previous, recovery=recovery) else None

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
                self.move(deploy, S.QUIESCING)
                continue
            if state not in REQUESTABLE:
                return Outcome.LATER
            try:
                outcome = self.boundary(deploy, state)
            except Unknown as error:
                outcome = self.fail(self.read(), str(error))
            if outcome is not None:
                return outcome
        return Outcome.BLOCKED

    def boundary(self, deploy, state):
        if deploy["control"].get("request"):
            return self.honour(deploy)
        if state is S.CAPTURING:
            return self.capture(deploy)
        self.run_step(deploy, QUIESCE, self.ports.quiesce.apply, self.ports.quiesce.observe)
        self.quiesced(deploy, "capturing")
        self.move(deploy, S.CAPTURING)  # Refused under a request: the next pass honours it.
        return None


def advance(db, deploy_id, ports, *, clock=time.time):
    """Drive deploy_id towards its applying boundary (the module docstring) and say where it stopped."""
    return Driver(db, deploy_id, ports, clock).advance()
