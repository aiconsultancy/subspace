"""The Chief Engineer's journal: schema, repair history, report outbox and durable model queue.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, shared=None)          target is backing off, or any target's shared action is
    journal.begin(fault) / journal.begin_escalation(fault)   record a started run; the second also queues the
                                                  fault's model job, in the same transaction
    journal.settle(run, fault, outcome, verification, report=None, *, retry_after)
                                                  finish a run, set its ladder row's next try retry_after seconds
                                                  on (None for a run that charges no attempt, which leaves the
                                                  ladder alone), and
                                                  queue report(run), if given
    journal.recover()                             runs a crash left started, as (run, Fault); unconfirmed sends
                                                  become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                queued reports, oldest first, as (run, message)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass
    journal.repair_in_progress()                  a repair run is started and not yet settled
    journal.due_job() / journal.running_jobs()    the next job to work on; jobs with an attempt under way
    journal.claim(job)                            admit one attempt
    journal.defer_job(job, delay, *, scan_failed=False)   reschedule a queued job
    journal.requeue_unstarted(job, delay)         undo a claim whose attempt never started, uncharged
    journal.settle_job(job, settlement, verification, report=None)   store a model outcome and its run
    journal.retire_jobs(scan)                     close fault jobs whose target is restored or no longer watched
    journal.enqueue_request(caller, request_id, text, target=None) / journal.request_result(caller, job_id)
                                                  a caller's request, once per caller and ID, and its receipt
    journal.job_counts()                          jobs per state
Every write a worker races on says whether it won: claim returns the claimed Job or None, the rest a bool.

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from contextlib import closing, contextmanager
from dataclasses import replace
import json
import sqlite3
import time

from engineer_model import OBSERVED, Action, Fault, Job, JobKind, JobState, Outcome

# A model job's identity is (kind, caller, key): for a fault, no caller and its target; for a request, who asked and
# their request ID. A run's target is NULL for a request that names no unit.
SCHEMA = ["""CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
)""", """CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
)""",
    "CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued')",
    "CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT)",
    """CREATE TABLE IF NOT EXISTS model_jobs (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, caller TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, target TEXT,
    request TEXT, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, result TEXT, scan_failures INTEGER NOT NULL DEFAULT 0
)""", f"""CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(kind, caller, key)
    WHERE kind='{JobKind.REQUEST.value}' OR state!='{JobState.DONE.value}'"""]
VERSION = 1
MAX_REQUEST_ID = 128  # bytes
MAX_REQUEST = 2000  # bytes


def prepare(db, *, create=True):
    """Create the schema in a new journal (version 0), once; refuse any version but VERSION."""
    db.execute("PRAGMA busy_timeout = 5000")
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


def job_row(cursor, values):
    fields = dict(zip((column[0] for column in cursor.description), values))
    return Job(**{**fields, "kind": JobKind(fields["kind"]), "state": JobState(fields["state"])})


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
            return self.start(fault.key, fault.observed, fault.cause, fault.action, self.now())

    def begin_escalation(self, fault):
        """Record an escalation's run and queue its target's model job (once while one is open), atomically."""
        with self.db:
            run = self.start(fault.key, fault.observed, fault.cause, fault.action, self.now())
            self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, key, target) VALUES (?, ?, ?)",
                            (JobKind.FAULT.value, fault.key, fault.key))
        return run

    def start(self, target, observed, cause, action, started):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, ?)", (target, started, observed, cause, action.value,
                                                             Outcome.STARTED.value)).lastrowid

    def finish(self, run, outcome, verification):
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome.value, json.dumps(verification), run))

    def recent(self, target):
        return self.db.execute("SELECT started, action, outcome FROM runs WHERE target=? ORDER BY id DESC LIMIT 6",
                               (target,)).fetchall()

    def settle(self, run, fault, outcome: Outcome, verification, report=None, *, retry_after):
        """A run without a retry time (deferred, or skipped for a model conflict) charges no attempt and changes only
        its run. A restored target clears the rest of its ladder."""
        target, action = fault.key, fault.action.value
        with self.db:
            self.finish(run, outcome, verification)
            if report is not None:
                self.queue_report(run, report(run))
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
        """Whether a repair (not an observation) is started and not yet settled."""
        return self.db.execute(f"SELECT 1 FROM runs WHERE outcome=? AND action NOT IN ({','.join('?' * len(OBSERVED))})"
                               " LIMIT 1", (Outcome.STARTED.value, *(a.value for a in OBSERVED))).fetchone() is not None

    def enqueue_request(self, caller, request_id, text, target=None):
        """The job ID of caller's request request_id, queued now or by an earlier attempt with the same text and
        target. Raises ValueError for an invalid request or a request ID reused with other input."""
        if not (isinstance(caller, str) and caller and isinstance(request_id, str)
                and 0 < len(request_id.encode()) <= MAX_REQUEST_ID and 0 < len(text.encode()) <= MAX_REQUEST):
            raise ValueError("Invalid Engineer request")
        identity = (JobKind.REQUEST.value, caller, request_id)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO model_jobs (kind, caller, key, target, request) "
                            "VALUES (?, ?, ?, ?, ?)", (*identity, target, text))
            id_, saved_target, saved_text = self.db.execute(
                "SELECT id, target, request FROM model_jobs WHERE kind=? AND caller=? AND key=?", identity).fetchone()
            if (target, text) != (saved_target, saved_text):
                raise ValueError("Request ID was reused with different input")
        return id_

    def request_result(self, caller, job_id):
        """caller's own request job_id, as {id, state, attempts, due, result}, or None; never its text."""
        row = self.db.execute("SELECT id, state, attempts, due, result FROM model_jobs "
                              "WHERE id=? AND kind=? AND caller=?", (job_id, JobKind.REQUEST.value, caller)).fetchone()
        if row is None:
            return None
        id_, state, attempts, due, result = row
        return {"id": id_, "state": state, "attempts": attempts,
                "due": due if state == JobState.QUEUED.value and due else None, "result": result}

    def job_counts(self):
        return dict(self.db.execute("SELECT state, COUNT(*) FROM model_jobs GROUP BY state"))

    def jobs(self, clause, *args):
        cursor = self.db.cursor()
        cursor.row_factory = job_row
        return cursor.execute("SELECT id, kind, target, request, state, attempts, started, scan_failures "
                              "FROM model_jobs " + clause, args)

    def running_jobs(self):
        return self.jobs("WHERE state=?", JobState.RUNNING.value).fetchall()

    def due_job(self):
        running = JobState.RUNNING.value
        return self.jobs("WHERE state=? OR (state=? AND due<=?) ORDER BY state!=?, due, id LIMIT 1",
                         running, JobState.QUEUED.value, self.now(), running).fetchone()

    def claim(self, job):
        """The job, now running with one more attempt, if this caller won it; None if a job is running, a repair is in
        progress or another writer got there first."""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.running_jobs() or self.repair_in_progress():
                return None
            now = self.now()
            won = self.db.execute("UPDATE model_jobs SET state=?, attempts=attempts+1, started=?, scan_failures=0 "
                                  "WHERE id=? AND state=? AND attempts=? AND due<=?",
                                  (JobState.RUNNING.value, now, job.id, JobState.QUEUED.value, job.attempts,
                                   now)).rowcount
            return self.jobs("WHERE id=?", job.id).fetchone() if won else None

    def defer_job(self, job, delay, *, scan_failed=False):
        """Reschedule a queued job without recording a run or using a model attempt. Whether it won."""
        if job.state is not JobState.QUEUED:
            return False
        with self.db:
            return self._defer_queued(job, delay, scan_failed)

    def _defer_queued(self, job, delay, scan_failed):
        now = self.now()
        return self.db.execute("UPDATE model_jobs SET due=?, scan_failures=? WHERE id=? AND state=? AND attempts=? "
                               "AND due<=?", (now + delay, job.scan_failures + 1 if scan_failed else 0, job.id,
                                              JobState.QUEUED.value, job.attempts, now)).rowcount > 0

    def requeue_unstarted(self, job, delay):
        """Undo this exact claim, without charging its attempt, after recovery finds no published attempt, then defer
        the queued job by delay. Whether it won."""
        with self.db:
            won = self.db.execute("UPDATE model_jobs SET state=?, attempts=attempts-1, started=NULL "
                                  "WHERE id=? AND state=? AND attempts=? AND started=?",
                                  (JobState.QUEUED.value, job.id, JobState.RUNNING.value, job.attempts,
                                   job.started)).rowcount > 0
            if won:
                self._defer_queued(replace(job, state=JobState.QUEUED, attempts=job.attempts - 1, started=None),
                                   delay, False)
        return won

    def settle_job(self, job, settlement, verification, report=None):
        """Store settlement on job and its model run, started when the attempt began, with report(run) if given, in
        one transaction. A request's answer is its result; otherwise the result is the cause. Whether it won."""
        with self.db:
            won = self.db.execute("UPDATE model_jobs SET state=?, due=?, result=?, started=NULL "
                                  "WHERE id=? AND state=? AND attempts=? AND started IS ?",
                                  (settlement.state.value, self.now() + settlement.delay,
                                   settlement.answer or settlement.message, job.id, job.state.value, job.attempts,
                                   job.started)).rowcount > 0
            if won:
                observed = "operator request" if job.kind is JobKind.REQUEST else "model repair"
                run = self.start(job.target, observed, settlement.message, Action.MODEL, job.started or self.now())
                self.finish(run, settlement.outcome, verification)
                if report is not None:
                    self.queue_report(run, report(run))
        return won

    def retire_jobs(self, scan):
        """Close queued or held fault jobs whose target scan shows restored, or no longer watches; never a request
        or a running attempt. Whether any was closed."""
        retired = False
        with self.db:
            for job in self.jobs("WHERE kind=? AND state IN (?,?)", JobKind.FAULT.value, JobState.QUEUED.value,
                                 JobState.HELD.value).fetchall():
                unwatched = scan.config_ok is True and not scan.covers(job.target)
                if not (unwatched or scan.restored(job.target)):
                    continue
                reason = "target no longer watched" if unwatched else "cleared before launch"
                if self.db.execute("UPDATE model_jobs SET state=?, result=coalesce(result,?) WHERE id=? AND state=? "
                                   "AND attempts=?", (JobState.DONE.value, reason, job.id, job.state.value,
                                                      job.attempts)).rowcount:
                    retired = True
                    self.db.execute("DELETE FROM retry WHERE target=? AND action=?",
                                    (job.target, Action.ESCALATE.value))
        return retired
