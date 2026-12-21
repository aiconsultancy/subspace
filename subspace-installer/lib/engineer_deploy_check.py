"""The check-now settlement (SUB-DOC-10 revision 6 §3 and §5): one check that engineer_deploy_status.check_now
queued is verified without deploying anything, and its §3 result saved once. Nothing calls it outside tests: it is
unwired, and the verification is injected (engineer_verify.verify with this attempt's evidence, in a later wiring).

    settle(db, check_id, verify, *, clock) -> Outcome

The rules:
- Only a pending check (no verification yet) is verified: a settled one is never verified again, so a retry, a
  second caller or a reopened journal repeats nothing.
- verify() runs outside any transaction and returns the §3 result. It is accepted only when it is current and well
  formed (Settled): at is a time from the request to now, checks are a bounded list of {name, ok, observed, at}
  with ok true, false or null and observed already clean (engineer_verify.observed leaves it unchanged), revisions
  are {component: commit}, healthy agrees with the checks (false if any failed, true only if all passed, else null)
  and the whole fits engineer_verify.RESULT_LIMIT. A provider outage or any unknown probe stays unknown
  (healthy null), never unhealthy. An older or future result is STALE and a malformed one INVALID; a verify() that
  raises is UNAVAILABLE. None of those writes anything: the check stays pending for a later attempt.
- The result is saved with an exact compare-and-set on the pending request (its id, run and requested time, and no
  verification yet), in one IMMEDIATE transaction that writes nothing else of the deploy record and records no hold
  expiry. The check keeps the run check_now gave it, so the result is found by that run.
- Reports: check_now queued the run's one report ("requested"); a run has at most one report. In the same
  transaction its message becomes the result while it is still queued, by Journal.write_update's rule for a report
  (the runs row is left as check_now wrote it); once it was sent, it stays as it went and the result is not reported
  again. That is a gap of the existing report model, not filled here: a second report would need a second run,
  which would break the check's run.
"""

from enum import Enum
import json
import re
import time

import engineer_deploys as deploys
from engineer_config import COMPONENT_NAME
from engineer_verify import OBSERVED, RESULT_LIMIT, observed

COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
CHECK_NAME = re.compile(r"(?:[a-z][a-z-]{0,31}|site:(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}|\*))")
CHECKS = 64
RESULT_KEYS = frozenset({"at", "healthy", "revisions", "checks"})
REPORT = {True: "healthy", False: "unhealthy", None: "health unknown"}


class Outcome(str, Enum):
    SETTLED = "settled"  # the result was saved on the pending check
    ALREADY = "already"  # the check is settled, by an earlier attempt or another caller: nothing repeated
    MISSING = "missing"  # no such check, or a journal without deploy checks
    UNAVAILABLE = "unavailable"  # verify() raised: nothing saved
    STALE = "stale"  # the result is not of this request's time: nothing saved
    INVALID = "invalid"  # the result is malformed: nothing saved


def stamp(value):
    return value if type(value) is int and value >= 0 else None


def checked(result, requested, now):
    """result as the record to save, Outcome.STALE or Outcome.INVALID."""
    if not isinstance(result, dict) or not RESULT_KEYS <= set(result) <= RESULT_KEYS | {"truncated"}:
        return Outcome.INVALID
    at, checks, revisions = stamp(result["at"]), result["checks"], result["revisions"]
    if at is None:
        return Outcome.INVALID
    if not requested <= at <= now:
        return Outcome.STALE
    if (not isinstance(revisions, dict) or len(revisions) > CHECKS
            or not all(type(name) is str and COMPONENT_NAME.fullmatch(name) and type(commit) is str
                       and COMMIT.fullmatch(commit) for name, commit in revisions.items())
            or not isinstance(checks, list) or not checks or len(checks) > CHECKS
            or "truncated" in result and result["truncated"] is not True):
        return Outcome.INVALID
    for check in checks:
        if (not isinstance(check, dict) or set(check) != {"name", "ok", "observed", "at"}
                or not (type(check["name"]) is str and CHECK_NAME.fullmatch(check["name"]))
                or type(check["ok"]) not in (bool, type(None))
                or type(check["observed"]) is not str or len(check["observed"].encode()) > OBSERVED
                or observed(check["observed"]) != check["observed"]):
            return Outcome.INVALID
        if stamp(check["at"]) is None:
            return Outcome.INVALID
        if not requested <= check["at"] <= at:
            return Outcome.STALE
    oks = [check["ok"] for check in checks]
    healthy = False if False in oks else True if all(ok is True for ok in oks) else None
    if result.get("truncated") and healthy is True:
        healthy = None  # A truncated result never claims health (engineer_verify.verify).
    if type(result["healthy"]) not in (bool, type(None)) or result["healthy"] is not healthy:
        return Outcome.INVALID
    record = {"at": at, "healthy": healthy, "revisions": dict(revisions),
              "checks": [dict(check) for check in checks], **({"truncated": True} if result.get("truncated") else {})}
    if len(json.dumps(record).encode()) > RESULT_LIMIT:
        return Outcome.INVALID
    return record


def pending(db, check_id):
    """(run, requested, verification text) of the check, or None (no such check, or no deploy_checks table)."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deploy_checks'").fetchone():
        return None
    return db.execute("SELECT run, requested, verification FROM deploy_checks WHERE id=?", (check_id,)).fetchone()


def settle(db, check_id, verify, *, clock=time.time):
    """Verify check_id once and save its §3 result (the module docstring): where it stopped."""
    found = pending(db, check_id)
    if found is None:
        return Outcome.MISSING
    run, requested, saved = found
    if saved is not None:
        return Outcome.ALREADY
    try:
        result = verify()
    except Exception:  # noqa: BLE001 - an injected verification: one that raised has no result
        return Outcome.UNAVAILABLE
    record = checked(result, requested, int(clock()))
    if isinstance(record, Outcome):
        return record
    text = json.dumps(record, sort_keys=True, separators=(",", ":"))
    with deploys.writing(db, clock, housekeeping=False):
        changed = db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=? AND run=? AND requested=? "
                             "AND verification IS NULL", (record["at"], text, check_id, run, requested)).rowcount
        if changed != 1:
            return Outcome.ALREADY  # Settled meanwhile by another caller: its result stands.
        # Journal.write_update's rule for a report, without rewriting the run check_now recorded.
        db.execute("UPDATE reports SET message=? WHERE run=? AND state='queued'",
                   (f"Engineer #{run}: deploy check {check_id} {REPORT[record['healthy']]}", run))
    return Outcome.SETTLED
