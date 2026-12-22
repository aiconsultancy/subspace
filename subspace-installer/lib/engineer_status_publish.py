"""The Engineer status the Fleet Console shows (SUB-DOC-11 §5), built from the SUB-DOC-10 §4 snapshot. The installed
repair pass can also publish this redacted document to the gateway's dedicated directory.
The gateway never opens the journal.

    document = projected(deploy, *, now, rollout=None, next_update=None, reports=None,
                         health_max_age=HEALTH_MAX_AGE)                       pure: values in, document out
    document = gathered(db, config=None, *, clock, rollout=None)             reads only, then projected

projected rebuilds every field from an allow-list: only short names, commits, digests, states from a fixed set,
counts and times are kept, so fields the snapshot or a caller adds, and free text in known fields (failure detail,
output), are dropped. Names that look like URLs, hostnames, IP addresses or ports, whole or in any colon-separated
part (host:port), are dropped too; that is a filter on the shapes it knows, not a guarantee about every secret a
producer might put in a name. Any JSON-shaped value is accepted: one out of its type or bounds takes its unknown
form (null, {} or []) instead of failing the document, and the count of values dropped that way is in `redacted`.
Maps and lists are read only up to ITEMS entries. The JSON is at most DOCUMENT_LIMIT bytes: entries are cut one at a
time from whichever list or map is then largest, so a long history goes before the components, and `truncated` says
so.

Health is honest about what it does not know (`health.state`): `ok` only for a passing result with an explicit list
of failing checks that is empty and had nothing dropped, whose time is neither in the future nor older than
health_max_age seconds; `failing` when a check failed; `stale` when the last pass is older; `unknown` otherwise,
including a time in the future and a snapshot that could not be read (`error`). `health.ok` repeats that state,
never the input's flag: true only for `ok`, false only for `failing`, else null. Labels in `failing` never establish
success. This is presentation for the Fleet Console only, not a verification or canary interface: a rollout gate
reads A's own verification. HEALTH_MAX_AGE is provisional, not derived from the repair pass cadence; a caller that
knows the cadence passes health_max_age.

The document, version 1 (every field always present; a renderer ignores fields it does not know):

    version            1
    at                 the time the document was built (epoch seconds)
    error              null | "snapshot-unavailable" (the §4 snapshot could not be read)
                       | "snapshot-invalid" (it was not a JSON object)
    fleet              name | null
    components         {name: {running, desired, proposed: commit | null, drift: "none" | "drift" | "unknown"}}
    health             {state: "ok" | "failing" | "stale" | "unknown", at: time | null,
                        ok: true (state ok) | false (state failing) | null, failing: [name]}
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
    redacted           values dropped (the Projection class says exactly which are counted)
    truncated          whether lists or maps were cut to fit DOCUMENT_LIMIT

Standard library only.
"""

from contextlib import closing
from itertools import islice
import os
import stat
import sys
import json
import re
import sqlite3
import time

from durable_file import write_durable
from engineer_model import STATE
import installer_io
from engineer_deploy_model import DeployState, Failure
import engineer_deploy_status as deploy_status
from engineer_plan_model import PlanState
from engineer_plans import PlanStore
from engineer_rollout_model import Role, RolloutState, TargetState
from engineer_status_names import disclosable

