"""The Chief Engineer's journal: its SQLite schema and every query on it (repair history, report outbox and durable
model queue), so policy lives in engineer.py and engineer_settlement.py alone.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, shared=None)          target is backing off, or any target's shared action is
    journal.begin(fault)                          record a started run; returns the run ID
    journal.begin_escalation(fault)               start a run and queue its model job atomically
    journal.withdraw(run)                         delete a started run that never acted, as a repair a model skips
    journal.recent(target)                        newest runs as (started, action, outcome); None selects untargeted runs
    journal.settle(run, fault, outcome, verification, report=None, *, retry_after)
                                                  finish a run, set its ladder row's next try retry_after seconds
                                                  on (None leaves the ladder alone), and
                                                  queue its report
    journal.recover()                             runs a crash left started, as (run, Fault); unconfirmed sends
                                                  become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                queued reports, oldest first, as (run, message)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass
    journal.repair_in_progress()                  a repair run is started and not yet settled
    journal.due_job() / journal.running_jobs() / journal.open_jobs()   next due job; running jobs; all non-final jobs
    journal.claim(job)                            admit one due attempt if no model job or repair is running
    journal.defer_job(job, delay)                  reschedule a due job without changing its scan failure streak
    journal.defer_after_scan_failure(job, delay)   reschedule a due job and increment its scan failure streak
    journal.requeue_unstarted(job, delay)         undo a claim whose attempt never started, uncharged
    journal.settle_job(job, settlement, verification, report_for=None)   store the job, model run and optional report atomically
    journal.retire_job(job, reason)               close an unchanged job without an attempt, giving reason
    journal.enqueue_request(request) / journal.request_result(caller, job_id)   idempotent admission and its Receipt
    journal.job_counts()                          jobs per state
Every write a worker races on says whether it won: claim returns the claimed Job or None, the rest a bool.

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from contextlib import closing, contextmanager
from dataclasses import fields
import json
import sqlite3
import time

from engineer_model import (ANSWER_BYTES, CAUSE_BYTES, OBSERVED, OPEN, REQUEST_TEXT_LIMIT, RETIRABLE, Action, Fault,
                            Job, JobKind, JobState, Outcome, Receipt, Request, clip, valid_request_number)
from fleet_validate import UNIT_NAME_LIMIT

RECENT_RUN_LIMIT = 6

# Identity: (kind, caller, key). For faults the caller is empty and the key is the target; for requests it is the request ID.
SCHEMA = ["""CREATE TABLE runs (
    id INTEGER PRIMARY KEY, target TEXT, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
)""", """CREATE TABLE retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
)""",
    "CREATE TABLE reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued')",
    "CREATE TABLE status (key TEXT PRIMARY KEY, value TEXT)",
    """CREATE TABLE model_jobs (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, caller TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, target TEXT,
    request TEXT, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, answer TEXT, cause TEXT, scan_failures INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX model_job_identity ON model_jobs(kind, caller, key)
    WHERE kind='request' OR state NOT IN ('done', 'failed')"""]
VERSION = 1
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


def prepare(db, *, create=True):
    db.execute(f"PRAGMA busy_timeout = {BUSY_MS}")
    version, = db.execute("PRAGMA user_version").fetchone()
    if create and version == 0:
        with db:
            db.execute("BEGIN IMMEDIATE")
            version, = db.execute("PRAGMA user_version").fetchone()
            if version == 0:
                for statement in SCHEMA:
                    db.execute(statement)
                db.execute(f"PRAGMA user_version={VERSION}")
                version = VERSION
    if version != VERSION:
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
            return {"lastPass": None, "lastRun": None, "reports": {}, "modelJobs": {}}
        with cls.read_only(path) as journal:
            return journal.summary()

    def summary(self):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        row = cursor.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
        run = dict(row) if row is not None else None
        if run is not None and run["verification"] is not None:
            run["verification"] = json.loads(run["verification"])
        return {"lastPass": self.status("lastPass"), "lastRun": run, "modelJobs": self.job_counts(),
                "reports": dict(self.db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}

    def now(self):
        return int(self.clock())

    def failed_actions(self, target):
        return {action for action, in self.db.execute(
            "SELECT action FROM retry WHERE target=? AND outcome=?", (target, Outcome.UNRESOLVED.value))}

    def attempts(self, target, action):
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?", (target, action)).fetchone()
        return row[0] if row else 0

    def blocked(self, target, shared=None):
        """Whether target is backing off, or any target's shared action is (NULL, for none, matches no row)."""
        return self.db.execute("SELECT 1 FROM retry WHERE after>? AND (target=? OR action=?)",
                               (self.now(), target, shared)).fetchone() is not None

    def begin(self, fault):
        with self.db:
            return self._begin(fault)

    def begin_escalation(self, fault):
        with self.db:
            run = self._begin(fault)
            self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, key, target) VALUES (?, ?, ?)",
                            (JobKind.FAULT.value, fault.key, fault.key))
        return run

    def withdraw(self, run):
        with self.db:
            self.db.execute("DELETE FROM runs WHERE id=? AND outcome=?", (run, Outcome.STARTED.value))

    def _begin(self, fault):
        return self._insert_run(fault.key, fault.observed, fault.cause, fault.action, self.now(), Outcome.STARTED)

    def _insert_run(self, target, observed, cause, action, started, outcome, verification=None):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, verification) "
                               "VALUES (?, ?, ?, ?, ?, ?, ?)", (target, started, observed, cause, action.value,
                               outcome.value, json.dumps(verification) if verification is not None else None)).lastrowid

    def recent(self, target):
        return self.db.execute("SELECT started, action, outcome FROM runs WHERE target IS ? ORDER BY id DESC LIMIT ?",
                               (target, RECENT_RUN_LIMIT)).fetchall()

    def settle(self, run, fault, outcome: Outcome, verification, report=None, *, retry_after):
        """With retry_after=None, settle the run without charging an attempt or changing its ladder. A restored
        target clears the rest of its ladder when an attempt was charged."""
        target, action = fault.key, fault.action.value
        with self.db:
            self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                            (outcome.value, json.dumps(verification), run))
            if report is not None:
                self.queue_report(run, report)
            if retry_after is None:
                return
            self.db.execute("""INSERT INTO retry VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(target, action) DO UPDATE SET attempts=excluded.attempts,
                            after=max(retry.after, excluded.after), outcome=excluded.outcome""",
                            (target, action, self.attempts(target, action) + 1, self.now() + retry_after,
                             outcome.value))
            if outcome is Outcome.RESTORED:
                self.db.execute("DELETE FROM retry WHERE target=? AND action<>?", (target, action))

    def recover(self):
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
        return [(run, Fault(target, observed, cause, Action(action))) for run, target, observed, cause, action in
                self.db.execute("SELECT id, target, observed, cause, action FROM runs WHERE outcome=?",
                                (Outcome.STARTED.value,))]

    def queue_report(self, run, message):
        self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))

    def pending_reports(self, limit=10):
        return self.db.execute("SELECT run, message FROM reports WHERE state='queued' ORDER BY run LIMIT ?",
                               (limit,)).fetchall()

    def mark_report(self, run, state):
        with self.db:
            if run is None:
                self.db.execute("UPDATE reports SET state=? WHERE state='sending'", (state,))
            else:
                self.db.execute("UPDATE reports SET state=? WHERE run=?", (state, run))

    def expire(self, faulty):
        with self.db:
            for target, action in self.db.execute("SELECT target, action FROM retry WHERE after<=?",
                                                  (self.now(),)).fetchall():
                if target not in faulty:
                    self.db.execute("DELETE FROM retry WHERE target=? AND action=?", (target, action))

    def status(self, key):
        row = self.db.execute("SELECT value FROM status WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def set_status(self, key, value):
        with self.db:
            if value is None:
                self.db.execute("DELETE FROM status WHERE key=?", (key,))
            else:
                self.db.execute("INSERT OR REPLACE INTO status VALUES (?, ?)", (key, json.dumps(value)))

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

    def running_jobs(self):
        return self.jobs("WHERE state=?", JobState.RUNNING.value).fetchall()

    def open_jobs(self):
        return self.jobs(f"WHERE state IN ({','.join('?' * len(OPEN))}) ORDER BY id", *(s.value for s in OPEN)).fetchall()

    def due_job(self):
        return self.jobs("WHERE state=? AND due<=? ORDER BY due, id LIMIT 1", JobState.QUEUED.value,
                         self.now()).fetchone()

    def _transition(self, job, allowed_states, *assignments, conditions=()):
        changes = ", ".join(sql for sql, *_ in assignments)
        values = tuple(value for _, *params in assignments for value in params)
        states = tuple(state.value for state in allowed_states)
        extra, bound = zip(*conditions) if conditions else ((), ())
        where = " AND ".join((f"id=? AND version=? AND state IN ({','.join('?' * len(states))})", *extra))
        return self.db.execute(f"UPDATE model_jobs SET {changes}, version=version+1 "
                               f"WHERE {where}", (*values, job.id, job.version, *states, *bound)).rowcount > 0

    def claim(self, job):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.running_jobs() or self.repair_in_progress():
                return None
            now = self.now()
            won = self._transition(job, (JobState.QUEUED,), ("state=?", JobState.RUNNING.value),
                                   ("attempts=attempts+1",), ("started=?", now), ("scan_failures=0",),
                                   conditions=(("due<=?", now),))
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

    def settle_job(self, job, settlement, verification, report_for=None):
        with self.db:
            won = self._transition(job, (JobState.RUNNING,), ("state=?", settlement.state.value),
                                   ("due=?", self.now() + settlement.delay),
                                   ("answer=?", clip(settlement.answer, ANSWER_BYTES)),
                                   ("cause=?", clip(settlement.cause, CAUSE_BYTES)), ("started=NULL",))
            if won:
                run = self._insert_run(job.target, settlement.observed, settlement.cause, Action.MODEL, job.started,
                                       settlement.outcome, verification)
                if report_for is not None:
                    self.queue_report(run, report_for(run))
        return won

    def retire_job(self, job, reason):
        with self.db:
            return self._transition(job, RETIRABLE, ("state=?", JobState.DONE.value), ("cause=?", reason),
                                    conditions=(("kind=?", JobKind.FAULT.value),))
