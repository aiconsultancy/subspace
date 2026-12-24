"""The Chief Engineer's rollouts of one tested update across fleets: one durable record per rollout, with a target per
fleet and per shared component. The journal prepares engineer_rollout_model.ROLLOUT_SCHEMA; this module holds every
query on it. It records; the coordinator decides what to record.

    rollouts = RolloutStore(db, clock)            the journal's additive schema is prepared
    rollouts.create(plan_id, scope, target_digest, waves, shared=(), role=Role.MEMBER)
                                                  the rollout for (scope, target digest, waves, shared), created
                                                  once; it supersedes the scope's older rollout in flight
    rollouts.get(rollout_id) / rollouts.find(key) / rollouts.active(scope)
    rollouts.transition(rollout, state, report=None)
    rollouts.report(rollout, observed, cause, report)   a change made earlier, reported once it is published
                                                  a guarded change of state; False if the rollout changed or may
                                                  not move
    rollouts.follow(rollout, state, wave, halted_in, deferred_from, shared_at, settled)
                                                  take on the shared copy's state when taking over its lease
    rollouts.confirm_shared(rollout, at)          record once when the shared components were confirmed deployed
    rollouts.targets(rollout_id) / rollouts.target(rollout_id, target)
    rollouts.set_target(rollout_id, target, state, expected, deploy_key=None, verification=None, report=None)
                                                  a guarded change of one target's state
    rollouts.resume_from_observed(rollout_id, target, published, report=None)
                                                  mark a fleet healthy from what it publishes, or say a submit is needed

The rollout key is the digest of (scope, target digest, waves, shared components): the same tested target in the same
order with the same shared components is the same rollout, so a rerun changes nothing. A fleet's deploy is keyed by
stream A (SUB-DOC-10 rev 2 §2), never here: a target records the key A's submit returned. Each write is one IMMEDIATE
transaction. A rollout's change of state is checked
against the version it was read at and a target's against the state it was read in, so a concurrent writer's change
is never overwritten. A report, given as report(run_id) -> line, is written with the change it reports, as a runs row
with Action.OBSERVE and a queued report, so the change and its report commit together, once. Standard library only.
"""

from contextlib import contextmanager
from dataclasses import dataclass
from enum import Enum
import re
import sqlite3
import time

from engineer_journal import Journal
from engineer_plan_model import PlanState
from engineer_plans import checked_name, digest, encoded, loaded
from engineer_rollout_model import (FINAL, PROGRESS, TARGET_FINAL, Role, RolloutState, SharedKind, TargetState)

SHA256 = re.compile(r"[0-9a-f]{64}")
SHARED_PREFIX = "shared:"


# A target's allowed changes. A healthy or skipped target never moves; a held one goes back to where it can resume.
TARGET_ALLOWED = {
    TargetState.PENDING: frozenset({TargetState.STARTED, TargetState.HEALTHY, TargetState.HELD, TargetState.SKIPPED}),
    TargetState.STARTED: frozenset({TargetState.HEALTHY, TargetState.FAILED, TargetState.HELD}),
    TargetState.FAILED: frozenset({TargetState.STARTED, TargetState.HEALTHY, TargetState.HELD}),
    TargetState.HELD: frozenset({TargetState.PENDING, TargetState.STARTED}),
}
# The states a rollout can halt in: those in which a target has been submitted.
HALTABLE = frozenset({RolloutState.CANARY, RolloutState.CANARY_VERIFY, RolloutState.SHARED, RolloutState.COMPAT,
                      RolloutState.ROLLING})


class Resume(str, Enum):
    """What resume_from_observed found for a fleet's target."""
    HEALTHY = "healthy"  # it runs the target and its last check passed: marked healthy without a submit
    SUBMIT = "submit"  # submit it: stream A keys the deploy, so an existing run is returned, never repeated
    HELD = "held"  # held by a control: nothing to do until it is released
    SETTLED = "settled"  # already healthy or skipped


@dataclass(frozen=True)
class Rollout:
    id: int
    key: str
    plan: int
    scope: str
    target_digest: str
    shared: tuple
    waves: tuple
    role: Role
    state: RolloutState
    wave: int
    halted_in: RolloutState | None
    deferred_from: RolloutState | None
    shared_at: int | None
    report_run: int | None
    version: int


