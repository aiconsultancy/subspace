"""The Chief Engineer's journal: its SQLite schema and every query on it. It records; engineer.py decides what to
record, including every attempt count, backoff and due time.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, action=None)          target's repairs are backing off (from action alone, if given)
    journal.begin(fault, units, launch_at=None)    record a started run, its units and (for a reapply) boot clock
    journal.pending(action)                       the started fleet-wide run of action, as a Run, or None
    journal.started_runs()                        the runs a crash left started, as Runs, but the pending reapply
    journal.recover_reports()                     unconfirmed sends become uncertain, never resent
    journal.settle(run_id, settlement, status=None)
                                                  end a run in one transaction (write_settlement)
    journal.awaiting()                            the settled runs whose verification still awaits a participant, as
                                                  (Run, verification)
    journal.ladder(target, action)                target's ladder row for action, as a Ladder, or None
    with journal.transaction():                   one transaction for the writes in it:
        journal.insert_run(fault, units)              a started run, as a Run
        journal.write_settlement(run_id, settlement, status=None)
                                                      a run's Settlement: its report, ladder rows (Climb), each Clear
                                                      target's older repair rows dropped, and status values
        journal.write_update(run_id, settlement)      a rechecked run, its queued report, and its intended ladder
                                                      changes (Change) and clears, each where a guarded update finds
                                                      the row still pending from the run
    journal.queue_report(run_id, message)         queue one report line
    journal.pending_reports(limit)                due queued reports, oldest first, as (run ID, message, refusals,
                                                  first refused)
    journal.mark_report(run_id, state)            sending, sent or uncertain
    journal.refuse_report(run_id, refusals, due, first)   IRC refused it: queued again until due
    journal.reject_refused(before, run_id=None)   hold as rejected every queued report (or run_id's) first refused
                                                  before then; returns whether any was
    journal.retry_rows()                          (target, action, after) of every ladder row
    journal.targets(action)                       the targets with a ladder row for action
    journal.drop(rows)                            delete those ladder rows
    journal.write_drop(rows)                      the same, in the caller's transaction
    journal.status(key) / journal.set_status(key, value) / journal.set_statuses(values)
                                                  small JSON values, such as the last pass

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again, and the outcome and ID of the run that owns it.
Version 3 adds the update plan tables (PLAN_SCHEMA), whose queries are engineer_plans.py's alone.
Standard library only.
"""

from collections import namedtuple
from dataclasses import dataclass, fields
from engineer_model import LastPass, ReportState
from engineer_model import (ANSWER_BYTES, CAUSE_BYTES, OBSERVED, OPEN, REQUEST_TEXT_LIMIT, RETIRABLE, Action, Fault,
                            Job, JobKind, JobState, ModelStatus, Outcome, Receipt, Request, clip, valid_request_number)
from fleet_validate import UNIT_NAME_LIMIT
BUSY_MS = 5000  # How long a connection waits for another writer's lock (prepare), at most once per lock.


class JournalDataError(ValueError):
    """Stored data that no valid write produces. The caller cannot fix it, and a retry will not."""


SQLITE_BUSY, SQLITE_LOCKED = 5, 6  # SQLite's primary result codes for contention.


def contention(error):
    """Whether a journal error is only contention, another connection holding a lock this one needs, which the
    caller retries. Python 3.11 and later give the SQLite result code; 3.10 only an OperationalError's message."""
    code = getattr(error, "sqlite_errorcode", None)
    if code is not None:
        return code & 0xFF in {SQLITE_BUSY, SQLITE_LOCKED}
    message = str(error) if isinstance(error, sqlite3.OperationalError) else ""
    return message == "database is locked" or message.startswith("database table is locked")


class RequestReused(ValueError):
    """A request ID came back with different text: the caller must choose a new ID."""

from contextlib import closing, contextmanager
import json
import sqlite3
import time

from engineer_model import FLEET, BootTime, Run

