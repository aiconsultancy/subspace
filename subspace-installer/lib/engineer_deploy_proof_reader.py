"""A private, read-only reader for a scoped re-proof (SUB-DOC-10 revision 6 §2 to §5): one coherent snapshot of a
done deploy, a plan row and a check row, each named by the caller's own id. It is unwired: nothing calls it outside
tests. It reads; it never certifies trust or claims proof, and never writes.

    read(db, *, deploy, plan, check) -> Snapshot | Refusal

- One parameterized SELECT over the main schema only (main.deploys, main.update_plans, main.deploy_checks, and
  main's user_version, which must be engineer_journal.VERSION), never a TEMP or attached table of the same name. It
  sees what the caller's connection sees at that statement: the latest committed state, or inside the caller's own
  transaction that transaction's view, its uncommitted writes included. It begins, commits and rolls back nothing,
  changes no connection setting (no prepare(), so no busy_timeout either) and works on a read-only connection. Its
  own cursor's row factory is None; the connection's row factory and text_factory play no part, since every text
  column is fetched as bytes.
- Each row is judged in SQL with engineer_journal's bounded columns before any value leaves SQLite: one valid flag
  per row, and no projected value of an invalid row. Ids, runs and times must be non-negative integers, and text
  within its stored limit in bytes: engineer_plans.VALUE_LIMIT for the plan's selection and the deploy's JSON fields
  (engineer_plans.encoded writes them), engineer_verify.RESULT_LIMIT for the verification (the settlement writes it),
  64 for the deploy key (a SHA-256 digest), the longest DeployState or PlanState value for a state, and
  engineer_plans.NAME_LIMIT for the scope. Then the bytes are decoded as strict UTF-8 (the journal's default
  encoding; another encoding reads as MALFORMED), JSON fields parsed as objects, the key checked as a digest and the
  states as DeployState and PlanState.
- Only SQL NULL is absent: a stored JSON null, or any non-object where an object belongs, is MALFORMED. A check is
  pending when its at and verification are both NULL (Check with both None); the settlement writes them together,
  so one without the other is MALFORMED.
- A row the caller named is returned only under that id; a missing row is MISSING and one that fails a check
  MALFORMED, in its place.
- A journal without these tables or columns, or of another version, is UNAVAILABLE, and contention LOCKED; any other
  database error propagates. A Refusal names no path, key or setting.
- The caller keeps the admission identity, settings and collection independently; nothing here is trusted because
  it was read. Ids must be exact integers from 0 to SQLite's largest (ValueError otherwise, the caller's error).
"""

from contextlib import closing
from enum import Enum
import json
import sqlite3
from typing import NamedTuple

from engineer_deploy_executor import DIGEST
from engineer_deploy_model import DeployState
from engineer_journal import VERSION, bounded, contention, integer, text
from engineer_plan_model import PlanState
from engineer_plans import NAME_LIMIT, VALUE_LIMIT
from engineer_verify import RESULT_LIMIT


class Refusal(str, Enum):
    UNAVAILABLE = "unavailable"  # no such tables or columns, or another journal version: nothing read
    LOCKED = "locked"  # another connection holds the journal: nothing read, try again
    MISSING = "missing"  # no row with that id
    MALFORMED = "malformed"  # a field of the wrong type or size, not UTF-8, not a JSON object or not a known value


class Deploy(NamedTuple):
    id: int
    key: str
    plan: "int | None"
    scope: str
    state: DeployState
    target: dict
    phase: dict
    phase_inputs: "dict | None"


class PlanRow(NamedTuple):
    id: int
    state: PlanState
    selected: "dict | None"


class Check(NamedTuple):
    id: int
    run: int
    requested: int
    at: "int | None"
    verification: "dict | None"  # None, with at, while the check is pending


class Snapshot(NamedTuple):
    deploy: "Deploy | Refusal"
    plan: "PlanRow | Refusal"
    check: "Check | Refusal"


def width(states):
    return max(len(state.value) for state in states)


