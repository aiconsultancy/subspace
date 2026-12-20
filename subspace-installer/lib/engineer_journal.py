"""The Chief Engineer's journal: its SQLite schema and every query on it, so policy lives in engineer.py alone.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target)                       target's own ladder is backing off
    journal.cooling(action)                       a fleet-wide action is in its cooldown
    journal.begin(fault, units=None)              record a started run, and a fleet-wide run's units; returns its ID
    journal.pending(action)                       the started fleet-wide run of action, as (run, started, units)
    journal.settle(run, fault, outcome, verification, report=None, *, retry_after, units=None)
                                                  finish a run, set its ladder row's next try retry_after seconds
                                                  on (None leaves the ladder alone), and queue its report. A
                                                  fleet-wide run sets its action's cooldown instead, and records
                                                  each (unit, outcome) in units on that unit's own ladder
    journal.recover()                             runs a crash left started, as (run, Fault, units or None);
                                                  unconfirmed sends become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                due queued reports, oldest first, as (run, message)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.refuse_report(run, limit)             IRC refused it: queue it again with its own backoff, or after
                                                  limit refusals hold it as rejected
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

from contextlib import closing, contextmanager
import json
import sqlite3
import time

from engineer_model import Action, Fault, Outcome

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL, units TEXT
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
VERSION = 1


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
        if run is not None and run["verification"] is not None:
            run["verification"] = json.loads(run["verification"])
        return {"lastPass": self.status("lastPass"), "lastRun": run, "ircRejected": self.status("ircRejected"),
                "reports": dict(self.db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}

    def now(self):
        return int(self.clock())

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

    def begin(self, fault, units=None):
        with self.db:
            started = Outcome.STARTED.value
            run = self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, units) "
                                  "VALUES (?, ?, ?, ?, ?, ?, ?)", (fault.key, self.now(), fault.observed, fault.cause,
                                                                   fault.action.value, started,
                                                                   None if units is None else json.dumps(units))
                                  ).lastrowid
        return run

    def pending(self, action):
        row = self.db.execute("SELECT id, started, units FROM runs WHERE outcome=? AND action=? AND units IS NOT NULL "
                              "ORDER BY id DESC LIMIT 1", (Outcome.STARTED.value, action.value)).fetchone()
        return None if row is None else (row[0], row[1], json.loads(row[2]))

    def settle(self, run, fault, outcome: Outcome, verification, report=None, *, retry_after, units=None):
        """A run without a retry time changes only its run; a deferred one charges no attempt. A restored target
        clears the rest of its ladder. A fleet-wide run (units given) sets its action's cooldown, kept apart from
        every ladder, whose attempts grow until a run restores all its units; each unit's row records only how the
        run ended for it, due at once, so a unit seen healthy later starts a fresh ladder."""
        action = fault.action.value
        with self.db:
            self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                            (outcome.value, json.dumps(verification), run))
            if report is not None:
                self.queue_report(run, report)
            if retry_after is None:
                return
            if units is None:
                if outcome is not Outcome.DEFERRED:
                    self.climb(fault.key, action, outcome, retry_after)
                return
            attempts = 0 if outcome is Outcome.RESTORED else self.fleet_attempts(fault.action) + (
                outcome is not Outcome.DEFERRED)
            self.db.execute("INSERT OR REPLACE INTO cooldowns VALUES (?, ?, ?)", (action, attempts,
                                                                                 self.now() + retry_after))
            for unit, result in units if outcome is not Outcome.DEFERRED else ():
                self.climb(unit, action, result, 0)

    def climb(self, target, action, outcome, retry_after):
        self.db.execute("""INSERT INTO retry VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(target, action) DO UPDATE SET attempts=excluded.attempts,
                        after=max(retry.after, excluded.after), outcome=excluded.outcome""",
                        (target, action, self.attempts(target, action) + 1, self.now() + retry_after, outcome.value))
        if outcome is Outcome.RESTORED:
            self.db.execute("DELETE FROM retry WHERE target=? AND action<>?", (target, action))

    def recover(self):
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
        return [(run, Fault(target, observed, cause, Action(action)), units and json.loads(units))
                for run, target, observed, cause, action, units in self.db.execute(
                    "SELECT id, target, observed, cause, action, units FROM runs WHERE outcome=?",
                    (Outcome.STARTED.value,))]

    def queue_report(self, run, message):
        self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))

    def pending_reports(self, limit=10):
        return self.db.execute("SELECT run, message FROM reports WHERE state='queued' AND due<=? ORDER BY run LIMIT ?",
                               (self.now(), limit)).fetchall()

    def refuse_report(self, run, limit):
        with self.db:
            self.db.execute("UPDATE reports SET refusals=refusals+1, due=?+min(3600, 60 << min(refusals, 6)), "
                            "state=CASE WHEN refusals+1>=? THEN 'rejected' ELSE 'queued' END WHERE run=?",
                            (self.now(), limit, run))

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