VERSION = 1
DOCUMENT_LIMIT = 16 * 1024  # bytes of the document's JSON
HEALTH_MAX_AGE = 30 * 60  # seconds a passing health result stays current; provisional (the module docstring)
LARGEST = 2**63 - 1
ITEMS = 64  # entries in any map or list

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
    """One document's build. Of the fields it inspects, it counts in `redacted`, once each: a value present but out of
    its type or bounds; an explicit null where a value is required (a required field, or any list member or map
    value); a record it drops because a required field is omitted, once for the record however many are omitted, and
    only when none of the record's own fields was already counted; and each entry past ITEMS in a list or map. An
    omitted field, a null in a nullable field, a whole absent input and a field it does not read are never counted.
    Entries cut later to fit DOCUMENT_LIMIT are not counted here; `truncated` reports them."""

    def __init__(self, *, gateway=False):
        self.gateway = gateway
        self.redacted = 0

    def drop(self, value, unknown=None):
        if value is not None:
            self.redacted += 1
        return unknown

    def field(self, record, key, required=False):
        """record[key], or None when it is omitted; an explicit null in a required field is counted."""
        value = record.get(key)
        if value is None and required and key in record:
            self.redacted += 1
        return value

    def member(self, value):
        """A list member or map value, where null is never allowed: counted, and given as None."""
        if value is None:
            self.redacted += 1
        return value

    def record(self, value, build):
        """build(value) for a dict, None otherwise. When build gives None (the record is dropped), the record is
        counted once, unless one of its fields already was."""
        if not isinstance(value, dict):
            return self.drop(value)
        before = self.redacted
        result = build(value)
        if result is None and self.redacted == before:
            self.redacted += 1
        return result

    def name(self, value):
        # The gateway schema does not accept dots, even in otherwise safe aliases.
        return value if disclosable(value) and (not self.gateway or "." not in value) else self.drop(value)

    def digest(self, value):
        return value if isinstance(value, str) and DIGEST.fullmatch(value) else self.drop(value)

    def count(self, value):
        return value if type(value) is int and 0 <= value <= LARGEST else self.drop(value)

    def flag(self, value):
        return value if type(value) is bool else self.drop(value)

    def one_of(self, value, allowed, unknown=None):
        return value if isinstance(value, str) and value in allowed else self.drop(value, unknown)

    def mapping(self, value):
        return value if isinstance(value, dict) else self.drop(value, {})

    def entries(self, value):
        """At most ITEMS of a map's (key, value) pairs, in its own order, without reading the rest."""
        value = self.mapping(value)
        if len(value) > ITEMS:
            self.redacted += len(value) - ITEMS
        return list(islice(value.items(), ITEMS))

    def items(self, value):
        if not isinstance(value, list):
            return self.drop(value, [])
        if len(value) > ITEMS:
            self.redacted += len(value) - ITEMS
        return value[:ITEMS]

    def names(self, value):
        return [name for name in (self.name(self.member(item)) for item in self.items(value)) if name is not None]

    def component(self, value):
        value = self.mapping(self.member(value))
        return {"running": self.digest(value.get("running")), "desired": self.digest(value.get("desired")),
                "proposed": self.digest(value.get("proposed")),
                "drift": self.one_of(self.field(value, "drift", required=True), DRIFT, "unknown")}

    def components(self, value):
        found = {}
        for key, report in self.entries(value):
            name = self.name(key)
            if name is not None:
                found[name] = self.component(report)
        return dict(sorted(found.items()))

    def health(self, value, now, max_age):
        value = self.mapping(value)
        raw = self.field(value, "failing", required=True)
        at, ok, failing = self.count(value.get("at")), self.flag(value.get("ok")), self.names(raw)
        # A pass is vouched for only with an explicit list of failing checks, every one of them a kept name.
        dropped = not isinstance(raw, list) or len(failing) != len(raw)
        if at is None or at > now:
            state = "unknown"  # no time, or one from the future: nothing to vouch for
        elif ok is False or failing:
            state = "failing"
        elif now - at > max_age:
            state = "stale"
        elif ok is True and not dropped:
            state = "ok"
        else:
            state = "unknown"  # not known to pass, or something in it was dropped
        # ok repeats the state for a reader of the flag alone: true only when verified, never the raw input.
        shown = {"ok": True, "failing": False}.get(state)
        return {"state": state, "at": at, "ok": shown, "failing": failing}

    def required(self, value, fields):
        """{field: check(value[field])} when every field is valid, else None; explicit nulls are counted."""
        kept = {field: check(self.field(value, field, required=True)) for field, check in fields.items()}
        return None if None in kept.values() else kept

    def run(self, value, *times):
        """A run with its id, key and state, and the named nullable time fields; None unless all three are valid."""
        def build(value):
            run = self.required(value, {"id": self.count, "key": self.digest,
                                        "state": lambda state: self.one_of(state, DEPLOY_STATES)})
            return run and {**run, **{field: self.count(value.get(field)) for field in times}}

        return self.record(value, build)

    def last_run(self, value):
        run = self.run(value, "at")
        if run is not None:  # value is then a dict
            run = {**run, "failure": self.one_of(value.get("failure"), FAILURES)}
        return run

    def runs(self, value):
        return [run for run in (self.run(self.member(item), "at") for item in self.items(value)) if run is not None]

    def holds(self, value):
        fields = {"targetDigest": self.digest, "failures": self.count, "nextAllowed": self.count}
        holds = (self.record(self.member(item), lambda item: self.required(item, fields)) for item in self.items(value))
        return [hold for hold in holds if hold is not None]

    def window(self, value):
        value = self.mapping(value)
        return {"open": self.flag(self.field(value, "open", required=True)), "next": self.count(value.get("next"))}

    def paused(self, value):
        def build(value):
            by = self.one_of(self.field(value, "by", required=True), PAUSED_BY)
            return None if by is None else {"by": by, "until": self.count(value.get("until"))}

        return self.record(value, build)

    def rollout(self, value):
        fields = {"key": self.digest, "state": lambda state: self.one_of(state, ROLLOUT_STATES),
                  "wave": self.count, "role": lambda role: self.one_of(role, ROLES)}
        target_fields = {"target": self.name, "state": lambda state: self.one_of(state, TARGET_STATES)}

        def build(value):
            rollout = self.required(value, fields)
            if rollout is None:
                return None
            targets = (self.record(self.member(item), lambda item: self.required(item, target_fields))
                       for item in self.items(self.field(value, "targets", required=True)))
            return {**rollout, "targets": [target for target in targets if target is not None]}

        return self.record(value, build)

    def next_update(self, value):
        fields = {"plan": self.count, "state": lambda state: self.one_of(state, PLAN_STATES)}
        return self.record(value, lambda value: self.required(value, fields))

    def reports(self, value):
        # A missing count makes the summary null, never a guessed 0.
        return self.record(value, lambda value: self.required(value, {"queued": self.count, "uncertain": self.count}))


