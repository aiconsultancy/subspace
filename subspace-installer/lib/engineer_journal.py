"""The Chief Engineer's journal: schema, repair history, report outbox and durable model queue.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, shared=None)          target is backing off, or any target's shared action is
    journal.begin(fault)                          record a started run and queue an escalation atomically
    journal.settle(run, fault, outcome, verification, report=None, *, retry_after)
                                                  finish a run, set its ladder row's next try retry_after seconds
                                                  on (None for a skipped run, which leaves the ladder alone), and
                                                  queue its report
    journal.recover()                             runs a crash left started, as (run, Fault); unconfirmed sends
                                                  become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                queued reports, oldest first, as (run, message)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass
    journal.due_job() / journal.claim(job)        inspect due work; atomically admit one attempt
    journal.settle_job(...) / journal.retire_jobs(scan)  store model outcomes or close restored faults
    journal.enqueue_request(identity, text) / journal.request_result(id, scope)   caller-scoped request receipts
    connect(path)                                 a connection that waits out a busy journal
    request_identity(origin, owner, key) / request_scope(origin, owner)   one rule for every request intake
    valid_request(text) / canonical_request_id(key)   what any intake admits, up to REQUEST_TEXT_LIMIT bytes

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from contextlib import closing, contextmanager
import json
import sqlite3
import time
import uuid

from engineer_model import OBSERVED, Action, Fault, Job, JobState, Outcome

SCHEMA = ["""CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
)""", """CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
)""",
    "CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued')",
    "CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT)",
    """CREATE TABLE IF NOT EXISTS model_jobs (
    id INTEGER PRIMARY KEY, identity TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, request TEXT,
    state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, result TEXT, scan_failures INTEGER NOT NULL DEFAULT 0
)""", "CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(identity) WHERE kind='request' OR state!='done'"]
VERSION = 1
REPAIR_IN_PROGRESS = ("SELECT 1 FROM runs WHERE outcome=? AND action NOT IN ("
                      + ",".join("?" for _ in OBSERVED) + ") LIMIT 1")
BUSY_MS = 5000
# Operator request text, in UTF-8 bytes, as every intake admits it.
REQUEST_TEXT_LIMIT = 2000
# The local request listener's state, shown by engineer.py status.
LOCAL_INTAKE = "localIntake"


class RequestReused(ValueError):
    """A request ID came back with different text: the caller must choose a new ID."""


def connect(path):
    """A connection to the journal at path that waits up to BUSY_MS for another writer, as prepare() sets."""
    db = sqlite3.connect(path, timeout=BUSY_MS / 1000)
    db.execute(f"PRAGMA busy_timeout = {BUSY_MS}")
    return db


def valid_request(text):
    """Whether text is a request any intake admits: non-blank UTF-8, without NUL, at most REQUEST_TEXT_LIMIT bytes.
    A lone surrogate, which an undecodable command line yields, is not UTF-8."""
    try:
        size = len(text.encode()) if isinstance(text, str) else None
    except UnicodeEncodeError:
        return False
    return size is not None and 0 < size <= REQUEST_TEXT_LIMIT and bool(text.strip()) and "\0" not in text


def canonical_request_id(key):
    """The request ID key, a UUID or its text in any form uuid reads, in canonical form. Raises ValueError."""
    if isinstance(key, uuid.UUID):
        return str(key)
    if not isinstance(key, str):
        raise ValueError("A request ID must be a UUID")
    return str(uuid.UUID(key))


def request_identity(origin, owner, key):
    """A request's durable identity: the intake it came through, the caller who owns it there, and the caller's
    key, so that two callers' keys never collide and a retry finds its own request."""
    return f"{origin}:{owner}:{key}"


def request_scope(origin, owner=None):
    """The identity prefix one caller may inspect, or the whole intake's with no owner (root, locally)."""
    return f"{origin}:" if owner is None else f"{origin}:{owner}:"


