"""A private, read-only reader for a scoped re-proof (SUB-DOC-10 revision 6 §2 to §5): one coherent snapshot of a
done deploy, a plan row and a check row, each named by the caller's own id. It is unwired: nothing calls it outside
tests. It reads; it never certifies trust or claims proof, and never writes.

    read(db, *, deploy, plan, check) -> Snapshot | Refusal

- One parameterized SELECT, so the three rows come from one snapshot of the journal. It begins, commits and rolls
  back nothing, changes no setting of the connection or its cursors' row factory, and works on a read-only connection.
- Each stored value is checked in SQL before it leaves SQLite: an integer column must be an integer, and a text column
  must be text within its stored limit, measured in bytes. Only then are its bytes transferred, decoded as strict
  UTF-8 and, for the JSON columns, parsed. The limits are the stores' own: engineer_plans.VALUE_LIMIT for the plan's
  selection and the deploy's fields (engineer_plans.encoded writes them), engineer_verify.RESULT_LIMIT for the
  check's verification (the settlement writes it). Nothing larger is decoded.
- A row the caller named is returned only under that id; a missing row, or one with a wrong-typed, malformed or
  oversized field, is a Refusal in its place. A check without a verification yet is Check with verification None
  (pending), distinct from a malformed one.
- A journal without these tables or columns (missing or older) is UNAVAILABLE, and contention LOCKED; any other
  database error propagates. A Refusal names no path, key or setting.
- The caller keeps the admission identity, settings and collection independently; nothing here is trusted because
  it was read. Ids must be exact non-negative integers (ValueError otherwise, the caller's error).
"""

from contextlib import closing
from enum import Enum
import json
import sqlite3
from typing import NamedTuple

from engineer_journal import contention
from engineer_plans import VALUE_LIMIT
from engineer_verify import RESULT_LIMIT


class Refusal(str, Enum):
    UNAVAILABLE = "unavailable"  # the journal has no such tables or columns (missing or older): nothing read
    LOCKED = "locked"  # another connection holds the journal: nothing read, try again
    MISSING = "missing"  # no row with that id
    MALFORMED = "malformed"  # a field of the wrong type, not UTF-8 or not JSON
    OVERSIZE = "oversize"  # a field past its stored limit: never transferred or decoded


class Deploy(NamedTuple):
    id: int
    key: str
    plan: "int | None"
    scope: str
    state: str
    target: object  # decoded JSON
    phase: object
    phase_inputs: object  # None when NULL


class PlanRow(NamedTuple):
    id: int
    state: str
    selected: object  # decoded JSON, None when NULL


class Check(NamedTuple):
    id: int
    run: int
    requested: int
    at: "int | None"
    verification: object  # decoded JSON, None while the check is pending


class Snapshot(NamedTuple):
    deploy: "Deploy | Refusal"
    plan: "PlanRow | Refusal"
    check: "Check | Refusal"


def integer(column):
    return f"typeof({column}), CASE WHEN typeof({column})='integer' THEN {column} END"


def text(column, limit):
    """The column's type, and its bytes only when it is text within limit (a named parameter), measured in SQL."""
    return (f"typeof({column}), CASE WHEN typeof({column})='text' AND length(CAST({column} AS BLOB)) <= :{limit} "
            f"THEN CAST({column} AS BLOB) END")


DEPLOY = (("id", None), ("key", "value"), ("plan", None), ("scope", "value"), ("state", "value"),
          ("target", "value"), ("phase", "value"), ("phase_inputs", "value"))
PLAN = (("id", None), ("state", "value"), ("selected", "value"))
CHECK = (("id", None), ("run", None), ("requested", None), ("at", None), ("verification", "result"))
JSON = frozenset({"target", "phase", "phase_inputs", "selected", "verification"})
NULLABLE = frozenset({"plan", "phase_inputs", "selected", "at", "verification"})
QUERY = ("SELECT " + ", ".join(integer(f"{alias}.{name}") if limit is None else text(f"{alias}.{name}", limit)
                               for alias, fields in (("d", DEPLOY), ("p", PLAN), ("c", CHECK))
                               for name, limit in fields)
         + " FROM (SELECT 1) LEFT JOIN deploys d ON d.id = :deploy LEFT JOIN update_plans p ON p.id = :plan"
         " LEFT JOIN deploy_checks c ON c.id = :check")


def read(db, *, deploy, plan, check):
    """The Snapshot of the three named rows, or the Refusal of the whole read (the module docstring)."""
    if not all(type(value) is int and value >= 0 for value in (deploy, plan, check)):
        raise ValueError("deploy, plan and check are row ids")
    try:
        with closing(db.cursor()) as cursor:
            cursor.row_factory = None
            row = cursor.execute(QUERY, {"deploy": deploy, "plan": plan, "check": check,
                                         "value": VALUE_LIMIT, "result": RESULT_LIMIT}).fetchone()
    except sqlite3.OperationalError as error:
        if contention(error):
            return Refusal.LOCKED
        if str(error).startswith(("no such table", "no such column")):
            return Refusal.UNAVAILABLE
        raise
    values = iter(row)
    parts = [record(kind, fields, values) for kind, fields in ((Deploy, DEPLOY), (PlanRow, PLAN), (Check, CHECK))]
    return Snapshot(*parts)


def record(kind, fields, values):
    """kind built from this row's fields, consuming them from values, or the Refusal of the first bad one."""
    found, refusal = {}, None
    for name, limit in fields:
        value = integral(values) if limit is None else stored(values, name in JSON)
        if name == "id" and value is None:
            refusal = refusal or Refusal.MISSING  # The LEFT JOIN found no row with that id.
        elif isinstance(value, Refusal):
            refusal = refusal or value
        elif value is None and name not in NULLABLE:
            refusal = refusal or Refusal.MALFORMED
        found[name] = value
    return refusal or kind(**found)


def integral(values):
    kind, value = next(values), next(values)
    return value if kind == "integer" else None if kind == "null" else Refusal.MALFORMED


def stored(values, parsed):
    kind, data = next(values), next(values)
    if kind == "null":
        return None
    if kind != "text":
        return Refusal.MALFORMED
    if data is None:
        return Refusal.OVERSIZE  # Text, but past its limit: SQLite kept it.
    try:
        decoded = data.decode("utf-8")
        return json.loads(decoded) if parsed else decoded
    except (UnicodeDecodeError, ValueError, RecursionError):  # Not UTF-8, not JSON, or nested past the decoder.
        return Refusal.MALFORMED