@dataclass(frozen=True)
class Target:
    name: str
    state: TargetState
    deploy_key: str | None
    verification: dict | None
    report_run: int | None
    updated: int


def rollout_key(scope, target_digest, waves, shared=()):
    """The rollout's identity: the same tested target, fleet order and shared components are the same rollout."""
    return digest({"scope": scope, "targetDigest": target_digest, "waves": [list(wave) for wave in waves],
                   "shared": list(shared)})


def checked_waves(waves):
    """waves as a tuple of tuples of fleet names: at least one wave, a canary wave of exactly one fleet, no empty
    wave and no fleet twice."""
    if isinstance(waves, (str, bytes)) or not waves:
        raise ValueError("A rollout needs at least one wave")
    checked = []
    for wave in waves:
        if isinstance(wave, (str, bytes)) or not wave:
            raise ValueError("A wave names one or more fleets")
        checked.append(tuple(checked_name(fleet) for fleet in wave))
    fleets = [fleet for wave in checked for fleet in wave]
    if len(checked[0]) != 1:
        raise ValueError("The canary wave names exactly one fleet")
    if len(set(fleets)) != len(fleets) or any(fleet.startswith(SHARED_PREFIX) for fleet in fleets):
        raise ValueError("A fleet appears once, and not as a shared component")
    return tuple(checked)


def checked_shared(shared, fleets):
    """shared as a tuple of {component, kind, host?}: each component once, a vm component hosted by a rollout fleet."""
    checked = []
    for item in shared:
        if not isinstance(item, dict) or not set(item) <= {"component", "kind", "host"}:
            raise ValueError("A shared component is {component, kind, host?}")
        entry = {"component": checked_name(item.get("component")), "kind": SharedKind(item.get("kind")).value}
        if entry["kind"] == SharedKind.VM.value:
            if item.get("host") not in fleets:
                raise ValueError("A vm shared component is hosted by one of the rollout's fleets")
            entry["host"] = item["host"]
        elif "host" in item:
            raise ValueError("A pipeline shared component has no host fleet")
        checked.append(entry)
    if len({entry["component"] for entry in checked}) != len(checked):
        raise ValueError("A shared component appears once")
    return tuple(checked)


def after(state, rollout):
    """The progress state that follows state for rollout: the shared steps only with shared components, and rolling
    waves only after the canary wave."""
    if state is RolloutState.ROLLING and rollout.wave + 1 < len(rollout.waves):
        return RolloutState.ROLLING
    for following in PROGRESS[PROGRESS.index(state) + 1:]:
        if following in (RolloutState.SHARED, RolloutState.COMPAT) and not rollout.shared:
            continue
        if following is RolloutState.ROLLING and len(rollout.waves) < 2:
            continue
        return following
    return None


def moved(rollout, state):
    """What rollout, as read, records after moving to state: (halted_in, deferred_from, wave), or None if it may not
    move there. Halting records the state it halts in and deferring the state it is deferred from, the only states
    each returns to. wave is the index in waves being deployed: the canary is 0, and each move into rolling is the
    next wave."""
    current, halted_in, deferred_from, wave = rollout.state, rollout.halted_in, rollout.deferred_from, rollout.wave
    if current in FINAL:
        return None
    if state in (RolloutState.SUPERSEDED, RolloutState.ABANDONED):
        return halted_in, deferred_from, wave
    if current is RolloutState.DEFERRED:
        return (halted_in, None, wave) if state is deferred_from else None
    if state is RolloutState.DEFERRED:
        return halted_in, current, wave
    if current is RolloutState.HALTED:
        return (None, None, wave) if state is halted_in else None
    if state is RolloutState.HALTED:
        return (current, None, wave) if current in HALTABLE else None
    if state is after(current, rollout):
        return None, None, wave + (state is RolloutState.ROLLING)
    return None


def value(state):
    return None if state is None else state.value


def state_or_none(text):
    return None if text is None else RolloutState(text)