def prepare(db, *, create=True):
    db.execute(f"PRAGMA busy_timeout = {BUSY_MS}")
    if not create:
        version, = db.execute("PRAGMA user_version").fetchone()
        if version != VERSION:
            raise ValueError("Unsupported Engineer journal schema")
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        version, = db.execute("PRAGMA user_version").fetchone()
        if version not in (0, VERSION):
            raise ValueError("Unsupported Engineer journal schema")
        for statement in SCHEMA:
            db.execute(statement)
        db.execute(f"PRAGMA user_version={VERSION}")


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
            return {"lastPass": None, "lastRun": None, "reports": {}, "modelJobs": {}, LOCAL_INTAKE: None}
        with cls.read_only(path) as journal:
            return journal.summary()

    def summary(self):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        row = cursor.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
        run = dict(row) if row is not None else None
        if run is not None and run["verification"] is not None:
            run["verification"] = json.loads(run["verification"])
        return {"lastPass": self.status("lastPass"), "lastRun": run, "modelJobs": self.job_counts(self.db),
                LOCAL_INTAKE: self.status(LOCAL_INTAKE),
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
            run = self.start(fault, self.now())
            if fault.action is Action.ESCALATE:
                self.db.execute("INSERT OR IGNORE INTO model_jobs (identity, kind, target) VALUES (?, 'fault', ?)",
                                ("fault:" + fault.key, fault.key))
        return run

    def start(self, fault, started):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, ?)", (fault.key, started, fault.observed, fault.cause,
                                                             fault.action.value, Outcome.STARTED.value)).lastrowid

    def finish(self, run, outcome, verification):
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome.value, json.dumps(verification), run))

    def recent(self, target):
        return self.db.execute("SELECT started, action, outcome FROM runs WHERE target=? ORDER BY id DESC LIMIT 6",
                               (target,)).fetchall()

    def settle(self, run, fault, outcome: Outcome, verification, report=None, *, retry_after):
        """A run without a retry time charges no attempt. A restored target
        clears the rest of its ladder."""
        target, action = fault.key, fault.action.value
        with self.db:
            self.finish(run, outcome, verification)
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

    def enqueue_request(self, request_id, text, target=None):
        """The job ID of request_id (a request_identity), queued now or by an earlier attempt with the same text.
        Raises RequestReused if that ID came with other text, ValueError if the request is invalid."""
        if not (0 < len(request_id) <= 256 and valid_request(text)):
            raise ValueError("Invalid Engineer request")
        identity = "request:" + request_id
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO model_jobs (identity, kind, target, request) VALUES (?, 'request', ?, ?)",
                            (identity, target, text))
            id_, saved_target, saved_text = self.db.execute("SELECT id, target, request FROM model_jobs WHERE identity=?",
                                                           (identity,)).fetchone()
            if (target, text) != (saved_target, saved_text):
                raise RequestReused("Request ID was reused with different input")
        return id_

    def request_result(self, job_id, identity_prefix):
        prefix = "request:" + identity_prefix
        row = self.db.execute("SELECT id, state, attempts, due, result FROM model_jobs WHERE id=? AND kind='request' "
                              "AND substr(identity, 1, length(?))=?", (job_id, prefix, prefix)).fetchone()
        if row:
            id_, state, attempts, due, result = row
            return {"id": id_, "state": state, "attempts": attempts,
                    "due": due if state == JobState.QUEUED.value and due else None,
                    "result": result}
        return None

    @staticmethod
    def job_counts(db):
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='model_jobs'").fetchone():
            return {}
        return dict(db.execute("SELECT state, COUNT(*) FROM model_jobs GROUP BY state"))

    def jobs(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = Job.row
        return cursor.execute("SELECT id, target, request, state, attempts, started, scan_failures FROM model_jobs "
                              + clause, args)

    def running_jobs(self):
        return self.jobs("WHERE state=?", JobState.RUNNING.value).fetchall()

    def due_job(self):
        running = JobState.RUNNING.value
        return self.jobs("WHERE state=? OR (state=? AND due<=?) ORDER BY state!=?, due, id LIMIT 1",
                         running, JobState.QUEUED.value, self.now(), running).fetchone()

    def claim(self, job):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.running_jobs() or self.db.execute(REPAIR_IN_PROGRESS,
                                                     (Outcome.STARTED.value, *(action.value for action in OBSERVED))).fetchone():
                return None
            now = self.now()
            changed = self.db.execute("UPDATE model_jobs SET state=?, attempts=attempts+1, started=?, scan_failures=0 "
                                      "WHERE id=? AND state=? AND attempts=? AND due<=?",
                                      (JobState.RUNNING.value, now, job.id, JobState.QUEUED.value, job.attempts, now)).rowcount
            return self.jobs("WHERE id=?", job.id).fetchone() if changed else None

    def defer_job(self, job, delay, *, scan_failed=False):
        """Retry before inference begins, without recording a run or using a model attempt."""
        with self.db:
            now = self.now()
            self.db.execute("UPDATE model_jobs SET state=?, due=?, attempts=attempts-?, started=NULL, scan_failures=? "
                            "WHERE id=? AND state=? AND attempts=? AND started IS ? AND due<=?",
                            (JobState.QUEUED.value, now + delay, int(job.state is JobState.RUNNING),
                             job.scan_failures + 1 if scan_failed else 0, job.id, job.state.value, job.attempts,
                             job.started, now))

    def settle_job(self, job, settlement, fault, verification, report):
        with self.db:
            changed = self.db.execute("UPDATE model_jobs SET state=?, due=?, result=?, started=NULL "
                                      "WHERE id=? AND state=? AND attempts=? AND started IS ?",
                                      (settlement.state.value, self.now() + settlement.delay, settlement.message,
                                       job.id, job.state.value, job.attempts, job.started)).rowcount
            if not changed:
                return False
            started = job.started if settlement.record_started else None
            run = self.start(fault, self.now() if started is None else started)
            self.finish(run, settlement.outcome, verification)
            if report is not None:
                self.queue_report(run, report(run))
            return True

    def retire_jobs(self, scan, only_job=None):
        """Only a verified restoration closes an open fault; requests settle independently."""
        states = (JobState.QUEUED.value, JobState.HELD.value)
        with self.db:
            for job in self.jobs("WHERE kind='fault' AND state IN (?,?) AND (? IS NULL OR id=?)",
                                 *states, only_job, only_job).fetchall():
                if scan.restored(job.target):
                    retired = self.db.execute("UPDATE model_jobs SET state=?, result=coalesce(result,'cleared before launch') "
                                              "WHERE id=? AND state=? AND attempts=?",
                                              (JobState.DONE.value, job.id, job.state.value, job.attempts)).rowcount
                    if retired:
                        self.db.execute("DELETE FROM retry WHERE target=? AND action=?", (job.target, Action.ESCALATE.value))
