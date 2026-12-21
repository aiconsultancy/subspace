"""A private, read-only reader for a scoped re-proof (SUB-DOC-10 revision 6 §2 to §5): one coherent snapshot of a
deploy row, a plan row and a check row, each named by the caller's own id. It is unwired: nothing calls it outside
tests. It reads and never writes. It returns what is stored: a deploy in any state (done or not), a plan in any
state, a check pending or settled, and parts the journal may not link (the deploy's plan need not be the plan read,
nor the check its own). Judging them, and any proof, is the caller's; nothing here certifies trust or a DONE deploy.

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
  64 for the deploy key (a SHA-256 digest), the longest DeployState or PlanState value for a state, and VALUE_LIMIT
  for the scope too (SCOPE_LIMIT says why: a valid scope's names come from a selection within that limit). Each
  column is one Field, its SQL and its decoder together: strict UTF-8 (the journal's default encoding; another
  encoding reads as MALFORMED), a JSON object, a digest, or a DeployState or PlanState.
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
from engineer_plans import VALUE_LIMIT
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


class Field(NamedTuple):
    """One stored column: its SQL check and projection (engineer_journal.text or integer), and how a valid row's
    projected value becomes the field, raising ValueError (or UnicodeDecodeError, RecursionError) for a bad one."""
    name: str
    sql: tuple
    decode: object


def number(value):
    return value  # Its SQL check already made it a non-negative integer, or NULL where that is allowed.


def utf8(value):
    return value.decode("utf-8")


def json_object(value):
    """A JSON object; SQL NULL stays None, while a stored JSON null or any other value is refused."""
    if value is None:
        return None
    found = json.loads(utf8(value))
    if type(found) is not dict:
        raise ValueError("not a JSON object")
    return found


def sha256(value):
    found = utf8(value)
    if not DIGEST.fullmatch(found):
        raise ValueError("not a digest")
    return found


def state(kind):
    return lambda value: kind(utf8(value))


def width(states):
    return max(len(member.value) for member in states)


def ids(name, nullable=False):
    return Field(name, integer(name, nullable=nullable, nonnegative=True), number)


MAX_ID = 2 ** 63 - 1  # SQLite's largest INTEGER
# The scope is "fleet" or "shared:" and a comma-separated list of component names the plan selects (derive_scope).
# Each name is a key of the selection's components object, whose encoded JSON (engineer_plans.encoded, at most
# VALUE_LIMIT) spends more on it (quotes, colon, its object) than the scope does (one comma), and the envelope more
# than "shared:"; so a scope a valid write stores is within VALUE_LIMIT, the bound used here, not NAME_LIMIT.
SCOPE_LIMIT = VALUE_LIMIT
DEPLOY = (ids("id"), Field("key", text("key", 64), sha256), ids("plan", nullable=True),
          Field("scope", text("scope", SCOPE_LIMIT), utf8),
          Field("state", text("state", width(DeployState)), state(DeployState)),
          Field("target", text("target", VALUE_LIMIT), json_object),
          Field("phase", text("phase", VALUE_LIMIT), json_object),
          Field("phase_inputs", text("phase_inputs", VALUE_LIMIT, nullable=True), json_object))
PLAN = (ids("id"), Field("state", text("state", width(PlanState)), state(PlanState)),
        Field("selected", text("selected", VALUE_LIMIT, nullable=True), json_object))
CHECK = (ids("id"), ids("run"), ids("requested"), ids("at", nullable=True),
         Field("verification", text("verification", RESULT_LIMIT, nullable=True), json_object))


class Part(NamedTuple):
    kind: type
    table: str
    fields: tuple
    parameter: str
    alias: str


PARTS = (Part(Deploy, "deploys", DEPLOY, "deploy", "d"), Part(PlanRow, "update_plans", PLAN, "plan", "p"),
         Part(Check, "deploy_checks", CHECK, "check", "c"))


def source(part):
    """part's one row with id :parameter, as (valid, each column only when valid), from the main schema."""
    projected, valid = bounded({field.name: field.sql for field in part.fields})
    return (f"(SELECT valid, {projected} FROM (SELECT {', '.join(field.name for field in part.fields)}, "
            f"{valid} AS valid FROM main.{part.table} WHERE id = :{part.parameter}))")


QUERY = ("SELECT v.user_version, "
         + ", ".join(f"{part.alias}.valid, " + ", ".join(f"{part.alias}.{field.name}" for field in part.fields)
                     for part in PARTS)
         + " FROM (SELECT user_version FROM main.pragma_user_version) AS v"
         + "".join(f" LEFT JOIN {source(part)} AS {part.alias} ON 1" for part in PARTS))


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
    parts, start = [], 1
    for part in PARTS:  # Each part's columns are its valid flag, then its fields in order (QUERY).
        valid, values = row[start], row[start + 1:start + 1 + len(part.fields)]
        start += 1 + len(part.fields)
        parts.append(Refusal.MISSING if valid is None else Refusal.MALFORMED if not valid else record(part, values))
    deploy_row, plan_row, check_row = parts
    if type(check_row) is Check and (check_row.at is None) != (check_row.verification is None):
        check_row = Refusal.MALFORMED  # The settlement writes both at once: pending is neither, settled both.
    return Snapshot(deploy_row, plan_row, check_row)


def record(part, values):
    """part's record from a valid row's projected values, each decoded by its field, or MALFORMED."""
    try:
        return part.kind(**{field.name: field.decode(value) for field, value in zip(part.fields, values, strict=True)})
    except (UnicodeDecodeError, ValueError, RecursionError):  # Not UTF-8, not a JSON object or digest, no such state.
        return Refusal.MALFORMED
