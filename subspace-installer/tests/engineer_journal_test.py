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
            self.assertEqual([run["id"] for run in reader.runs_after(0)], [earlier, current, other])
            run, = reader.runs_after(earlier, target=GATEWAY, outcome=Outcome.RESTORED)
            self.assertEqual((run["id"], run["verification"]), (current, verification))
            self.assertEqual(reader.runs_after(earlier, target=TIMER), [reader.summary()["lastRun"]])
            self.assertEqual(reader.runs_after(earlier, outcome=Outcome.UNRESOLVED), [])
            self.assertEqual(reader.report_state(current), ReportState.SENT)
            self.assertEqual(reader.run_ids(), {earlier, current, other})
            self.assertEqual(reader.totals(), dict.fromkeys(("runs", "reports"), {"count": 3, "lastID": other}))

    def test_journal_owns_the_typed_last_pass(self):
        from engineer_model import LastPass

        self.assertIsNone(self.journal.last_pass())
        held = LastPass.held(self.now, self.now - 60)
        self.journal.set_last_pass(held)
        self.assertEqual(self.journal.last_pass(), held)
        self.journal.set_status("lastPass", {"at": "not an integer"})
        with self.assertRaises(engineer_journal.InvalidLastPass):
            self.journal.last_pass()


if __name__ == "__main__":
    unittest.main()
