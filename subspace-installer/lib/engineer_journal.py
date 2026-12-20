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
Standard library only.
"""

from collections import namedtuple
from dataclasses import dataclass, fields
from engineer_model import LastPass, ReportState
from engineer_model import OBSERVED, OPEN, RETIRABLE, Job, JobKind, JobState, Receipt, Request
from contextlib import closing, contextmanager
import json
import sqlite3
import time

from engineer_model import FLEET, Action, BootTime, Fault, Outcome, Run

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
VERSION = 2
RECENT_RUN_LIMIT = 6
JOB_SCHEMA = ("""CREATE TABLE IF NOT EXISTS model_jobs (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, caller TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, target TEXT,
    request TEXT, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, answer TEXT, cause TEXT, scan_failures INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0
)""", """CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(kind, caller, key)
    WHERE kind='request' OR state NOT IN ('done', 'failed')""")
RUN_COLUMNS = "id, started, units, target, observed, cause, action, launch_boot_id, launch_boottime"
Ladder = namedtuple("Ladder", "attempts after outcome run")


def prepare(db, *, create=True):
    db.execute("PRAGMA busy_timeout = 5000")
    version, = db.execute("PRAGMA user_version").fetchone()
    if create and version in (0, VERSION):
        with db:
            db.execute("BEGIN IMMEDIATE")
            version, = db.execute("PRAGMA user_version").fetchone()
            if version == 0:
                for statement in SCHEMA.split(";"):
                    db.execute(statement)
                db.execute(f"PRAGMA user_version={VERSION}")
                version = VERSION
            if version == VERSION:
                for statement in JOB_SCHEMA:
                    db.execute(statement)
    if version != VERSION:
        raise ValueError("Unsupported Engineer journal schema")


JOB_COLUMNS = ", ".join(field.name for field in fields(Job))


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

    def enqueue_request(self, request: Request):
        identity = (JobKind.REQUEST.value, request.caller, request.request_id)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, caller, key, target, request) "
                            "VALUES (?, ?, ?, ?, ?)", (*identity, request.target, request.text))
            id_, saved_target, saved_text = self.db.execute(
                "SELECT id, target, request FROM model_jobs WHERE kind=? AND caller=? AND key=?", identity).fetchone()
            if (request.target, request.text) != (saved_target, saved_text):
                raise ValueError("Request ID was reused with different input")
        return id_

    def request_result(self, caller, job_id) -> Receipt | None:
        row = self.db.execute("SELECT id, state, attempts, due, answer, cause FROM model_jobs "
                              "WHERE id=? AND kind=? AND caller=?", (job_id, JobKind.REQUEST.value, caller)).fetchone()
        if row is None:
            return None
        id_, raw, attempts, due, answer, cause = row
        state = JobState(raw)
        return Receipt(id_, state, attempts, due if state is JobState.QUEUED else None, answer, cause)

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
                                   ("due=?", self.now() + settlement.delay), ("answer=?", settlement.answer),
                                   ("cause=?", settlement.cause), ("started=NULL",))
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
