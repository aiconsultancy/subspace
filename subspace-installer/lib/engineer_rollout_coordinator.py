"""One Engineer's part in a rollout across fleets (SUB-DOC-11 §2-§4): a tick that takes part as a member and, on the
designated coordinator or its standby, also coordinates. Everything outside the journal comes through injected ports:
the exchange between fleets (engineer_rollout_exchange.Exchange), this fleet's deploy API (SUB-DOC-10 rev 3 §5) and
the pins pull request for pipeline components.

    Rollouts(db, settings, deploy, exchange, pins=None, clock=time.time).tick()

A member acts only on a rollout document whose key matches its contents and whose target digest is the digest of a
ready plan its own planner made for the document's scope: a document can permit, order or hold a deploy, never choose
revisions. Its targets are its fleet and each vm component it hosts. When a target's turn comes it is marked healthy
from what the fleet runs, or submitted once, and the key stream A returns is kept: the fleet's own deploy without
components, a hosted component's with components=[it], which stream A keys apart. Each tick it publishes its status:
what it runs, each target's run, and in the compatibility step a fresh check. Its components and the revisions it
relays name only what that ready plan selects: a fleet's run and check only its fleet-local components, a hosted
target's run only its own; with no trusted document it publishes no component.

A submit that stream A refuses (not a turn the exchange revoked) leaves the target waiting, as before, and no other
target is submitted in that tick. The target is published with only a code from REFUSALS and the time the refusal
began; A's own text stays in the member's journal, one row per scope, cleared once the target is admitted, no longer
waits, or its rollout ends or is replaced. To a coordinator with this change a refused entry is no evidence: it
settles nothing and every gate reads it as it read the empty status an older member published. The one difference:
that fleet's other targets stay visible, so a hosted component that has failed halts the shared step at once, where
an older member's refusal of another one hid that failure until it was admitted. The coordinator reports each code
once per refusal, the first once the refusal has lasted stale_seconds, naming the fleets left untouched, and
remembers that with the report in one write; only a standby taking over can repeat a report.

Upgrade order: an older coordinator drops the refused field and reads a plain pending target, which can halt a
rollout, and a reader that does not know a code cannot read that status at all. Every coordinator and standby must
run a version that knows these codes before any member publishes them. Rollouts are not wired yet, so nothing runs
that way today.

A shared component counts as shared here only when this fleet's own rollout designation (Settings.shared) names it
with the same kind and host as the document does (bound()); one the document alone declares, or declares otherwise,
is neither left out of a fleet gate nor deployed as this fleet's hosted target. A fleet's own gates (observing it
already current, the canary, its drift and its check after the shared step) ask only for its fleet-local components
(engineer_rollouts.fleet_local, without the bound shared ones): a fleet that does not host a shared component may run
it absent, null or old. The canary is never marked current from observation: it passes on its own done receipt for
its recorded key, verified at a time not in the future, and a fresh healthy observation made no earlier than that
verification showing its fleet-local commits. A shared vm component passes only when its host's matching run and
fresh running snapshot both show the commit this fleet's plan selects.

A status verifies something only when it names the fleet it was read for and the current rollout, and its supporting evidence is
within stale_seconds; anything else counts as not verified. A run passes the gate only when done with
verification.healthy, and fails at any other ending state or when held with a decision. A result counts only for the
target's recorded deploy key and only from its latest attempt; a failed attempt's result never heals it, so a delayed
result cannot pass after a retry. A member never retries: a retry is a repair, made on the same key.

The coordinator holds the document's lease: it takes it when free (the standby only once it has expired) and renews
it with every write. Taking over from another holder, it first takes on the document's state. Each tick moves the
rollout at most one step, on the verdict of the step it is in. A failed verdict halts it, and it returns to that step
once the step no longer fails. The scope's controls defer and resume it. A finished rollout is never written or moved
again, whatever its key: recovering one is an explicit operator action.

A step is reported once, and only once it is published. Before a write the coordinator keeps the reports it owes in
one local status row per scope (owe), with the key, state and wave it publishes and, for a first publication, its
plan. A confirmed write writes them and clears the row in one transaction; a refused one clears it. When the answer
never comes (Unavailable) the next tick, before anything else, compares the row with the published document: the
same key, state and wave under this fleet's lease (any lease for a halt, which a standby may since have taken over)
means the write landed, so the reports are written, and a first publication is taken up as coordinator; anything
else drops them, and the step is taken again from the published state and reported when that is published. A
finished state is reported once the published document shows it. When the exchange is unavailable, or its rollout
or controls document is INVALID, a tick stops where it is and says so. Standard library only.
"""

from dataclasses import dataclass
from enum import Enum
import json
import time
from typing import Callable, Protocol

from engineer_deploys import HOLD_AFTER
from engineer_plan_model import PlanState
from engineer_plans import PlanStore, digest
from engineer_report import rollout_line
from engineer_rollout_exchange import INVALID, Unavailable
from engineer_rollout_model import FINAL, REFUSALS, Role, RolloutState, SharedKind, TargetState
from engineer_rollout_publish import publishable_refusal
from engineer_rollouts import (SHARED_PREFIX, PlanUnavailable, Resume, RolloutStore, after, checked_shared, checked_waves,
                               fleet_local, rollout_key, running_target)
from engineer_verify import observed

ENDING = frozenset({"done", "restored", "failed", "superseded"})  # SUB-DOC-10 rev 3 §2
RUN_FIELDS = ("key", "state", "attempts", "verification", "decision")
STATES = frozenset(state.value for state in RolloutState)
FIRST_REPORT = {RolloutState.CANARY.value: ("canary started", "verify the canary"),
                RolloutState.DEFERRED.value: ("deferred", "resume when the control is cleared")}



class InvalidControls(Exception):
    """The scope's controls turned INVALID during a tick, which stops it where it is."""


class SubmitRefused(Exception):
    """The deploy port refused a submit (A's DeployRefused), as opposed to a lost turn: code, from REFUSALS, names
    the kind of refusal by its type alone, and detail is A's message, which is kept locally only."""

    def __init__(self, code, detail):
        super().__init__(code)
        self.code, self.detail = code, detail

class DeployPort(Protocol):
    """This fleet's deploy API, as stream A provides it in process (SUB-DOC-10 rev 3 §5)."""

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *,
               authorised: Callable[[], bool]):
        """Call authorised inside the admission transaction before enqueue. Return None if revoked; raise
        SubmitRefused if stream A refuses the deploy itself. The final successful exchange check admits the turn. A
        later halt cannot retract work already admitted."""

    def matches_scope(self, fleet, selected, local, hosts): ...
    def get(self, db, key=None, id=None, consumer=None): ...  # consumer: (rollout id, key) a proof is shown to
    def receipt_identity(self, db, key): ...  # who the deploy for key is, never its health: for drift detection
    def proof_request(self, db, key, consumer, attempt): ...  # a held proof's request time, local only
    def check_now(self, db): ...  # (run id, result id): admitted; the run's verification is the result
    def last_check(self, db): ...  # the highest check run A has recorded, or 0: a later check has a higher one
    def snapshot(self, db): ...


class PinsPort(Protocol):
    """The deployment repository's pins pull request for a rollout's pipeline components."""

    def open_or_find(self, rollout_key: str, components: list, selected: dict, authorised: Callable[[], bool]) -> dict | None:
        """Find by branch. Recheck authorised immediately before any write, returning None on lost ownership."""

    def merged(self, pull: dict) -> bool | None:
        """True once merged through the repository's own process, False if closed unmerged, otherwise None."""

    def deployed(self, pull: dict, component: str) -> bool | None:
        """Verified deployment of this pull's revision, False on failure, None while pending."""


@dataclass(frozen=True)
class Settings:
    fleet: str
    scope: str
    waves: tuple
    shared: tuple = ()
    coordinator: str | None = None
    standby: str | None = None
    channel: str = "#engineer"
    lease_seconds: int = 6 * 3600
    stale_seconds: int = 15 * 60


class Verdict(str, Enum):
    PASSED = "passed"
    FAILED = "failed"
    WAITING = "waiting"


def gate(run):
    """HEALTHY only for a run done with verification.healthy, FAILED at any other ending state or held with a
    decision, otherwise None."""
    if not isinstance(run, dict) or not isinstance(run.get("state"), str):
        return None
    if run.get("verification") is not None and not isinstance(run["verification"], dict):
        return None
    if run.get("state") == "done" and (run.get("verification") or {}).get("healthy") is True:
        return TargetState.HEALTHY
    if run.get("state") in ENDING or run.get("state") == "held" and run.get("decision"):
        return TargetState.FAILED
    return None


def accepted(target, run):
    """What run settles target as: its gate, only for the target's deploy key and from its latest attempt, never the
    failed attempt itself again; None when it settles nothing."""
    verdict = gate(run)
    if not target.deploy_key or verdict is None or (verdict is target.state and verdict is not TargetState.FAILED) or run.get("key") != target.deploy_key:
        return None
    attempt, seen = run.get("attempts"), (target.verification or {}).get("attempt")
    if type(attempt) is not int or attempt < 1 or seen is not None and (
            attempt < seen or attempt == seen and target.state is TargetState.FAILED):
        return None
    return verdict


def well_formed(document, waves):
    """Whether a rollout document's step fields have the shapes document_of writes."""
    return (document["state"] in STATES and {document["haltedIn"], document["deferredFrom"]} <= {*STATES, None}
            and isinstance(document["wave"], int) and 0 <= document["wave"] < len(waves)
            and (document["state"] != RolloutState.CANARY.value or document["wave"] == 0)
            and isinstance(document["targets"], dict) and isinstance(document.get("lease") or {}, dict)
            and (document["sharedAt"] is None or isinstance(document["sharedAt"], int)))


