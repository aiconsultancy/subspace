"""Exercise the fixed planner seam and the redacted status projection."""

from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_plans import PlanStore  # noqa: E402
from engineer_update_entry import planner, request_update, status  # noqa: E402


class EntryTest(unittest.TestCase):
    def test_missing_planner_never_wakes_systemd(self):
        with TemporaryDirectory() as temp:
            app = Path(temp)
            command = Mock(return_value=subprocess.CompletedProcess([], 0))
            self.assertFalse(request_update(app, run=command))
            command.assert_not_called()
            script = planner(app)
            script.parent.mkdir()
            script.touch()
            self.assertTrue(request_update(app, run=command))
            command.assert_called_once_with("/usr/bin/sudo", "-n", "--", "/usr/bin/systemctl", "start",
                                            "--no-block", "--", "subspace-fleet-engineer-update.service")
            command.return_value = subprocess.CompletedProcess([], 1)
            self.assertFalse(request_update(app, run=command))

    def test_status_is_read_only_and_returns_only_plan_counts(self):
        with TemporaryDirectory() as temp:
            work = Path(temp)
            database = work / "fixture.sqlite3"
            self.assertEqual(status(database, work), {"plannerInstalled": False, "plans": {}})
            self.assertFalse(database.exists())
            with closing(sqlite3.connect(database)) as db:
                plans = PlanStore(db)
                plans.create("example", {"commit": "1" * 40, "repo": "https://example.test/fixture"}, {})
                plans.create("example", {"commit": "2" * 40}, {})
            before = database.read_bytes()
            self.assertEqual(status(database, work), {"plannerInstalled": False, "plans": {"preparing": 1, "queued": 1}})
            self.assertEqual(database.read_bytes(), before)
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("UPDATE update_plans SET state='unknown fixture data'")
            self.assertEqual(status(database, work), {"plannerInstalled": False, "plans": {}, "journalUnavailable": True})


if __name__ == "__main__":
    unittest.main()