def in_clause(states):
    return f"({','.join('?' * len(states))})", tuple(state.value for state in states)


class PlanUnavailable(ValueError):
    """The selected plan ceased to be ready before rollout creation."""


class RolloutStore:
    def __init__(self, db, clock=time.time):
        self.db, self.clock = db, clock
        self.journal = Journal(db, clock)

    def now(self):
        return int(self.clock())

    @contextmanager
    def write(self):
        """One IMMEDIATE transaction, so each read and write in it happens under SQLite's writer lock."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            yield self.db

    def rollouts(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return [Rollout(row["id"], row["key"], row["plan"], row["scope"], row["target_digest"],
                        tuple(loaded(row["shared"])), tuple(tuple(wave) for wave in loaded(row["waves"])),
                        Role(row["role"]), RolloutState(row["state"]), row["wave"],
                        state_or_none(row["halted_in"]), state_or_none(row["deferred_from"]), row["shared_at"],
                        row["report_run"], row["version"])
                for row in cursor.execute("SELECT * FROM rollouts " + clause, args)]

    def get(self, rollout_id):
        return next(iter(self.rollouts("WHERE id=?", rollout_id)), None)

    def find(self, key):
        return next(iter(self.rollouts("WHERE key=?", key)), None)

    def active(self, scope):
        """The scope's rollout that is not final, if any."""
        states, values = in_clause(FINAL)
        return next(iter(self.rollouts(f"WHERE scope=? AND state NOT IN {states}", scope, *values)), None)

    def write_report(self, scope, observed, cause, report):
        """In the caller's transaction: a runs row for a rollout change and its queued line, report(run_id); its ID."""
        if report is None:
            return None
        return self.journal.write_observation(f"rollout {scope}", observed, cause, report)

    @staticmethod
    def record(db, table, where, key, run):
        """In the caller's transaction, point a changed row at the run that reported its change, if one did."""
        if run is not None:
            db.execute(f"UPDATE {table} SET report_run=? WHERE {where}", (run, *key))

    def report(self, rollout, observed, cause, report):
        """Write report(run_id) for a change of rollout made earlier without one, such as a coordinator's step once
        its publication succeeded, and point the rollout at it."""
        with self.write() as db:
            run = self.write_report(rollout.scope, observed, cause, report)
            self.record(db, "rollouts", "id=?", (rollout.id,), run)
        return run

    def note(self, rollout, observed, cause, report, key, value):
        """In one transaction: write report(run_id), an observation that is not a change of rollout, and put the
        journal status key to value, such as the record that it was reported. The rollout's report_run is left
        alone. Either both are written or neither is."""
        with self.write():
            run = self.write_report(rollout.scope, observed, cause, report)
            self.journal.put_status(key, value)
        return run

    def report_all(self, rollout, reports, key):
        """In one transaction: write each (observed, cause, report(run_id)) for rollout, point the rollout at the last
        one written, and clear the journal status key. Either all are written or none."""
        with self.write() as db:
            for observed, cause, report in reports:
                self.record(db, "rollouts", "id=?", (rollout.id,),
                            self.write_report(rollout.scope, observed, cause, report))
            self.journal.put_status(key, None)

    def intended(self, key):
        row = self.db.execute("SELECT plan FROM rollout_intents WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def reserve(self, key, plan):
        """Keep the original binding across a crash or withdrawal during replacement publication.
        The old rollout remains active until the exchange accepts its successor."""
        with self.write() as db:
            # Bind the observed plan even if withdrawal won the race to this transaction.
            # Readiness is independently required immediately before a write.
            inserted = db.execute("INSERT OR IGNORE INTO rollout_intents (key, plan) VALUES (?, ?)", (key, plan.id))
            return self.intended(key) == plan.id, inserted.rowcount == 1

    def release_rejected(self, key, plan_id):
        """Only for this attempt's new intent after a definitive rejection. Never on uncertain delivery."""
        with self.write() as db:
            db.execute("DELETE FROM rollout_intents WHERE key=? AND plan=?", (key, plan_id))

    def create(self, plan_id, scope, target_digest, waves, shared=(), role=Role.MEMBER, report=None):
        """The rollout for (scope, target_digest, waves, shared), created once from a ready plan whose selected inputs
        have that digest, with a pending target per fleet and per shared component. A new key supersedes the scope's
        rollout in flight, reporting that with report(run_id) if given."""
        scope, role = checked_name(scope), Role(role)
        if not isinstance(target_digest, str) or not SHA256.fullmatch(target_digest):
            raise ValueError("A target digest is a SHA-256 digest")
        waves = checked_waves(waves)
        fleets = [fleet for wave in waves for fleet in wave]
        shared = checked_shared(shared, fleets)
        key = rollout_key(scope, target_digest, waves, shared)
        with self.write() as db:
            if db.execute("SELECT 1 FROM rollouts WHERE key=?", (key,)).fetchone() is None:
                plan = db.execute("SELECT state, selected FROM update_plans WHERE id=?", (plan_id,)).fetchone()
                if plan is None or plan[0] != PlanState.READY.value or digest(loaded(plan[1])) != target_digest:
                    raise PlanUnavailable("A rollout starts from a ready plan with the target's selected inputs")
                states, values = in_clause(FINAL)
                older = db.execute(f"SELECT id FROM rollouts WHERE scope=? AND state NOT IN {states}",
                                   (scope, *values)).fetchone()
                now = self.now()
                if older is not None:
                    db.execute("UPDATE rollouts SET state=?, updated=?, version=version+1 WHERE id=?",
                               (RolloutState.SUPERSEDED.value, now, older[0]))
                    run = self.write_report(scope, RolloutState.SUPERSEDED.value, f"superseded by {key[:12]}", report)
                    self.record(db, "rollouts", "id=?", (older[0],), run)
                rollout_id = db.execute(
                    "INSERT INTO rollouts (key, plan, scope, target_digest, shared, waves, role, state, created, "
                    "updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (key, plan_id, scope, target_digest, encoded(list(shared)), encoded([list(w) for w in waves]),
                     role.value, RolloutState.PLANNED.value, now, now)).lastrowid
                names = [*fleets, *(SHARED_PREFIX + entry["component"] for entry in shared)]
                db.executemany("INSERT INTO rollout_targets (rollout, target, state, updated) VALUES (?, ?, ?, ?)",
                               [(rollout_id, name, TargetState.PENDING.value, now) for name in names])
        return self.find(key)

    def transition(self, rollout, state, report=None):
        """Move rollout, as read, to state if moved() permits it and the rollout has not changed since.
        report(run_id), if given, writes the change's report with it."""
        state = RolloutState(state)
        fields = moved(rollout, state)
        if fields is None:
            return False
        halted_in, deferred_from, wave = fields
        with self.write() as db:
            if not db.execute("UPDATE rollouts SET state=?, halted_in=?, deferred_from=?, wave=?, updated=?, "
                              "version=version+1 WHERE id=? AND version=?",
                              (state.value, value(halted_in), value(deferred_from), wave, self.now(), rollout.id,
                               rollout.version)).rowcount:
                return False
            run = self.write_report(rollout.scope, state.value, f"{rollout.state.value} to {state.value}", report)
            self.record(db, "rollouts", "id=?", (rollout.id,), run)
        return True

    def follow(self, rollout, state, wave, halted_in, deferred_from, shared_at, settled, failed=None):
        """Set rollout, as read and not final, to the shared copy's state, as a lease holder does when it takes over
        from another. settled names the targets the copy shows healthy or skipped; a target only ever moves forward to
        them, so a fleet's own submitted target is never set back. The rollout keeps the role it was created with.
        Version-checked, and reports nothing."""
        settled = {name: TargetState(value) for name, value in settled.items()}
        if rollout.state in FINAL or not set(settled.values()) <= TARGET_FINAL:
            return False
        states, values = in_clause(TARGET_FINAL)
        with self.write() as db:
            if not db.execute("UPDATE rollouts SET state=?, wave=?, halted_in=?, deferred_from=?, shared_at=?, "
                              "updated=?, version=version+1 WHERE id=? AND version=?",
                              (RolloutState(state).value, wave, value(halted_in),
                               value(deferred_from), shared_at, self.now(), rollout.id, rollout.version)).rowcount:
                return False
            db.executemany(f"UPDATE rollout_targets SET state=?, updated=? WHERE rollout=? AND target=? "
                           f"AND state NOT IN {states}",
                           [(target.value, self.now(), rollout.id, name, *values) for name, target in settled.items()])
            for name, result in (failed or {}).items():
                target = self.target(rollout.id, name)
                if (target is not None and target.state not in TARGET_FINAL
                        and target.deploy_key in (None, result["key"])
                        and result["attempt"] >= (target.verification or {}).get("attempt", 0)):
                    imported = {k: result[k] for k in ("attempt", "driftAt") if k in result}
                    seen = target.verification or {}
                    if target.deploy_key == result["key"] and seen.get("attempt") == result["attempt"]:
                        # The same attempt: its local fences stay, never lowered by an older or absent copy.
                        drifts = [at for at in (seen.get("driftAt"), imported.get("driftAt")) if type(at) is int]
                        if drifts:
                            imported["driftAt"] = max(drifts)
                        if type(seen.get("unhealthyAt")) is int:
                            imported["unhealthyAt"] = seen["unhealthyAt"]
                    db.execute("UPDATE rollout_targets SET state=?, deploy_key=?, verification=?, updated=? "
                               "WHERE rollout=? AND target=?",
                               (TargetState.FAILED.value, result["key"], encoded(imported),
                                self.now(), rollout.id, name))
        return True

    def confirm_shared(self, rollout, at, *, published=False):
        """Record when the rollout's shared components were confirmed deployed, once locally or from the shared document."""
        if rollout.state in FINAL or type(at) is not int or (not published and rollout.state is not RolloutState.SHARED):
            return False
        with self.write() as db:
            return db.execute("UPDATE rollouts SET shared_at=?, updated=?, version=version+1 "
                              "WHERE id=? AND version=? AND shared_at IS NULL",
                              (at, self.now(), rollout.id, rollout.version)).rowcount > 0

    def targets(self, rollout_id):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return [Target(row["target"], TargetState(row["state"]), row["deploy_key"], loaded(row["verification"]),
                       row["report_run"], row["updated"])
                for row in cursor.execute("SELECT * FROM rollout_targets WHERE rollout=? ORDER BY rowid",
                                          (rollout_id,))]

    def target(self, rollout_id, name):
        return next((item for item in self.targets(rollout_id) if item.name == name), None)

    def record_failure_retry(self, target, rollout_id, verification):
        """Keep the latest failed attempt without changing state or emitting another halt."""
        states, values = in_clause(FINAL)
        with self.write() as db:
            return db.execute("UPDATE rollout_targets SET verification=?, updated=? WHERE rollout=? AND target=? "
                              "AND state=? AND deploy_key=? AND verification IS ? AND rollout IN "
                              f"(SELECT id FROM rollouts WHERE state NOT IN {states})",
                              (encoded(verification), self.now(), rollout_id, target.name, TargetState.FAILED.value,
                               target.deploy_key, encoded(target.verification), *values)).rowcount > 0

    def note_verification(self, target, rollout_id, verification):
        """Replace a failed or healthy target's local verification as read, without changing its state or reporting
        anything: a canary's private record of what it has observed of its own drift."""
        if target.state not in (TargetState.FAILED, TargetState.HEALTHY):
            return False
        states, values = in_clause(FINAL)
        with self.write() as db:
            return db.execute("UPDATE rollout_targets SET verification=?, updated=? WHERE rollout=? AND target=? "
                              "AND state=? AND deploy_key=? AND verification IS ? AND rollout IN "
                              f"(SELECT id FROM rollouts WHERE state NOT IN {states})",
                              (encoded(verification), self.now(), rollout_id, target.name, target.state.value,
                               target.deploy_key, encoded(target.verification), *values)).rowcount > 0

    def set_target(self, rollout_id, target, state, expected, deploy_key=None, verification=None, report=None):
        """Move a target from expected, the state it was read in, to state, if TARGET_ALLOWED permits it and its
        rollout is not final. deploy_key is the key stream A's submit returned (B never makes one); once recorded it
        is never replaced. report(run_id) writes the change's report with it."""
        state, expected = TargetState(state), TargetState(expected)
        if state not in TARGET_ALLOWED.get(expected, ()):
            return False
        with self.write() as db:
            return self.write_target(db, rollout_id, target, state, expected, deploy_key, verification, report)

    def write_target(self, db, rollout_id, target, state, expected, deploy_key, verification, report):
        states, values = in_clause(FINAL)
        row = db.execute(f"SELECT r.scope, t.deploy_key FROM rollouts r JOIN rollout_targets t ON t.rollout=r.id "
                         f"WHERE r.id=? AND t.target=? AND t.state=? AND r.state NOT IN {states}",
                         (rollout_id, target, expected.value, *values)).fetchone()
        if row is None or deploy_key is not None and row[1] not in (None, deploy_key):
            return False
        db.execute("UPDATE rollout_targets SET state=?, deploy_key=coalesce(deploy_key, ?), "
                   "verification=coalesce(?, verification), updated=? WHERE rollout=? AND target=?",
                   (state.value, deploy_key, encoded(verification), self.now(), rollout_id, target))
        self.record(db, "rollout_targets", "rollout=? AND target=?", (rollout_id, target),
                    self.write_report(row[0], state.value, f"{target} {expected.value} to {state.value}", report))
        return True

    def resume_from_observed(self, rollout_id, target, published, report=None, shared=()):
        """Only before a fleet's first submit, on a non-final rollout: if what the fleet publishes (SUB-DOC-10 §4: components.<name>.running
        and health.ok) shows every fleet-local component of the plan's selected inputs running (fleet_local, leaving
        out shared, the shared components the caller has proven; none by default) and its last check healthy, mark
        the target healthy without a submit. Otherwise a submit is needed, which stream A's own key for the target
        makes idempotent."""
        with self.write() as db:
            row = db.execute("SELECT t.state, p.selected, r.state FROM rollout_targets t JOIN rollouts r ON t.rollout=r.id "
                             "JOIN update_plans p ON p.id=r.plan WHERE r.id=? AND t.target=?",
                             (rollout_id, target)).fetchone()
            if row is None or target.startswith(SHARED_PREFIX):
                raise ValueError("Resume from observed state applies to a fleet target of the rollout")
            state = TargetState(row[0])
            if RolloutState(row[2]) in FINAL or state in TARGET_FINAL:
                return Resume.SETTLED
            if state is TargetState.HELD:
                return Resume.HELD
            local = fleet_local(loaded(row[1]), shared)
            if (state is not TargetState.PENDING or not isinstance(published, dict)
                    or published.get("fleet") != target or not running_target(local, published)):
                return Resume.SUBMIT
            verification = {"at": published["health"].get("at"), "healthy": True,
                            "revisions": {name: published["components"][name]["running"]
                                          for name in local["components"]}}
            changed = self.write_target(db, rollout_id, target, TargetState.HEALTHY, state, None, verification, report)
        return Resume.HEALTHY if changed else Resume.SUBMIT


def fleet_local(selected, shared):
    """What a fleet's own deploy and observation answer for: selected with the rollout's shared components left out,
    as a new dict. A shared component's running revision on a fleet that does not host it may be absent, null or old;
    only its host's deploy (a vm) or the pins pull request (a pipeline) verifies it. selected, its digest and the
    request built from it are never changed. With no component left it is empty, which running_target never passes."""
    names = {item.get("component") for item in shared if isinstance(item, dict)}
    components = selected.get("components") if isinstance(selected, dict) else None
    if not isinstance(components, dict):
        return {"components": {}}
    return {"components": {name: entry for name, entry in components.items() if name not in names}}


def running_target(selected, published):
    """Whether a fleet's published status shows every selected component running its commit, and healthy."""
    try:
        components = selected["components"]
        running = published["components"]
        return bool(components) and published["health"]["ok"] is True and all(
            running[name]["running"] == entry["commit"] for name, entry in components.items())
    except (KeyError, TypeError):
        return False