def checked_since(check, at):
    """Whether check is a check-now result made after at."""
    return isinstance(check, dict) and isinstance(check.get("at"), int) and check["at"] > (at or 0)


def worst(verdicts):
    verdicts = set(verdicts)
    return next((verdict for verdict in (Verdict.FAILED, Verdict.WAITING) if verdict in verdicts), Verdict.PASSED)


def off_target(selected, published):
    """Known wrong revisions and explicit health failures count even when another revision is unknown."""
    if (published.get("health") or {}).get("ok") is False:
        return True
    running = published.get("components")
    if not isinstance(running, dict):
        return False
    for name, pin in selected["components"].items():
        component = running.get(name)
        revision = component.get("running") if isinstance(component, dict) else None
        if isinstance(revision, str) and revision and revision != pin["commit"]:
            return True
    return False


def owned(target, entry, run):
    """Whether a fleet's published entry carries its own healthy receipt for the one deploy key that the target
    records or (for a target recorded without one, as a takeover can import it) the entry names, and for the
    attempt the target records, if any. Two keys that differ, or no run (the member shows none for a deploy it
    refuses, another plan's or withheld), never pass."""
    published = entry.get("key") if isinstance(entry, dict) else None
    key = target.deploy_key or published
    attempt = (target.verification or {}).get("attempt")
    return (bool(key) and published == key and gate(run) is TargetState.HEALTHY and run.get("key") == key
            and (attempt is None or run.get("attempts") == attempt))


def kept_cutoff(target, verification):
    """verification, keeping the target's latest negative observation (unhealthyAt) when it is for the same deploy
    key and attempt: a replacement on that attempt never lowers it. A new attempt starts without one."""
    seen = target.verification or {}
    cutoff, newer = seen.get("unhealthyAt"), (verification or {}).get("unhealthyAt")
    if (not isinstance(verification, dict) or type(seen.get("attempt")) is not int
            or verification.get("attempt") != seen["attempt"]):
        return verification
    if type(seen.get("proofRequested")) is int:
        verification = {**verification, "proofRequested": seen["proofRequested"]}
    if type(cutoff) is int:
        verification = {**verification, "unhealthyAt": max(cutoff, newer) if type(newer) is int else cutoff}
    return verification


REFUSED = object()  # a submit that A refused, or another plan's deploy: the target waits, never STARTED


def refused_code(refusal, document, snapshot):
    """refusal's code, from its type; a plain refusal is described from A's snapshot, which can predate the submit:
    release-held when it lists this release with failures at A's hold limit, active-held while the active deploy is
    held, busy while another deploy is active. Only a description: nothing is gated on it."""
    if refusal.code != "refused":
        return refusal.code if refusal.code in REFUSALS else "refused"
    holds = snapshot.get("releaseHolds") if isinstance(snapshot, dict) else None
    if isinstance(holds, list) and any(isinstance(hold, dict) and hold.get("targetDigest") == document["targetDigest"]
                                       and type(hold.get("failures")) is int and hold["failures"] >= HOLD_AFTER
                                       for hold in holds):
        return "release-held"
    active = snapshot.get("activeRun") if isinstance(snapshot, dict) else None
    if isinstance(active, dict) and active.get("key"):
        return "active-held" if active.get("state") == "held" else "busy"
    return "refused"


def entry_of(status, name):
    """A fleet's status entry for target name, as published: {} when it has none."""
    targets = status.get("targets") if isinstance(status, dict) else None
    return targets.get(name, {}) if isinstance(targets, dict) else {}


def published_refusal(status, name):
    """The {code, since} a fleet's fresh status shows for target name's refused submit, or None."""
    entry = entry_of(status, name)
    refusal = entry.get("refused") if isinstance(entry, dict) else None
    return refusal if valid_refusal(refusal) else None


def valid_refusal(refusal):
    """Whether refusal's {code, since} is one a status can publish (engineer_rollout_publish.REFUSAL)."""
    return isinstance(refusal, dict) and publishable_refusal({key: refusal.get(key) for key in ("code", "since")})


def shows_evidence(status, name):
    """Whether a fleet's fresh status is evidence for target name: there is one, and it shows no refused submit."""
    entry = entry_of(status, name)
    return bool(status) and not (isinstance(entry, dict) and "refused" in entry)


def passed(state):
    return {TargetState.HEALTHY: Verdict.PASSED, TargetState.SKIPPED: Verdict.PASSED,
            TargetState.FAILED: Verdict.FAILED}.get(state, Verdict.WAITING)


def canonical(item):
    return json.dumps(item, sort_keys=True, separators=(",", ":"))


def selected_names(plan):
    """The component names this fleet's own ready plan selects."""
    components = plan.selected.get("components") if isinstance(plan.selected, dict) else None
    if not isinstance(components, dict):
        return frozenset()
    return frozenset(name for name in components if isinstance(name, str))


def only(mapping, names):
    """mapping's entries for names alone, never filled in; anything but a dict is left for publication to judge."""
    return {name: value for name, value in mapping.items() if name in names} if isinstance(mapping, dict) else mapping


def relayed(verification, names):
    """A verification with its revisions limited to names: a new dict, so stream A's own record is never changed."""
    if not isinstance(verification, dict) or "revisions" not in verification:
        return verification
    return {**verification, "revisions": only(verification["revisions"], names)}


def document_of(rollout, targets):
    """The shared copy of rollout, its lease aside."""
    def value(state):
        return None if state is None else state.value
    return {"key": rollout.key, "scope": rollout.scope, "targetDigest": rollout.target_digest,
            "waves": [list(wave) for wave in rollout.waves], "shared": list(rollout.shared),
            "state": rollout.state.value, "wave": rollout.wave, "haltedIn": value(rollout.halted_in),
            "deferredFrom": value(rollout.deferred_from), "sharedAt": rollout.shared_at,
            "failedAttempts": {t.name: {"key": t.deploy_key, "attempt": t.verification["attempt"],
                                          **({"driftAt": t.verification["driftAt"]} if "driftAt" in t.verification else {})}
                               for t in targets if t.state is TargetState.FAILED and
                               (t.verification or {}).get("attempt")},
            "targets": {target.name: target.state.value for target in targets}}


