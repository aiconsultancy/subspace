"""The Engineer status the Fleet Console shows (SUB-DOC-11 §5), built from the SUB-DOC-10 §4 snapshot. This module
only builds the document; it writes no file, opens no socket and grants no access.

    document = projected(deploy, *, now, rollout=None, next_update=None, reports=None)   pure: values in, document out
    document = gathered(db, config=None, *, clock, rollout=None)                          reads only, then projected

projected rebuilds every field from an allow-list, so nothing the snapshot or a caller adds reaches the document:
no raw output, failure text, secrets, URLs or hostnames, only short names, commits, digests, states, counts and
times. A value out of its type or bounds takes its unknown form (null, {} or []) instead of failing the document, and
the count of values dropped that way is in `redacted`. The JSON is at most DOCUMENT_LIMIT bytes: the longest lists
are cut first, and `truncated` says so.

Health is honest about what it does not know (`health.state`): `ok` only for a passing, consistent result at most
HEALTH_MAX_AGE seconds old; `failing` when a check failed; `stale` when the last pass is older; `unknown` otherwise,
including a snapshot that could not be read (`error`).

The document, version 1 (every field always present; a renderer ignores fields it does not know):

    version            1
    at                 the time the document was built (epoch seconds)
    error              null | "snapshot-unavailable" (the §4 snapshot could not be read)
    fleet              name | null
    components         {name: {running, desired, proposed: commit | null, drift: "none" | "drift" | "unknown"}}
    health             {state: "ok" | "failing" | "stale" | "unknown", at: time | null, ok: bool | null,
                        failing: [name]}
    activeRun          {id, key, state, since: time | null} | null
    lastRun            {id, key, state, failure: "config" | "health" | "migration" | "apply" | "outside" | null,
                        at: time | null} | null
    recent             [{id, key, state, at}], newest first
    releaseHolds       [{targetDigest, failures, nextAllowed}]
    window             {open: bool | null, next: time | null}
    paused             {by: "control" | "window", until: time | null} | null
    pendingDecisions   [decision identifier]
    rollout            {key, state, wave, role, targets: [{target, state}]} | null
    nextUpdate         {plan, state} | null
    reports            {queued, uncertain} | null
    redacted           values dropped for being out of type or bounds
    truncated          whether lists were cut to fit DOCUMENT_LIMIT

Standard library only.
"""

import json
import re
import sqlite3
import time

from engineer_deploy_model import DeployState, Failure
import engineer_deploy_status as deploy_status
from engineer_plan_model import PlanState
from engineer_plans import PlanStore
from engineer_rollout_model import Role, RolloutState, TargetState

VERSION = 1
DOCUMENT_LIMIT = 16 * 1024  # bytes of the document's JSON
HEALTH_MAX_AGE = 30 * 60  # seconds a passing health result stays current
LARGEST = 2**63 - 1
ITEMS = 64  # entries in any map or list

# A name: a fleet, component, check, rollout target or decision. Never a URL, address or hostname.
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*(?:[.:][A-Za-z0-9_-]+)*")
NAME_BYTES = 64
HOSTNAME = re.compile(r"(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}")
ADDRESS = re.compile(r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){2,7}")  # IPv4 or IPv6
DIGEST = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
DRIFT = frozenset({"none", "drift", "unknown"})
DEPLOY_STATES = frozenset(state.value for state in DeployState)
FAILURES = frozenset(failure.value for failure in Failure)
PLAN_STATES = frozenset(state.value for state in PlanState)
ROLLOUT_STATES = frozenset(state.value for state in RolloutState)
ROLES = frozenset(role.value for role in Role)
TARGET_STATES = frozenset(state.value for state in TargetState)
PAUSED_BY = frozenset({"control", "window"})


