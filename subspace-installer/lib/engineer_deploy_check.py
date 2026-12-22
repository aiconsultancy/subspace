"""The check-now settlement (SUB-DOC-10 revision 6 §3 and §5): one check that engineer_deploy_status.check_now
queued is verified without deploying anything, and its §3 result saved once. The timer is
unwired, and the verification is injected (engineer_verify.verify with this attempt's evidence, in a later wiring).

    expected_checks(sites=None, active_work=False) -> frozenset   the check names a complete result holds
    settle(db, check_id, verify, *, expected, clock) -> Outcome
    _settle_collected(db, check_id, collect, *, expected, clock) -> (Outcome, HandBack | None)   in-process handoff

The rules:
- The trusted caller says which checks a complete result holds (expected): BASELINE, the §3 checks
  engineer_verify.verify always gives; "site:*" when there is no site check runner, else one "site:<name>" per
  configured site check; and "active-work" only when the caller adds it (verify does not give it yet).
- Only complete evidence certifies health: every expected check exactly once, all passing, and revisions present.
  A result the verifier had to cut down (truncated) or whose site runner was unavailable ("site:*", always unknown,
  standing for every expected site check) is incomplete: it still settles, never healthy, false if a kept check
  failed, else null, so a large manifest or a missing runner never pins the request. A repeated or unexpected check,
  a passing "site:*" or one beside a named site check, a passing revisions check without revisions, or a health
  that is not exactly what the kept checks show (truncated included: false only with a kept failure) is INVALID.
- verify() returns the §3 result. It is accepted only when current and well formed, with exact plain types (dict
  with str keys, list, str, int, bool or None): at from the request to now, each check {name, ok, observed, at} with
  ok true, false or null and at from the request to the result's at, observed as engineer_verify.observed leaves it
  (bounded, one line, no URL or host), revisions {component: commit} of any count, the whole within
  engineer_verify.RESULT_LIMIT.
  A provider outage or unknown probe stays unknown, never unhealthy. An older or future result is STALE; a malformed
  one, including text that cannot be encoded, INVALID; a verify() that raises UNAVAILABLE. None of those raises or
  writes: the check stays pending.
- The caller's transaction is never touched: a connection already in a transaction is refused (BUSY) before verify()
  and again before the write, without probing, writing or rolling anything back. The write is one IMMEDIATE
  transaction of this function's own: an exact compare-and-set on the pending request (id, run, requested time, no
  verification yet) that writes nothing else of the deploy record and records no hold expiry, begun and ended
  explicitly. Supported connections: the default (legacy) transaction control, isolation_level=None, and on Python
  3.12 or later autocommit=True; autocommit=False is always in a transaction, so BUSY. The changed-row count is read
  with changes() once the UPDATE has completed, so PRAGMA count_changes does not hide it. When nothing changed, the
  row is read again in the same transaction: gone is MISSING, settled is ALREADY, and another run or requested time
  is STALE, none of them writing. Contention, as engineer_journal.contention classifies it, on the read or the write
  is LOCKED, to retry; any other database error propagates. The check keeps the run check_now gave it.
- Reports: check_now queued the run's one report ("requested"). In the same transaction its message becomes the
  result while it is still queued, by Journal.write_update's rule; once sent, it stays as it went.
- _settle_collected is the in-process handoff to the scope verifier.
  collect() is a trusted collector's single batch, Collected(verification, samples): the §3 result and, from the
  same collection, when each sample behind it was gathered ({"checks": {name: time}, "pins": {component: time}}).
  The result is judged as settle judges it, and the samples with it before anything is written: every kept check
  exactly once and pins only for components in the result's revisions, each time an exact integer strictly after
  the request and no later than the at of the check entry that used it (the revisions check for pins); anything
  else is INVALID and the check stays pending. The compare-and-set is settle's own. Only when this call's own write
  commits (SETTLED) does it hand back HandBack(check, run, requested, verification, samples): the request's exact
  identity as it was read and settled, the record saved and a copy of this batch's samples. Every other outcome,
  ALREADY included (another caller settled first, even with equal values), hands back nothing. The samples are never
  stored: the journal, its schema and the public settle, check_now and check_result are unchanged.
- Not delivered here, prerequisites for wiring: evidence collected for this attempt and checked for age (verify()
  stamps the time it ran, not when the evidence was collected); a single settling worker or repeat-safe probes (the
  compare-and-set means one result and report write, not one verification); a report sender that claims and reads
  a message at once (one may send the "requested" text after settlement replaced it), and the already-sent report
  gap (a second report needs a second run); and verifier inputs scoped to the deploy's own configuration.
"""

