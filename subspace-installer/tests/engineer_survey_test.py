"""Offline source survey and installed-payload smoke tests."""

from contextlib import closing, redirect_stdout
import fcntl
import io
import errno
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
import engineer_inventory
from engineer_inventory_fixture import InventoryTestCase, Runner, git, url
import engineer_install
from engineer_git import Result
from engineer_journal import Journal
from engineer_repository_lease import intent_path, sync_directory
from engineer_source_cache import SURVEY_STORE, UPDATE_STORE, SourceCache, Store, credential_config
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
            self.assertFalse((self.state / SURVEY_STORE / "pins.json").exists())

    def test_custom_inventory_paths_do_not_make_separate_surveys_share_a_snapshot(self):
        legacy = self.state / "configured" / UPDATE_STORE
        legacy.parent.mkdir(mode=0o700)
        git("clone", "--quiet", "--bare", str(self.remote), str(legacy))
        legacy.chmod(0o700)
        old = git("rev-parse", "HEAD", cwd=legacy)
        self.data["deploymentRepository"] = str(legacy)
        self.config.write_text(json.dumps(self.data))
        self.push_pins(self.fx.st1)
        snapshot = self.state / SURVEY_STORE
        first = self.check()

        other = self.fx.remote("other-deployment.git")
        self.fx.commit(other, "pins.json", json.dumps({"stargate": {"repository": "oss/stargate", "commit": self.fx.st2}}))
        other_state = self.state.with_name("other-state")
        other_state.mkdir(mode=0o700)
        other_config = self.config.with_name("other.json")
        other_config.write_text(json.dumps({**self.data, "stateDir": str(other_state), "deploymentRepositoryUrl": url(other),
                                            "deploymentRepository": str(legacy.with_name("other.git"))}))
        reported = survey.survey(other_config, Runner(), (), clock=lambda: 1700000000, schemes=("file",))
        self.assertEqual(reported["components"]["stargate"]["desiredPin"]["commit"], self.fx.st2)

        host_for = engineer_inventory.host_for
        with patch.object(engineer_inventory, "host_for",
                          side_effect=lambda config, **options: host_for(config, Runner(), **options)), \
                redirect_stdout(io.StringIO()) as output:
            engineer_inventory.main(["--config", str(self.config), "--no-fetch"])
        report = json.loads(output.getvalue())
        self.assertEqual(report["components"]["stargate"]["desiredPin"]["commit"], self.fx.st1)
        self.assertEqual(first["deploymentRepository"]["path"], str(snapshot))
        self.assertEqual(reported["deploymentRepository"]["path"], str(other_state / SURVEY_STORE))
        self.assertEqual(report["deploymentRepository"]["path"], str(snapshot))
        self.assertEqual(git("rev-parse", "HEAD", cwd=legacy), old)
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=legacy), "false")
        self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=snapshot), "true")
        self.assertFalse(legacy.with_name(SURVEY_STORE).exists())

    def test_failed_or_rejected_fetch_never_reuses_old_pins_or_reports_transport_output(self):
        self.check()  # A warm store has a formerly verified ref and HEAD.

        class Rejected(Runner):
            def __call__(self, args, env=None, **options):
                if "fetch" in args and any(SURVEY_STORE in arg for arg in args):
                    return Result(0, "", "warning: synthetic transport diagnostic")
                return super().__call__(args, env, **options)

        for _ in range(2):
            result = self.check(Rejected())
            self.assertIn("did not supply the expected commit", result["deploymentRepositoryFetch"])
            self.assertIsNone(result["components"]["stargate"]["desiredPin"])
            self.assertNotIn("synthetic transport diagnostic", json.dumps(result))
        self.assertEqual(sum("deployment repository not fetched" in line for line in self.reports()), 1)

    def test_survey_defers_while_the_deployment_store_is_locked_without_an_alert(self):
        self.check()
        first = (self.state / survey.STORE).read_bytes()
        reports = self.reports()
        updater = SourceCache(self.state / "sources", Runner(), schemes=("file",))
        with updater.locked(url(self.remote), Store.DEPLOYMENT):
            self.assertEqual(self.check(), survey.BUSY)
            self.assertEqual(self.reports(), reports)
            self.assertEqual(self.check(), survey.BUSY)
            self.assertEqual(self.check(), survey.BUSY)
        self.assertEqual((self.state / survey.STORE).read_bytes(), first)
        self.assertEqual(sum("survey deferred repeatedly" in line for line in self.reports()), 1)
        self.assertFalse(any("not fetched" in line for line in self.reports()[len(reports):]))

    def test_survey_reports_the_reconciliation_action_and_preserves_inventory(self):
        self.assertIsNotNone(self.check())
        previous = (self.state / survey.STORE).read_bytes()
        marker = intent_path(self.state / SURVEY_STORE)
        marker.write_bytes(b"not a complete owner")
        self.assertIsNone(self.check())
        self.assertEqual((self.state / survey.STORE).read_bytes(), previous)
        with closing(sqlite3.connect(self.database)) as db:
            finding = Journal(db).status(survey.SIGNATURE)["deployment repository"]
        self.assertEqual(finding[0], "quarantined")
        self.assertIn(str(marker), finding[1])
        self.assertIn("truncate", finding[1])

    def test_survey_recovers_after_a_one_shot_failure_arming_deployment_git(self):
        marker = intent_path(self.state / SURVEY_STORE)
        failed = []

        def once(path):
            if marker.exists() and not failed:
                failed.append(True)
                raise OSError(errno.EIO, "fixture directory sync failure")
            sync_directory(path)

        with patch("engineer_repository_lease.sync_directory", side_effect=once):
            result = self.check()
        self.assertEqual(failed, [True])
        self.assertIn("fixture directory sync failure", result["deploymentRepositoryFetch"])
        self.assertFalse(marker.exists())
        self.assertIsNone(self.check()["deploymentRepositoryFetch"])

    def test_failed_probe_preserves_shared_deployment_repository_and_refs(self):
        self.assertIsNotNone(self.check())
        store = self.state / SURVEY_STORE
        sentinel = store / "refs/heads/engineer/fixture"
        sentinel.parent.mkdir(parents=True, exist_ok=True)
        sentinel.write_bytes((store / "HEAD").read_bytes())
        before = store.stat().st_ino, sentinel.read_bytes()
        calls = []

        class BadProbe(Runner):
            def __call__(self, argv, *args, **kwargs):
                if f"--git-dir={store}" in argv:
                    calls.append(argv[-1])
                    if argv[-1] == "--is-bare-repository":
                        return Result(1, "", "")
                return super().__call__(argv, *args, **kwargs)

        self.assertIsNone(self.check(BadProbe()))
        self.assertEqual(calls, ["--is-bare-repository"])
        self.assertEqual((store.stat().st_ino, sentinel.read_bytes()), before)
        with closing(sqlite3.connect(self.database)) as db:
            observed, action = Journal(db).status(survey.SIGNATURE)["deployment repository"]
        self.assertEqual(observed, "needs repair")
        self.assertIn(f"Reconcile {store} without removing it", action)

    def test_failed_first_deployment_init_leaves_no_store_and_next_survey_succeeds(self):
        store = self.state / SURVEY_STORE
        staged = self.state / f"{SURVEY_STORE}.init"

        class BadInit(Runner):
            def __call__(self, argv, *args, **kwargs):
                if f"--git-dir={staged}" in argv and "init" in argv:
                    (staged / "refs").mkdir()
                    return Result(1, "", "")
                return super().__call__(argv, *args, **kwargs)

        self.assertIn("Could not initialise", self.check(BadInit())["deploymentRepositoryFetch"])
        self.assertFalse(store.exists())
        self.assertTrue((staged / "refs").exists())
        self.assertIsNone(self.check()["deploymentRepositoryFetch"])
        self.assertTrue((store / "HEAD").is_file())
        self.assertFalse(staged.exists())

    def test_same_second_survey_is_fresh_only_if_it_started_after_the_fence(self):
        def capture(epoch_ns):
            return survey.survey(self.config, Runner(), (), clock=lambda: 1700000000, schemes=("file",),
                                 clock_ns=lambda: epoch_ns)

        old = capture(1700000000000000000)
        new = capture(1700000000000000002)
        self.assertEqual(old["at"], new["at"])
        self.assertNotEqual(old["surveyId"], new["surveyId"])
        latest = survey.latest(self.state)
        opts = {"previous_id": old["surveyId"], "started_after_ns": 1700000000000000001, "timeout": 0}
        self.assertEqual(survey.wait_for_survey(self.state, **opts), latest)
        self.assertIsNone(survey.wait_for_survey(self.state, **opts, read=lambda _: old))
        self.assertIsNone(survey.wait_for_survey(self.state, **{**opts, "started_after_ns": new["startedAtNs"] + 1}))
        self.assertIsNone(survey.wait_for_survey(self.state, **{**opts, "previous_id": new["surveyId"]}))

    def test_an_abandoned_head_lock_does_not_strand_deployment_refreshes(self):
        self.check()  # A warm store.
        # A killed detached-HEAD update left its lock; the next refresh reclaims it under the store's own lock.
        (self.state / SURVEY_STORE / "HEAD.lock").write_text("0" * 40 + "\n")
        self.push_pins(self.fx.st1)
        result = self.check()
        self.assertIsNone(result["deploymentRepositoryFetch"])
        self.assertEqual(result["components"]["stargate"]["desiredPin"]["commit"], self.fx.st1)
        self.assertFalse((self.state / SURVEY_STORE / "HEAD.lock").exists())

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

    def test_credentials_match_by_repository_not_host(self):
        # Two repositories on one host with distinct tokens: Git hands each fetch its own repository's entry.
        folder = self.fx.root / "repository-credentials"
        folder.mkdir(mode=0o700)
        (folder / "git-credentials").write_text("https://fixture:token-a@git.example.com/owner/a.git\n"
                                                "https://fixture:token-b@git.example.com/owner/b.git\n")
        config = [arg for key, value in credential_config(str(folder)) for arg in ("-c", f"{key}={value}")]
        for repository, token in (("a", "token-a"), ("b", "token-b")):
            filled = subprocess.run(["git", *config, "credential", "fill"], capture_output=True, text=True, timeout=10,
                                    input=f"url=https://git.example.com/owner/{repository}.git\n\n",
                                    env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, check=True)
            self.assertIn(f"password={token}\n", filled.stdout)

    def test_the_survey_lock_deduplicates_writers_not_repairs(self):
        with (self.state / "survey.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.check(), survey.BUSY)
            # As a unit: lock contention is a successful no-op, a real failure is a failed start.
            command = [sys.executable, "-B", survey.__file__]
            self.assertEqual(subprocess.run([*command, str(self.config)], capture_output=True).returncode, 0)
        self.assertEqual(subprocess.run([*command, str(self.fx.root / "missing.json")],
                                        capture_output=True).returncode, 1)
        with (self.state / "check.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIsNotNone(self.check())

    def test_a_first_survey_on_a_fresh_install_creates_the_journal(self):
        self.database.unlink()  # No repair pass has run yet.
        result = self.check()
        self.assertIsNotNone(result)
        with closing(sqlite3.connect(self.database)) as db:
            Journal(db, create=False)  # The full schema, as repairs expect it.

    def test_existing_drift_never_hides_a_new_unknown_finding(self):
        def result(unknown):
            return {"deploymentRepositoryFetch": None, "components": {"stargate": {
                "status": "drift", "findings": {"drift": ["gateway-a runs st1"], "unknown": unknown}}}}

        with closing(sqlite3.connect(self.database)) as db:
            journal = Journal(db)
            survey.report_changes(journal, "#fixture", survey.findings(result([])))
            survey.report_changes(journal, "#fixture", survey.findings(result(["gateway-b cannot be read"])))
        reports = self.reports()
        self.assertEqual(len(reports), 2, reports)
        self.assertIn("stargate source drift; gateway-a runs st1", reports[0])
        self.assertIn("stargate source unknown; gateway-b cannot be read", reports[1])

    def test_survey_crashes_stay_out_of_repairs_and_are_reported_once(self):
        with patch.object(survey, "collect", side_effect=RuntimeError("fixture")):
            self.assertIsNone(self.check())
            self.assertIsNone(self.check())
        self.assertIn("inventory failed; RuntimeError", self.reports()[0])
        self.assertEqual(len(self.reports()), 1)
        self.assertIsNone(survey.latest(self.state))

    def test_repairs_never_start_or_wait_for_the_survey_and_status_reads_its_store(self):
        # The survey is its own unit (engineer_install.unit_files): the repair process starts no survey.
        config = SimpleNamespace(state_dir=self.state, skipped_units=(), database=self.database)
        for verb, expected in (("run", ["repairs"]), ("check", ["repairs"]), ("status", [])):
            events, output = [], io.StringIO()
            with (patch.object(engineer, "ENGINEER_CONFIG", self.config),
                  patch.object(engineer, "load_config", return_value=config),
                  patch.object(engineer, "Fleet"), patch.object(engineer, "Engineer"), patch.object(engineer.intake, "start"),
                  patch.object(engineer.subprocess, "run", side_effect=AssertionError("no survey subprocess")),
                  patch.object(engineer, "run_passes", side_effect=lambda *a, **k: events.append("repairs")),
                  redirect_stdout(output)):
                engineer.main([verb, "--config", str(self.config)])
            self.assertEqual(events, expected)
            if verb == "status":
                self.assertIsNone(json.loads(output.getvalue())["inventory"])

    def test_an_empty_fallback_credential_surveys_anonymously(self):
        # systemd's SetCredential fallback for a credential file removed after render: an empty store.
        folder = self.fx.root / "empty-credentials"
        folder.mkdir(mode=0o700)
        (folder / "git-credentials").touch()
        with patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(folder)}):
            result = self.check(credentials=None)
        self.assertIsNone(result["deploymentRepositoryFetch"])
        self.assertEqual(result["components"]["stargate"]["desiredPin"]["commit"], self.fx.st2)

    def test_a_failed_survey_does_not_reannounce_the_findings_already_reported(self):
        store = self.state / SURVEY_STORE

        class BadFetch(Runner):
            def __call__(self, argv, *args, **kwargs):
                if f"--git-dir={store}" in argv and "fetch" in argv:
                    return Result(1, "", "")
                return super().__call__(argv, *args, **kwargs)

        first = self.check(BadFetch())
        self.assertIn("could not fetch the deployment repository", first["deploymentRepositoryFetch"])
        before = len(self.reports())
        with patch.object(survey, "collect", side_effect=RuntimeError("fixture")):
            self.assertIsNone(self.check())
        self.assertEqual(len(self.reports()), before + 1, "only the failure")
        self.check(BadFetch())
        self.assertEqual(len(self.reports()), before + 1, "nothing announced again")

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
                                             stargate_checkout=app / "src/stargate",
                                             session_model=runtime.session_model(cfg["engineer"]["model"]))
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