class Projection:
    """One document's build: counts every value it drops."""

    def __init__(self):
        self.redacted = 0

    def drop(self, value, unknown=None):
        if value is not None:
            self.redacted += 1
        return unknown

    def name(self, value):
        ok = (isinstance(value, str) and len(value.encode()) <= NAME_BYTES and NAME.fullmatch(value)
              and not HOSTNAME.fullmatch(value) and not ADDRESS.fullmatch(value))
        return value if ok else self.drop(value)

    def digest(self, value):
        return value if isinstance(value, str) and DIGEST.fullmatch(value) else self.drop(value)

    def count(self, value):
        return value if type(value) is int and 0 <= value <= LARGEST else self.drop(value)

    def flag(self, value):
        return value if type(value) is bool else self.drop(value)

    def one_of(self, value, allowed):
        return value if isinstance(value, str) and value in allowed else self.drop(value)

    def mapping(self, value):
        return value if isinstance(value, dict) else self.drop(value, {})

    def items(self, value):
        if not isinstance(value, list):
            return self.drop(value, [])
        if len(value) > ITEMS:
            self.redacted += len(value) - ITEMS
        return value[:ITEMS]

    def names(self, value):
        return [name for name in (self.name(item) for item in self.items(value)) if name is not None]

    def component(self, value):
        value = self.mapping(value)
        drift = value.get("drift")
        return {"running": self.digest(value.get("running")), "desired": self.digest(value.get("desired")),
                "proposed": self.digest(value.get("proposed")),
                "drift": drift if drift in DRIFT else self.drop(drift, "unknown")}

    def components(self, value):
        found = {}
        for key, report in sorted(self.mapping(value).items(), key=lambda item: str(item[0])):
            name = self.name(key)
            if name is not None and len(found) < ITEMS:
                found[name] = self.component(report)
            elif name is not None:
                self.redacted += 1
        return found

    def health(self, value, now):
        value = self.mapping(value)
        at, ok, failing = self.count(value.get("at")), self.flag(value.get("ok")), self.names(value.get("failing"))
        if at is None:
            state = "unknown"
        elif ok is False or failing:
            state = "failing"
        elif now - at > HEALTH_MAX_AGE:
            state = "stale"
        elif ok is True:
            state = "ok"
        else:
            state = "unknown"
        return {"state": state, "at": at, "ok": ok, "failing": failing}

    def run(self, value, *times):
        """A run with its id, key and state, and the named time fields; null unless all three are valid."""
        if value is None:
            return None
        value = self.mapping(value)
        run = {"id": self.count(value.get("id")), "key": self.digest(value.get("key")),
               "state": self.one_of(value.get("state"), DEPLOY_STATES)}
        if None in run.values():
            return self.drop(value)
        return {**run, **{field: self.count(value.get(field)) for field in times}}

    def last_run(self, value):
        run = self.run(value, "at")
        if run is not None:
            run = {**run, "failure": self.one_of(value.get("failure"), FAILURES)}
        return run

    def runs(self, value):
        return [run for run in (self.run(item, "at") for item in self.items(value)) if run is not None]

    def holds(self, value):
        holds = []
        for item in self.items(value):
            item = self.mapping(item)
            hold = {"targetDigest": self.digest(item.get("targetDigest")), "failures": self.count(item.get("failures")),
                    "nextAllowed": self.count(item.get("nextAllowed"))}
            if None not in hold.values():
                holds.append(hold)
        return holds

    def window(self, value):
        value = self.mapping(value)
        return {"open": self.flag(value.get("open")), "next": self.count(value.get("next"))}

    def paused(self, value):
        if value is None:
            return None
        value = self.mapping(value)
        by = self.one_of(value.get("by"), PAUSED_BY)
        return None if by is None else {"by": by, "until": self.count(value.get("until"))}

    def rollout(self, value):
        if value is None:
            return None
        value = self.mapping(value)
        rollout = {"key": self.digest(value.get("key")), "state": self.one_of(value.get("state"), ROLLOUT_STATES),
                   "wave": self.count(value.get("wave")), "role": self.one_of(value.get("role"), ROLES)}
        if None in rollout.values():
            return self.drop(value)
        targets = []
        for item in self.items(value.get("targets")):
            item = self.mapping(item)
            target = {"target": self.name(item.get("target")),
                      "state": self.one_of(item.get("state"), TARGET_STATES)}
            if None not in target.values():
                targets.append(target)
        return {**rollout, "targets": targets}

    def next_update(self, value):
        if value is None:
            return None
        value = self.mapping(value)
        update = {"plan": self.count(value.get("plan")), "state": self.one_of(value.get("state"), PLAN_STATES)}
        return self.drop(value) if None in update.values() else update

    def reports(self, value):
        if value is None:
            return None
        value = self.mapping(value)
        return {field: self.count(value.get(field, 0)) or 0 for field in ("queued", "uncertain")}


