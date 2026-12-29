"""Retire service identities before an incompatible apply or restore.

The caller holds the exclusive installation lock, deployment lease and (for apply) the pause throughout, including
the operation that starts the selected images. The adapter binds the observation to
the handoff's database and recovery point and checks ownership at its first write.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
import json
import re
from types import MappingProxyType
from typing import TYPE_CHECKING, Protocol

import engineer_deploys as deploys
from engineer_deploy_model import Prior, StepState
from engineer_plans import digest


if TYPE_CHECKING:
    from engineer_deploy_apply import DeploymentRevision, Handoff


@dataclass(frozen=True)
class Revisions:
    """The immutable component map plus the deployment selected by the same apply or restore."""
    pins: Mapping[str, str | Prior]
    deployment: "DeploymentRevision | None"


@dataclass(frozen=True)
class IdentityState:
    binding: str
    enabled: bool
    active: int
    active_keys: int
    receipt: str | None

    @property
    def off(self):
        return not self.enabled and not self.active and not self.active_keys


@dataclass(frozen=True)
class Retire:
    id: str
    lease: str
    generation: str | None
    binding: str
    previous: str | None
    handoff: "Handoff"


class Identities(Protocol):
    def needed(self, handoff, revisions: Revisions) -> bool:
        """False only with positive compatibility evidence for every selected revision."""
        ...

    def observe(self, handoff) -> IdentityState: ...

    def disable(self, retire: Retire) -> None:
        """Check the admission lock, lease, pause, binding and prior receipt atomically with retirement and its receipt."""
        ...


class Result(Enum):
    STALE = "stale"
    READY = "ready"
    UNKNOWN = "unknown"
    CONTRADICTION = "contradiction"
    OUTSIDE = "outside"


def observe(port, handoff):
    seen = port.observe(handoff)
    if (type(seen) is IdentityState and type(seen.enabled) is bool
            and all(type(n) is int and n >= 0 for n in (seen.active, seen.active_keys))
            and type(seen.binding) is str and re.fullmatch("[0-9a-f]{64}", seen.binding)
            and (seen.receipt is None or type(seen.receipt) is str and re.fullmatch("[0-9a-f]{32}", seen.receipt))):
        return seen
    return None


def began(db, deploy, entry):
    """Retirement can precede the apply intent. After interruption it needs the same lease-only recovery."""
    row = db.execute("SELECT state, evidence, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                     (deploy, f"service-identities-off:{entry}")).fetchone()
    if row is None or tuple(row) == ("pending", None, None):
        return False
    return passive_proof(row, "apply") is None


class Phase(Enum):
    ADMIT = "admit"
    BEFORE_APPLY = "before-apply"
    RECONCILE = "reconcile"


def passive_proof(row, kind):
    """Only an intact passive receipt can exclude a prior disable."""
    if row[0] in ("skipped", "done") and row[2] is None:
        try:
            proof = json.loads(row[1])
            if (isinstance(proof, dict) and set(proof) == {"kind", "intent", "revisions", "binding", "needed", "retire"}
                    and proof["kind"] == kind and proof["retire"] is None and proof["needed"] is (row[0] == "done")
                    and all(type(proof[k]) is str and re.fullmatch(pattern, proof[k]) for k, pattern in
                            (("intent", "[0-9a-f]{32}"), ("binding", "[0-9a-f]{64}"), ("revisions", "[0-9a-f]{64}")))):
                return proof
        except (ValueError, TypeError, RecursionError):
            pass
    return None


def retire_once(db, deploy, port, handoff, intent, revisions, lease, clock, *, phase=Phase.ADMIT, check=None, restore=False):
    """Run inside the caller's guarded section. A recorded effect can only consume existing proof."""
    if not isinstance(phase, Phase) or (phase is Phase.ADMIT and not callable(check)):
        return Result.UNKNOWN
    key = "service-identities-off:" + ("restore:" if restore else "") + handoff.entry
    pins = MappingProxyType(dict(revisions))
    kind = "restore" if restore else "apply"
    if (not re.fullmatch("[0-9a-f]{32}", intent) or not pins or set(pins) != set(handoff.components)
            or not all((restore and pin is Prior.ABSENT) or
                       (type(pin) is str and re.fullmatch("[0-9a-f]{40}", pin)) for pin in pins.values())):
        return Result.UNKNOWN
    if restore and dict(pins) != dict(handoff.previous):
        return Result.CONTRADICTION
    canonical = {name: None if value is Prior.ABSENT else value for name, value in pins.items()}

    def read():
        return db.execute("SELECT state, evidence, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                          (deploy, key)).fetchone()

    try:
        # No restore driver has shipped. Refuse old component-only restore receipts,
        # including a replay that now omits a previously selected deployment.
        selected = handoff.restore_revisions(canonical) if restore else digest(canonical)
        deployment = handoff.deployment if restore else handoff.desired_deployment
        needed = port.needed(handoff, Revisions(pins, deployment))
        if type(needed) is not bool:
            return Result.UNKNOWN
        seen = observe(port, handoff)
    except Exception:  # noqa: BLE001 - an unavailable adapter never permits an effect
        return Result.UNKNOWN
    if seen is None:
        return Result.UNKNOWN
    proof = {"kind": kind, "intent": intent, "revisions": selected,
             "binding": seen.binding, "needed": needed}
    step = read()
    pending = step is None or tuple(step) == ("pending", None, None)
    if phase is not Phase.ADMIT and pending:
        return Result.CONTRADICTION

    def matches(state, evidence, receipt):
        row = read()
        if row is None or row[0] != state.value or row[2] != receipt:
            return False
        try:
            return digest(json.loads(row[1])) == digest(evidence)
        except (TypeError, ValueError, RecursionError):
            return False

    def mark(state, evidence, receipt=None):
        return (deploys.mark_step(db, deploy, key, state, evidence=evidence, receipt=receipt, clock=clock) is True
                and matches(state, evidence, receipt))

    passive = {**proof, "retire": None}
    previous = seen.receipt
    if not pending:
        try:
            saved = json.loads(step[1])
            previous = saved.get("previous")
        except (AttributeError, TypeError, ValueError, RecursionError):
            return Result.CONTRADICTION
        if previous is not None and not (type(previous) is str and re.fullmatch("[0-9a-f]{32}", previous)):
            return Result.CONTRADICTION
    operation = {**proof, "previous": previous}
    retire = Retire(digest(operation)[:32], lease, None if restore else handoff.generation, seen.binding, previous, handoff)
    active = {**operation, "retire": retire.id}
    terminal = StepState.DONE if needed else StepState.SKIPPED
    if pending:
        if not needed or seen.off:
            deploys.step(db, deploy, key, clock=clock)
            return Result.READY if mark(terminal, passive) else Result.UNKNOWN
    elif (recorded := passive_proof(step, kind)) is not None:
        if recorded["intent"] != intent or recorded["revisions"] != proof["revisions"]:
            return Result.CONTRADICTION
        if recorded == passive and (not needed or seen.off):
            return Result.READY
        # The same drift after an apply intent cannot exclude an effect of ours.
        return Result.CONTRADICTION if phase is Phase.RECONCILE else Result.OUTSIDE
    elif needed and matches(StepState.DONE, active, retire.id):
        return Result.READY if seen.off and seen.receipt == retire.id else Result.CONTRADICTION
    elif phase is not Phase.ADMIT or not needed or not matches(StepState.RUNNING, active, None):
        return Result.CONTRADICTION
    elif seen.receipt not in (previous, retire.id):
        return Result.CONTRADICTION

    if pending or seen.receipt != retire.id:
        # Only a new disable or a replay with the exact prior receipt needs admission.
        # Handle contradictions first, even if the current inventory is unreadable.
        admission = check()
        if admission is not Result.READY:
            return admission
        if pending:
            deploys.step(db, deploy, key, clock=clock)
            if not mark(StepState.RUNNING, active):
                return Result.UNKNOWN
        try:
            if port.disable(retire) is not None:
                return Result.UNKNOWN
            seen = observe(port, handoff)
        except Exception:  # noqa: BLE001 - reconcile the same intent on a later pass
            return Result.UNKNOWN
        if seen is None:
            return Result.UNKNOWN
    if seen.binding != retire.binding or seen.receipt not in (previous, retire.id):
        return Result.CONTRADICTION
    if seen.receipt != retire.id:
        return Result.UNKNOWN
    if not seen.off:
        return Result.CONTRADICTION
    return Result.READY if mark(StepState.DONE, active, retire.id) else Result.UNKNOWN