from enum import Enum
import json
import re
import sqlite3
import time
from typing import NamedTuple

from engineer_config import COMPONENT_NAME
from engineer_journal import contention
from engineer_verify import OBSERVED, RESULT_LIMIT, observed

COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
# The checks engineer_verify.verify always gives (SUB-DOC-10 §3); the site checks depend on the configuration.
BASELINE = frozenset({"revisions", "migrations", "api", "stargate", "irc-signin", "officer-round-trip"})
CHECK_NAME = re.compile(r"(?:[a-z][a-z-]{0,31}|site:(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}|\*))")
CHECKS = 64
RESULT_KEYS = frozenset({"at", "healthy", "revisions", "checks"})
REPORT = {True: "healthy", False: "unhealthy", None: "health unknown"}


class Outcome(str, Enum):
    SETTLED = "settled"  # the result was saved on the pending check
    ALREADY = "already"  # the check is settled, by an earlier attempt or another caller: nothing repeated
    MISSING = "missing"  # no such check (or deleted during the probe), or a journal without deploy checks
    BUSY = "busy"  # the caller's connection is in a transaction: nothing probed, written or rolled back
    LOCKED = "locked"  # another writer holds the journal: nothing written, try again
    UNAVAILABLE = "unavailable"  # verify() raised: nothing saved
    STALE = "stale"  # the result is not of this request's time, or the request changed under it: nothing saved
    INVALID = "invalid"  # the result is malformed: nothing saved


class Collected(NamedTuple):
    """One trusted collection: its §3 result and when each sample behind it was gathered (the module docstring)."""
    verification: object
    samples: object


class HandBack(NamedTuple):
    """What a settlement this call committed hands back: the request it settled and only this batch's evidence."""
    check: int
    run: int
    requested: int
    verification: dict  # the record saved
    samples: dict  # a copy of this batch's samples, {"checks": {...}, "pins": {...}}


def stamp(value):
    return value if type(value) is int and value >= 0 else None


def keys(value, allowed):
    """Whether value is a dict whose keys are exact str and exactly allowed (a set) or within it (a tuple)."""
    if type(value) is not dict or not all(type(key) is str for key in value):
        return False
    return set(value) == allowed if isinstance(allowed, (set, frozenset)) else set(value) <= set(allowed)


def expected_checks(sites=None, active_work=False):
    """The check names a complete result holds: BASELINE, "site:*" without a site check runner (sites None) or
    "site:<name>" for each configured site check, and "active-work" when the caller checks it."""
    names = {"site:*"} if sites is None else {f"site:{name}" for name in sites}
    return frozenset(BASELINE | names | ({"active-work"} if active_work else set()))


def checked(result, requested, now, expected):
    """result as the record to save, Outcome.STALE or Outcome.INVALID; it never raises."""
    try:
        return projected(result, requested, now, expected)
    except (TypeError, ValueError, UnicodeError, RecursionError, KeyError, AttributeError):
        return Outcome.INVALID


def clean(text):
    return (type(text) is str and len(text.encode("utf-8")) <= OBSERVED and observed(text) == text)


