"""The Chief Engineer's journal: its SQLite schema and every query on it. It records; engineer.py decides what to
record, including every attempt count, cooldown and due time.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target)                       target's own ladder is backing off
    journal.cooling(action) / journal.fleet_attempts(action)   a fleet-wide action's cooldown and its tries
    journal.begin(fault, units)                   record a started run and the units it is for; returns its ID
    journal.pending(action)                       the started fleet-wide run of action, as a Pending, or None
    journal.settled(run)                          whether run has ended
    journal.recover()                             runs a crash left started, as (run, Fault, units); unconfirmed
                                                  sends become uncertain, never resent
    with journal.transaction():                   one commit for the indented calls
        journal.finish_run(run, outcome, verification, report=None)   end a run, queueing its report
        journal.climb(target, action, attempts, after, outcome) / journal.clear_ladder(target, keep)
                                                  a ladder row, and dropping a target's other rows
        journal.set_cooldown(action, attempts, after)   a fleet-wide action's cooldown, apart from every ladder
        journal.put_status(key, value)            a status value that commits with them
    journal.alert_once(key, fault, verification, report_for)   record and report fault once for key, atomically
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                due queued reports, oldest first, as (run, message, refusals)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.refuse_report(run, refusals, due, state)   IRC refused it: queued again until due, or rejected
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from collections import namedtuple
from contextlib import closing, contextmanager
import json
import sqlite3
import time

from engineer_model import FLEET, Action, Fault, Outcome

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL, units TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cooldowns (action TEXT PRIMARY KEY, attempts INTEGER NOT NULL, after INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
);
CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued',
                                    refusals INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT);
"""
VERSION = 2
Pending = namedtuple("Pending", "run started units fault")


def prepare(db, *, create=True):
    db.execute("PRAGMA busy_timeout = 5000")
    version, = db.execute("PRAGMA user_version").fetchone()
    if create and version == 0:
        db.executescript(SCHEMA + f"PRAGMA user_version={VERSION};")
        version, = db.execute("PRAGMA user_version").fetchone()
    if version != VERSION:
        raise ValueError("Unsupported Engineer journal schema")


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
            return {"lastPass": None, "lastRun": None, "reports": {}, "ircRejected": None}
        with cls.read_only(path) as journal:
            return journal.summary()

    def summary(self):
        cursor = self.db.cursor()
        cursor.row_factory = sqlite3.Row
        row = cursor.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
        run = dict(row) if row is not None else None
        if run is not None:
            run["units"] = json.loads(run["units"])
            if run["verification"] is not None:
                run["verification"] = json.loads(run["verification"])
        return {"lastPass": self.status("lastPass"), "lastRun": run, "ircRejected": self.status("ircRejected"),
                "reports": dict(self.db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}

    def now(self):
        return int(self.clock())

    def transaction(self):
        return self.db

    def failed_actions(self, target):
        return {action for action, in self.db.execute(
            "SELECT action FROM retry WHERE target=? AND outcome=?", (target, Outcome.UNRESOLVED.value))}

    def attempts(self, target, action):
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?", (target, action)).fetchone()
        return row[0] if row else 0

    def blocked(self, target):
        return self.db.execute("SELECT 1 FROM retry WHERE after>? AND target=?",
                               (self.now(), target)).fetchone() is not None

    def cooling(self, action):
        return self.db.execute("SELECT 1 FROM cooldowns WHERE after>? AND action=?",
                               (self.now(), action.value)).fetchone() is not None

    def fleet_attempts(self, action):
        row = self.db.execute("SELECT attempts FROM cooldowns WHERE action=?", (action.value,)).fetchone()
        return row[0] if row else 0

    def begin(self, fault, units):
        with self.db:
            return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, units) "
                                   "VALUES (?, ?, ?, ?, ?, ?, ?)",
                                   (fault.key, self.now(), fault.observed, fault.cause, fault.action.value,
                                    Outcome.STARTED.value, json.dumps(list(units)))).lastrowid

    def started_runs(self, clause="", *args):
        return [Pending(run, started, json.loads(units), Fault(target, observed, cause, Action(action)))
                for run, started, units, target, observed, cause, action in self.db.execute(
                    "SELECT id, started, units, target, observed, cause, action FROM runs WHERE outcome=?" + clause,
                    (Outcome.STARTED.value, *args))]

    def pending(self, action):
        runs = self.started_runs(" AND action=? AND target=? ORDER BY id DESC LIMIT 1", action.value, FLEET)
        return runs[0] if runs else None

    def settled(self, run):
        row = self.db.execute("SELECT outcome FROM runs WHERE id=?", (run,)).fetchone()
        return row is not None and row[0] != Outcome.STARTED.value

    def recover(self):
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
        return [(run.run, run.fault, run.units) for run in self.started_runs()]

    def finish_run(self, run, outcome: Outcome, verification, report=None):
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome.value, json.dumps(verification), run))
        if report is not None:
            self.queue_report(run, report)

    def climb(self, target, action, attempts, after, outcome: Outcome):
        self.db.execute("""INSERT INTO retry VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(target, action) DO UPDATE SET attempts=excluded.attempts,
                        after=max(retry.after, excluded.after), outcome=excluded.outcome""",
                        (target, action, attempts, after, outcome.value))

    def clear_ladder(self, target, keep):
        self.db.execute("DELETE FROM retry WHERE target=? AND action<>?", (target, keep))

    def set_cooldown(self, action, attempts, after):
        self.db.execute("INSERT OR REPLACE INTO cooldowns VALUES (?, ?, ?)", (action, attempts, after))

    def alert_once(self, key, fault, verification, report_for):
        """Record fault as an observed run and queue report_for(run), unless one was already recorded for key: the
        check, the run, its report and the mark are one transaction. Returns the run, or None."""
        with self.db:
            if self.status("alerted") == key:
                return None
            run = self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, verification,"
                                  " units) VALUES (?, ?, ?, ?, ?, ?, ?, '[]')",
                                  (fault.key, self.now(), fault.observed, fault.cause, fault.action.value,
                                   Outcome.OBSERVED.value, json.dumps(verification))).lastrowid
            self.queue_report(run, report_for(run))
            self.db.execute("INSERT OR REPLACE INTO status VALUES ('alerted', ?)", (json.dumps(key),))
        return run

    def queue_report(self, run, message):
        self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))

    def pending_reports(self, limit=10):
        return self.db.execute("SELECT run, message, refusals FROM reports WHERE state='queued' AND due<=? "
                               "ORDER BY run LIMIT ?", (self.now(), limit)).fetchall()

    def mark_report(self, run, state):
        with self.db:
            if run is None:
                self.db.execute("UPDATE reports SET state=? WHERE state='sending'", (state,))
            else:
                self.db.execute("UPDATE reports SET state=? WHERE run=?", (state, run))

    def refuse_report(self, run, refusals, due, state):
        with self.db:
            self.db.execute("UPDATE reports SET refusals=?, due=?, state=? WHERE run=?", (refusals, due, state, run))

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
            self.put_status(key, value)

    def put_status(self, key, value):
        if value is None:
            self.db.execute("DELETE FROM status WHERE key=?", (key,))
        else:
            self.db.execute("INSERT OR REPLACE INTO status VALUES (?, ?)", (key, json.dumps(value)))
