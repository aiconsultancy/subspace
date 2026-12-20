#!/usr/bin/env python3
"""The Engineer journal's read helpers (lib/engineer_journal.py), against a temporary SQLite file."""

from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_journal  # noqa: E402
from engineer_model import GATEWAY, Action, Fault, Outcome, ReportState, Settlement  # noqa: E402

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
            self.assertEqual(journal.snapshot(0).run_ids, frozenset())
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                journal.set_status("fixture", True)

    def test_journal_filters_runs_and_keeps_a_consistent_read_snapshot(self):
        journal = self.journal
        earlier = journal.begin(fault(), ()).id
        journal.settle(earlier, Settlement(Outcome.UNRESOLVED, {}, "earlier", ()))
        self.now += 60
        verification = {"checks": {GATEWAY: True}}
        current = journal.begin(fault(), ()).id
        journal.settle(current, Settlement(Outcome.RESTORED, verification, "current", ()))
        other_fault = fault(TIMER)
        other = journal.begin(other_fault, ()).id
        journal.settle(other, Settlement(Outcome.RESTORED, {}, "other", ()))
        journal.mark_report(current, state=ReportState.SENT)
        with engineer_journal.Journal.read_only(self.path / "engineer.sqlite3") as reader:
            self.assertEqual([run["id"] for run in reader.runs_after(0)], [earlier, current, other])
            run, = reader.runs_after(earlier, target=GATEWAY, outcome=Outcome.RESTORED)
            self.assertEqual((run["id"], run["verification"]), (current, verification))
            self.assertEqual(reader.runs_after(earlier, target=TIMER), [reader.summary()["lastRun"]])
            self.assertEqual(reader.runs_after(earlier, outcome=Outcome.UNRESOLVED), [])
            snapshot = reader.snapshot(earlier)
            self.assertIs(snapshot.reports[current], ReportState.SENT)
            self.assertEqual(snapshot.run_ids, {earlier, current, other})
            self.assertEqual([run["id"] for run in snapshot.runs], [current, other])

    def test_journal_owns_the_typed_last_pass(self):
        from engineer_model import LastPass

        self.assertIsNone(self.journal.last_pass())
        held = LastPass.held(self.now, self.now - 60)
        self.journal.set_last_pass(held)
        self.assertEqual(self.journal.last_pass(), held)
        self.journal.set_status("lastPass", {"at": "not an integer"})
        with self.assertRaises(engineer_journal.InvalidLastPass):
            self.journal.last_pass()
        self.assertEqual(self.journal.summary()["lastPass"], {"at": "not an integer"})

    def test_invalid_report_state_is_not_a_verdict(self):
        with self.db:
            self.db.execute("INSERT INTO reports (run,message,state) VALUES (1, 'fixture', 'made-up')")
        with self.assertRaises(engineer_journal.InvalidJournal):
            self.journal.snapshot(0)
        self.assertFalse(self.db.in_transaction)

    def test_writer_cannot_change_report_state_halfway_through_a_snapshot(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        run = self.journal.begin(fault(), ()).id
        self.journal.settle(run, Settlement(Outcome.RESTORED, {}, "fixture", ()))
        with engineer_journal.Journal.read_only(self.path / "engineer.sqlite3") as reader:
            read_runs = reader.runs_after

            def read_then_send(after):
                result = read_runs(after)
                self.journal.mark_report(run, state=ReportState.SENT)
                return result

            with patch.object(reader, "runs_after", side_effect=read_then_send):
                snapshot = reader.snapshot(0)
            self.assertIs(snapshot.reports[run], ReportState.QUEUED)
            self.assertIs(reader.report_states()[run], ReportState.SENT)


if __name__ == "__main__":
    unittest.main()
