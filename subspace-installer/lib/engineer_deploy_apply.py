"""The deploy executor's apply step (SUB-DOC-10 revision 8 §2): one deploy already at applying moves to migrating once
its components are applied, or to recovering once something may have changed that it cannot prove complete. Migrating,
verifying, resuming and recovery itself are later changes. It decides; engineer_deploys records, and nothing here
writes the journal another way. Nothing calls it outside tests: it is unwired.

    tick(db, deploy_id, ports, *, clock) -> Outcome

The ports (Ports) are injected; their production adapters are not defined yet:
- guard.lease() gives the opaque token of the VM's one-driver lease while this driver holds it, else None. Without
  it, nothing happens.
- guard.guarded(lease, generation, work) runs work() and returns its result only while that exact lease is held,
  and, when generation is given, while that generation owns the pause; it holds both for the whole of work, refusing
  any other owner meanwhile. Its exclusive installation lock excludes other writers of component revisions,
  deployment files and installation receipts throughout work, including identity retirement and settlement.
  It serialises plan withdrawal and inventory edits with the admission check and first
  mutation of each effect. The same lock excludes identity changes, including re-enrolment and changes
  of database binding, from the final identity check through replacement. If unavailable, run nothing and return False. Every journal write and the effect go
  through it: recording the intent, the effect, its observation and the durable receipt with the move to migrating
  are one section, so no new owner can take over before the receipt. An earlier lease check is not a fence.
  Recovery needs the lease only, never the pause, so a lost pause cannot block it.
- guard.handoff(deploy, admit) checks admission for new effects only. A confirmed executor refusal goes to
  recovery even before an intent, so recovery can unwind the pause. Otherwise it gives the Handoff the pre-apply step left: the quiesce entry, the pause generation it holds,
  the scope, the target digest, the recovery-store ID of the recovery point, the components it captured and their
  previous revisions (a commit, or ABSENT for confirmed not installed); None when there is none. It must match the
  deploy record exactly (entry, scope, target, previous, and the recovery handle the record holds); anything else is
  invalid. It is copied into the driver's own immutable values once checked.
- guard.retain(handoff) pins the verified recovery point, its artefacts and data through the entire guarded
  section, including receipt settlement. It is idempotent for that entry. True guarantees retention, False
  confirms loss and any other answer is unknown. A point-in-time existence check is insufficient. Refuse
  deletion, expiry and replacement while pinned. Leaving the section does not authorise deletion.
- guard.fenced(handoff) says True (the entry still owns the pause under that generation) or False (confirmed lost).
- apply.observe(components, include_deployment) gives Installed: the current revision of each component (a commit, or ABSENT) and the
  intent ID of the last apply it completed, if any.
- apply.apply(intent) must, atomically with its first effect, check together that intent.lease is still the current
  lease, that intent.generation still owns the pause, that the admission and identity locks remain held and that every
  component is still at intent.baseline; if any
  has changed it does nothing. It applies the intent's pins and records intent.id as its receipt when it completes.
A port that raises, or answers anything else, is unknown.

- identities checks compatibility and observes the bound switch. Before an incompatible apply,
  retire_once records its own intent, disables identities and verifies the retirement receipt.
  The adapter checks the prior receipt, binding and ownership in the retirement transaction.

The rules:
- A confirmed executor refusal moves to recovery, even before an intent, to unwind the pause. An unreadable
  observation blocks. For other guards, read both the retirement and apply intents by quiesce entry. Without either, a denied lease, a missing or invalid handoff or a pause not
  held moves nothing and writes nothing (DENIED, STALE). With one, an invalid or missing handoff, one that no longer
  matches the intent, or a confirmed lost pause has the current lease holder record recovery (failure "apply"),
  without applying again and without touching the pause; an unknown handoff or pause moves nothing (BLOCKED).
- The intent (its ID, scope, generation, recovery ID, components and target digest; the ID is derived from all of
  them) is committed as a running apply:<entry> step, inside the section, before replacing any component, and read back: no
  effect unless that commit is proved. A pending step with a saved receipt, a running one with a receipt, or a done
  one without its own well-formed receipt is contradictory and goes to recovery without any effect. An intent is
  applied at most once. A running intent completes only from live evidence (every component at its target and the
  intent's own receipt); a done one must also hold that exact receipt in the journal. Settling to migrating rechecks
  the deploy's state, entry, attempt and intent, records done with the receipt and moves the deploy, inside the
  section that holds the lease and the pause generation; an
  interruption between those leaves a done step whose saved receipt the next tick checks. The baseline, a partial
  state, a foreign or missing receipt, contradictory records, an effect the port refused or a lost fence go to
  recovering (failure "apply"; "outside" when the state left its baseline before any effect of ours). An unknown
  observation moves nothing (BLOCKED). A write the guard refuses writes nothing: DENIED if the lease changed, else
  BLOCKED, leaving any durable intent for the current owner.
- This step never fails a deploy terminally and never releases the pause: that is recovery's.
- A deployment revision selects the local materialisation of the already merged deployment commit. It never
  authorises a remote write. The adapter verifies its configured origin and installed revision (not the moving
  survey mirror) with the components at both observations and at its first write. It must include the local
  deployment change in the same receipt. Before wiring, recovery must restore the captured local deployment
  commit or absence and prove the original origin. An existing checkout captured without origin evidence
  requires recovery. Queued and in-progress deployment targets require a matching deploymentRepositoryUrl.
  Both apply observations use canonical remote keys. Capture may report the original spelling.
  Explicit settings and deployment-only targets remain unsupported.
- Records hold component names, commits, digests and IDs only: never paths, commands, port text or secrets.
- captured_handoff supplies the guard's pre-apply proof from the executor's live ports and durable journal;
  recovery_handoff the same proof for a restore at recovering, which needs no pause, no admission and no settings.
  Runtime gates: a real lease and guarded journal transaction, a pause generation the adapter checks atomically, and
  the adapter itself.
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
import engineer_deploy_executor as executor
import engineer_retirement as retirement
from engineer_deploy_model import DeployState, Failure, StepState
from engineer_plans import digest
from fleet_validate import COMMIT_SHA
from git_source import remote_key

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


Prior = retirement.Prior


@dataclass(frozen=True)
class DeploymentRevision:
    repository: str  # canonical remote_key, never a transport URL for fetching
    commit: str | Prior


@dataclass(frozen=True)
class Handoff:
    entry: str
    generation: str
    scope: str
    target: str  # digest of the deploy's target
    recovery: str  # the recovery point's recovery-store ID, as the record's recovery handle
    components: tuple
    previous: Mapping  # {component: commit | Prior.ABSENT}
    deployment: DeploymentRevision | None = None  # captured baseline
    desired_deployment: DeploymentRevision | None = None  # compatibility input for retirement

    def restore_revisions(self, components):
        """Bind the captured origin even for a confirmed absent deployment. Never journal a raw repository."""
        pin = self.deployment
        if pin is not None and not deployment_revision(pin):
            raise ValueError("Invalid captured deployment")
        return digest({"components": components, "deployment": None if pin is None else
                       {"origin": digest(pin.repository), "commit": recorded(pin.commit)}})


@dataclass(frozen=True)
class Intent:
    id: str
    lease: str  # the lease token the effect must still find current
    generation: str  # the pause generation the effect must still find owning the pause
    baseline: Mapping  # {component: commit | Prior.ABSENT}: what the effect must still find installed
    pins: Mapping  # {component: commit}: what to apply
    previous_deployment: DeploymentRevision | None = None
    deployment: DeploymentRevision | None = None


@dataclass(frozen=True)
class Installed:
    revisions: Mapping  # {component: commit | Prior.ABSENT}
    receipt: str | None  # the intent ID of the last apply completed
    deployment: DeploymentRevision | None = None


class Guard(Protocol):
    def lease(self) -> str | None: ...
    def guarded(self, lease: str, generation: str | None, write) -> Outcome | bool: ...
    def handoff(self, deploy: Mapping, admit: bool) -> Handoff | executor.Refusal | None: ...
    def retain(self, handoff: Handoff) -> bool: ...
    def fenced(self, handoff: Handoff) -> bool: ...


class Apply(Protocol):
    def observe(self, components: tuple, include_deployment: bool) -> Installed: ...
    def apply(self, intent: Intent) -> None: ...


@dataclass(frozen=True)
class Ports:
    guard: Guard
    apply: Apply
    identities: retirement.Identities


def plain(value, pattern):
    return type(value) is str and pattern.fullmatch(value) is not None


def revision(value):
    """A revision as typed values compare: a commit, Prior.ABSENT, or None when it is neither."""
    return value if value is Prior.ABSENT or plain(value, COMMIT_SHA) else None


def deployment_revision(value):
    return (type(value) is DeploymentRevision and type(value.repository) is str
            and remote_key(value.repository) == value.repository and revision(value.commit) is not None)


def desired_revision(target):
    pin = target.get("deployment")
    return DeploymentRevision(remote_key(pin["repository"]), pin["commit"]) if pin else None


def deployment_matches(value, target, recovery):
    if "deployment" not in target:
        return value is None and "deployment" not in recovery
    pin = target["deployment"]
    return (deploys.pinned(pin) and deployment_revision(value) and value.repository == remote_key(pin["repository"])
            and "deployment" in recovery and recorded(value.commit) == recovery["deployment"]
            and (("deploymentOrigin" not in recovery) if value.commit is Prior.ABSENT
                 else recovery.get("deploymentOrigin") == digest(value.repository)))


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
                 and deploy["recovery"].get("handle") == handoff.recovery
                 and deployment_matches(handoff.deployment, target, deploy["recovery"])
                 and handoff.desired_deployment == desired_revision(target))
        if not valid:
            return None
        return Handoff(str(handoff.entry), str(handoff.generation), str(handoff.scope), str(handoff.target),
                       str(handoff.recovery), tuple(str(name) for name in components), MappingProxyType(previous),
                       handoff.deployment, desired_revision(target))
    except Exception:  # noqa: BLE001 - port objects: a handoff that cannot be read is stale
        return None


def captured_handoff(db, deploy, ports, *, admit=True, config=None, clock=time.time):
    """Implement Guard.handoff under the caller's lease with the executor's quiesce and capture ports.

    An observation failure propagates to the driver's unknown path. Rechecking the live pause and
    holding it across effects remain the guard's responsibility.
    """
    return handoff_of(deploy, executor.verified_capture(db, deploy, ports, admit=admit, config=config, clock=clock))


def recovery_handoff(db, deploy, ports, *, clock=time.time):
    """The Handoff a restore driver gets for a deploy already at recovering, under the caller's lease, after a restart
    included: executor.recovered_capture's proof (no live pause, no admission, no settings, the live recovery point
    equal to the journal), as captured_handoff gives it at applying, or its Refusal. An observation failure
    propagates.

    It is unwired. The future restore driver must: get this handoff; pin it with guard.retain; get it again under
    the pin and require the same handoff; and hold the recovery point pinned from before the retirement command
    until the journal settles. engineer_deploy_restore.restore_intent then binds it. The deployment a restore
    writes is the installed record (engineer_installed_pins), never a Git checkout or store; that record covers
    GitHub deployment repositories only, and the captured one may be a proved absence. Under the lease, before the
    identity retirement and again before the first write to any component, the driver must find that record to be
    the captured one (or its proved absence) or the one this deploy applied, and otherwise write and retire nothing
    and stay at recovering."""
    return handoff_of(deploy, executor.recovered_capture(db, deploy, ports, clock=clock))


def handoff_of(deploy, proof):
    """The Handoff a verified executor.Captured gives for deploy, or proof itself when it is a Refusal."""
    if isinstance(proof, executor.Refusal):
        return proof
    baseline = None
    if proof.writes.deployment:
        baseline = DeploymentRevision(remote_key(deploy["target"]["deployment"]["repository"]), proof.deployment)
    return Handoff(proof.entry, proof.generation, deploy["scope"], digest(deploy["target"]),
                   proof.recovery, proof.writes.components, proof.previous, baseline, desired_revision(deploy["target"]))


def installed(seen, handoff):
    """Return component revisions, receipt and selected local deployment, or None for unknown evidence."""
    components = handoff.components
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
    if handoff.deployment is not None and not deployment_revision(seen.deployment):
        return None
    return Installed(revisions, receipt, seen.deployment if handoff.deployment is not None else None)


def completed(seen, intent):
    return seen == Installed(intent.pins, intent.id, intent.deployment)


def recorded(value):
    """A revision as the journal holds it: a commit, or null for confirmed absent."""
    return None if value is Prior.ABSENT else value


UNKNOWN = object()  # a port that raised


def entry_of(deploy):
    inputs = deploy["phase_inputs"]
    entry = inputs.get("entry") if isinstance(inputs, dict) else None
    return entry if plain(entry, ENTRY) else None


class Driver:
    def __init__(self, db, deploy_id, ports, clock):
        self.db, self.id, self.ports, self.clock = db, deploy_id, ports, clock
        self.lease = None

    def ask(self, method, *args):
        """An injected port's answer, or UNKNOWN if it raised."""
        try:
            return method(*args)
        except Exception:  # noqa: BLE001 - an injected port: anything it raises leaves the answer unknown
            return UNKNOWN

    def intent(self, entry):
        """("none" | "running" | "done" | "foreign", evidence, saved receipt) of the apply:<entry> step, read without
        writing. Only a pending step with neither evidence nor receipt (SQL NULL) is "none": it is no evidence that an
        effect began. A running step has no saved receipt and a done one has a well-formed one; any other combination
        is contradictory, so "foreign"."""
        found = self.db.execute("SELECT state, evidence, receipt FROM deploy_steps WHERE deploy=? AND step=?",
                                (self.id, f"apply:{entry}")).fetchone()
        if found is None or found[0] == StepState.PENDING.value and found[1] is None and found[2] is None:
            return "none", None, None
        try:
            evidence = json.loads(found[1]) if found[1] is not None else None
        except (TypeError, ValueError):
            return "foreign", None, None
        kind = {StepState.RUNNING.value: "running", StepState.DONE.value: "done"}.get(found[0], "foreign")
        receipt = found[2]
        if (not isinstance(evidence, dict) or kind == "running" and receipt is not None
                or kind == "done" and not plain(receipt, RECEIPT)):
            return "foreign", None, None
        return kind, evidence, receipt

    def section(self, work, generation=None):
        """work() inside one guarded section: the exact lease (and the pause generation, when given) is held from its
        first write to its last, so no new owner takes over between an effect and its durable receipt. work's
        Outcome, or, when the section was refused or committed nothing, DENIED if the lease changed, else BLOCKED."""
        result = self.ask(self.ports.guard.guarded, self.lease, generation, work)
        if isinstance(result, Outcome):
            return result
        return Outcome.DENIED if self.ask(self.ports.guard.lease) != self.lease else Outcome.BLOCKED

    def consistent(self, entry, attempts):
        """Whether the deploy is still at applying with this entry and attempt, read inside a guarded section."""
        deploy = deploys.get(self.db, id=self.id, clock=self.clock)
        return (deploy is not None and deploy["state"] == S.APPLYING.value and entry_of(deploy) == entry
                and deploy["attempts"] == attempts)

    def tick(self):
        deploy = deploys.get(self.db, id=self.id, clock=self.clock)
        if deploy is None or deploy["state"] != S.APPLYING.value:
            return Outcome.NOT_APPLYING
        lease = self.ask(self.ports.guard.lease)
        if not plain(lease, LEASE):
            return Outcome.DENIED
        self.lease, entry, attempts = lease, entry_of(deploy), deploy["attempts"]
        if entry is None:
            return Outcome.STALE
        kind, evidence, saved = self.intent(entry)
        if kind == "none" and executor.ready_digest(self.db, deploy) is None:
            # A withdrawn READY plan is final. No port outage should hide that fact.
            begun = retirement.began(self.db, self.id, entry)
            return self.recover(entry, attempts, Failure.APPLY if begun else Failure.OUTSIDE)
        if kind == "foreign":
            return self.recover(entry, attempts, Failure.APPLY)
        target = deploy["target"]
        _, writes = executor.frozen(deploy["phase_inputs"])
        if target.get("settings") or ("deployment" in target and writes is not None and not writes.components):
            return Outcome.UNSUPPORTED
        # Outside the lock only establish the recovery evidence. Check permission for new
        # effects inside the guarded section, after all external reads.
        handoff = self.assess(deploy, started=kind != "none")
        if isinstance(handoff, Outcome):
            return handoff
        if isinstance(handoff, Failure):
            return self.recover(entry, attempts, handoff)
        pins = MappingProxyType({name: target["components"][name]["commit"] for name in handoff.components})
        bound = {"scope": handoff.scope, "generation": handoff.generation, "recovery": handoff.recovery,
                 "components": list(handoff.components), "target": handoff.target}
        if handoff.deployment is not None:
            bound["previousDeployment"] = recorded(handoff.deployment.commit)
        intent = Intent(digest({**bound, "key": deploy["key"], "attempt": attempts, "entry": handoff.entry,
                                "pins": dict(pins)})[:32], lease, handoff.generation, handoff.previous, pins,
                        handoff.deployment, handoff.desired_deployment)
        record = {"intent": intent.id, **bound}
        if kind != "none" and evidence != record:
            return self.recover(entry, attempts, Failure.APPLY)  # Recorded for another handoff.
        return self.section(lambda: self.reconcile(handoff, attempts, record, intent, kind, saved),
                            handoff.generation)

    def assess(self, deploy, *, started, expected=None, admit=False):
        """One interpretation of a guard observation, before and inside the guarded section."""
        begun = started or retirement.began(self.db, self.id, entry_of(deploy))
        # Pin first. Re-read the complete capture and its journal while the
        # exact stored contents are held, even when a handle has been reused.
        if expected is not None:
            retained = self.ask(self.ports.guard.retain, expected)
            if retained is False:
                return Failure.APPLY if begun else Failure.OUTSIDE
            if retained is not True:
                return Outcome.BLOCKED
        raw = self.ask(self.ports.guard.handoff, deploy, admit)
        if raw is UNKNOWN:
            return Outcome.BLOCKED
        if isinstance(raw, executor.Refusal):
            return Failure.APPLY if begun else Failure.OUTSIDE
        handoff = checked(raw, deploy)
        if handoff is None or expected is not None and handoff != expected:
            return Failure.APPLY if begun else Outcome.STALE
        fence = self.ask(self.ports.guard.fenced, handoff)
        if fence is True:
            return handoff
        if fence is False:
            return Failure.APPLY if begun else Outcome.STALE
        return Outcome.BLOCKED

    def recheck(self, handoff):
        deploy = deploys.get(self.db, id=self.id, clock=self.clock)
        if deploy is None:
            return retirement.Result.UNKNOWN
        result = self.assess(deploy, started=False, expected=handoff, admit=True)
        if isinstance(result, Handoff):
            return retirement.Result.READY
        if isinstance(result, Outcome):
            return retirement.Result.STALE if result is Outcome.STALE else retirement.Result.UNKNOWN
        return retirement.Result.OUTSIDE if result is Failure.OUTSIDE else retirement.Result.CONTRADICTION

    def refused(self, status, entry, attempts):
        if status is retirement.Result.STALE:
            return Outcome.STALE
        if status is retirement.Result.UNKNOWN:
            return Outcome.BLOCKED
        failure = Failure.OUTSIDE if status is retirement.Result.OUTSIDE else Failure.APPLY
        return self.recovering(entry, attempts, failure)

    def observe(self, handoff):
        raw = self.ask(self.ports.apply.observe, handoff.components, handoff.deployment is not None)
        return installed(raw, handoff)

    def reconcile(self, handoff, attempts, record, intent, kind, saved):
        """Observe and use the evidence under the same lease and pause generation."""
        entry = handoff.entry
        if not self.consistent(entry, attempts):
            return False
        if kind == "none" and executor.ready_digest(self.db, deploys.get(self.db, id=self.id, clock=self.clock)) is None:
            failure = Failure.APPLY if retirement.began(self.db, self.id, entry) else Failure.OUTSIDE
            return self.recovering(entry, attempts, failure)
        if kind == "none" and handoff.deployment is not None:
            status = self.recheck(handoff)
            if status is not retirement.Result.READY:
                return self.refused(status, entry, attempts)
        seen = self.observe(handoff)
        if seen is None:
            return Outcome.BLOCKED
        revisions, receipt, deployment = seen.revisions, seen.receipt, seen.deployment
        if kind == "none" and (receipt == intent.id or revisions != dict(handoff.previous)
                               or deployment != handoff.deployment):
            failure = Failure.APPLY if retirement.began(self.db, self.id, entry) else Failure.OUTSIDE
            return self.recovering(entry, attempts, failure)
        if kind != "none" and (not completed(seen, intent) or kind == "done" and saved != intent.id):
            return self.recovering(entry, attempts, Failure.APPLY)

        def admitted():
            status = self.recheck(handoff)
            if status is not retirement.Result.READY:
                return status
            current = self.observe(handoff)
            if current is None:
                return retirement.Result.UNKNOWN
            if current != seen:
                return (retirement.Result.CONTRADICTION if retirement.began(self.db, self.id, entry)
                        else retirement.Result.OUTSIDE)
            return retirement.Result.READY

        status = retirement.retire_once(self.db, self.id, self.ports.identities, handoff, intent.id, intent.pins,
                                        self.lease, self.clock, check=admitted,
                                        phase=retirement.Phase.ADMIT if kind == "none" else retirement.Phase.RECONCILE)
        if status is not retirement.Result.READY:
            return self.refused(status, entry, attempts)
        if kind != "none":
            return self.settle(handoff, attempts, record, intent, revisions)
        return self.apply_once(handoff, attempts, record, intent)

    def apply_once(self, handoff, attempts, record, intent):
        """Inside one section: commit the running intent and read it back, make the one effect, observe it and
        settle, so the fence covers every mutation through the durable receipt."""
        entry = handoff.entry
        if not self.consistent(entry, attempts) or self.intent(entry)[0] != "none":
            return False
        # Retirement may have changed admission. Do all fallible reads before RUNNING.
        status = self.recheck(handoff)
        if status is not retirement.Result.READY:
            return self.refused(status, entry, attempts)
        # Re-read the retirement receipt after external admission reads. Reconciliation
        # never starts a disable. The guard keeps this verified binding stable through apply.
        status = retirement.retire_once(self.db, self.id, self.ports.identities, handoff, intent.id, intent.pins,
                                        self.lease, self.clock, phase=retirement.Phase.BEFORE_APPLY)
        if status is not retirement.Result.READY:
            return self.refused(status, entry, attempts)
        current = deploys.get(self.db, id=self.id, clock=self.clock)
        if not current or not self.consistent(entry, attempts) or self.intent(entry)[0] != "none":
            return False
        if digest(current["target"]) != handoff.target or executor.ready_digest(self.db, current) is None:
            failure = Failure.APPLY if retirement.began(self.db, self.id, entry) else Failure.OUTSIDE
            return self.recovering(entry, attempts, failure)
        deploys.step(self.db, self.id, f"apply:{entry}", clock=self.clock)
        if deploys.mark_step(self.db, self.id, f"apply:{entry}", StepState.RUNNING, evidence=record,
                             clock=self.clock) is not True or self.intent(entry) != ("running", record, None):
            return False  # Not proved committed: no effect.
        self.ask(self.ports.apply.apply, intent)
        seen = self.observe(handoff)
        if seen is None:
            return Outcome.BLOCKED
        if not completed(seen, intent):
            return self.recovering(entry, attempts, Failure.APPLY)  # Refused, partial or not ours.
        return self.settle(handoff, attempts, record, intent, seen.revisions)

    def settle(self, handoff, attempts, record, intent, revisions):
        """Inside a section: record done with the receipt and move to migrating while the pause is still held."""
        # Reconciliation needs durable and live capture proof under the lock, even
        # after a crash. It never needs permission to start another effect.
        current = deploys.get(self.db, id=self.id, clock=self.clock)
        if current is None:
            return False
        proof = self.assess(current, started=True, expected=handoff)
        if isinstance(proof, Outcome):
            return proof
        if isinstance(proof, Failure):
            return self.recovering(handoff.entry, attempts, proof)
        kind, evidence, saved = self.intent(handoff.entry)
        if (not self.consistent(handoff.entry, attempts) or evidence != record
                or kind not in ("running", "done") or kind == "done" and saved != intent.id):
            return False
        if kind == "running" and deploys.mark_step(self.db, self.id, f"apply:{handoff.entry}", StepState.DONE,
                                                   evidence=record, receipt=intent.id, clock=self.clock) is not True:
            return False
        deploys.transition(self.db, self.id, S.MIGRATING, expected=S.APPLYING.value, clock=self.clock,
                           observed={name: recorded(value) for name, value in revisions.items()})
        return Outcome.MIGRATING

    def recovering(self, entry, attempts, failure):
        """Inside a section: record that recovery is needed."""
        if not self.consistent(entry, attempts):
            return False
        deploys.transition(self.db, self.id, S.RECOVERING, expected=S.APPLYING.value, clock=self.clock,
                           failure=failure.value)
        return Outcome.RECOVERING

    def recover(self, entry, attempts, failure):
        """Record that recovery is needed in a section under the lease alone: a lost pause cannot block it."""
        return self.section(lambda: self.recovering(entry, attempts, failure))


def tick(db, deploy_id, ports, *, clock=time.time):
    """One apply tick for deploy_id (the module docstring): where it stopped."""
    return Driver(db, deploy_id, ports, clock).tick()
