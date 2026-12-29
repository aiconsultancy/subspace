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

from engineer_plans import PlanState, PlanStore  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_jobs import snapshot  # noqa: E402
from engineer_update_entry import Submission, installed_planner, planner, ready, request_update  # noqa: E402
from payload import MANIFEST, PACKAGE, manifest_text, parse, read_payload  # noqa: E402
from payload_manifest import MANIFEST_HEADER  # noqa: E402


class EntryTest(unittest.TestCase):
    def test_packaged_production_runner_passes_manifest_but_cannot_use_the_disabled_gate(self):
        import engineer_update_runner as runner

        payload = read_payload(PACKAGE, optional=True)
        with TemporaryDirectory() as temp:
            app = Path(temp)
            script = planner(app)
            script.parent.mkdir()
            script.write_bytes(payload[script.relative_to(app).as_posix()])
            (app / "lib" / MANIFEST).write_text(manifest_text(payload))
            self.assertTrue(installed_planner(app, owners={0, os.getuid()}))
            with patch.object(runner, "APP", app), patch.object(runner, "read_object", side_effect=self.fail):
                self.assertFalse(runner.installed_gate())
                with self.assertRaisesRegex(ValueError, "disabled"):
                    runner.check_installation(runner.ENGINEER_CONFIG)

    def test_installed_runner_can_load_with_only_the_packaged_modules(self):
        base = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as directory:
            app = Path(directory)
            for source, destination, _, optional in parse((base / "lib/payload.list").read_text()):
                if not optional and destination.startswith("lib/"):
                    target = app / destination
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes((base / source).read_bytes())
            # The installer checkout contains more modules than the service payload.
            program = ("import sys; sys.path.insert(0, sys.argv[1]); "
                       "import engineer, engineer_status_export, engineer_installed_pins, engineer_deploy_apply, "
                       "engineer_deploy_scope_verify, engineer_recovery_store")
            subprocess.run([sys.executable, "-IB", "-c", program, str(app / "lib")], cwd=app, check=True)
            subprocess.run([sys.executable, "-EBs", planner(app), "--help"], cwd=app,
                           stdout=subprocess.DEVNULL, check=True)

    def test_disabled_build_never_wakes_even_with_a_manifest_verified_planner(self):
        with TemporaryDirectory() as temp:
            app = Path(temp)
            command = Mock(return_value=subprocess.CompletedProcess([], 0))
            script = planner(app)
            script.parent.mkdir()
            script.write_text("# fixture\n")
            manifest = app / "lib" / MANIFEST
            owners = {0, os.getuid()}
            self.assertFalse(installed_planner(app, owners=owners))
            digest = hashlib.sha256(script.read_bytes()).hexdigest()
            manifest.write_text(f"{MANIFEST_HEADER}\n{digest}  {script.relative_to(app).as_posix()}\n")
            self.assertTrue(installed_planner(app, owners=owners))
            self.assertFalse(ready(app, enabled=False))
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

    def test_status_is_read_only_and_counts_decisions_only_on_unfinished_plans(self):
        with TemporaryDirectory() as temp:
            work = Path(temp)
            database = work / "fixture.sqlite3"
            from engineer_updates import status

            with snapshot(database) as journal:
                self.assertIsNone(journal)
            self.assertFalse(database.exists())
            with closing(sqlite3.connect(database)) as db:
                plans = PlanStore(db)
                first = plans.create("example", {"commit": "1" * 40, "repo": "https://example.test/fixture"}, {})
                plans.create("example", {"commit": "2" * 40}, {})
                plans.ask(first.id, "private-question")
                plans.ask(first.id, "private-second")
                plans.answer(first.id, "private-second", "private-answer", by="private-actor")
                old = plans.create("previous", {"commit": "3" * 40}, {})
                plans.ask(old.id, "obsolete")
                self.assertTrue(plans.transition(old, PlanState.ABANDONED))
            before = database.read_bytes()
            with Journal.read_only(database) as journal:
                result = status(journal.db)
                self.assertEqual(result["plans"], {"preparing": 1, "queued": 1, "abandoned": 1})
                self.assertEqual(result["decisions"], {"unanswered": 1, "answered": 1})
                self.assertNotIn("private-", repr(result))
            self.assertEqual(database.read_bytes(), before)

if __name__ == "__main__":
    unittest.main()
