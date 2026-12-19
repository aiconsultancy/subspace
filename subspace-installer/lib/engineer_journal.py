"""The Chief Engineer's journal: its SQLite schema and every query on it, so policy lives in engineer.py alone.

    journal = Journal(db, clock)                  create the schema, or refuse an unknown version
    journal.failed_actions(target)                actions whose last attempt left target unresolved
    journal.attempts(target, action)              tries of action on target in its current ladder
    journal.blocked(target, action)               target is backing off, or for a reapply, any target's reapply is
    journal.begin(fault, attempts, delay)         record a started run and its ladder row; returns the run ID
    journal.settle(run, fault, outcome, verification, after, attempts=None, report=None)
                                                  finish a run and its ladder row, and queue its report
    journal.recover()                             runs a crash left started, as (run, Fault); unconfirmed sends
                                                  become uncertain, never resent
    journal.queue_report(run, message)            queue one report line
    journal.pending_reports(limit)                queued reports, oldest first, as (run, message)
    journal.mark_report(run, state)               sending, sent or uncertain
    journal.expire(faulty)                        drop ladder rows past their backoff whose target is not in faulty
    journal.status(key) / journal.set_status(key, value)   small JSON values, such as the last pass
    report_line(...)                              one bounded IRC line for a settled run

A run's outcome is an Outcome (engineer_model.py). A ladder row (retry) holds, per target and
action, how often it was tried, when it may be tried again and how the last try ended. Standard library only.
"""

import json

from engineer_model import Action, Fault, Outcome
from irc_client import LINE_LIMIT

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
CREATE TABLE IF NOT EXISTS model_jobs (
    id INTEGER PRIMARY KEY, identity TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, request TEXT,
    state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, started INTEGER, result TEXT, closed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS model_job_identity ON model_jobs(identity) WHERE kind='request' OR closed=0;
"""
VERSION = 2
# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


def prepare(db):
    db.execute("PRAGMA busy_timeout = 5000")
    version, = db.execute("PRAGMA user_version").fetchone()
    if version in (0, 1):
        db.executescript(SCHEMA + f"PRAGMA user_version={VERSION};")
        version, = db.execute("PRAGMA user_version").fetchone()
    if version != VERSION:
        raise ValueError("Unsupported Engineer journal schema")


def report_line(run, fault, outcome, after, scan, channel, next_step, repair_error=None, unverified=()):
    """The run's report: target, what was seen and why, what was done and how it ended, the checks that passed,
    the impact and next_step, within one IRC line to channel. unverified names checks the pass could not make."""
    label = {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)
    impact = ", ".join(name for name, ok in scan.checks().items() if not ok)[:IMPACT_LIMIT] or "none observed"
    impact += "".join(f"; {check} unverified" for check in unverified)
    passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    summary = (f"Engineer #{run}: {fault.key[:TARGET_LIMIT]} {fault.observed}; {detail[:DETAIL_LIMIT]}; {label}: "
               f"{Outcome(outcome).value} ({after}); passed: {passed or 'no endpoint checks'}; impact: {impact}")
    suffix = f"; next: {next_step}."
    limit = LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)
    return summary[:limit] + suffix


class Journal:
    def __init__(self, db, clock):
        self.db, self.clock = db, clock
        prepare(db)

    def now(self):
        return int(self.clock())

    def failed_actions(self, target):
        return {action for action, in self.db.execute(
            "SELECT action FROM retry WHERE target=? AND outcome=?", (target, Outcome.UNRESOLVED.value))}

    def attempts(self, target, action):
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?", (target, action)).fetchone()
        return row[0] if row else 0

    def blocked(self, target, action):
        # One reinstall can cover several broken units, so a reapply is not retried under a new unit name either.
        return self.db.execute(
            "SELECT 1 FROM retry WHERE after>? AND (target=? OR (?='reapply' AND action='reapply'))",
            (self.now(), target, action)).fetchone() is not None

    def begin(self, fault, attempts, delay):
        with self.db:
            started = Outcome.STARTED.value
            run = self.start(fault, self.now())
            self.db.execute("INSERT OR REPLACE INTO retry VALUES (?, ?, ?, ?, ?)",
                            (fault.key, fault.action.value, attempts + 1, self.now() + delay, started))
        return run

    def start(self, fault, started):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, ?)", (fault.key, started, fault.observed, fault.cause,
                                                             fault.action.value, Outcome.STARTED.value)).lastrowid

    def finish(self, run, outcome, verification):
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (Outcome(outcome).value, json.dumps(verification), run))

    def recent(self, target):
        return self.db.execute("SELECT started, action, outcome FROM runs WHERE target=? ORDER BY id DESC LIMIT 6",
                               (target,)).fetchall()

    def settle(self, run, fault, outcome, verification, after, attempts=None, report=None):
        """Finish run. With attempts, set its ladder row's retry time and count; without, as for a run a crash
        interrupted, keep them but wait at least until after. A restored target leaves the rest of its ladder."""
        target, action, outcome = fault.key, fault.action.value, Outcome(outcome)
        with self.db:
            self.finish(run, outcome, verification)
            if report is not None:
                self.queue_report(run, report)
            if attempts is None:
                self.db.execute("UPDATE retry SET outcome=?, after=max(after, ?) WHERE target=? AND action=?",
                                (outcome.value, after, target, action))
            else:
                self.db.execute("UPDATE retry SET after=?, outcome=?, attempts=? WHERE target=? AND action=?",
                                (after, outcome.value, attempts, target, action))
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
