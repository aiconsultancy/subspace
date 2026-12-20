"""The Chief Engineer's journal: its SQLite schema and every query on it, so policy lives in engineer.py alone.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, shared=None)          target is backing off, or any target's shared action is
    journal.begin(fault)                          record a started run; returns the run ID
    journal.settle(run, fault, outcome, verification, report=None, *, retry_after)
                                                  finish a run, set its ladder row's next try retry_after seconds
                                                  on (None for a deferred run, which leaves the ladder alone), and
                                                  queue its report
    journal.recover()                             runs a crash left started, as (run, Fault); unconfirmed sends
                                                  become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                queued reports, oldest first, as (run, message)
    journal.mark_report(run, *, state)            sending, sent or uncertain
    journal.runs_since(started, *, target=None, outcome=None)
                                                  matching runs since started (inclusive), oldest ID first,
                                                  with verification decoded from JSON
    journal.reports_since(started, *, state=None, target=None)
                                                  matching reports by their run's start time (inclusive), oldest ID first
    journal.totals()                              count and greatest ID (zero when empty) for runs and reports
    journal.last_run_id()                         newest run ID (zero when empty)
    journal.runs_after(run_id, *, target=None, outcome=None)   matching newer runs, oldest first
    journal.report_state(run_id)                  delivery state of the report for that exact run, or None
    journal.report_ids(*, state)                  run IDs with reports in the requested delivery state
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from contextlib import closing, contextmanager
import json
import sqlite3
import time

from engineer_model import Action, Fault, Outcome, ReportState

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
);
CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued');
CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT);
"""
VERSION = 1


def prepare(db, *, create=True):
    db.execute("PRAGMA busy_timeout = 5000")
    version, = db.execute("PRAGMA user_version").fetchone()
    if create and version == 0:
        db.executescript(SCHEMA + f"PRAGMA user_version={VERSION};")
        version, = db.execute("PRAGMA user_version").fetchone()
    if version != VERSION:
        raise ValueError("Unsupported Engineer journal schema")


def run_record(row):
    run = dict(row)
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
            return {"lastPass": None, "lastRun": None, "reports": {}}
        with cls.read_only(path) as journal:
            return journal.summary()

    def _rows(self, sql, params=()):
        """The rows of a query, each as a mapping by column name."""
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor.execute(sql, params).fetchall()

    def summary(self):
        rows = self._rows("SELECT * FROM runs ORDER BY id DESC LIMIT 1")
        return {"lastPass": self.status("lastPass"), "lastRun": run_record(rows[0]) if rows else None,
                "reports": dict(self.db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}

    def runs_since(self, started, *, target=None, outcome: Outcome | None = None):
        value = outcome.value if outcome is not None else None
        return [run_record(row) for row in self._rows(
            "SELECT * FROM runs WHERE started>=? AND (? IS NULL OR target=?) AND (? IS NULL OR outcome=?) ORDER BY id",
            (started, target, target, value, value))]

    def reports_since(self, started, *, state: ReportState | None = None, target=None):
        value = state.value if state is not None else None
        return [dict(row) for row in self._rows(
            "SELECT reports.* FROM reports JOIN runs ON runs.id=reports.run WHERE runs.started>=? "
            "AND (? IS NULL OR reports.state=?) AND (? IS NULL OR runs.target=?) ORDER BY reports.run",
            (started, value, value, target, target))]

    def totals(self):
        return {table: dict(zip(("count", "lastID"), self.db.execute(
            f"SELECT COUNT(*), COALESCE(MAX({key}), 0) FROM {table}").fetchone(), strict=True))
                for table, key in (("runs", "id"), ("reports", "run"))}

    def last_run_id(self):
        return self.db.execute("SELECT COALESCE(MAX(id), 0) FROM runs").fetchone()[0]

    def runs_after(self, run_id, *, target=None, outcome: Outcome | None = None):
        value = outcome.value if outcome is not None else None
        return [run_record(row) for row in self._rows(
            "SELECT * FROM runs WHERE id>? AND (? IS NULL OR target=?) AND (? IS NULL OR outcome=?) ORDER BY id",
            (run_id, target, target, value, value))]

    def report_state(self, run_id):
        row = self.db.execute("SELECT state FROM reports WHERE run=?", (run_id,)).fetchone()
        return ReportState(row[0]) if row else None

    def report_ids(self, *, state: ReportState):
        return {run for run, in self.db.execute("SELECT run FROM reports WHERE state=?", (state.value,))}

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
            started = Outcome.STARTED.value
            run = self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                                  "VALUES (?, ?, ?, ?, ?, ?)", (fault.key, self.now(), fault.observed, fault.cause,
                                                                fault.action.value, started)).lastrowid
        return run

    def settle(self, run, fault, outcome: Outcome, verification, report=None, *, retry_after):
        """Only a settled, non-deferred run charges an attempt; a deferred one changes only its run. A restored target
        clears the rest of its ladder."""
        target, action = fault.key, fault.action.value
        with self.db:
            self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                            (outcome.value, json.dumps(verification), run))
            if report is not None:
                self.queue_report(run, report)
            if outcome is Outcome.DEFERRED:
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
            self.db.execute("UPDATE reports SET state=? WHERE state=?",
                            (ReportState.UNCERTAIN.value, ReportState.SENDING.value))
        return [(run, Fault(target, observed, cause, Action(action))) for run, target, observed, cause, action in
                self.db.execute("SELECT id, target, observed, cause, action FROM runs WHERE outcome=?",
                                (Outcome.STARTED.value,))]

    def queue_report(self, run, message):
        self.db.execute("INSERT INTO reports (run, message, state) VALUES (?, ?, ?)",
                        (run, message, ReportState.QUEUED.value))

    def pending_reports(self, limit=10):
        return self.db.execute("SELECT run, message FROM reports WHERE state=? ORDER BY run LIMIT ?",
                               (ReportState.QUEUED.value, limit)).fetchall()

    def mark_report(self, run, *, state: ReportState):
        with self.db:
            if run is None:
                self.db.execute("UPDATE reports SET state=? WHERE state=?", (state.value, ReportState.SENDING.value))
            else:
                self.db.execute("UPDATE reports SET state=? WHERE run=?", (state.value, run))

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