def encoded(document):
    """The document's one canonical serialisation: compact JSON as UTF-8 bytes. DOCUMENT_LIMIT counts these bytes,
    so a consumer that publishes the document sends exactly them."""
    return json.dumps(document, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def size(value):
    return len(encoded(value))


def collections(document):
    """The document's lists and maps that may be cut, in a fixed order that breaks ties."""
    return (document["recent"], document["releaseHolds"], document["pendingDecisions"],
            (document["rollout"] or {}).get("targets") or [], document["health"]["failing"], document["components"])


def fitted(document):
    """document, cut until its JSON fits DOCUMENT_LIMIT: one entry at a time from the collection that is largest
    in bytes then, the earliest in collections() on a tie, so a long history goes before the components."""
    while size(document) > DOCUMENT_LIMIT:
        candidates = [part for part in collections(document) if part]
        if not candidates:
            break
        part = max(candidates, key=size)  # max keeps the first of equal sizes
        document["truncated"] = True
        if isinstance(part, dict):
            part.popitem()
        else:
            part.pop()
    return document


def projected(deploy, *, now, rollout=None, next_update=None, reports=None, health_max_age=HEALTH_MAX_AGE, gateway=False):
    """The version-1 document (the module docstring) from a §4 snapshot, or None when it could not be read, and the
    rollout, plan and report summaries. Any JSON-shaped value is accepted: a malformed one is dropped, not raised."""
    now = int(now)
    build = Projection(gateway=gateway)
    if deploy is None:
        snapshot, error = {}, "snapshot-unavailable"
    elif isinstance(deploy, dict):
        snapshot, error = deploy, None
    else:
        snapshot, error = build.drop(deploy, {}), "snapshot-invalid"
    document = {
        "version": VERSION,
        "at": now,
        "error": error,
        "fleet": build.name(snapshot.get("fleet")),
        "components": build.components(build.field(snapshot, "components", required=True)),
        "health": build.health(build.field(snapshot, "health", required=True), now, health_max_age),
        "activeRun": build.run(snapshot.get("activeRun"), "since"),
        "lastRun": build.last_run(snapshot.get("lastRun")),
        "recent": build.runs(build.field(snapshot, "recent", required=True)),
        "releaseHolds": build.holds(build.field(snapshot, "releaseHolds", required=True)),
        "window": build.window(build.field(snapshot, "window", required=True)),
        "paused": build.paused(snapshot.get("paused")),
        "pendingDecisions": build.names(build.field(snapshot, "pendingDecisions", required=True)),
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


def gathered(db, config=None, *, clock=time.time, rollout=None, gateway=False):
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
    return projected(deploy, now=clock(), rollout=rollout, next_update=update, reports=reports, gateway=gateway)


def publish(database, group, *, directory=STATE / "engineer-status", config=None, clock=time.time):
    """The installer owns the parent. Only the Engineer writes, serialised by check.lock."""
    info = directory.lstat()
    if (type(group) is not int or group <= 0 or info.st_uid != os.geteuid() or info.st_gid != group
            or not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o2750
            or installer_io.has_access_acl(directory)):
        raise ValueError("Invalid status directory")
    try:
        os.getxattr(directory, "system.posix_acl_default", follow_symlinks=False)
    except OSError as error:
        if error.errno not in installer_io.NO_XATTRS:
            raise
    else:
        raise ValueError("Unexpected inherited permissions")
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.execute("BEGIN")
        document = gathered(db, config, clock=clock, gateway=True)
    write_durable(directory / "status.json", encoded(document).decode("utf-8"), 0o640)


def after_pass(config):
    """A missing or stale display never prevents the next repair pass."""
    if config.status_group is not None:
        try:
            publish(config.database, config.status_group)
        except Exception as error:  # noqa: BLE001 - never include journal details or paths in the diagnostic
            print(f"Engineer status publication unavailable ({type(error).__name__})", file=sys.stderr)
