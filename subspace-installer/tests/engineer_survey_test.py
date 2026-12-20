"""Offline source survey and installed-payload smoke tests."""

from contextlib import closing, redirect_stdout
import fcntl
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer
from engineer_inventory_fixture import InventoryTestCase, Runner, url
import engineer_install
from engineer_git import Result
from engineer_journal import Journal
from engineer_source_cache import credential_config
import engineer_survey as survey
from payload import PACKAGE, parse, read_payload
from policy_test import example_config, officer_secrets
import runtime


class SurveyTests(InventoryTestCase):
    def setUp(self):
        super().setUp()
        self.remote = self.fx.remote("deployment.git")
        self.push_pins(self.fx.st2)
        self.config = self.fx.root / "engineer.json"
        self.data = self.fx.config(fleet=self.fx.fleet({}))
        self.data.update(deploymentRepositoryUrl=url(self.remote), irc={"channel": "#fixture"})
        self.config.write_text(json.dumps(self.data))
        self.state = Path(self.data["stateDir"])
        self.database = self.state / "engineer.sqlite3"
        with closing(sqlite3.connect(self.database)) as db:
            Journal(db)

    def push_pins(self, commit):
        self.fx.commit(self.remote, "pins.json", json.dumps({"stargate": {"repository": "oss/stargate", "commit": commit}}))

    def check(self, runner=None, credentials=()):
        return survey.survey(self.config, runner or Runner(), credentials, clock=lambda: 1700000000, schemes=("file",))

    def reports(self):
        with closing(sqlite3.connect(self.database)) as db:
            return [row[0] for row in db.execute("SELECT message FROM reports ORDER BY run")]

    def test_survey_refreshes_pins_without_checking_out_remote_files(self):
        for revision in (self.fx.st2, self.fx.st1):
            if revision == self.fx.st1:
                self.push_pins(revision)
            result = self.check()
            self.assertIsNone(result["deploymentRepositoryFetch"])
            self.assertEqual(result["components"]["stargate"]["desiredPin"]["commit"], revision)
            self.assertEqual(survey.latest(self.state)["at"], 1700000000)
            self.assertEqual((self.state / survey.STORE).stat().st_mode & 0o077, 0)
            self.assertFalse((self.state / "deployment.git/pins.json").exists())

    def test_failed_or_rejected_fetch_never_reuses_old_pins_or_reports_transport_output(self):
        self.check()  # A warm store has a formerly verified ref and HEAD.

        class Rejected(Runner):
            def __call__(self, args, env=None, **options):
                if "fetch" in args and any("deployment.git" in arg for arg in args):
                    return Result(0, "", "warning: synthetic transport diagnostic")
                return super().__call__(args, env, **options)

        for _ in range(2):
            result = self.check(Rejected())
            self.assertIn("did not supply the expected commit", result["deploymentRepositoryFetch"])
            self.assertIsNone(result["components"]["stargate"]["desiredPin"])
            self.assertNotIn("synthetic transport diagnostic", json.dumps(result))
        self.assertEqual(sum("deployment repository not fetched" in line for line in self.reports()), 1)

    def test_credential_is_passed_to_grouped_fetches_only_as_a_helper_path(self):
        folder = self.fx.root / "systemd-credentials"
        folder.mkdir(mode=0o700)
        secret = "synthetic-token-0451"
        helper = folder / "git-credentials"
        helper.write_text(f"https://fixture:{secret}@git.example.com\n")

        class Checked(Runner):
            def __call__(self, args, env=None, **options):
                if "fetch" in args:
                    assert options.get("grouped") and f"credential.helper=store --file={helper}" in args
                return super().__call__(args, env, **options)

        runner = Checked()
        self.assertEqual(credential_config(""), [])
        with patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(folder)}):
            result = self.check(runner, credentials=None)
        self.assertTrue(runner.fetches())
        self.assertNotIn(secret, json.dumps([runner.calls, result, self.reports()]))

    def test_the_survey_lock_deduplicates_writers_not_repairs(self):
        with (self.state / "survey.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIsNone(self.check())
        with (self.state / "check.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIsNotNone(self.check())

    def test_survey_crashes_stay_out_of_repairs_and_are_reported_once(self):
        with patch.object(survey, "collect", side_effect=RuntimeError("fixture")):
            self.assertIsNone(self.check())
            self.assertIsNone(self.check())
        self.assertIn("inventory failed; RuntimeError", self.reports()[0])
        self.assertEqual(len(self.reports()), 1)
        self.assertIsNone(survey.latest(self.state))

    def test_first_run_starts_a_worker_daily_checks_wait_for_repairs_and_status_does_neither(self):
        config = SimpleNamespace(state_dir=self.state, skipped_units=())
        for verb, expected in (("run", ["worker", "repairs"]), ("check", ["repairs", "survey"]), ("status", [])):
            events, output = [], io.StringIO()
            with (patch.object(engineer, "ENGINEER_CONFIG", self.config),
                  patch.object(engineer, "load_config", return_value=config),
                  patch.object(engineer, "Fleet"), patch.object(engineer, "Engineer"),
                  patch.object(engineer.threading, "Thread") as thread,
                  patch.object(engineer, "run_survey", side_effect=lambda _: events.append("survey")),
                  patch.object(engineer, "run_passes", side_effect=lambda *a, **k: events.append("repairs")),
                  redirect_stdout(output)):
                thread.return_value.start.side_effect = lambda: events.append("worker")
                engineer.main([verb, "--config", str(self.config)])
            self.assertEqual(events, expected)
            if verb == "status":
                self.assertIsNone(json.loads(output.getvalue())["inventory"])

    def test_installed_payload_runs_inventory_without_fetch_or_checkout_imports(self):
        app = self.fx.root / "installed"
        sources = read_payload(PACKAGE, optional=False)
        for name, installed, _, optional in parse(sources["lib/payload.list"].decode()):
            if installed != "-" and not optional:
                target = app / installed
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(sources[name])
        raw = {**example_config(), "engineer": {"enabled": True, "account": "fixture-engineer"}}
        cfg = runtime.validate(raw, officer_secrets(), check_files=False)
        settings = engineer_install.settings(cfg, home=self.state, irc={}, units=[], etc=self.fx.root,
                                             app=app, bootstrap=self.fx.root / "bootstrap",
                                             stargate_checkout=app / "src/stargate", model=cfg["engineer"]["model"],
                                             operators=set(), proxy_key_env="FIXTURE_PROXY_KEY")
        self.config.write_text(json.dumps(settings))
        # Isolated Python adds only the installed lib directory. The fixture has no running units to inspect.
        program = """
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
import engineer_inventory as inventory
import engineer_survey
inventory.UNITS = Path(sys.argv[2]) / 'fixture-units'
inventory.RETIRED_UNITS = Path(sys.argv[2]) / 'fixture-retired-units'
inventory.main(['--config', sys.argv[3], '--no-fetch'])
"""
        (self.fx.root / "fixture-units").touch()
        result = subprocess.run([sys.executable, "-I", "-B", "-c", program, str(app / "lib"), str(self.fx.root),
                                 str(self.config)], cwd=self.fx.root, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["fleet"], cfg["slug"])
        self.assertIn("fetch disabled by --no-fetch; incorporated upstream unknown", data["evidence"])


if __name__ == "__main__":
    unittest.main()