def projected(result, requested, now, expected):
    if not keys(result, (*RESULT_KEYS, "truncated")) or not RESULT_KEYS <= set(result):
        return Outcome.INVALID
    at, checks, revisions, truncated = stamp(result["at"]), result["checks"], result["revisions"], result.get(
        "truncated", False)
    if at is None or truncated is not True and "truncated" in result:
        return Outcome.INVALID
    if not requested <= at <= now:
        return Outcome.STALE
    if (not keys(revisions, tuple(revisions) if type(revisions) is dict else ())
            or not all(COMPONENT_NAME.fullmatch(name) and type(commit) is str and COMMIT.fullmatch(commit)
                       for name, commit in revisions.items())
            or type(checks) is not list or not checks or len(checks) > CHECKS + len(BASELINE) + 1):
        return Outcome.INVALID
    kept = []
    for entry in checks:
        if (not keys(entry, {"name", "ok", "observed", "at"}) or type(entry["name"]) is not str
                or not CHECK_NAME.fullmatch(entry["name"]) or type(entry["ok"]) not in (bool, type(None))
                or not clean(entry["observed"]) or stamp(entry["at"]) is None):
            return Outcome.INVALID
        if not requested <= entry["at"] <= at:
            return Outcome.STALE
        kept.append({"name": entry["name"], "ok": entry["ok"], "observed": entry["observed"], "at": entry["at"]})
    names = [entry["name"] for entry in kept]
    by_name = {entry["name"]: entry["ok"] for entry in kept}
    runner_missing = "site:*" in by_name and "site:*" not in expected
    allowed = expected | ({"site:*"} if runner_missing else set())
    if len(set(names)) != len(names) or not set(names) <= allowed:
        return Outcome.INVALID  # A repeated or unexpected check.
    if "site:*" in by_name and any(name.startswith("site:") and name != "site:*" for name in names):
        return Outcome.INVALID  # An unavailable runner gives no site check, cut down or not.
    if by_name.get("site:*", None) is not None or by_name.get("revisions") is True and not revisions and not truncated:
        return Outcome.INVALID  # site:* never passes; a passing revisions check names its revisions.
    sites_covered = runner_missing and all(not name.startswith("site:") or name == "site:*" for name in names)
    complete = not truncated and (set(names) == expected or sites_covered and set(names) == (
        {name for name in expected if not name.startswith("site:")} | {"site:*"}))
    if not truncated and not complete:
        return Outcome.INVALID  # Missing checks the verifier did not say it cut.
    oks = list(by_name.values())
    if False in oks:
        healthy = False
    elif complete and not runner_missing and "site:*" not in by_name and all(ok is True for ok in oks):
        healthy = True
    else:
        healthy = None
    if result["healthy"] is not healthy:
        return Outcome.INVALID  # The verdict is exactly what the kept evidence shows, cut down or not.
    record = {"at": at, "healthy": result["healthy"], "revisions": dict(revisions), "checks": kept,
              **({"truncated": True} if truncated else {})}
    if len(json.dumps(record).encode("utf-8")) > RESULT_LIMIT:
        return Outcome.INVALID
    return record


def pending(db, check_id):
    """(run, requested, verification text) of the check, or None (no such check, or no deploy_checks table)."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deploy_checks'").fetchone():
        return None
    return db.execute("SELECT run, requested, verification FROM deploy_checks WHERE id=?", (check_id,)).fetchone()


def require_expected(expected):
    """Raise ValueError unless expected is a trusted set of check names, BASELINE included (expected_checks)."""
    if (type(expected) is not frozenset or not BASELINE <= expected
            or not all(type(name) is str and CHECK_NAME.fullmatch(name) for name in expected)):
        raise ValueError("expected must be the trusted check names, BASELINE included (expected_checks)")


def settle(db, check_id, verify, *, expected, clock=time.time):
    """Verify check_id and save its §3 result once (the module docstring): where it stopped. expected is the trusted
    caller's set of check names (expected_checks)."""
    return settled(db, check_id, verify, expected, clock)[0]


def _settle_collected(db, check_id, collect, *, expected, clock=time.time):
    """(Outcome, HandBack or None) for one trusted collection (the module docstring); a private, in-process handoff."""
    batch = []

    def verify():
        found = collect()
        if type(found) is not Collected:
            raise TypeError("collect() gives one Collected batch")
        batch.append(found)
        return found.verification
    outcome, settlement = settled(db, check_id, verify, expected, clock,
                                  accept=lambda record, requested: sampled(batch[0].samples, record, requested))
    return outcome, settlement and HandBack(check_id, *settlement)


