#!/usr/bin/env python3
"""The Engineer journal's read helpers (lib/engineer_journal.py), against a temporary SQLite file."""

from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_journal  # noqa: E402
from engineer_model import GATEWAY, Action, Fault, Outcome, ReportState  # noqa: E402

TIMER = "example-medical.timer"


def fault(key=GATEWAY):
    return Fault(key, "failed", "fixture cause", Action.RESTART)


class JournalTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.now = 1000
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        self.journal = engineer_journal.Journal(self.db, lambda: self.now)

    def test_journal_uri_with_special_characters_opens_read_only(self):
        path = self.path / "state #1?.sqlite3"
        with closing(sqlite3.connect(path)) as db:
            engineer_journal.prepare(db)
        with engineer_journal.Journal.read_only(path) as journal:
            self.assertEqual(journal.totals()["runs"], {"count": 0, "lastID": 0})
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                journal.set_status("fixture", True)

    def test_journal_filters_runs_and_reports_and_records_totals(self):
        journal = self.journal
        self.assertEqual(journal.totals(), dict.fromkeys(("runs", "reports"), {"count": 0, "lastID": 0}))
        earlier = journal.begin(fault())
        journal.settle(earlier, fault(), Outcome.UNRESOLVED, {}, "earlier", retry_after=60)
        self.now += 60
        verification = {"checks": {GATEWAY: True}}
        current = journal.begin(fault())
        journal.settle(current, fault(), Outcome.RESTORED, verification, "current", retry_after=60)
        other_fault = fault(TIMER)
        other = journal.begin(other_fault)
        journal.settle(other, other_fault, Outcome.RESTORED, {}, "other", retry_after=60)
        journal.mark_report(current, state=ReportState.SENT)
        with engineer_journal.Journal.read_only(self.path / "engineer.sqlite3") as reader:
            self.assertEqual([run["id"] for run in reader.runs_since(0)], [earlier, current, other])
            run, = reader.runs_since(self.now, target=GATEWAY, outcome=Outcome.RESTORED)
            self.assertEqual((run["id"], run["verification"]), (current, verification))
            self.assertEqual(reader.runs_since(self.now, target=TIMER), [reader.summary()["lastRun"]])
            self.assertEqual(reader.runs_since(self.now, outcome=Outcome.UNRESOLVED), [])
            self.assertEqual(reader.reports_since(self.now, state=ReportState.QUEUED, target=GATEWAY), [])
            self.assertEqual(reader.reports_since(self.now, state=ReportState.SENT, target=GATEWAY),
                             [{"run": current, "message": "current", "state": ReportState.SENT.value}])
            self.assertEqual(reader.totals(), dict.fromkeys(("runs", "reports"), {"count": 3, "lastID": other}))


if __name__ == "__main__":
    unittest.main()