class Rollouts:
    def __init__(self, db, settings, deploy, exchange, pins=None, clock=time.time):
        self.db, self.settings, self.deploy, self.exchange, self.pins = db, settings, deploy, exchange, pins
        self.clock = clock
        self.store, self.plans = RolloutStore(db, clock), PlanStore(db, clock)
        if pins is None and any(item.get("kind") == SharedKind.PIPELINE.value for item in settings.shared):
            raise ValueError("A rollout with a pipeline shared component needs a pins pull request port")

    def now(self):
        return int(self.clock())

    def tick(self):
        """One tick: True, or False when the exchange is unavailable or its rollout or controls document is INVALID,
        which takes no further step this tick, even when the controls turn INVALID part-way through it."""
        try:
            if self.invalid():
                return False
            self.settle_owed()
            if not self.take_part():
                return False
            if self.settings.fleet in (self.settings.coordinator, self.settings.standby):
                if self.invalid():
                    return False
                self.coordinate()
        except (Unavailable, InvalidControls, PlanUnavailable):
            return False
        return True

    def invalid(self):
        """Whether the scope's rollout or controls document is present but unusable: never read as absent."""
        return any(read.document is INVALID for read in (self.exchange.read_rollout(self.settings.scope),
                                                         self.exchange.read_controls(self.settings.scope)))

    def deferred(self):
        """Whether the operator deferred the scope. Controls that turned INVALID since the tick began stop it: they are
        neither absent nor a defer."""
        controls = self.exchange.read_controls(self.settings.scope).document
        if controls is INVALID:
            raise InvalidControls()
        return (controls or {}).get("defer") is True

    def ready_plan(self, target_digest=None):
        """This fleet's own ready plan for its scope: the newest, or the one whose selected inputs have
        target_digest."""
        ready = self.plans.ready_for_scope(self.settings.scope)
        return next((plan for plan in ready if target_digest is None or digest(plan.selected) == target_digest), None)

    def bound_plan(self, key):
        existing = self.store.find(key)
        return existing.plan if existing else self.store.intended(key)

    def still_ready(self, plan_id, target_digest):
        """A newer plan with identical inputs cannot revive a withdrawn rollout."""
        plan = self.plans.get(plan_id)
        return (plan is not None and plan.state is PlanState.READY and plan.scope == self.settings.scope
                and digest(plan.selected) == target_digest)

    def trusted(self, document):
        """(waves, shared, this fleet's matching ready plan) for a document to act on, else None: malformed, of
        another scope, with a key that is not its contents', without this fleet, or for a target this fleet has not
        made ready in that scope."""
        try:
            waves = checked_waves(document["waves"])
            shared = checked_shared(document["shared"], [fleet for wave in waves for fleet in wave])
            failures = document.get("failedAttempts", {})
            pipelines = {SHARED_PREFIX + i["component"] for i in shared if i["kind"] == SharedKind.PIPELINE.value}
            if not isinstance(failures, dict) or pipelines.intersection(failures) or not all(
                    document["targets"].get(name) == TargetState.FAILED.value and isinstance(value, dict)
                    and isinstance(value.get("key"), str) and type(value.get("attempt")) is int
                    and 1 <= value["attempt"] <= 2**63 - 1
                    for name, value in failures.items()):
                return None
            if document["scope"] != self.settings.scope or not well_formed(document, waves) or \
                    document["key"] != rollout_key(document["scope"], document["targetDigest"], waves, shared):
                return None
        except (AttributeError, KeyError, TypeError, ValueError):
            return None
        if all(self.settings.fleet not in wave for wave in waves):
            return None
        bound = self.bound_plan(document["key"])
        if bound is not None:
            plan = self.plans.get(bound)
            if not self.still_ready(bound, document["targetDigest"]):
                return None
        else:
            plan = self.ready_plan(document["targetDigest"])
        return (waves, shared, plan) if plan is not None and self.matches_scope(plan, shared) else None

    def matches_scope(self, plan, shared):
        bound = self.bound(shared)
        local = fleet_local(plan.selected, bound)["components"]
        hosts = {item["component"]: item["host"] for item in bound if item["kind"] == SharedKind.VM.value}
        return self.deploy.matches_scope(self.settings.fleet, selected_names(plan), frozenset(local), hosts)

    def fresh(self, fleet, rollout):
        """fleet's own status for rollout, fresh within stale_seconds, else None."""
        status = self.exchange.read_status(fleet).document
        if not isinstance(status, dict) or status.get("fleet") != fleet or status.get("rollout") != rollout.key:
            return None
        at = status.get("at")
        if not self.recent(at):
            return None
        # A fresh failure still counts when the health survey was unavailable.
        return status if isinstance(status.get("health"), dict) else {**status, "health": {}}

    def recent(self, at):
        return type(at) is int and 0 <= self.now() - at <= self.settings.stale_seconds

    # Member.

    def take_part(self):
        snapshot = self.deploy.snapshot(self.db) or {}
        if not isinstance(snapshot.get("health"), dict) or not self.recent(snapshot["health"].get("at")):
            snapshot = {**snapshot, "health": None}
        own = self.exchange.read_status(self.settings.fleet)
        document = self.exchange.read_rollout(self.settings.scope).document
        found = self.trusted(document) if document else None
        # Only the components of the ready plan whose digest the rollout names leave this fleet; with no such plan,
        # none do. A's own snapshot is never changed.
        names = selected_names(found[2]) if found is not None else frozenset()
        status = {"fleet": self.settings.fleet, "at": self.now(),
                  "components": only(snapshot.get("components", {}), names), "health": snapshot.get("health")}
        if found is not None:
            try:
                status.update(self.member_step(document, *found, snapshot, own.document or {}))
            except PlanUnavailable:
                found = None
            if found is None or not self.still_ready(found[2].id, document["targetDigest"]):
                status = {"fleet": self.settings.fleet, "at": self.now(), "components": {}, "health": None}
        return self.exchange.write_status(self.settings.fleet, status, own.version)

    def owed_key(self):
        return f"rollout owed {self.settings.scope}"

    def owe(self, document, steps, plan=None):
        """Before a write of document: keep, locally, the reports of the steps it publishes (old, new, event, next
        step, impact), and for a first publication its plan. They are written once the write is known to have landed
        (deliver) and dropped once it is known not to have. A write that owes nothing keeps nothing."""
        self.store.journal.set_status(self.owed_key(), None if not steps and plan is None else {
            "key": document["key"], "state": document["state"], "wave": document["wave"], "plan": plan,
            "steps": [[old.value, new.value, event, step, impact] for old, new, event, step, impact in steps]})

    def owed(self):
        """The local row of reports owed, or None for none or a row out of the shape owe() writes, which owes
        nothing."""
        row = self.store.journal.status(self.owed_key())
        def step(item):
            return (isinstance(item, list) and len(item) == 5 and all(isinstance(text, str) for text in item[:4])
                    and item[0] in STATES and item[1] in STATES
                    and (item[4] is None or isinstance(item[4], str)))
        valid = (isinstance(row, dict) and isinstance(row.get("key"), str) and isinstance(row.get("state"), str)
                 and row["state"] in STATES
                 and type(row.get("wave")) is int and (row.get("plan") is None or type(row.get("plan")) is int)
                 and isinstance(row.get("steps"), list) and all(step(item) for item in row["steps"]))
        return row if valid else None

    def deliver(self, rollout, owed):
        """Write owed's reports for rollout and clear the row, in one transaction."""
        if owed is None:
            self.store.journal.set_status(self.owed_key(), None)
            return
        self.store.report_all(rollout, [(new, f"{old} to {new}", lambda run, event=event, step=step, impact=impact:
                                         rollout_line(run, self.settings.scope, event, self.settings.channel, step,
                                                      impact=impact))
                                        for old, new, event, step, impact in owed["steps"]], self.owed_key())

    def take_up(self, plan, target_digest, waves, shared, state):
        """The local row of a rollout this fleet published first, as coordinator, moved to the state it published.
        None when a member row for it already exists: a role is never changed."""
        rollout = self.store.create(plan.id, self.settings.scope, target_digest, waves, shared, role=Role.COORDINATOR)
        if rollout.role is not Role.COORDINATOR:
            return None
        if rollout.state is RolloutState.PLANNED and state is not RolloutState.PLANNED:
            self.store.transition(rollout, state)
        return self.store.get(rollout.id)

    def settle_owed(self):
        """Settle the reports a write whose answer never came owes: when the published document shows that write
        (its key, state and wave, under this fleet's lease, or any lease for a halt, which a standby may have taken
        over since), write them, taking up a first publication as coordinator; otherwise drop them, and the step is
        taken again from the published state."""
        if self.store.journal.status(self.owed_key()) is None:
            return
        owed = self.owed()
        if owed is None:  # a damaged row owes nothing
            self.store.journal.set_status(self.owed_key(), None)
            return
        document = self.exchange.read_rollout(self.settings.scope).document
        landed = (isinstance(document, dict) and (document.get("key"), document.get("state"), document.get("wave"))
                  == (owed["key"], owed["state"], owed["wave"])
                  and ((document.get("lease") or {}).get("holder") == self.settings.fleet
                       or owed["state"] == RolloutState.HALTED.value))
        rollout = self.store.find(owed["key"]) if landed else None
        if landed and owed["plan"] is not None:
            found = self.trusted(document)
            rollout = None if found is None or found[2].id != owed["plan"] else self.take_up(
                found[2], document["targetDigest"], found[0], found[1], RolloutState(owed["state"]))
        if rollout is None:
            self.store.journal.set_status(self.owed_key(), None)
        else:
            self.deliver(rollout, owed)

    def bound(self, shared):
        """The items of a document's or rollout's shared list that this fleet's own designation names exactly, with the
        same kind and host: the only ones a fleet gate may leave out. Nothing when the designation cannot be read."""
        try:
            fleets = [fleet for wave in checked_waves(self.settings.waves) for fleet in wave]
            designated = {canonical(item) for item in checked_shared(self.settings.shared, fleets)}
        except (AttributeError, KeyError, TypeError, ValueError):
            return ()
        return tuple(item for item in shared if isinstance(item, dict) and canonical(item) in designated)

    def turns(self, document):
        """{target: components} of this fleet's targets whose turn it is: the fleet in its wave, a hosted vm
        component in the shared step until it is healthy."""
        state, fleet = RolloutState(document["state"]), self.settings.fleet
        if state is RolloutState.SHARED:
            return {SHARED_PREFIX + item["component"]: [item["component"]] for item in self.bound(document["shared"])
                    if item.get("host") == fleet and
                    document["targets"].get(SHARED_PREFIX + item["component"]) != TargetState.HEALTHY.value}
        wave = document["waves"][document["wave"]] if state in (RolloutState.CANARY, RolloutState.ROLLING) else ()
        return {fleet: None} if fleet in wave else {}

    def member_step(self, document, waves, shared, plan, snapshot, previous):
        reserved, _ = self.store.reserve(document["key"], plan)
        if not reserved or not self.still_ready(plan.id, document["targetDigest"]):
            raise PlanUnavailable("The published plan was withdrawn")
        rollout = self.store.create(plan.id, self.settings.scope, document["targetDigest"], waves, shared)
        if rollout.state in FINAL or not self.refusals(rollout):
            self.keep_refusals(rollout, {})  # a finished or replaced rollout's refusals are no longer current
        seen = self.store.journal.status(self.compat_seen_key())
        if seen is not None and (rollout.state in FINAL or not isinstance(seen, dict)
                                 or seen.get("rollout") != rollout.key):
            self.store.journal.set_status(self.compat_seen_key(), None)
        # A legacy local completion cannot vouch for a still-active shared rollout.
        if rollout.state is RolloutState.DONE and document["state"] != RolloutState.DONE.value:
            return {}
        finished = rollout.state is RolloutState.DONE
        if rollout.state in FINAL and not finished:
            return {}
        if not finished and document["sharedAt"] is not None and rollout.shared_at is None:
            # Even a member that never holds the lease must invalidate checks from before the shared deployment.
            if not self.store.confirm_shared(rollout, document["sharedAt"], published=True):
                return {}
            rollout = self.store.get(rollout.id)
        turns = {} if finished or self.deferred() else self.turns(document)
        names = [self.settings.fleet, *(SHARED_PREFIX + item["component"] for item in self.bound(shared)
                                        if item.get("host") == self.settings.fleet)]
        published, selected, local = {}, selected_names(plan), fleet_local(plan.selected, self.bound(shared))
        own = frozenset(local["components"])
        canary = waves[0]
        evidence_at, stopped = self.now(), False  # after a refusal, nothing more is submitted this tick
        for name in names:
            target = self.store.target(rollout.id, name)
            # The canary always deploys: an observation, perhaps taken before any deploy, never stands in for its
            # receipt. A's key makes the submit idempotent.
            if not stopped and target.state is TargetState.PENDING and name in turns and (
                    name.startswith(SHARED_PREFIX) or name in canary or
                    self.store.resume_from_observed(rollout.id, name, snapshot,
                                                    shared=self.bound(shared)) is Resume.SUBMIT):
                try:
                    admission = self.deploy.submit(
                        self.db, plan.id, document["targetDigest"], components=turns[name], rollout=document["key"],
                        authorised=lambda: self.exchange.authorise_turn(self.settings.scope, document)
                        and self.still_ready(rollout.plan, rollout.target_digest))
                except SubmitRefused as refusal:  # waits as before, and says why
                    admission = self.refused(rollout, name, refused_code(refusal, document, snapshot), refusal.detail)
                if admission is None:
                    return {}  # A lost turn: nothing was asked of A.
                if admission is not REFUSED and not self.own_plan(rollout, name, admission[1], plan):
                    admission = self.refused(rollout, name, "plan-mismatch", "its deploy was made for another plan")
                if admission is not REFUSED:  # Never STARTED on a refusal or another plan's deploy.
                    self.store.set_target(rollout.id, name, TargetState.STARTED, TargetState.PENDING,
                                          deploy_key=admission[1])
                stopped = admission is REFUSED
            refusal = self.refusal(rollout, name, target.state is TargetState.PENDING and name in turns)
            target = self.store.target(rollout.id, name)
            if name == self.settings.fleet and name in canary and target.deploy_key:
                target = self.after_request(rollout, target, local, snapshot)
            run = (self.deploy.get(self.db, key=target.deploy_key, consumer=(rollout.id, rollout.key))
                   if target.deploy_key and self.own_plan(rollout, name, target.deploy_key, plan) else None)
            if name == self.settings.fleet and name in canary:
                requested = (target.verification or {}).get("proofRequested")
                if (type(requested) is int and type(document["sharedAt"]) is int
                        and requested <= document["sharedAt"] and gate(run) is TargetState.HEALTHY):
                    run = None
                target = self.recovered(rollout, target, local, snapshot)
            if run is None and name == self.settings.fleet and target.deploy_key:
                run = self.withheld_drift(target, plan, local, snapshot, name in canary)
            if name == self.settings.fleet and gate(run) is TargetState.HEALTHY and not running_target(
                    local, snapshot):
                # The snapshot can predate a synchronous submit. A later fresh observation of drift is
                # a failed rollout gate, not a pending deploy. Never rewrite the deploy receipt.
                observed = (snapshot.get("health") or {}).get("at")
                verified = run["verification"].get("at")
                if (self.recent(observed) and isinstance(verified, int) and observed > verified
                        and off_target(local, snapshot)):
                    drift = self.drift_at(target, name in canary, observed, verified)
                    run = {**run, "verification": {"at": observed, "healthy": False, "driftAt": drift}}
                elif name not in canary:
                    run = None
                # Keep the canary receipt even without a current observation. Its gate
                # checks both independently and must still detect receipt expiry.
            if name == self.settings.fleet and name in canary:
                target = self.unhealthy(rollout, target, run)
                # A new survey cannot extend an older proof. Age the combined status from the
                # start of the check. Health and verification keep their actual observation times.
                if type(requested) is int and gate(run) is TargetState.HEALTHY:
                    evidence_at = min(evidence_at, requested)
            if not finished and self.record_run(rollout, target, run):
                target = self.store.target(rollout.id, name)
            # The fleet's run relays its fleet-local revisions; a hosted shared target only its own, if selected.
            scope = selected & {name[len(SHARED_PREFIX):]} if name.startswith(SHARED_PREFIX) else own
            relay = None if run is None else {field: run.get(field) for field in RUN_FIELDS}
            if relay is not None:
                relay["verification"] = relayed(relay["verification"], scope)
            published[name] = {"state": target.state.value, "key": target.deploy_key, "run": relay,
                                **({"refused": refusal} if refusal else {})}
        if finished:
            return {"rollout": document["key"], "targets": published}
        return {"rollout": document["key"], "targets": published, "at": evidence_at,
                **self.compat_check(document, published[self.settings.fleet]["state"], previous, own)}

    def compat_check(self, document, own, previous, names=None):
        """{"checkRun", "checkNow"} to publish for document: in the compatibility step, a fleet not yet healthy asks
        stream A for one check (after the shared components were confirmed, so its result is too), keeps the check
        run's id, and publishes the run's verification once the run has ended, its revisions limited to the given
        fleet-local component names: its own evidence, never a shared component's owner revision. Retry a failed
        check after the freshness interval while halted.

        A may join a check already pending, whose inputs it collected after that check's own request, so a check
        counts only when A made it after this fleet first saw the step: when its run is above the newest check run
        A had then (compat_seen), whatever the clocks say. In every state, deferred too, a kept checkRun or checkNow
        counts only for such a run that A still records; anything else, or with no such record of the step, is
        dropped, unpublished, and asked again when the step allows it."""
        same = previous.get("fleet") == self.settings.fleet and previous.get("rollout") == document["key"]
        run_id, check = (previous.get("checkRun"), previous.get("checkNow")) if same else (None, None)
        if check is not None and not isinstance(check, dict):
            run_id, check = None, None
        checking = document["state"] == RolloutState.COMPAT.value
        halted = document["state"] == RolloutState.HALTED.value and document.get("haltedIn") == RolloutState.COMPAT.value
        seen = self.compat_seen(document, note=checking or halted)
        if run_id is not None and not (self.after_seen(run_id, seen) and self.deploy.get(self.db, id=run_id)):
            run_id, check = None, None
        if (checking or halted) and check and not self.recent(check.get("at")):
            run_id, check = None, None
        if run_id is None and (checking or halted) and own != TargetState.HEALTHY.value and not self.deferred() and \
                self.now() > (document["sharedAt"] or 0):
            run_id, _ = self.deploy.check_now(self.db)
            if not self.after_seen(run_id, seen):
                return {"checkRun": None, "checkNow": None}  # A joined an older pending check: asked again later
        run = self.deploy.get(self.db, id=run_id) if run_id is not None and check is None else None
        if isinstance(run, dict) and run.get("state") in ENDING:
            check = run.get("verification")
            if run["state"] != "done" or not checked_since(check, document["sharedAt"]):
                check = {"healthy": False, "at": self.now()}
        return {"checkRun": run_id, "checkNow": check if names is None else relayed(check, names)}

    @staticmethod
    def after_seen(run_id, seen):
        """Whether check run run_id was made after the step was first seen, at A's newest check run seen."""
        return type(run_id) is int and type(seen) is int and run_id > seen

    def compat_seen_key(self):
        """This scope's one local row of A's newest check run when the fleet first saw a compatibility step."""
        return f"rollout {self.settings.scope} compat seen"

    def compat_seen(self, document, note=True):
        """A's newest check run when this fleet first saw document's compatibility step, or None. With note, noted
        once per rollout key under the writer lock, so that no check request can slip between the read and the
        write; a valid row for the same rollout is never rewritten, and a malformed one is noted again now, which
        can only be stricter."""
        def kept():
            row = self.store.journal.status(self.compat_seen_key())
            valid = (isinstance(row, dict) and row.get("rollout") == document["key"] and type(row.get("run")) is int
                     and row["run"] >= 0)
            return row["run"] if valid else None

        if kept() is not None or not note:
            return kept()
        with self.store.write():
            if kept() is not None:
                return kept()
            run = self.deploy.last_check(self.db)
            self.store.journal.put_status(self.compat_seen_key(), {"rollout": document["key"], "run": run})
        return run

    def refusals(self, rollout=None):
        """{target: {code, since, detail}} of rollout's refused submits, from this scope's one local row; with no
        rollout, or another one, nothing."""
        kept = self.store.journal.status(f"rollout {self.settings.scope} refused")
        if not isinstance(kept, dict) or rollout is None or kept.get("rollout") != rollout.key:
            return {}
        targets = kept.get("targets")
        return {name: entry for name, entry in targets.items()  # a malformed entry is ignored, never published
                if valid_refusal(entry) and isinstance(entry.get("detail"), str)} if isinstance(targets, dict) else {}

    def keep_refusals(self, rollout, refusals):
        """Write this scope's row of rollout's refusals, or clear it when there are none; unchanged, nothing."""
        key, value = f"rollout {self.settings.scope} refused", {"rollout": rollout.key, "targets": refusals}
        kept = self.store.journal.status(key)
        if (value if refusals else None) != kept:
            self.store.journal.set_status(key, value if refusals else None)

    def refused(self, rollout, name, code, detail):
        """Record locally that target name's submit was refused: its code and A's message, bounded and redacted, and
        the time the refusal began, kept for as long as the target stays refused whatever the code says next. A
        change of code or of that text is written once, keeping the start time; the same again changes nothing.
        REFUSED."""
        refusals, detail = self.refusals(rollout), observed(detail)
        kept = refusals.get(name)
        since = kept["since"] if isinstance(kept, dict) and type(kept.get("since")) is int else self.now()
        if not isinstance(kept, dict) or (kept.get("code"), kept.get("detail")) != (code, detail):
            refusals[name] = {"code": code, "since": since, "detail": detail}
            self.keep_refusals(rollout, refusals)
        return REFUSED

    def refusal(self, rollout, name, waiting):
        """{code, since} of target name's refusal to publish while it is still waiting for its submit, else None,
        clearing the local record once a submit was accepted or the target no longer needs one."""
        refusals = self.refusals(rollout)
        kept = refusals.get(name)
        if kept is None:
            return None
        if not waiting or self.store.target(rollout.id, name).state is not TargetState.PENDING:
            del refusals[name]
            self.keep_refusals(rollout, refusals)
            return None
        return {"code": kept["code"], "since": kept["since"]}

    def own_plan(self, rollout, name, key, plan):
        """Whether A's deploy for key (the one submit admitted, or the target's) was made for this rollout's own READY
        plan. A deploy of another plan with the same selection (the key omits the plan) never stands in for this
        one: it is noted once as a local status for the operator (an incompatible receipt binding), the target is
        never STARTED on it, and shows no run, so nothing advances on it."""
        found = self.deploy.receipt_identity(self.db, key)
        other = found.get("plan") if isinstance(found, dict) else found
        status, reason = f"rollout {rollout.key} {name}", None
        if found is not None and other != plan.id:
            reason = (f"{name}: incompatible receipt binding: deploy {str(key)[:12]} was made for plan {other}, "
                      f"not plan {plan.id}; it is never reused for this plan and needs a new rollout or operator "
                      "action")
        if self.store.journal.status(status) != reason:
            self.store.journal.set_status(status, reason)
        return reason is None

    def after_request(self, rollout, target, local, snapshot):
        """target, noting locally a fresh, fully known observation of other pins (or of failing health) made after the
        check behind the proof held for this rollout and attempt was requested (or in the same second, which whole
        seconds cannot order), before that proof is shown: however
        late it arrives, and though it predates the proof's settlement, the proof no longer answers it. Never
        relayed; the private cutoff only moves forward."""
        seen = target.verification or {}
        requested = self.deploy.proof_request(self.db, target.deploy_key, (rollout.id, rollout.key),
                                              seen.get("attempt"))
        health = snapshot.get("health") if isinstance(snapshot.get("health"), dict) else {}
        observed, cutoff = health.get("at"), seen.get("unhealthyAt")
        # Keep the request time, never the proof itself, across a restart or a discarded cache.
        if requested is None:
            requested = seen.get("proofRequested")
        if type(requested) is not int:
            return target
        updated = {**seen, "proofRequested": requested}
        if (type(observed) is int and self.recent(observed) and observed >= requested
                and (type(cutoff) is not int or observed > cutoff) and off_target(local, snapshot)):
            updated["unhealthyAt"] = observed
        if updated == seen or not self.store.note_verification(target, rollout.id, updated):
            return target
        return self.store.target(rollout.id, target.name)

    def recovered(self, rollout, target, local, snapshot):
        """target, noting locally (once per drift) a fresh observation of its plan's pins after a canary's drift: the
        evidence that a later drift is a new one. Never relayed."""
        seen = target.verification or {}
        drift, observed, since = seen.get("driftAt"), (snapshot.get("health") or {}).get("at"), seen.get("recovered")
        cutoff = seen.get("unhealthyAt") if type(seen.get("unhealthyAt")) is int else drift
        if (target.state is not TargetState.FAILED or type(drift) is not int or not self.recent(observed)
                or observed <= max(drift, cutoff) or type(since) is int and since > drift
                or not running_target(local, snapshot)
                or not self.store.record_failure_retry(target, rollout.id, {**seen, "recovered": observed})):
            return target
        return self.store.target(rollout.id, target.name)

    def unhealthy(self, rollout, target, run):
        """target, noting locally the latest fresh observation of other pins on a canary that drifted (failed, or
        healed by a proof; run is the member's own failed run for that same drift) and newer than all it records: a
        proof needs a check requested after it. Never relayed."""
        seen, verification = target.verification or {}, (run or {}).get("verification")
        observed = verification.get("at") if gate(run) is TargetState.FAILED and type(verification) is dict else None
        floor = [at for at in (seen.get("driftAt"), seen.get("at"), seen.get("unhealthyAt")) if type(at) is int]
        if (target.state not in (TargetState.FAILED, TargetState.HEALTHY) or type(observed) is not int
                or verification.get("healthy") is not False or observed <= max(floor, default=-1)
                or run.get("key") != target.deploy_key or run.get("attempts") != seen.get("attempt")):
            return target
        drift = seen.get("driftAt")
        if target.state is TargetState.HEALTHY and verification.get("driftAt") == observed:
            # Even a previously clean canary can drift after the first wave started.
            if type(drift) is not int:
                drift = observed
        elif type(drift) is not int or verification.get("driftAt") != drift:
            return target
        updated = {**seen, "driftAt": drift, "unhealthyAt": observed}
        if not self.store.note_verification(target, rollout.id, updated):
            return target
        return self.store.target(rollout.id, target.name)

    @staticmethod
    def drift_at(target, canary, observed, verified=None):
        """The drift time to report for a fresh observation of other pins: observed, except for a canary already
        failed on a drift with no healthy evidence between that drift and this observation (a recovery noted or a
        proof), which keeps that drift's time: a persistent drift, or a delayed observation, changes nothing."""
        seen = target.verification or {}
        drift = seen.get("driftAt")
        if not canary or target.state is not TargetState.FAILED or type(drift) is not int:
            return observed
        evidence = [at for at in (seen.get("recovered"), verified) if type(at) is int]
        return observed if type(observed) is int and any(drift < at < observed for at in evidence) else drift

    def withheld_drift(self, target, plan, local, snapshot, canary):
        """For a drift-marked target whose done receipt the port withholds: a fresh observation of other pins newer
        than everything this attempt already records (its drift, the receipt and the target's own verification,
        such as a healed canary's proof) as a failed run on that receipt's identity (this plan's fleet deploy, key
        and attempt), with the drift's time only, never the receipt's success; else None."""
        receipt, seen = self.deploy.receipt_identity(self.db, target.deploy_key), target.verification or {}
        observed, times = (snapshot.get("health") or {}).get("at"), (seen.get("driftAt"), (receipt or {}).get("at"))
        floor = max(times + tuple(seen[k] for k in ("at", "unhealthyAt") if type(seen.get(k)) is int)) if all(
            type(at) is int for at in times) else None
        if (not isinstance(receipt, dict) or floor is None or type(seen.get("attempt")) is not int
                or not self.recent(observed) or not off_target(local, snapshot)
                or observed <= floor and not (canary and observed == seen.get("unhealthyAt")
                                              and type(seen.get("proofRequested")) is int
                                              and observed >= seen["proofRequested"]) or (
                    receipt.get("key"), receipt.get("state"), receipt.get("plan"), receipt.get("scope"),
                    receipt.get("attempts")) != (target.deploy_key, "done", plan.id, "fleet", seen.get("attempt"))):
            return None
        drift = self.drift_at(target, canary, observed)
        return {"key": target.deploy_key, "state": "done", "attempts": seen["attempt"], "decision": None,
                "verification": {"at": observed, "healthy": False, "driftAt": drift}}

    # Coordinator.

    def may_hold(self, document):
        """Whether this fleet may write document: it holds the lease, or takes it when it is free or has expired,
        the standby only once a holder's lease has expired."""
        lease = (document or {}).get("lease") or {}
        if not isinstance(lease, dict) or lease and type(lease.get("expires")) is not int:
            return False
        if lease.get("holder") == self.settings.fleet:
            return True
        lapsed = not isinstance(lease.get("expires"), int) or lease["expires"] <= self.now()
        if self.settings.fleet == self.settings.coordinator:
            return document is None or lapsed
        return document is not None and lapsed and bool(lease.get("holder"))

    def publish_bound(self, plan, document, version, expected=None):
        """One publication boundary for initial plans, replacement, takeover and phase changes.
        The final successful readiness and journal version checks admit the write. Never hold
        the SQLite writer lock over the exchange. A lost acknowledgement retains its binding."""
        key = document["key"]
        reserved, fresh = self.store.reserve(key, plan)
        if not reserved:
            return False
        # Admission is a single local snapshot. A withdrawal cannot commit between
        # reading the plan and checking the rollout version.
        with self.store.write():
            admitted = (self.still_ready(plan.id, document["targetDigest"])
                        and self.store.find(key) == expected
                        and (expected is None or expected.plan == plan.id))
        claiming = document["lease"].get("adopting")
        if claiming and expected and expected.state in FINAL:
            return False
        completing = (expected and expected.state not in FINAL
                      and document["state"] == RolloutState.DONE.value)
        # Keep the last gate replayable until the exchange accepts the terminal document.
        if admitted and self.exchange.write_rollout(self.settings.scope, document, version):
            if completing:
                self.complete_published(expected)
            return True
        if fresh and not claiming and expected is None:
            self.store.release_rejected(key, plan.id)
        return False

    def drifted_canary(self, rollout):
        target = self.store.target(rollout.id, rollout.waves[0][0])
        return type((target.verification or {}).get("driftAt")) is int

    def complete_published(self, rollout):
        return self.store.transition(rollout, RolloutState.DONE, lambda run: rollout_line(
            run, self.settings.scope, "done", self.settings.channel, "monitor"))

    def coordinate(self):
        self.unpublished = []  # (from, to, event, next step, impact) of each step taken, reported once published
        read = self.exchange.read_rollout(self.settings.scope)
        document = read.document
        if document is not None and (not isinstance(document, dict) or not document.get("key")):
            return
        if document and not isinstance(document.get("state"), str):
            return
        if not self.may_hold(document):
            return
        lease = (document or {}).get("lease") or {}
        # A terminal holder cannot adopt again. Retry its result by versioned write,
        # even after expiry, only while the exchange still names this holder.
        holder = lease.get("holder") == self.settings.fleet
        prior = self.store.find(document["key"]) if holder else None
        retry_final = prior is not None and prior.state in FINAL
        claiming = document and (not holder or (lease.get("expires", 0) <= self.now() and not retry_final))
        adopting = lease.get("adopting") is True
        if (claiming or adopting) and self.settings.fleet == self.settings.coordinator and document["state"] not in FINAL:
            bound = self.bound_plan(document["key"])
            if bound is not None and self.plans.get(bound).state is PlanState.SUPERSEDED:
                self.rollout_for(document, version=read.version)
                return
        if claiming:
            if document.get("state") in FINAL:
                if self.settings.fleet != self.settings.coordinator:
                    return
            else:
                # A losing contender must neither supersede the shared plan locally nor open a pins PR.
                prior = self.store.find(document["key"])
                if prior and prior.state in FINAL:
                    # A standby may have taken over after this holder lost its final
                    # publication. Never rewrite its result or adopt over a terminal row.
                    if self.settings.fleet == self.settings.coordinator:
                        self.rollout_for(document, version=read.version)
                    return
                trusted = self.trusted(document)
                if not trusted:
                    return
                claimed = {"holder": self.settings.fleet, "adopting": True, "expires": self.now() + self.settings.lease_seconds}
                if self.publish_bound(trusted[2], {**document, "lease": claimed}, read.version,
                                      self.store.find(document["key"])):
                    self.rollout_for(document, adopt=True)
                return
        if document and document["state"] == RolloutState.DONE.value:
            prior = self.store.find(document["key"])
            if (prior and prior.state in (RolloutState.CANARY_VERIFY, RolloutState.ROLLING, RolloutState.COMPAT)
                    and after(prior.state, prior) is RolloutState.DONE):
                # Reconcile a previously accepted publication even after local withdrawal.
                # This is not permission for new work. Require the exact intended terminal document.
                expected = document_of(prior, self.store.targets(prior.id))
                if document == {**expected, "state": RolloutState.DONE.value, "lease": lease}:
                    self.complete_published(prior)
        # A crash can separate a successful lease write from the local import.
        # Repeat that import before acting until publication clears the marker.
        rollout = self.rollout_for(document, adopt=adopting, version=read.version)
        if rollout is None or not self.still_ready(rollout.plan, rollout.target_digest):
            return
        mine = document is not None and document["key"] == rollout.key
        if mine and document["state"] in FINAL:
            return
        if (mine and rollout.state not in FINAL and
                (rollout.state.value, rollout.wave) != (document["state"], document["wave"])):
            # Local progress can precede a failed compare-and-swap. Repeat the published gate
            # against current evidence before granting a turn, even under the same lease.
            rollout = self.rollout_for(document, adopt=True)
            if rollout is None or (rollout.state.value, rollout.wave) != (document["state"], document["wave"]):
                return
        completing = None
        if rollout.state in FINAL:
            # Publish the holder's terminal result even after a crash or a lost write.
            if not mine or lease.get("holder") != self.settings.fleet:
                return
            if rollout.state is RolloutState.DONE:
                # Legacy writers could finish locally before publication and erase the drift marker.
                # A terminal row cannot supply fresh evidence or supersede an active shared rollout.
                return
            # Its step's report waited for this publication.
            self.unpublished.append((RolloutState(document["state"]), rollout.state, rollout.state.value, "monitor",
                                     None))
        else:
            self.report_refusals(rollout)
            completing = self.advance(rollout, document["targets"] if mine else {})
        rollout = self.store.get(rollout.id)
        if completing and rollout != completing:
            return  # The last gate was evaluated on another version, possibly since abandoned.
        updated = document_of(rollout, self.store.targets(rollout.id))
        if completing:
            updated["state"] = RolloutState.DONE.value
        unchanged = mine and {**document, "lease": None} == {**updated, "lease": None}
        renewing = lease.get("holder") != self.settings.fleet or \
            lease.get("expires", 0) - self.now() <= self.settings.lease_seconds // 2
        if unchanged and not renewing and not adopting:
            return
        updated["lease"] = {"holder": self.settings.fleet, "expires": self.now() + self.settings.lease_seconds}
        self.owe(updated, self.unpublished)
        if self.publish_bound(self.plans.get(rollout.plan), updated, read.version, rollout):
            self.deliver(rollout, self.owed())
        else:
            self.store.journal.set_status(self.owed_key(), None)

    def replacement(self, document):
        """Newest eligible ready selection. Never go backwards past the published plan.
        A retired key remains unusable even if a later plan selects those inputs again."""
        bound = self.bound_plan(document["key"]) if document else None
        waves = checked_waves(self.settings.waves)
        designation = checked_shared(self.settings.shared, [fleet for wave in waves for fleet in wave])
        for plan in self.plans.ready_for_scope(self.settings.scope):
            if bound is not None and plan.id < bound:
                break
            shared = tuple(item for item in designation if item["kind"] != SharedKind.VM.value
                           or item["component"] in selected_names(plan))
            key = rollout_key(self.settings.scope, digest(plan.selected), waves, shared)
            if self.store.intended(key) not in (None, plan.id) or self.store.find(key) is not None:
                continue
            if document and key == document["key"]:
                break
            if not self.matches_scope(plan, shared):
                continue
            if fleet_local(plan.selected, shared)["components"]:
                return plan, key, waves, shared
        return None

    def rollout_for(self, document, adopt=False, version=None):
        """Publish a replacement if eligible, otherwise follow the shared rollout."""
        if not adopt and self.settings.fleet == self.settings.coordinator:
            candidate = self.replacement(document)
            if candidate:
                plan, key, waves, shared = candidate
                # The exchange owns supersession. Until it accepts this replacement, keep serving the old rollout.
                names = [name for wave in waves for name in wave]
                names.extend(SHARED_PREFIX + item["component"] for item in shared)
                replacement = {"key": key, "scope": self.settings.scope, "targetDigest": digest(plan.selected),
                               "waves": [list(wave) for wave in waves], "shared": list(shared),
                               "state": RolloutState.PLANNED.value, "wave": 0, "haltedIn": None,
                               "deferredFrom": None, "sharedAt": None, "failedAttempts": {},
                               "targets": dict.fromkeys(names, TargetState.PENDING.value),
                               "lease": {"holder": self.settings.fleet, "expires": self.now() + self.settings.lease_seconds}}
                if document is None:
                    deferred = self.deferred()
                    initial = RolloutState.DEFERRED if deferred else RolloutState.CANARY
                    replacement.update(state=initial.value,
                                       deferredFrom=RolloutState.PLANNED.value if deferred else None)
                steps = ([(RolloutState.PLANNED, initial, *FIRST_REPORT[initial.value], None)]
                         if document is None else [])
                self.owe(replacement, steps, plan.id)
                if self.publish_bound(plan, replacement, version) and self.still_ready(plan.id, replacement["targetDigest"]):
                    created = self.take_up(plan, digest(plan.selected), waves, shared,
                                           RolloutState(replacement["state"]))
                    if created is not None:
                        self.deliver(created, self.owed())
                        return None
                self.store.journal.set_status(self.owed_key(), None)
                return None
        found = self.trusted(document) if document else None
        if found is None:
            return None
        waves, shared, plan = found
        rollout = self.store.create(plan.id, self.settings.scope, document["targetDigest"], waves, shared)
        if adopt or (document.get("lease") or {}).get("holder") != self.settings.fleet:
            settled = {name: state for name, state in document["targets"].items()
                       if state in (TargetState.HEALTHY.value, TargetState.SKIPPED.value)}
            # A canary needs its own key and attempt. Never import a bare health label.
            phases = (document["state"], document["haltedIn"], document["deferredFrom"])
            if any(state in phases for state in (RolloutState.CANARY.value, RolloutState.CANARY_VERIFY.value)):
                for fleet in waves[0]:
                    settled.pop(fleet, None)
            # A shared VM needs its own successful receipt, including the attempt number.
            # Importing just HEALTHY would freeze an older keyed attempt on the returning holder.
            if RolloutState.SHARED.value in (document["state"], document["haltedIn"], document["deferredFrom"]):
                for item in shared:
                    if item["kind"] == SharedKind.VM.value:
                        settled.pop(SHARED_PREFIX + item["component"], None)
            self.store.follow(rollout, document["state"], document["wave"],
                              document["haltedIn"] and RolloutState(document["haltedIn"]),
                              document["deferredFrom"] and RolloutState(document["deferredFrom"]),
                              document["sharedAt"], settled, document.get("failedAttempts", {}))
            rollout = self.store.get(rollout.id)
        return rollout

    def advance(self, rollout, published):
        """Move rollout at most one step, on the verdict of the step it is in."""
        deferred, state = self.deferred(), rollout.state
        if state is RolloutState.DEFERRED:
            if not deferred:
                self.move(rollout, rollout.deferred_from, "resumed", "continue")
        elif deferred:
            self.move(rollout, RolloutState.DEFERRED, "deferred", "resume when the control is cleared")
        elif state is RolloutState.PLANNED:
            self.move(rollout, RolloutState.CANARY, "canary started", "verify the canary")
        elif state is RolloutState.HALTED:
            # The member tick can settle our retry before this tick sees the local failure.
            failed = [t.name for t in self.store.targets(rollout.id)
                      if t.state is TargetState.FAILED or published.get(t.name) == TargetState.FAILED.value]
            verdict = self.verdict(rollout, rollout.halted_in)
            if verdict is Verdict.WAITING and rollout.halted_in is RolloutState.ROLLING:
                # A peer may still be pending because a previously successful member drifted.
                # Revalidate every settled member before releasing that peer.
                active = [name for name in rollout.waves[rollout.wave]
                          if self.store.target(rollout.id, name).state in (TargetState.HEALTHY, TargetState.FAILED)]
                if active:
                    verdict = self.rolling_verdict(rollout, active)
            if verdict is Verdict.WAITING and rollout.halted_in is RolloutState.SHARED and self.covered(rollout):
                settled = [item for item in rollout.shared
                           if self.store.target(rollout.id, SHARED_PREFIX + item["component"]).state
                           in (TargetState.HEALTHY, TargetState.FAILED)]
                if settled:
                    verdict = worst(self.shared_verdict(rollout, item) for item in settled)
            if verdict is Verdict.PASSED and all(
                    self.store.target(rollout.id, name).state is TargetState.HEALTHY for name in failed):
                self.move(rollout, rollout.halted_in, "resumed after repair", "continue")
        else:
            verdict = self.verdict(rollout, state)
            if verdict is Verdict.FAILED:
                targets = self.store.targets(rollout.id)
                failed = ", ".join(t.name for t in targets if t.state is TargetState.FAILED) or "a check"
                untouched = ", ".join(t.name for t in targets if t.state is TargetState.PENDING) or "none"
                self.move(rollout, RolloutState.HALTED, f"{state.value} halted on {failed}", "repair, then resume",
                          impact=f"{untouched} untouched")
            elif verdict is Verdict.PASSED:
                if state is RolloutState.SHARED and rollout.shared_at is None:
                    self.store.confirm_shared(rollout, self.now())
                    rollout = self.store.get(rollout.id)
                following = after(state, rollout)
                if following is RolloutState.DONE:
                    return rollout
                self.move(rollout, following, following.value, "monitor" if following in FINAL else "continue")

    def report_refusals(self, rollout):
        """Report a target of the current turn whose fleet has published the same refused submit for stale_seconds: a
        short wait, such as for another deploy to finish, is normal. Each code is reported at most once per refusal
        (per start time): a later code, which may need an operator, is reported at once. The wait itself stays. A
        report and the row remembering it are one write; only a standby taking over can repeat a report."""
        if rollout.state is RolloutState.SHARED:
            names = {SHARED_PREFIX + item["component"]: item.get("host") for item in rollout.shared
                     if item.get("kind") == SharedKind.VM.value}
        elif rollout.state in (RolloutState.CANARY, RolloutState.ROLLING):
            names = {name: name for name in rollout.waves[rollout.wave]}
        else:
            return
        targets = self.store.targets(rollout.id)
        pending = {target.name for target in targets if target.state is TargetState.PENDING}
        key = f"rollout {self.settings.scope} refusals reported"  # one row: {target: {since, codes}} of this rollout
        kept = self.store.journal.status(key)
        reported = dict(kept["targets"]) if (isinstance(kept, dict) and kept.get("rollout") == rollout.key
                                             and isinstance(kept.get("targets"), dict)) else {}
        for name, fleet in names.items():
            status = self.fresh(fleet, rollout) if name in pending and isinstance(fleet, str) else None
            refusal = published_refusal(status, name)
            seen = reported.get(name) if isinstance(reported.get(name), dict) else {}
            codes = seen.get("codes") if seen.get("since") == (refusal or {}).get("since") else None
            codes = list(codes) if isinstance(codes, list) else []
            if (not refusal or refusal["code"] in codes
                    or not codes and refusal["since"] > self.now() - self.settings.stale_seconds):
                continue  # the first report waits stale_seconds; a new code after it is reported at once
            untouched = ", ".join(sorted(t for t in pending - {name} if not t.startswith(SHARED_PREFIX))) or "none"
            reported[name] = {"since": refusal["since"], "codes": [*codes, refusal["code"]]}
            self.store.note(rollout, "waiting", f"{name} submit {refusal['code']}", lambda run: rollout_line(
                run, self.settings.scope, f"waiting: submit {refusal['code']}", self.settings.channel,
                REFUSALS[refusal["code"]], target=name, impact=f"{untouched} untouched"),
                key, {"rollout": rollout.key, "targets": reported})

    def move(self, rollout, state, event, next_step, impact=None):
        if self.store.transition(rollout, state):
            self.unpublished.append((rollout.state, RolloutState(state), event, next_step, impact))
            return True
        return False

    def rolling_verdict(self, rollout, wave):
        """Recheck the canary before granting another turn, including resumption of a partial wave."""
        result = worst(self.fleet_verdict(rollout, fleet) for fleet in wave)
        if result is not Verdict.PASSED:
            return result
        return self.fleet_verdict(rollout, rollout.waves[0][0], receipt=self.drifted_canary(rollout))

    def verdict(self, rollout, state):
        """The verdict of step state for rollout, recording what the fleets' fresh statuses show of its targets."""
        if state is RolloutState.CANARY:
            settled = self.settle(rollout, rollout.waves[0][0], rollout.waves[0][0])
            return {TargetState.PENDING: Verdict.WAITING, TargetState.FAILED: Verdict.FAILED,
                    TargetState.SKIPPED: Verdict.FAILED}.get(settled, Verdict.PASSED)
        if state is RolloutState.CANARY_VERIFY:
            return self.fleet_verdict(rollout, rollout.waves[0][0], receipt=True)
        if state is RolloutState.ROLLING:
            return self.rolling_verdict(rollout, rollout.waves[rollout.wave])
        if state is RolloutState.SHARED:
            # A pins pull can merge independently. Do not open it until all hosted changes pass.
            if not self.covered(rollout):
                return Verdict.WAITING
            hosted = worst(self.shared_verdict(rollout, item) for item in rollout.shared
                           if item["kind"] == SharedKind.VM.value)
            if hosted is not Verdict.PASSED:
                return hosted
            return worst(self.shared_verdict(rollout, item) for item in rollout.shared
                         if item["kind"] == SharedKind.PIPELINE.value)
        if state is RolloutState.COMPAT:
            # A pre-shared canary receipt alone cannot establish what is running now.
            return worst(self.fleet_verdict(rollout, target.name, after_shared=True)
                         if target.name in rollout.waves[0] or target.state is TargetState.HEALTHY
                         else self.compat_verdict(rollout, target.name)
                         for target in self.store.targets(rollout.id) if not target.name.startswith(SHARED_PREFIX))
        return Verdict.WAITING

    def fleet_verdict(self, rollout, fleet, *, after_shared=False, receipt=False):
        """A fleet's own gate: its fresh healthy observation shows its fleet-local commits (after the shared step,
        one made since), and, with receipt, the canary's done receipt as receipted() requires."""
        state = self.settle(rollout, fleet, fleet)
        if receipt and state is TargetState.PENDING and not shows_evidence(self.fresh(fleet, rollout), fleet):
            return Verdict.FAILED
        if state is TargetState.SKIPPED and fleet in rollout.waves[0]:
            return Verdict.FAILED
        if state is TargetState.HEALTHY:
            target = self.store.target(rollout.id, fleet)
            recorded = (target.verification or {}).get("at")
            # A takeover can import HEALTHY without the receipt. The peer must then supply
            # fresh proof before the holder can accept that result.
            rolling = rollout.state is RolloutState.ROLLING or rollout.halted_in is RolloutState.ROLLING
            expired = receipt and not rolling and (
                type(recorded) is not int or recorded < self.now() - self.settings.stale_seconds)
            pending = Verdict.FAILED if expired else Verdict.WAITING
            status = self.fresh(fleet, rollout)
            if not shows_evidence(status, fleet):  # a refused entry is no evidence, as no status was
                return pending
            entries = status.get("targets")
            entry = entries.get(fleet) if isinstance(entries, dict) else None
            run = entry.get("run") if isinstance(entry, dict) else None
            if accepted(target, run) is TargetState.FAILED:
                return Verdict.FAILED
            if not self.recent(status["health"].get("at")):
                return pending
            if (target.deploy_key or isinstance(entry, dict) and entry.get("key")) and not owned(target, entry, run):
                return pending  # A keyed target passes only on its member's own receipt, never a survey alone.
            if after_shared and not (checked_since(status, rollout.shared_at)
                                     and checked_since(status["health"], rollout.shared_at)):
                return Verdict.WAITING
            if receipt and not self.receipted(rollout, target, entry, status):
                # Report expired or absent proof as a halt that a fresh scoped check can repair.
                verification = run.get("verification") if isinstance(run, dict) else None
                verified = verification.get("at") if isinstance(verification, dict) else None
                if not target.deploy_key and not (isinstance(entry, dict) and entry.get("key")):
                    return Verdict.FAILED
                if (not rolling and type(verified) is int and verified < self.now() - self.settings.stale_seconds
                        and entry.get("key") == run.get("key") == target.deploy_key
                        and run.get("attempts") == (target.verification or {}).get("attempt")):
                    return Verdict.FAILED
                return pending
            if not running_target(self.local(rollout), status):
                verified = (target.verification or {}).get("at")
                if type(verified) is int and status["health"]["at"] <= verified:
                    return Verdict.WAITING
                return Verdict.FAILED
        return passed(state)

    def local(self, rollout):
        """The fleet-local part of rollout's plan selection: without the shared components bound() proves."""
        return fleet_local(self.plans.get(rollout.plan).selected, self.bound(rollout.shared))

    def selected_commit(self, rollout, component):
        """The commit rollout's plan selects for component, or None when it selects none."""
        selected = self.plans.get(rollout.plan).selected
        components = selected.get("components") if isinstance(selected, dict) else None
        chosen = components.get(component) if isinstance(components, dict) else None
        commit = chosen.get("commit") if isinstance(chosen, dict) else None
        return commit if isinstance(commit, str) and commit else None

    def receipted(self, rollout, target, entry, status):
        """Whether a fleet's published entry carries its done receipt: a healthy done run for the target's key (the
        one recorded, or the one published when a takeover imported the target without it) and its latest attempt,
        verified within stale_seconds (never in the future), whose revisions are exactly the fleet-local commits the
        ready plan selects, with the fleet's observation made no earlier than that verification. An old receipt waits
        for A to verify again: a newer observation never stands in for it. It must also postdate the drift the target
        records and be no older than the target's own verification, such as a healed canary's proof."""
        run = entry.get("run") if isinstance(entry, dict) else None
        if (gate(run) is not TargetState.HEALTHY or not isinstance(entry.get("key"), str)
                or run.get("key") != entry["key"]):
            return False
        if not target.deploy_key or entry["key"] != target.deploy_key:
            return False
        attempt, seen = run.get("attempts"), (target.verification or {}).get("attempt")
        verified, observed = run["verification"].get("at"), status["health"].get("at")
        drift, floor = (target.verification or {}).get("driftAt"), (target.verification or {}).get("at")
        pins = {name: pin.get("commit") if isinstance(pin, dict) else None
                for name, pin in self.local(rollout)["components"].items()}
        return (type(attempt) is int and attempt >= 1 and attempt == seen
                and self.recent(verified) and type(observed) is int and observed >= verified
                and (type(drift) is not int or verified > drift) and (type(floor) is not int or verified >= floor)
                and bool(pins) and all(isinstance(commit, str) and commit for commit in pins.values())
                and run["verification"].get("revisions") == pins)

    def settle(self, rollout, name, fleet):
        """Record what fleet's fresh status shows of target name: its deploy key and its run's accepted result, or,
        for a fleet never submitted, healthy when it runs the plan's selected inputs and its check is healthy. The
        target's state afterwards."""
        target = self.store.target(rollout.id, name)
        status = self.fresh(fleet, rollout)
        if target.state in (TargetState.HEALTHY, TargetState.SKIPPED) or status is None:
            return target.state
        entry = entry_of(status, name)
        if not isinstance(entry, dict) or not shows_evidence(status, name):
            return target.state  # A refused submit settles nothing, as when such a status showed no rollout.
        if target.state is TargetState.PENDING and isinstance(entry.get("key"), str) and entry["key"]:
            self.store.set_target(rollout.id, name, TargetState.STARTED, TargetState.PENDING, deploy_key=entry["key"])
            target = self.store.target(rollout.id, name)
        run = entry.get("run")
        healed = self.healed(rollout, target, entry, status) if name == fleet else None
        if healed is not None:
            self.store.set_target(rollout.id, name, TargetState.HEALTHY, target.state,
                                  verification=kept_cutoff(target, healed))
        elif (not self.record_run(rollout, target, run) and target.state is TargetState.PENDING
                and name == fleet and name not in rollout.waves[0] and self.recent(status["health"].get("at"))):
            self.store.resume_from_observed(rollout.id, name, status, shared=self.bound(rollout.shared))
        return self.store.target(rollout.id, name).state

    def healed(self, rollout, target, entry, status):
        """The verification a FAILED target that drifted after a successful deploy heals with, or None. Only a newer
        healthy observation of the plan's pins repairs drift; the canary also needs its full done receipt (receipted)
        proved again after the drift, by a fresh check that won its settlement, and keeps its drift and attempt so
        that a later read can require that proof again. An old receipt and a healthy survey never heal it."""
        run, verification = entry.get("run"), target.verification or {}
        drift, observed = verification.get("driftAt"), status["health"].get("at")
        if (target.state is not TargetState.FAILED or type(drift) is not int or not self.recent(observed)
                or observed <= drift or gate(run) is not TargetState.HEALTHY or run.get("key") != target.deploy_key
                or run.get("attempts") != verification.get("attempt")
                or not running_target(self.local(rollout), status)):
            return None
        if target.name not in rollout.waves[0]:
            return {"healthy": True, "at": observed, "attempt": run["attempts"]}
        if not self.receipted(rollout, target, entry, status):
            return None
        return {"healthy": True, "at": run["verification"]["at"], "attempt": run["attempts"], "driftAt": drift}

    def record_run(self, rollout, target, run):
        verdict = accepted(target, run)
        if verdict is TargetState.HEALTHY and target.name.startswith(SHARED_PREFIX):
            component = target.name[len(SHARED_PREFIX):]
            revisions = run["verification"].get("revisions")
            chosen = self.selected_commit(rollout, component)
            if not chosen or not isinstance(revisions, dict) or revisions.get(component) != chosen:
                verdict = TargetState.FAILED
        if verdict is None:
            seen, previous = (target.verification or {}).get("attempt"), (target.verification or {}).get("driftAt")
            verification = run.get("verification") if gate(run) is TargetState.FAILED else None
            drift = verification.get("driftAt") if isinstance(verification, dict) else None
            if (target.state is TargetState.FAILED and type(drift) is int and target.deploy_key
                    and target.name in rollout.waves[0]
                    and run.get("key") == target.deploy_key and run.get("attempts") == seen
                    and (type(previous) is not int or drift > previous)
                    and drift > (target.verification or {}).get("unhealthyAt", -1)):
                # A canary's later drift on the same attempt: keep its time, so any proof of the earlier one lapses.
                # Its member reports a new time only after healthy evidence, so a persistent drift records nothing.
                return self.store.record_failure_retry(target, rollout.id,
                                                       kept_cutoff(target, {**verification, "attempt": seen}))
            # Observing attempt N in progress proves all prior attempts have ended.
            if (target.state is TargetState.FAILED and isinstance(run, dict) and target.deploy_key
                    and run.get("key") == target.deploy_key and type(run.get("attempts")) is int
                    and run["attempts"] - 1 > (target.verification or {}).get("attempt", 0)):
                return self.store.record_failure_retry(target, rollout.id, {"attempt": run["attempts"] - 1})
            return False
        verification = kept_cutoff(target, {**(run.get("verification") or {}), "attempt": run["attempts"]})
        if verdict is target.state is TargetState.FAILED:
            return self.store.record_failure_retry(target, rollout.id, verification)
        return self.store.set_target(rollout.id, target.name, verdict, target.state, verification=verification)

    def owns_rollout(self, rollout):
        if self.deferred():
            return False
        document = self.exchange.read_rollout(self.settings.scope).document or {}
        lease = document.get("lease") or {}
        return (document.get("key") == rollout.key and document.get("state") == RolloutState.SHARED.value
                and lease.get("holder") == self.settings.fleet and lease.get("expires", 0) > self.now()
                and self.still_ready(rollout.plan, rollout.target_digest))

    def covered(self, rollout):
        """Whether this fleet's own designation binds every shared item of rollout, as bound() reads it."""
        return len(self.bound(rollout.shared)) == len(rollout.shared)

    def shared_verdict(self, rollout, item):
        """A shared item's verdict. Nothing is settled, consumed or asked of a host or the pins pull request unless
        this fleet's designation binds every shared item: one unbound item, of either kind, waits the whole step. A
        vm component the plan does not select stays pending."""
        if not self.covered(rollout):
            return Verdict.WAITING
        name = SHARED_PREFIX + item["component"]
        target = self.store.target(rollout.id, name)
        if item["kind"] == SharedKind.VM.value:
            if self.selected_commit(rollout, item["component"]) is None:
                return Verdict.WAITING
            state = self.settle(rollout, name, item["host"])
            if state is TargetState.SKIPPED:
                return Verdict.FAILED
            if state is TargetState.HEALTHY:
                status = self.fresh(item["host"], rollout)
                entries = status.get("targets") if status else None
                entry = entries.get(name) if isinstance(entries, dict) else None
                run = entry.get("run") if isinstance(entry, dict) else None
                if gate(run) is not TargetState.HEALTHY:
                    return Verdict.WAITING
                current = self.store.target(rollout.id, name)
                if current.deploy_key and (run.get("key") != current.deploy_key or
                                           run.get("attempts") != (current.verification or {}).get("attempt")):
                    return Verdict.WAITING
                # Both the host's run and its fresh snapshot must show the commit this fleet's own plan selects:
                # two that agree on another commit do not pass.
                commit = self.selected_commit(rollout, item["component"])
                revisions = run["verification"].get("revisions")
                revision = revisions.get(item["component"]) if isinstance(revisions, dict) else None
                if not status or not commit or not revision or not self.recent(status["health"].get("at")):
                    return Verdict.WAITING
                if revision != commit:
                    return Verdict.FAILED
                if not running_target({"components": {item["component"]: {"commit": commit}}}, status):
                    verified = run["verification"].get("at")
                    if type(verified) is int and status["health"]["at"] > verified:
                        return Verdict.FAILED
                    return Verdict.WAITING
            return passed(state)
        if self.pins is None:
            return Verdict.FAILED
        if target.state is TargetState.PENDING:
            components = [entry["component"] for entry in rollout.shared if entry["kind"] == SharedKind.PIPELINE.value]
            # A standby that inherited a halt must rediscover the existing pull. The publication
            # callback remains false while halted, so recovery cannot open a new pull.
            if rollout.state is not RolloutState.HALTED and not self.owns_rollout(rollout):
                return Verdict.WAITING
            pull = self.pins.open_or_find(rollout.key, components, self.plans.get(rollout.plan).selected,
                                          lambda: self.owns_rollout(rollout))
            if pull is None:
                return Verdict.WAITING
            self.store.set_target(rollout.id, name, TargetState.STARTED, TargetState.PENDING,
                                  deploy_key=json.dumps(pull, sort_keys=True))
            if rollout.state is RolloutState.HALTED:
                previous = self.exchange.read_rollout(self.settings.scope).document or {}
                if previous.get("key") == rollout.key and previous["targets"].get(name) == TargetState.FAILED.value:
                    self.store.set_target(rollout.id, name, TargetState.FAILED, TargetState.STARTED)
            target = self.store.target(rollout.id, name)
        if target.state in (TargetState.STARTED, TargetState.FAILED):
            pull = json.loads(target.deploy_key)
            outcome = self.pins.merged(pull)
            if outcome is True:
                outcome = self.pins.deployed(pull, item["component"])
            if outcome is not None:
                result = TargetState.HEALTHY if outcome else TargetState.FAILED
                self.store.set_target(rollout.id, name, result, target.state)
        return passed(self.store.target(rollout.id, name).state)

    def compat_verdict(self, rollout, fleet):
        """A fleet still on the previous version passes once its own fresh check, made after the shared components
        were confirmed, is healthy, and fails if that check is not."""
        status = self.fresh(fleet, rollout)
        check = status.get("checkNow") if status else None
        if not checked_since(check, rollout.shared_at) or not self.recent(check["at"]):
            return Verdict.WAITING
        revisions = check.get("revisions")
        components = status.get("components")
        if (not isinstance(revisions, dict) or not revisions or not isinstance(components, dict)
                or set(revisions) != set(self.local(rollout)["components"])):
            return Verdict.FAILED
        if any(not isinstance(commit, str) or not commit or not isinstance(components.get(name), dict)
               or components[name].get("running") != commit
               for name, commit in revisions.items()):
            return Verdict.FAILED
        return Verdict.PASSED if check.get("healthy") is True else Verdict.FAILED