# The status keys: the last pass; when another installer was first seen holding its lock across passes; IRC's last
# refusal of the Engineer's sign-in, and when to try again; the unconfirmed reapply launches in a row; and, for each
# condition reported once (Engineer.alert), the episode it was reported for: the time another installer was first seen
# holding its lock, or the reapply run that has not finished. REAPPLY_SHOWN is engineer_reapplier.py's.
LAST_PASS, HELD_SINCE, REJECTED = "lastPass", "installerHeldSince", "ircRejected"
UNCONFIRMED_COUNT, REAPPLY_SHOWN = "reapplyUnconfirmed", "reapplyShown"
HELD_ALERTED, REAPPLY_ALERTED = "installerHeldAlerted", "reapplyAlerted"

# A run whose verification still awaits a participant (Journal.awaiting), and the partial index on it.
AWAITING = "json_type(verification, '$.verificationPending')='object'"
STARTED = f"outcome='{Outcome.STARTED.value}'"
SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL, units TEXT NOT NULL,
    launch_boot_id TEXT, launch_boottime REAL
);
CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, run INTEGER NOT NULL, PRIMARY KEY (target, action)
);
CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued',
                                    refusals INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
                                    first_refused INTEGER);
CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS awaiting_runs ON runs (id) WHERE {awaiting};
CREATE INDEX IF NOT EXISTS started_runs ON runs (id) WHERE {started};
""".format(awaiting=AWAITING, started=STARTED)
VERSION = 3
READABLE = (2, VERSION)  # A read-only reader also accepts a version 2 journal that the service has not yet upgraded.
RECENT_RUN_LIMIT = 6
JOB_SCHEMA = ("""CREATE TABLE IF NOT EXISTS model_jobs (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, caller TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, target TEXT,
    request TEXT, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, answer TEXT, cause TEXT, scan_failures INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(kind, caller, key)
    WHERE kind='request' OR state NOT IN ('done', 'failed')""")
# Version 3: update plans (engineer_plans.py), their steps and the decisions they ask. Nothing outside engineer_plans.py
# reads them. One plan in flight per scope; a plan waiting behind it is queued.
PLAN_SCHEMA = ("""CREATE TABLE IF NOT EXISTS update_plans (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, base TEXT NOT NULL, state TEXT NOT NULL,
    selected TEXT, follows INTEGER REFERENCES update_plans(id),
    created INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX IF NOT EXISTS plan_target ON update_plans(scope, target)""",
    """CREATE UNIQUE INDEX IF NOT EXISTS active_plan ON update_plans(scope)
    WHERE state NOT IN ('queued', 'ready', 'superseded', 'abandoned')""",
    """CREATE TABLE IF NOT EXISTS plan_steps (
    plan INTEGER NOT NULL REFERENCES update_plans(id), step TEXT NOT NULL, state TEXT NOT NULL, inputs TEXT NOT NULL,
    result TEXT, external TEXT, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (plan, step)
)""", """CREATE TABLE IF NOT EXISTS plan_decisions (
    plan INTEGER NOT NULL REFERENCES update_plans(id), key TEXT NOT NULL, standing INTEGER NOT NULL DEFAULT 0,
    decision_id TEXT, identifier TEXT, state TEXT NOT NULL DEFAULT 'open', answer TEXT, answered INTEGER,
    PRIMARY KEY (plan, key)
)""")
RUN_COLUMNS = "id, started, units, target, observed, cause, action, launch_boot_id, launch_boottime"
Ladder = namedtuple("Ladder", "attempts after outcome run")


def prepare(db, *, create=True):
    """Create the schema, upgrade a version 2 journal to 3 in one transaction, or refuse an unknown version. A reader
    that may not create (create=False) changes nothing and also accepts version 2."""
    db.execute(f"PRAGMA busy_timeout = {BUSY_MS}")
    version, = db.execute("PRAGMA user_version").fetchone()
    if create and version == VERSION and db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='model_job_identity'").fetchone():
        return
    if create and version in (0, *READABLE):
        with db:
            db.execute("BEGIN IMMEDIATE")
            version, = db.execute("PRAGMA user_version").fetchone()
            if version == 0:
                for statement in SCHEMA.split(";"):
                    db.execute(statement)
                version = 2
            if version in READABLE:
                for statement in (*JOB_SCHEMA, *PLAN_SCHEMA):
                    db.execute(statement)
                db.execute(f"PRAGMA user_version={VERSION}")
                version = VERSION
    if version != VERSION and (create or version not in READABLE):
        raise ValueError("Unsupported Engineer journal schema")


JOB_COLUMNS = ", ".join(field.name for field in fields(Job))


def text(column, limit, nullable=False):
    """(the check, the projection) of a text column of at most limit UTF-8 bytes, read as bytes."""
    types = "'text', 'null'" if nullable else "'text'"
    return (f"typeof({column}) IN ({types}) AND coalesce(length(CAST({column} AS BLOB)), 0) <= {limit}",
            f"CAST({column} AS BLOB)")


def integer(column):
    """(the check, the projection) of an integer column."""
    return f"typeof({column}) = 'integer'", column


def _bounded(columns):
    """Guard SQL projections from trusted {column: (check, projection)}: valid, the conjunction of the checks, and
    each projection only for a valid row."""
    projections = ", ".join(f"CASE WHEN valid THEN {value} END AS {column}" for column, (_, value) in columns.items())
    return projections, " AND ".join(check for check, _ in columns.values())


REQUEST_COLUMNS = {"target": text("target", UNIT_NAME_LIMIT, nullable=True),
                   "request": text("request", REQUEST_TEXT_LIMIT)}
RECEIPT_COLUMNS = {"state": text("state", max(len(state.value) for state in JobState)),
                   "attempts": integer("attempts"), "due": integer("due"),
                   "answer": text("answer", ANSWER_BYTES, nullable=True),
                   "cause": text("cause", CAUSE_BYTES, nullable=True)}


def job_row(cursor, values):
    row = dict(zip((column[0] for column in cursor.description), values))
    return Job(**{**row, "kind": JobKind(row["kind"]), "state": JobState(row["state"])})


class InvalidJournal(ValueError):
    """The journal does not contain readable acceptance observations."""


class InvalidLastPass(InvalidJournal):
    """The journal does not contain a readable last-pass observation."""


@dataclass(frozen=True)
class Snapshot:
    runs: tuple[dict, ...]
    run_ids: frozenset[int]
    reports: dict[int, ReportState]
    last_pass: LastPass | None


def run_record(row):
    run = dict(row)
    run["units"] = json.loads(run["units"])
    if run["verification"] is not None:
        run["verification"] = json.loads(run["verification"])
    return run


class Journal:
    def __init__(self, db, clock=time.time, *, create=True):
        self.db, self.clock = db, clock
        prepare(db, create=create)

    @classmethod
    @contextmanager
    def read_only(cls, path):
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
            yield cls(db, create=False)

    @classmethod
    def summary_at(cls, path):
        if not path.exists():
            return {"modelJobs": {}, "lastPass": None, "lastRun": None, "reports": {}, "ircRejected": None}
        with cls.read_only(path) as journal:
            return journal.summary()

    def _rows(self, sql, params=()):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor.execute(sql, params).fetchall()

    def snapshot(self, after):
        self.db.execute("BEGIN")
        try:
            return Snapshot(tuple(self.runs_after(after)), self.run_ids(), self.report_states(), self.last_pass())
        except (sqlite3.Error, TypeError, ValueError) as error:
            if isinstance(error, InvalidJournal):
                raise
            raise InvalidJournal("could not read an acceptance journal snapshot") from error
        finally:
            self.db.rollback()

    def last_run_id(self):
        return self.db.execute("SELECT COALESCE(MAX(id), 0) FROM runs").fetchone()[0]

    def runs_after(self, run_id, *, target=None, outcome: Outcome | None = None):
        value = outcome.value if outcome is not None else None
        return [run_record(row) for row in self._rows(
            "SELECT * FROM runs WHERE id>? AND (? IS NULL OR target=?) AND (? IS NULL OR outcome=?) ORDER BY id",
            (run_id, target, target, value, value))]

    def run_ids(self):
        return frozenset(run for run, in self.db.execute("SELECT id FROM runs"))

    def report_states(self):
        try:
            return {run: ReportState(state) for run, state in self.db.execute("SELECT run, state FROM reports")}
        except (sqlite3.Error, ValueError) as error:
            raise InvalidJournal("could not observe report delivery states") from error

    def last_pass(self):
        try:
            return LastPass.from_status(self.status("lastPass"))
        except (TypeError, ValueError) as error:
            raise InvalidLastPass("the Engineer's lastPass is malformed") from error

    def set_last_pass(self, last_pass):
        self.set_status("lastPass", last_pass.to_status())

    def summary(self):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        row = cursor.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
        run = dict(row) if row is not None else None
        if run is not None:
            run["units"] = json.loads(run["units"])
            if run["verification"] is not None:
                run["verification"] = json.loads(run["verification"])
        jobs = self.job_counts() if self.db.execute("SELECT 1 FROM sqlite_master WHERE name='model_jobs'").fetchone() else {}
        return {"modelJobs": jobs, "lastPass": self.status(LAST_PASS), "lastRun": run, "ircRejected": self.status(REJECTED),
                "reports": dict(self.db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}

    def now(self):
        return int(self.clock())

    def failed_actions(self, target):
        return {action for action, in self.db.execute(
            "SELECT action FROM retry WHERE target=? AND outcome=?", (target, Outcome.UNRESOLVED.value))}

    def attempts(self, target, action):
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?", (target, action)).fetchone()
        return row[0] if row else 0

    def blocked(self, target, action=None):
        return self.db.execute("SELECT 1 FROM retry WHERE after>? AND target=? AND (? IS NULL OR action=?)",
                               (self.now(), target, action, action)).fetchone() is not None

    def begin(self, fault, units, *, launch_at=None):
        with self.db:
            return self.insert_run(fault, units, launch_at=launch_at)

    def insert_run(self, fault, units, *, launch_at=None):
        """The started Run for fault and units, exactly as stored: its start time is read once."""
        run = Run(None, self.now(), fault, list(units), launch_at)
        return run._replace(id=self.db.execute(
            "INSERT INTO runs (target, started, observed, cause, action, outcome, units, launch_boot_id, launch_boottime) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (fault.key, run.started, fault.observed, fault.cause, fault.action.value, Outcome.STARTED.value,
             json.dumps(run.units), *(launch_at or (None, None)))).lastrowid)

    @staticmethod
    def run_of(row):
        run, started, units, target, observed, cause, action, boot_id, boottime = row
        launch_at = BootTime(boot_id, boottime) if boot_id is not None and boottime is not None else None
        return Run(run, started, Fault(target, observed, cause, Action(action)), json.loads(units), launch_at)

    def pending(self, action):
        row = self.db.execute(f"SELECT {RUN_COLUMNS} FROM runs WHERE {STARTED} "
                              "AND action=? AND target=? ORDER BY id DESC LIMIT 1", (action.value, FLEET)).fetchone()
        return None if row is None else self.run_of(row)

    def started_runs(self):
        """The runs a crash left started, in order, excluding fleet reapplies owned by the Reapplier."""
        return [self.run_of(row) for row in self.db.execute(
            f"SELECT {RUN_COLUMNS} FROM runs WHERE {STARTED} AND NOT (target=? AND action=?) ORDER BY id",
            (FLEET, Action.REAPPLY.value))]

    def recover_reports(self):
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")

    @contextmanager
    def transaction(self):
        with self.db:
            yield

    def settle(self, run_id, settlement, status=None):
        with self.transaction():
            self.write_settlement(run_id, settlement, status)

    def write_settlement(self, run_id, settlement, status=None):
        self.write_run(run_id, settlement)
        if settlement.report is not None:
            self.queue_report(run_id, settlement.report)
        self.write_ladder(run_id, settlement)
        for key, value in (status or {}).items():
            self.put_status(key, value)

    def write_update(self, run_id, settlement):
        """A settled run's new outcome and verification, its report replaced only while still queued (one sent or
        uncertain stays as it went), and its ladder writes."""
        self.write_run(run_id, settlement)
        if settlement.report is not None:
            self.db.execute("UPDATE reports SET message=? WHERE run=? AND state='queued'", (settlement.report, run_id))
        # A recheck cannot reinsert an expired row or update one written by another run: the guarded update (owner
        # and pending) applies each intended change, and only a restoration it applied clears older rows.
        restored = set()
        for change in settlement.changes:
            row = self.db.execute("UPDATE retry SET outcome=? WHERE target=? AND action=? AND run=? AND outcome=?",
                                  (change.outcome.value, change.target, change.action.value, run_id,
                                   Outcome.PENDING.value))
            if row.rowcount and change.outcome is Outcome.RESTORED:
                restored.add((change.target, change.action))
        for target, kept in settlement.clears:
            if (target, kept) in restored:
                self.write_clear(target, kept, run_id)

    def write_run(self, run_id, settlement):
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (settlement.outcome.value, json.dumps(settlement.verification), run_id))

    def write_ladder(self, run_id, settlement):
        for climb in settlement.climbs:
            self.db.execute("""INSERT INTO retry (target, action, attempts, after, outcome, run) VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(target, action) DO UPDATE SET attempts=excluded.attempts,
                            after=max(retry.after, excluded.after), outcome=excluded.outcome, run=excluded.run""",
                            (climb.target, climb.action.value, climb.attempts, climb.after, climb.outcome.value, run_id))
        for target, kept in settlement.clears:
            self.write_clear(target, kept, run_id)

    def write_clear(self, target, kept, run_id):
        self.db.execute("DELETE FROM retry WHERE target=? AND run<? AND action NOT IN (?, ?)",
                        (target, run_id, Action.WATCH.value, kept.value))

    def awaiting(self):
        """The settled runs whose verification still awaits a participant, oldest first, as (Run, verification), even
        when another participant already failed: read through the partial index on the same predicate (awaiting_runs),
        as every pass asks."""
        return [(self.run_of(row[:-1]), json.loads(row[-1])) for row in self.db.execute(
            f"SELECT {RUN_COLUMNS}, verification FROM runs WHERE {AWAITING} ORDER BY id")]

    def ladder(self, target, action):
        row = self.db.execute("SELECT attempts, after, outcome, run FROM retry WHERE target=? AND action=?",
                              (target, action.value)).fetchone()
        return None if row is None else Ladder(row[0], row[1], Outcome(row[2]), row[3])

    def queue_report(self, run_id, message):
        self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run_id, message))

    def pending_reports(self, limit=10):
        return self.db.execute("SELECT run, message, refusals, first_refused FROM reports WHERE state='queued' "
                               "AND due<=? ORDER BY run LIMIT ?", (self.now(), limit)).fetchall()

    def mark_report(self, run_id, state):
        with self.db:
            if run_id is None:
                self.db.execute("UPDATE reports SET state=? WHERE state='sending'", (state,))
            else:
                self.db.execute("UPDATE reports SET state=? WHERE run=?", (state, run_id))

    def refuse_report(self, run_id, refusals, due, first):
        with self.db:
            self.db.execute("UPDATE reports SET refusals=?, due=?, state='queued', first_refused=? WHERE run=?",
                            (refusals, due, first, run_id))

    def reject_refused(self, before, run_id=None):
        with self.db:
            return self.db.execute("UPDATE reports SET state='rejected' WHERE state='queued' AND first_refused<=? "
                                   "AND (? IS NULL OR run=?)", (before, run_id, run_id)).rowcount > 0

    def targets(self, action):
        """The targets with a ladder row for action."""
        return [target for target, in self.db.execute("SELECT target FROM retry WHERE action=? ORDER BY target",
                                                      (action.value,))]

    def retry_rows(self):
        return [(target, Action(action), after) for target, action, after in self.db.execute(
            "SELECT target, action, after FROM retry ORDER BY target, action")]

    def drop(self, rows):
        with self.transaction():
            self.write_drop(rows)

    def write_drop(self, rows):
        """Delete ladder rows in the caller's transaction."""
        self.db.executemany("DELETE FROM retry WHERE target=? AND action=?",
                            [(target, action.value) for target, action in rows])

    def status(self, key):
        row = self.db.execute("SELECT value FROM status WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def set_status(self, key, value):
        self.set_statuses({key: value})

    def set_statuses(self, values):
        with self.db:
            for key, value in values.items():
                self.put_status(key, value)

    def put_status(self, key, value):
        if value is None:
            self.db.execute("DELETE FROM status WHERE key=?", (key,))
        else:
            self.db.execute("INSERT OR REPLACE INTO status VALUES (?, ?)", (key, json.dumps(value)))

    def withdraw(self, run):
        with self.db:
            self.db.execute("DELETE FROM runs WHERE id=? AND outcome=?", (run.id, Outcome.STARTED.value))

    def queue_escalation(self, fault):
        """Called inside the same transaction as the escalation observation."""
        self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, key, target) VALUES (?, ?, ?)",
                        (JobKind.FAULT.value, fault.key, fault.key))

    def begin_escalation(self, fault):
        with self.db:
            run = self.insert_run(fault, [fault.key])
            self.queue_escalation(fault)
        return run

    def recent(self, target):
        return self.db.execute("SELECT started, action, outcome FROM runs WHERE target=? ORDER BY id DESC LIMIT ?",
                               (target or "operator request", RECENT_RUN_LIMIT)).fetchall()

    def repair_in_progress(self):
        return self.db.execute(f"SELECT 1 FROM runs WHERE outcome=? AND action NOT IN ({','.join('?' * len(OBSERVED))})"
                               " LIMIT 1", (Outcome.STARTED.value, *(a.value for a in OBSERVED))).fetchone() is not None

    @contextmanager
    def request_write_slot(self):
        """Wait for SQLite's writer before final authorisation. enqueue_request commits under the admission lock;
        this rolls back any transaction left open by a refusal or exception."""
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
        finally:
            self.db.rollback()

    def enqueue_request(self, request: Request):
        identity = (JobKind.REQUEST.value, request.caller, request.request_id)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, caller, key, target, request) "
                            "VALUES (?, ?, ?, ?, ?)", (*identity, request.target, request.text))
            projected, valid = _bounded(REQUEST_COLUMNS)
            row = self.db.execute(f"""
                SELECT id, valid, {projected}
                FROM (SELECT id, target, request, {valid} AS valid
                      FROM model_jobs WHERE kind=? AND caller=? AND key=?)""",
                                  identity).fetchone()
            try:
                if row is None or not row[1] or not valid_request_number(row[0]):
                    raise ValueError("Invalid stored request")
                id_, _, target, saved_text = row
                saved = Request(request.caller, request.request_id, saved_text.decode("utf-8"),
                                None if target is None else target.decode("utf-8"))
            except (TypeError, ValueError):
                raise JournalDataError("Invalid stored Engineer request") from None
            if request != saved:
                raise RequestReused("Request ID was reused with different input")
        return id_

    def request_result(self, caller, job_id) -> Receipt | None:
        """The caller's request job_id as a Receipt, None if it has none, or JournalDataError for a row no valid
        write makes. The query checks every projected value first, each text column's type and byte limit and each
        number's type, and returns none of them for an invalid row, so nothing oversized or
        mistyped is read. Text is decoded here, not in sqlite3's fetch: invalid UTF-8 is bad receipt data, not a
        failed SQL query, and a blob never passes as text because its bytes happen to decode."""
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        projected, valid = _bounded(RECEIPT_COLUMNS)
        row = cursor.execute(f"""
            SELECT id, valid, {projected}
            FROM (SELECT id, state, attempts, due, answer, cause, {valid} AS valid
                  FROM model_jobs WHERE id=? AND kind=? AND caller=?)""",
                             (job_id, JobKind.REQUEST.value, caller)).fetchone()
        if row is None:
            return None
        try:
            if not row["valid"]:
                raise ValueError("Invalid stored receipt")
            state = JobState(row["state"].decode("utf-8"))
            return Receipt(row["id"], state, row["attempts"], row["due"] if state is JobState.QUEUED else None,
                           *(None if row[key] is None else row[key].decode("utf-8") for key in ("answer", "cause")))
        except (ValueError, TypeError):
            raise JournalDataError("Invalid stored Engineer request receipt") from None

    def job_counts(self):
        return dict(self.db.execute("SELECT state, COUNT(*) FROM model_jobs GROUP BY state"))

    def jobs(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = job_row
        return cursor.execute(f"SELECT {JOB_COLUMNS} FROM model_jobs " + clause, args)

    def running_jobs(self, *, integration=False):
        return self.jobs("WHERE state=? AND (kind=?)=?", JobState.RUNNING.value,
                         JobKind.INTEGRATE.value, integration).fetchall()

    def open_jobs(self, *, integration=False):
        return self.jobs(f"WHERE (kind=?)=? AND state IN ({','.join('?' * len(OPEN))}) ORDER BY id",
                         JobKind.INTEGRATE.value, integration, *(s.value for s in OPEN)).fetchall()

    def due_job(self, *, integration=False):
        return self.jobs("WHERE state=? AND (kind=?)=? AND due<=? ORDER BY due, id LIMIT 1",
                         JobState.QUEUED.value, JobKind.INTEGRATE.value, integration, self.now()).fetchone()

    def _transition(self, job, allowed_states, *assignments, conditions=()):
        changes = ", ".join(sql for sql, *_ in assignments)
        values = tuple(value for _, *params in assignments for value in params)
        states = tuple(state.value for state in allowed_states)
        extra, bound = zip(*conditions) if conditions else ((), ())
        where = " AND ".join((f"id=? AND version=? AND state IN ({','.join('?' * len(states))})", *extra))
        return self.db.execute(f"UPDATE model_jobs SET {changes}, version=version+1 "
                               f"WHERE {where}", (*values, job.id, job.version, *states, *bound)).rowcount > 0

    def claim(self, job):
        integration = job.kind is JobKind.INTEGRATE
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.running_jobs(integration=integration) or (not integration and self.repair_in_progress()):
                return None
            now = self.now()
            won = self._transition(job, (JobState.QUEUED,), ("state=?", JobState.RUNNING.value),
                                   ("attempts=attempts+1",), ("started=?", now), ("scan_failures=0",),
                                   conditions=(("due<=?", now), ("kind=?", job.kind.value)))
            return self.jobs("WHERE id=?", job.id).fetchone() if won else None

    def defer_job(self, job, delay):
        return self._defer(job, delay)

    def defer_after_scan_failure(self, job, delay):
        return self._defer(job, delay, ("scan_failures=scan_failures+1",))

    def _defer(self, job, delay, *assignments):
        with self.db:
            now = self.now()
            return self._transition(job, (JobState.QUEUED,), ("due=?", now + delay), *assignments, conditions=(("due<=?", now),))

    def requeue_unstarted(self, job, delay):
        with self.db:
            return self._transition(job, (JobState.RUNNING,), ("state=?", JobState.QUEUED.value),
                                    ("attempts=attempts-1",), ("started=NULL",), ("due=?", self.now() + delay))

    def settle_integration(self, job, status):
        """Record launcher completion without a repair run, report or claim that the patch passed checks."""
        state = JobState.DONE if status is ModelStatus.CHECK_REQUIRED else JobState.FAILED
        with self.db:
            return self._transition(job, (JobState.RUNNING,), ("state=?", state.value), ("started=NULL",),
                                    ("cause=?", status.value), conditions=(("kind=?", JobKind.INTEGRATE.value),))

    def settle_job(self, job, settlement, verification, report_for=None):
        with self.db:
            won = self._transition(job, (JobState.RUNNING,), ("state=?", settlement.state.value),
                                   ("due=?", self.now() + settlement.delay),
                                   ("answer=?", clip(settlement.answer, ANSWER_BYTES)),
                                   ("cause=?", clip(settlement.cause, CAUSE_BYTES)), ("started=NULL",))
            if won:
                run = self.db.execute(
                    "INSERT INTO runs (target, observed, cause, action, started, outcome, verification, units) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (job.target or "operator request", settlement.observed, settlement.cause, Action.MODEL.value,
                     job.started, settlement.outcome.value, json.dumps(verification),
                     json.dumps([job.target] if job.target else []))).lastrowid
                if report_for is not None:
                    self.queue_report(run, report_for(run))
        return won

    def retire_job(self, job, reason):
        with self.db:
            return self._transition(job, RETIRABLE, ("state=?", JobState.DONE.value), ("cause=?", reason),
                                    conditions=(("kind=?", JobKind.FAULT.value),))
