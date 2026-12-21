"""A private, read-only reader for a scoped re-proof (SUB-DOC-10 revision 6 §2 to §5): one coherent snapshot of a
done deploy, a plan row and a check row, each named by the caller's own id. It is unwired: nothing calls it outside
tests. It reads; it never certifies trust or claims proof, and never writes.

    read(db, *, deploy, plan, check) -> Snapshot | Refusal

- One parameterized SELECT, so the three rows come from one snapshot of the journal. It begins, commits and rolls
  back nothing and works on a read-only connection. It reads through a cursor of its own whose row factory it sets
  to None; the connection's row factory and text_factory are untouched and play no part, since types come back as
  number tags and text as bytes.
- Each stored value is checked in SQL before it leaves SQLite: an id, run or time must be a non-negative integer,
  and a text column text within its stored limit, measured in bytes. Only then are its bytes transferred, decoded as
  strict UTF-8 (the journal's default encoding: a journal in another encoding reads as MALFORMED) and, for an
  object-shaped field, parsed as a JSON object. The limits are the stores' own: engineer_plans.VALUE_LIMIT for the
  plan's selection and the deploy's fields (engineer_plans.encoded writes them), engineer_verify.RESULT_LIMIT for the
  check's verification (the settlement writes it). Nothing larger is decoded.
- Only SQL NULL is absent: a stored JSON null, or any non-object where an object belongs, is MALFORMED. A check is
  pending when its at and verification are both NULL (Check with both None); the settlement writes them together,
  so one without the other is MALFORMED.
- A row the caller named is returned only under that id; a missing row, or one with a wrong-typed, malformed or
  oversized field, is a Refusal in its place.
- A journal without these tables or columns (missing or older) is UNAVAILABLE, and contention LOCKED; any other
  database error propagates. A Refusal names no path, key or setting.
- The caller keeps the admission identity, settings and collection independently; nothing here is trusted because
  it was read. Ids must be exact integers from 0 to SQLite's largest (ValueError otherwise, the caller's error).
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


NULL, INTEGER, TEXT, OTHER = 0, 1, 2, 3  # SQL type tags, numbers whatever the connection's text_factory
MAX_ID = 2 ** 63 - 1  # SQLite's largest INTEGER


def tag(column):
    return f"CASE typeof({column}) WHEN 'null' THEN {NULL} WHEN 'integer' THEN {INTEGER} WHEN 'text' THEN {TEXT} " \
           f"ELSE {OTHER} END"


def integer(column):
    """The column's type tag, and its value only when it is a non-negative integer."""
    return f"{tag(column)}, CASE WHEN typeof({column})='integer' AND {column} >= 0 THEN {column} END"


def text(column, limit):
    """The column's type tag, and its bytes only when it is text within limit (a named parameter), measured in SQL."""
    return (f"{tag(column)}, CASE WHEN typeof({column})='text' AND length(CAST({column} AS BLOB)) <= :{limit} "
            f"THEN CAST({column} AS BLOB) END")


DEPLOY = (("id", None), ("key", "value"), ("plan", None), ("scope", "value"), ("state", "value"),
          ("target", "value"), ("phase", "value"), ("phase_inputs", "value"))
PLAN = (("id", None), ("state", "value"), ("selected", "value"))
CHECK = (("id", None), ("run", None), ("requested", None), ("at", None), ("verification", "result"))
OBJECTS = frozenset({"target", "phase", "phase_inputs", "selected", "verification"})  # JSON objects, when present
NULLABLE = frozenset({"plan", "phase_inputs", "selected", "at", "verification"})  # SQL NULL, never JSON null
QUERY = ("SELECT " + ", ".join(integer(f"{alias}.{name}") if limit is None else text(f"{alias}.{name}", limit)
                               for alias, fields in (("d", DEPLOY), ("p", PLAN), ("c", CHECK))
                               for name, limit in fields)
         + " FROM (SELECT 1) LEFT JOIN deploys d ON d.id = :deploy LEFT JOIN update_plans p ON p.id = :plan"
         " LEFT JOIN deploy_checks c ON c.id = :check")


def read(db, *, deploy, plan, check):
    """The Snapshot of the three named rows, or the Refusal of the whole read (the module docstring)."""
    if not all(type(value) is int and 0 <= value <= MAX_ID for value in (deploy, plan, check)):
        raise ValueError("deploy, plan and check are row ids, non-negative SQLite integers")
    try:
        with closing(db.cursor()) as cursor:
            cursor.row_factory = None  # This cursor's rows only: the connection's own factory is untouched.
            row = cursor.execute(QUERY, {"deploy": deploy, "plan": plan, "check": check,
                                         "value": VALUE_LIMIT, "result": RESULT_LIMIT}).fetchone()
    except sqlite3.OperationalError as error:
        if contention(error):
            return Refusal.LOCKED
        if str(error).startswith(("no such table", "no such column")):
            return Refusal.UNAVAILABLE
        raise
    values = iter(row)
    deploy_row, plan_row, check_row = (record(kind, fields, values)
                                       for kind, fields in ((Deploy, DEPLOY), (PlanRow, PLAN), (Check, CHECK)))
    if type(check_row) is Check and (check_row.at is None) != (check_row.verification is None):
        check_row = Refusal.MALFORMED  # The settlement writes both at once: pending is neither, settled both.
    return Snapshot(deploy_row, plan_row, check_row)


def record(kind, fields, values):
    """kind built from this row's fields, consuming them from values, or the Refusal of the first bad one."""
    found, refusal = {}, None
    for name, limit in fields:
        value = integral(values) if limit is None else stored(values, name in OBJECTS)
        if name == "id" and value is None:
            refusal = refusal or Refusal.MISSING  # The LEFT JOIN found no row with that id.
        elif isinstance(value, Refusal):
            refusal = refusal or value
        elif value is None and name not in NULLABLE:
            refusal = refusal or Refusal.MALFORMED
        found[name] = value
    return refusal or kind(**found)


def integral(values):
    """A non-negative integer, None for SQL NULL, else MALFORMED."""
    kind, value = next(values), next(values)
    if kind == NULL:
        return None
    return value if kind == INTEGER and value is not None else Refusal.MALFORMED


def stored(values, object_shaped):
    """The text, or for an object-shaped field its JSON object; None only for SQL NULL; else a Refusal."""
    kind, data = next(values), next(values)
    if kind == NULL:
        return None
    if kind != TEXT:
        return Refusal.MALFORMED
    if data is None:
        return Refusal.OVERSIZE  # Text, but past its limit: SQLite kept it.
    try:
        decoded = data.decode("utf-8")
        value = json.loads(decoded) if object_shaped else decoded
    except (UnicodeDecodeError, ValueError, RecursionError):  # Not UTF-8, not JSON, or nested past the decoder.
        return Refusal.MALFORMED
    return value if not object_shaped or type(value) is dict else Refusal.MALFORMED  # JSON null is no SQL NULL.