def size(document):
    return len(json.dumps(document, separators=(",", ":")).encode())


def fitted(document):
    """document, with its longest lists cut until its JSON fits DOCUMENT_LIMIT."""
    cuts = (lambda d: d["components"], lambda d: d["recent"], lambda d: d["releaseHolds"],
            lambda d: d["pendingDecisions"], lambda d: (d["rollout"] or {}).get("targets"),
            lambda d: d["health"]["failing"])
    for cut in cuts:
        while size(document) > DOCUMENT_LIMIT and cut(document):
            document["truncated"] = True
            part = cut(document)
            if isinstance(part, dict):
                part.popitem()
            else:
                part.pop()
    return document


def projected(deploy, *, now, rollout=None, next_update=None, reports=None):
    """The version-1 document (the module docstring) from a §4 snapshot, or None when it could not be read, and the
    rollout, plan and report summaries. It never fails on a malformed value; it drops it."""
    now = int(now)
    build = Projection()
    snapshot = build.mapping(deploy) if deploy is not None else {}
    document = {
        "version": VERSION,
        "at": now,
        "error": None if deploy is not None else "snapshot-unavailable",
        "fleet": build.name(snapshot.get("fleet")),
        "components": build.components(snapshot.get("components")),
        "health": build.health(snapshot.get("health"), now),
        "activeRun": build.run(snapshot.get("activeRun"), "since"),
        "lastRun": build.last_run(snapshot.get("lastRun")),
        "recent": build.runs(snapshot.get("recent")),
        "releaseHolds": build.holds(snapshot.get("releaseHolds")),
        "window": build.window(snapshot.get("window")),
        "paused": build.paused(snapshot.get("paused")),
        "pendingDecisions": build.names(snapshot.get("pendingDecisions")),
        "rollout": build.rollout(rollout),
        "nextUpdate": build.next_update(next_update),
        "reports": build.reports(reports),
        "redacted": 0,
        "truncated": False,
    }
    document["redacted"] = build.redacted
    return fitted(document)


def next_update(db, clock):
    """{plan, state} of the plan in flight, else the oldest queued one, or None (no plan tables, or no plan)."""
    plans = PlanStore.reader(db, clock)
    unfinished = plans.unfinished() if plans else []
    in_flight = [plan for plan in unfinished if plan.state is not PlanState.QUEUED]
    plan = next(iter(in_flight or unfinished), None)
    return plan and {"plan": plan.id, "state": plan.state.value}


def report_counts(db):
    """{queued, uncertain} reports waiting to be sent, or None before the journal has a reports table."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").fetchone():
        return None
    counts = dict(db.execute(
        "SELECT state, COUNT(*) FROM reports WHERE state IN ('queued', 'uncertain') GROUP BY state"))
    return {"queued": counts.get("queued", 0), "uncertain": counts.get("uncertain", 0)}


def gathered(db, config=None, *, clock=time.time, rollout=None):
    """The document from this VM's journal: A's §4 snapshot, the plan in flight and the report counts. It only reads.
    A journal without some of those tables gives their unknown form; one A's snapshot cannot read gives `error`. The
    rollout summary comes from the caller: this module reads no rollout state."""
    try:
        deploy = deploy_status.snapshot(db, config, clock=clock)
    except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, AttributeError):
        deploy = None
    try:
        update = next_update(db, clock)
    except (sqlite3.Error, ValueError, TypeError, KeyError):
        update = None
    try:
        reports = report_counts(db)
    except sqlite3.Error:
        reports = None
    return projected(deploy, now=clock(), rollout=rollout, next_update=update, reports=reports)