def sampled(samples, record, requested):
    """A copy of samples if they are this record's (the module docstring), else None."""
    if not keys(samples, {"checks", "pins"}):
        return None
    used = {entry["name"]: entry["at"] for entry in record["checks"]}
    checks, pins = samples["checks"], samples["pins"]
    if not keys(checks, set(used)) or not keys(pins, tuple(record["revisions"])):
        return None  # Every kept check exactly once; pins only for the result's revisions.
    times = [(time, used[name]) for name, time in checks.items()]
    times += [(time, used.get("revisions")) for time in pins.values()]
    if not all(stamp(time) is not None and limit is not None and requested < time <= limit for time, limit in times):
        return None  # Gathered after the request, and before the check entry that used it.
    return {"checks": dict(checks), "pins": dict(pins)}


def settled(db, check_id, verify, expected, clock, accept=None):
    """(Outcome, (run, requested, record, accepted) or None): settle's steps, and what it saved when it committed.
    accept(record, requested), when given, must take the judged record before anything is written (else INVALID)."""
    require_expected(expected)
    if db.in_transaction:
        return Outcome.BUSY, None  # The caller's own transaction: never probed under it, written into or rolled back.
    try:
        found = pending(db, check_id)
    except sqlite3.OperationalError as error:
        if contention(error):
            return Outcome.LOCKED, None
        raise
    if found is None:
        return Outcome.MISSING, None
    run, requested, saved = found
    if saved is not None:
        return Outcome.ALREADY, None
    try:
        result = verify()
    except Exception:  # noqa: BLE001 - an injected verification: one that raised has no result
        return Outcome.UNAVAILABLE, None
    record = checked(result, requested, int(clock()), expected)
    if isinstance(record, Outcome):
        return record, None
    accepted = None if accept is None else accept(record, requested)
    if accept is not None and accepted is None:
        return Outcome.INVALID, None
    if db.in_transaction:
        return Outcome.BUSY, None  # verify() left a transaction open on this connection: it stays the caller's.
    outcome = save(db, check_id, run, requested, record)
    return outcome, (run, requested, record, accepted) if outcome is Outcome.SETTLED else None


def save(db, check_id, run, requested, record):
    """The compare-and-set in a transaction this function begins and ends itself, explicitly, so it neither relies on
    nor disturbs the connection's transaction handling (the module docstring lists the supported connections)."""
    text = json.dumps(record, sort_keys=True, separators=(",", ":"))
    try:
        db.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as error:
        if contention(error):
            return Outcome.LOCKED
        raise
    try:
        db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=? AND run=? AND requested=? "
                   "AND verification IS NULL", (record["at"], text, check_id, run, requested)).fetchall()
        changed = db.execute("SELECT changes()").fetchone()[0]  # Completed above: count_changes cannot hide it.
        if changed == 1:
            outcome = Outcome.SETTLED
            # Journal.write_update's rule for a report, without rewriting the run check_now recorded.
            db.execute("UPDATE reports SET message=? WHERE run=? AND state='queued'",
                       (f"Engineer #{run}: deploy check {check_id} {REPORT[record['healthy']]}", run)).fetchall()
        else:
            outcome = lost(db.execute("SELECT run, requested, verification FROM deploy_checks WHERE id=?",
                                      (check_id,)).fetchone(), run, requested)
        db.execute("COMMIT" if changed == 1 else "ROLLBACK")
    except BaseException as error:
        if db.in_transaction:
            db.execute("ROLLBACK")  # Only this function's own transaction: it began idle.
        if isinstance(error, sqlite3.OperationalError) and contention(error):
            return Outcome.LOCKED
        raise
    return outcome


def lost(row, run, requested):
    """Why the compare-and-set changed nothing, from the row as it is now."""
    if row is None:
        return Outcome.MISSING  # Deleted meanwhile.
    if (row[0], row[1]) != (run, requested):
        return Outcome.STALE  # Another request under this ID: the result was not of its time.
    return Outcome.ALREADY  # Settled meanwhile by another caller: its result stands.
