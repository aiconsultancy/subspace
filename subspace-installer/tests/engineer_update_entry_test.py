"""Exercise the fixed planner seam and the redacted status projection."""

from contextlib import closing
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_plans import PlanStore  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_survey import wait_for_survey  # noqa: E402
from engineer_update_entry import Submission, installed_planner, planner, ready, request_update  # noqa: E402


class EntryTest(unittest.TestCase):
    def test_disabled_build_never_wakes_even_with_a_manifest_verified_planner(self):
        with TemporaryDirectory() as temp:
            app = Path(temp)
            command = Mock(return_value=subprocess.CompletedProcess([], 0))
            script = planner(app)
            script.parent.mkdir()
            script.write_text("# fixture\n")
            manifest = app / "lib/installer-payload.sha256"
            owners = {0, os.getuid()}
            self.assertFalse(installed_planner(app, owners=owners))
            digest = hashlib.sha256(script.read_bytes()).hexdigest()
            manifest.write_text(f"# installer-payload v1\n{digest}  {script.relative_to(app).as_posix()}\n")
            self.assertTrue(installed_planner(app, owners=owners))
            self.assertFalse(ready(app))
            self.assertIs(request_update(app, run=command), Submission.UNAVAILABLE)
            command.assert_not_called()
            script.write_text("# stale fixture\n")
            self.assertFalse(installed_planner(app, owners=owners))

    def test_submission_does_not_conflate_lost_confirmation_and_unavailable(self):
        command = Mock(return_value=subprocess.CompletedProcess([], 0))
        with patch("engineer_update_entry.ready", return_value=True):
            self.assertIs(request_update(run=command), Submission.QUEUED)
            command.return_value = subprocess.CompletedProcess([], 1)
            self.assertIs(request_update(run=command), Submission.UNCONFIRMED)

    def test_enable_switch_still_requires_manifest_membership(self):
        command = Mock(return_value=subprocess.CompletedProcess([], 0))
        with patch("engineer_update_entry.UPDATE_ENABLED", True), \
                patch("engineer_update_entry.installed_planner", return_value=False) as installed:
            self.assertIs(request_update(run=command), Submission.UNAVAILABLE)
            command.assert_not_called()
            installed.return_value = True
            self.assertIs(request_update(run=command), Submission.QUEUED)
            command.assert_called_once()

    def test_status_is_read_only_and_returns_only_plan_counts(self):
        with TemporaryDirectory() as temp:
            work = Path(temp)
            database = work / "fixture.sqlite3"
            from engineer_updates import status

            self.assertEqual(status(None)["plans"], {})
            self.assertFalse(database.exists())
            with closing(sqlite3.connect(database)) as db:
                plans = PlanStore(db)
                plans.create("example", {"commit": "1" * 40, "repo": "https://example.test/fixture"}, {})
                plans.create("example", {"commit": "2" * 40}, {})
            before = database.read_bytes()
            with Journal.read_only(database) as journal:
                self.assertEqual(status(journal.db)["plans"], {"preparing": 1, "queued": 1})
            self.assertEqual(database.read_bytes(), before)

    def test_freshness_wait_rejects_stale_results_and_has_a_deadline(self):
        latest = Mock(side_effect=[{"at": 9}, {"at": 10}])
        sleeper = Mock()
        self.assertEqual(wait_for_survey(Path("/unused"), 10, read=latest, clock=lambda: 0, sleep=sleeper), {"at": 10})
        sleeper.assert_called_once_with(1)
        self.assertIsNone(wait_for_survey(Path("/unused"), 10, read=lambda _: {"at": 9},
                                          clock=Mock(side_effect=[0, 120]), sleep=self.fail))


if __name__ == "__main__":
    unittest.main()
