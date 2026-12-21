"""The deploy executor's apply step (SUB-DOC-10 revision 6 §2): one deploy already at applying moves to migrating once
its components are applied, or to recovering once something may have changed that it cannot prove complete. Migrating,
verifying, resuming and recovery itself are later changes. It decides; engineer_deploys records, and nothing here
writes the journal another way. Nothing calls it outside tests: it is unwired.

    tick(db, deploy_id, ports, *, clock) -> Outcome

The ports (Ports) are injected; their production adapters are not defined yet:
- guard.lease() gives the opaque token of the VM's one-driver lease while this driver holds it, else None. Without
  it, nothing happens.
- guard.handoff(deploy) gives the Handoff the pre-apply step left: the quiesce entry, the pause generation it holds,
  the scope, the target digest, the recovery-store ID of the recovery point, the components it captured and their
  previous revisions (a commit, or ABSENT for confirmed not installed). It must match the deploy record exactly
  (entry, scope, target, previous, and the recovery handle the record holds); anything else is stale. It is copied
  into the driver's own immutable values once checked: nothing the port still holds is compared later.
- guard.fenced(handoff) says whether that entry still owns the pause under that same generation now.
- apply.observe(components) gives Installed: the current revision of each component (a commit, or ABSENT) and the
  intent ID of the last apply it completed, if any. Anything else is unknown.
- apply.apply(intent) must, atomically with its first effect, check together that intent.lease is still the current
  lease, that intent.generation still owns the pause and that every component is still at intent.baseline; if any
  has changed it does nothing. It applies the intent's pins and records intent.id as its receipt when it completes.
  The driver's own earlier checks are not enough: the lease, the pause and the baseline can change after them.

The rules:
- No effect without the lease, a deploy at applying, a handoff that matches the record, and the fence held. A
  denial or stale state moves nothing and writes nothing (DENIED, STALE). This step never fails a deploy terminally
  and never releases the pause: that is recovery's.
- The intent is recorded first, as a running apply:<entry> step (its ID, scope, generation, recovery ID, components
  and target digest; the ID is derived from all of them), and the pinned current state is observed before the one
  effect. An intent is applied at most once: after an interruption, or a reopen of the journal, only a matching
  completion (every component at its target and the intent's own receipt) under a durable running or done record of
  that same intent moves on to migrating; a matching-looking receipt with no such record is not adopted. The
  baseline, a partial state, a foreign receipt, an effect the port refused or a lost fence after the effect goes to
  recovering (failure "apply"; "outside" when the state left its baseline before the effect). An unknown
  observation moves nothing (BLOCKED).
- Only the current lease holder writes: the exact lease token is checked again before an intent, a completion or a
  recovery is recorded; a lease changed or lost meanwhile writes nothing (DENIED), leaving any durable intent for the
  current owner to reconcile.
- Runtime gates before wiring: a real lease (one driver per VM) whose token the apply adapter can check atomically
  with its effect; a real pause whose generation it can check the same way; and the adapter itself, holding the
  fence through the effect.
- A target that selects the deployment repository or settings is not applied here: how those are applied is not
  defined yet, so such a deploy stays at applying (UNSUPPORTED).
- Records hold component names, commits, digests and IDs only: never paths, commands, port text or secrets.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
import json
import re
import time
from types import MappingProxyType
from typing import Protocol

import engineer_deploys as deploys
from engineer_deploy_model import DeployState, Failure, StepState
from engineer_plans import digest
from fleet_validate import COMMIT_SHA

S = DeployState
ENTRY = re.compile(r"[0-9a-f]{16}")
GENERATION = re.compile(r"[A-Za-z0-9_-]{8,64}")
RECEIPT = re.compile(r"[0-9a-f]{32}")  # an intent ID: the only receipt that is recognised
STORE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_:-]{7,199}")  # a recovery-store ID: no path, host or URL
LEASE = re.compile(r"[A-Za-z0-9_-]{8,64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
COMPONENT = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")


class Outcome(str, Enum):
    NOT_APPLYING = "not-applying"  # the deploy is not at applying: nothing to do
    DENIED = "denied"  # this driver does not hold the lease: nothing happened
    STALE = "stale"  # the handoff does not match the record, or the fence is not held: nothing happened
    UNSUPPORTED = "unsupported"  # the target selects what this step cannot apply: nothing happened
    BLOCKED = "blocked"  # the current state is unknown: nothing more happened
    MIGRATING = "migrating"  # applied and proved complete
    RECOVERING = "recovering"  # something may have changed that is not proved complete


class Prior(Enum):
    ABSENT = "absent"  # confirmed not installed


@dataclass(frozen=True)
class Handoff:
    entry: str
    generation: str
    scope: str
    target: str  # digest of the deploy's target
    recovery: str  # the recovery point's recovery-store ID, as the record's recovery handle
    components: tuple
    previous: Mapping  # {component: commit | Prior.ABSENT}


@dataclass(frozen=True)
class Intent:
    id: str
    lease: str  # the lease token the effect must still find current
    generation: str  # the pause generation the effect must still find owning the pause
    baseline: Mapping  # {component: commit | Prior.ABSENT}: what the effect must still find installed
    pins: Mapping  # {component: commit}: what to apply


@dataclass(frozen=True)
class Installed:
    revisions: Mapping  # {component: commit | Prior.ABSENT}
    receipt: str | None  # the intent ID of the last apply completed


class Guard(Protocol):
    def lease(self) -> str | None: ...
    def handoff(self, deploy: Mapping) -> Handoff | None: ...
    def fenced(self, handoff: Handoff) -> bool: ...


class Apply(Protocol):
    def observe(self, components: tuple) -> Installed: ...
    def apply(self, intent: Intent) -> None: ...


@dataclass(frozen=True)
class Ports:
    guard: Guard
    apply: Apply


def plain(value, pattern):
    return type(value) is str and pattern.fullmatch(value) is not None


def revision(value):
    """A revision as typed values compare: a commit, Prior.ABSENT, or None when it is neither."""
    return value if value is Prior.ABSENT or plain(value, COMMIT_SHA) else None


def checked(handoff, deploy):
    """A frozen copy of handoff if it is a typed Handoff matching the deploy record exactly, else None."""
    if type(handoff) is not Handoff:
        return None
    inputs, target = deploy["phase_inputs"], deploy["target"]
    components = handoff.components
    try:
        previous = {name: revision(handoff.previous[name]) for name in components} if (
            type(components) is tuple and isinstance(handoff.previous, Mapping)) else None
        pins = target.get("components") if isinstance(target, dict) else None
        recorded = deploy["previous"]
        valid = (previous is not None and components and list(components) == sorted(set(components))
                 and all(plain(name, COMPONENT) for name in components) and None not in previous.values()
                 and set(handoff.previous) == set(components)
                 and plain(handoff.entry, ENTRY) and isinstance(inputs, dict) and inputs.get("entry") == handoff.entry
                 and plain(handoff.generation, GENERATION) and type(handoff.scope) is str
                 and handoff.scope == deploy["scope"] and plain(handoff.target, DIGEST)
                 and handoff.target == digest(target) and isinstance(pins, dict)
                 and all(isinstance(pins.get(name), dict) and plain(pins[name].get("commit"), COMMIT_SHA)
                         for name in components)
                 and isinstance(recorded, dict) and set(recorded) == set(components)
                 and all(recorded[name] == (None if previous[name] is Prior.ABSENT else previous[name])
                         for name in components)
                 and plain(handoff.recovery, STORE_ID) and isinstance(deploy["recovery"], dict)
                 and deploy["recovery"].get("handle") == handoff.recovery)
        if not valid:
            return None
        return Handoff(str(handoff.entry), str(handoff.generation), str(handoff.scope), str(handoff.target),
                       str(handoff.recovery), tuple(str(name) for name in components), MappingProxyType(previous))
    except Exception:  # noqa: BLE001 - port objects: a handoff that cannot be read is stale
        return None


def installed(seen, components):
    """seen as {component: revision} and its receipt, if it is a typed Installed for exactly components; else None."""
    if type(seen) is not Installed or not isinstance(seen.revisions, Mapping):
        return None
    try:
        if set(seen.revisions) != set(components):
            return None
        revisions = {name: revision(seen.revisions[name]) for name in components}
    except Exception:  # noqa: BLE001 - port objects: an observation that cannot be read is unknown
        return None
    receipt = seen.receipt
    if None in revisions.values() or not (receipt is None or plain(receipt, RECEIPT)):
        return None
    return revisions, receipt


def recorded(value):
    """A revision as the journal holds it: a commit, or null for confirmed absent."""
    return None if value is Prior.ABSENT else value


class Driver:
    def __init__(self, db, deploy_id, ports, clock):
        self.db, self.id, self.ports, self.clock = db, deploy_id, ports, clock
        self.lease = None

    def ask(self, method, *args):
        """An injected port's answer, or None if it raised."""
        try:
            return method(*args)
        except Exception:  # noqa: BLE001 - an injected port: anything it raises leaves the answer unknown
            return None

    def move(self, state, **fields):
        try:
            deploys.transition(self.db, self.id, state, expected=S.APPLYING.value, clock=self.clock, **fields)
            return True
        except deploys.DeployRefused:
            return False

    def step(self, entry):
        """The apply:<entry> step's (state, evidence), read without writing; state None when absent."""
        found = self.db.execute("SELECT state, evidence FROM deploy_steps WHERE deploy=? AND step=?",
                                (self.id, f"apply:{entry}")).fetchone()
        if found is None:
            return None, None
        try:
            return StepState(found[0]), None if found[1] is None else json.loads(found[1])
        except (ValueError, TypeError):
            return "unreadable", None

    def mark(self, entry, state, evidence=None, receipt=None):
        deploys.mark_step(self.db, self.id, f"apply:{entry}", state, evidence=evidence, receipt=receipt,
                          clock=self.clock)

    def tick(self):
        deploy = deploys.get(self.db, id=self.id, clock=self.clock)
        if deploy is None or deploy["state"] != S.APPLYING.value:
            return Outcome.NOT_APPLYING
        lease = self.ask(self.ports.guard.lease)
        if not plain(lease, LEASE):
            return Outcome.DENIED
        self.lease = lease
        handoff = checked(self.ask(self.ports.guard.handoff, deploy), deploy)
        if handoff is None or self.ask(self.ports.guard.fenced, handoff) is not True:
            return Outcome.STALE
        target = deploy["target"]
        if "deployment" in target or target.get("settings"):
            return Outcome.UNSUPPORTED
        pins = MappingProxyType({name: target["components"][name]["commit"] for name in handoff.components})
        bound = {"scope": handoff.scope, "generation": handoff.generation, "recovery": handoff.recovery,
                 "components": list(handoff.components), "target": handoff.target}
        intent = Intent(digest({**bound, "key": deploy["key"], "attempt": deploy["attempts"], "entry": handoff.entry,
                                "pins": dict(pins)})[:32], lease, handoff.generation, handoff.previous, pins)
        record = {"intent": intent.id, **bound}
        state, evidence = self.step(handoff.entry)
        if state is not None and (state not in (StepState.RUNNING, StepState.DONE) or evidence != record):
            return self.recover(Failure.APPLY)  # Another intent's record, or one that cannot be read.
        seen = installed(self.ask(self.ports.apply.observe, handoff.components), handoff.components)
        if seen is None:
            return Outcome.BLOCKED
        revisions, receipt = seen
        if state is not None:
            if revisions == dict(pins) and receipt == intent.id:  # Completed under this durable intent.
                return self.complete(handoff, record, intent, revisions)
            return self.recover(Failure.APPLY)  # An intent already recorded is never applied again.
        if receipt == intent.id or revisions != dict(handoff.previous):
            # This intent's receipt with no record of it is ambiguous, even at the baseline; any other change is
            # not ours. Neither is applied.
            return self.recover(Failure.OUTSIDE)
        if not self.owner():
            return Outcome.DENIED
        deploys.step(self.db, self.id, f"apply:{handoff.entry}", clock=self.clock)
        self.mark(handoff.entry, StepState.RUNNING, record)
        self.ask(self.ports.apply.apply, intent)
        seen = installed(self.ask(self.ports.apply.observe, handoff.components), handoff.components)
        if seen is None:
            return Outcome.BLOCKED
        if seen != (dict(pins), intent.id):
            return self.recover(Failure.APPLY)  # Refused, partial or not ours.
        return self.complete(handoff, record, intent, seen[0])

    def complete(self, handoff, record, intent, revisions):
        """Record the matching completion, then move to migrating while the fence still holds."""
        if self.ask(self.ports.guard.fenced, handoff) is not True:
            return self.recover(Failure.APPLY)
        if not self.owner():
            return Outcome.DENIED
        state, evidence = self.step(handoff.entry)
        if state not in (StepState.RUNNING, StepState.DONE) or evidence != record:
            return self.recover(Failure.APPLY)
        if state is StepState.RUNNING:
            self.mark(handoff.entry, StepState.DONE, record, intent.id)
        observed = {name: recorded(value) for name, value in revisions.items()}
        return Outcome.MIGRATING if self.move(S.MIGRATING, observed=observed) else Outcome.BLOCKED

    def recover(self, failure):
        if not self.owner():
            return Outcome.DENIED
        return Outcome.RECOVERING if self.move(S.RECOVERING, failure=failure.value) else Outcome.BLOCKED

    def owner(self):
        """Whether this driver still holds the exact lease it started the tick with: only the current owner records
        an intent, a completion or a recovery. Otherwise nothing is written, and the durable intent is left for the
        current owner to reconcile. (A check, not a fence: the atomic fence is the production adapter's.)"""
        return self.ask(self.ports.guard.lease) == self.lease


def tick(db, deploy_id, ports, *, clock=time.time):
    """One apply tick for deploy_id (the module docstring): where it stopped."""
    return Driver(db, deploy_id, ports, clock).tick()