MAX_ID = 2 ** 63 - 1  # SQLite's largest INTEGER
DEPLOY = {"id": integer("id", nonnegative=True), "key": text("key", 64),
          "plan": integer("plan", nullable=True, nonnegative=True), "scope": text("scope", NAME_LIMIT),
          "state": text("state", width(DeployState)), "target": text("target", VALUE_LIMIT),
          "phase": text("phase", VALUE_LIMIT), "phase_inputs": text("phase_inputs", VALUE_LIMIT, nullable=True)}
PLAN = {"id": integer("id", nonnegative=True), "state": text("state", width(PlanState)),
        "selected": text("selected", VALUE_LIMIT, nullable=True)}
CHECK = {"id": integer("id", nonnegative=True), "run": integer("run", nonnegative=True),
         "requested": integer("requested", nonnegative=True), "at": integer("at", nullable=True, nonnegative=True),
         "verification": text("verification", RESULT_LIMIT, nullable=True)}
OBJECTS = frozenset({"target", "phase", "phase_inputs", "selected", "verification"})  # JSON objects when present
ENUMS = {(Deploy, "state"): DeployState, (PlanRow, "state"): PlanState}


def source(table, columns, parameter):
    """table's one row with id :parameter, as (valid, each column only when valid), from the main schema."""
    projected, valid = bounded(columns)
    return (f"(SELECT valid, {projected} FROM (SELECT {', '.join(columns)}, {valid} AS valid "
            f"FROM main.{table} WHERE id = :{parameter}))")


PARTS = ((Deploy, "deploys", DEPLOY, "deploy", "d"), (PlanRow, "update_plans", PLAN, "plan", "p"),
         (Check, "deploy_checks", CHECK, "check", "c"))
QUERY = ("SELECT v.user_version, "
         + ", ".join(f"{alias}.valid, " + ", ".join(f"{alias}.{column}" for column in columns)
                     for _, _, columns, _, alias in PARTS)
         + " FROM (SELECT user_version FROM main.pragma_user_version) AS v"
         + "".join(f" LEFT JOIN {source(table, columns, parameter)} AS {alias} ON 1"
                   for _, table, columns, parameter, alias in PARTS))


def read(db, *, deploy, plan, check):
    """The Snapshot of the three named rows, or the Refusal of the whole read (the module docstring)."""
    if not all(type(value) is int and 0 <= value <= MAX_ID for value in (deploy, plan, check)):
        raise ValueError("deploy, plan and check are row ids, non-negative SQLite integers")
    try:
        with closing(db.cursor()) as cursor:
            cursor.row_factory = None  # This cursor's rows only: the connection's own factory is untouched.
            row = cursor.execute(QUERY, {"deploy": deploy, "plan": plan, "check": check}).fetchone()
    except sqlite3.OperationalError as error:
        if contention(error):
            return Refusal.LOCKED
        if str(error).startswith(("no such table", "no such column")):
            return Refusal.UNAVAILABLE
        raise
    if row[0] != VERSION:
        return Refusal.UNAVAILABLE
    values, parts = iter(row[1:]), []
    for kind, _, columns, _, _ in PARTS:
        valid, found = next(values), {column: next(values) for column in columns}
        parts.append(Refusal.MISSING if valid is None else Refusal.MALFORMED if not valid else record(kind, found))
    deploy_row, plan_row, check_row = parts
    if type(check_row) is Check and (check_row.at is None) != (check_row.verification is None):
        check_row = Refusal.MALFORMED  # The settlement writes both at once: pending is neither, settled both.
    return Snapshot(deploy_row, plan_row, check_row)


def record(kind, found):
    """kind from a valid row's projected values, text decoded and checked, or MALFORMED."""
    try:
        for column, value in found.items():
            if type(value) is bytes:
                value = value.decode("utf-8")
                if column in OBJECTS:
                    value = json.loads(value)
                    if type(value) is not dict:
                        return Refusal.MALFORMED  # A JSON null or other value is never SQL NULL.
                elif (kind, column) in ENUMS:
                    value = ENUMS[kind, column](value)
                found[column] = value
    except (UnicodeDecodeError, ValueError, RecursionError):  # Not UTF-8, not JSON, nested too deep, no such state.
        return Refusal.MALFORMED
    if kind is Deploy and not DIGEST.fullmatch(found["key"]):
        return Refusal.MALFORMED
    return kind(**found)
