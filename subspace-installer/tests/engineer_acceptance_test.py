#!/usr/bin/env python3
"""Dry runs of tests/engineer_acceptance.py against a fake VM: each test gives the fake its own behaviour."""
import contextlib
from dataclasses import replace
import fcntl
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import engineer_acceptance as acceptance  # noqa: E402
import engineer_acceptance_update as update_acceptance  # noqa: E402
import engineer_prepare_update as prepare  # noqa: E402
import engineer_git  # noqa: E402
import engineer_install  # noqa: E402
import engineer_journal  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_acceptance_fixture import FakeVM, done  # noqa: E402
from engineer_fakes import GATEWAY  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402

SECRETS = ("vm-private-host", "10.20.30.40", "hunter2-synthetic", "user:tok@", "atlas", "Rigel", "irc.private.test")


class AcceptanceDryRun(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.now = 1_000_000.0
        app, etc, state = root / "app", root / "etc", root / "engineer"
        for module in (acceptance.model, acceptance.probes):  # each imports APP and ETC
            patcher = patch.multiple(module, APP=app, ETC=etc)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.object(acceptance.model, "ENGINEER_CONFIG", etc / "engineer.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(acceptance.model, "BOOTSTRAP_CHECKOUT", root / "bootstrap")
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.multiple(acceptance.engineer.reapplier, APP=app, HELPER=app / "lib/engineer_reapply_unit.py")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = app
        for path in (app / "lib", etc, state):
            path.mkdir(parents=True)
        self.db = state / "engineer.sqlite3"
        (state / "check.lock").touch()
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            engineer_journal.prepare(db)
        self.settings = etc / "stargate.json"
        self.gateway_data = Path("/var/lib/example-gateway")
        self.settings.write_text(json.dumps({"dashboard": True, "dataDirectory": str(self.gateway_data)}))
        self.settings.chmod(0o640)
        self.fleet = etc / "fleet.json"
        self.write_fleet({})
        self.config_path = etc / acceptance.model.ENGINEER_CONFIG
        self.config_path.write_text(json.dumps({
            "fleet": "example-fleet", "checkIntervalSeconds": 300, "stateDir": str(state),
            "fleetConfig": str(self.fleet), "setupInputs": str(root / "inputs"), "units": [GATEWAY],
            "components": {"subspace": {"checkout": str(acceptance.model.BOOTSTRAP_CHECKOUT), "ref": None}},
            "irc": {"host": "irc.private.test", "port": 6697, "tls": True, "account": "example-engineer",
                    "password": "hunter2-synthetic", "channel": "#example-fleet"}}))
        sudoers = root / "sudoers"
        sudoers.write_text(engineer_install.SUDO_RULE)
        self.marker = root / "disposable"
        self.marker.write_text("")
        boot = root / "boot-id"
        boot.write_text("11111111-1111-1111-1111-111111111111")
        machine = root / "machine-id"
        machine.write_text("1" * 32)
        self.paths = acceptance.Paths(out=root / "evidence", marker=self.marker, sudoers=sudoers,
                                      lock=root / "acceptance.lock", boot_id=boot, machine_id=machine,
                                      installer_locks=(root / "setup.lock", root / "install.lock"))
        names = (acceptance.ENGINEER_ACCOUNT, acceptance.GATEWAY_ACCOUNT, "ss-atlas", "ss-ouzel")
        self.accounts = {name: SimpleNamespace(pw_name=name, pw_uid=1000 + index, pw_gid=1000 + index,
                                              pw_dir="/fixture", pw_shell="/bin/sh")
                         for index, name in enumerate(names)}
        for attribute, options in (("getpwall", {"side_effect": lambda: list(self.accounts.values())}),
                                   ("getpwnam", {"side_effect": self.accounts.__getitem__})):
            patcher = patch.object(acceptance.pwd, attribute, **options)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.fake = self.runner = FakeVM(self)

    def tearDown(self):
        self.temp.cleanup()

    def write_fleet(self, api):
        settings = {"rearAdmiral": {"id": "atlas", "name": "Atlas"},
                    "captains": [{"id": "ouzel", "crewNames": {"claude-1": "Rigel"}}],
                    **({"api": api} if api else {})}
        self.fleet.write_text(json.dumps(settings))

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += max(seconds, 1)
        self.fake.engineer()

    def run_scenario(self, *argv, minutes="2"):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = acceptance.main([*argv, "--minutes", minutes], self.paths, require_root=False, run=self.runner,
                                     clock=self.clock, sleep=self.sleep, poll=15)
        evidence, = self.paths.out.iterdir()
        self.assertIn(f"Evidence: {evidence}", output.getvalue())
        text = "\n".join(path.read_text() for path in evidence.rglob("*") if path.is_file())
        names = " ".join(str(path.relative_to(evidence)) for path in evidence.rglob("*"))
        for secret in SECRETS:
            self.assertNotIn(secret, text)
            self.assertNotIn(secret, names)
        return status, (evidence / "outcome.txt").read_text().strip(), text

    def private(self):
        return next(path for path in self.paths.out.with_name(self.paths.out.name + "-private").iterdir()
                    if path.is_dir())

    def test_prepare_update_uses_its_fixture_without_loading_installed_settings(self):
        self.config_path.unlink()
        with patch("engineer_acceptance_update.require_disposable") as marker, \
                patch("engineer_acceptance_update.exercise", return_value={"sharedDevice": True}) as fixture, \
                patch.object(acceptance, "survey_inventory", side_effect=AssertionError("started a live survey")), \
                contextlib.redirect_stdout(io.StringIO()) as printed:
            code = update_acceptance.run_prepare_update(yes=True, paths=self.paths, run=self.runner, clock=self.clock)
        self.assertEqual(code, 0)
        self.assertIn('"sharedDevice"', printed.getvalue())
        marker.assert_called_once_with(self.marker)
        fixture.assert_called_once_with(self.marker, self.runner)
        self.assertNotIn("prepare-update", acceptance.SCENARIOS, "its own entry point, not a scenario here")

    def test_prepare_update_requires_both_disposable_marker_and_yes(self):
        with patch("engineer_acceptance_update.exercise") as fixture:
            with self.assertRaisesRegex(SystemExit, "pass --yes"):
                update_acceptance.run_prepare_update(yes=False, paths=self.paths, run=self.runner, clock=self.clock)
            self.marker.unlink()
            with contextlib.redirect_stderr(io.StringIO()) as error:
                self.assertEqual(update_acceptance.run_prepare_update(yes=True, paths=self.paths,
                                                                      run=self.runner, clock=self.clock), 1)
            self.assertIn("disposable VM marker is missing", error.getvalue())
            fixture.assert_not_called()

    def test_prepare_update_retires_fixtures_before_releasing_lock_on_term_and_hup(self):
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=sig.name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory) / "fixture"
                units = [Path(directory) / "fixture.mount", Path(directory) / "fixture.service"]
                root.mkdir()
                handler = signal.getsignal(sig)
                created, retired, stopped = [], [], []

                def run(*argv, **_):
                    with self.paths.lock.open("r+") as held:
                        with self.assertRaises(BlockingIOError):
                            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    tool = Path(argv[0]).name
                    if tool in {"useradd", "groupadd"}:
                        created.append(argv[-1])
                    elif tool in {"userdel", "groupdel"}:
                        retired.append(argv[-1])
                    elif argv[1] == "stop":
                        stopped.append(argv[-1])
                    return done()

                def interrupt(_marker, runner):
                    with update_acceptance.fixture_host(runner) as (workspace, _accounts, active, *_):
                        (workspace / "pairs").mkdir()
                        for unit in units:
                            unit.touch()
                            active.append(unit)
                        signal.raise_signal(sig)
                        self.fail("termination did not unwind the fixture")

                with patch.object(update_acceptance, "require_disposable"), \
                        patch.object(update_acceptance, "mkdtemp", return_value=str(root)), \
                        patch.object(update_acceptance.grp, "getgrnam", side_effect=KeyError), \
                        patch.object(update_acceptance, "provision_check_group", return_value=os.getgid()), \
                        patch.object(update_acceptance, "exercise", side_effect=interrupt), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(update_acceptance.run_prepare_update(yes=True, paths=self.paths,
                                                                          run=run, clock=self.clock), 1)
                self.assertIn("failed: interrupted", output.getvalue())
                self.assertFalse(root.exists())
                self.assertTrue(all(not unit.exists() for unit in units))
                self.assertEqual(stopped, [unit.name for unit in reversed(units)])
                self.assertEqual(retired, list(reversed(created)))
                self.assertEqual(len(retired), 4)
                self.assertIs(signal.getsignal(sig), handler)
                with acceptance.acceptance_lock(self.paths.lock):
                    pass

    def baseline_then_reboot(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(0, acceptance.main(["boot-baseline"], self.paths, require_root=False,
                                                run=self.runner, clock=self.clock))
        shutil.rmtree(self.paths.out)
        for path in self.paths.out.with_name(self.paths.out.name + "-private").iterdir():
            if path.is_dir():
                shutil.rmtree(path)
        self.paths.boot_id.write_text("22222222-2222-2222-2222-222222222222")

    def test_destructive_scenarios_need_yes_and_a_disposable_vm(self):
        with self.assertRaisesRegex(SystemExit, "pass --yes"):
            acceptance.main(["break-gateway"], self.paths, require_root=False, run=self.runner)
        self.marker.unlink()
        with self.assertRaisesRegex(SystemExit, "not marked disposable"):
            acceptance.main(["reinstall", "--yes"], self.paths, require_root=False, run=self.runner)
        self.assertEqual(self.fake.commands, [])
        self.assertFalse(self.paths.out.exists())

    def test_minutes_must_be_positive(self):
        for minutes in ("0", "-1"):
            with self.subTest(minutes=minutes), contextlib.redirect_stderr(io.StringIO()) as error:
                with self.assertRaises(SystemExit) as exit:
                    acceptance.main(["break-gateway", "--yes", "--minutes", minutes], self.paths,
                                    require_root=False, run=self.runner)
                self.assertEqual(exit.exception.code, 2)
                self.assertIn("--minutes must be a positive integer", error.getvalue())
        self.assertEqual(self.fake.commands, [])
        self.assertFalse(self.paths.out.exists())

    def test_second_destructive_scenario_cannot_inject_or_create_evidence(self):
        with self.paths.lock.open("a") as lock, contextlib.redirect_stderr(io.StringIO()) as error:
            fcntl.flock(lock, fcntl.LOCK_EX)
            status = acceptance.main(["break-gateway", "--yes"], self.paths, require_root=False, run=self.runner)
        self.assertEqual(status, 1)
        self.assertIn("another destructive acceptance scenario is running", error.getvalue())
        self.assertFalse(self.paths.out.exists())
        self.assertEqual(self.fake.commands, [])

    def test_an_already_broken_gateway_is_not_touched(self):
        self.fake.gateway_up = False
        self.settings.chmod(0o600)
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the gateway must be running and healthy before injection"))
        self.assertFalse(self.fake.gateway_up)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o600)
        self.assertFalse(any(args[1:2] in {("start",), ("stop",)} for args in self.fake.commands))

    def test_break_gateway_with_an_enrolled_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn(f"/usr/bin/systemctl stop -- {GATEWAY}", self.fake.command_lines)
        self.assertTrue(any(call.startswith(f"/usr/sbin/runuser -u {acceptance.ENGINEER_ACCOUNT} -- /usr/bin/sudo -n ")
                            and call.endswith("subspace-request /api/v1/me") for call in self.fake.command_lines))
        commands = (self.private() / "commands.tsv").read_text()
        self.assertIn("subspace-request /api/v1/me", commands)
        self.assertIn("http://stargate/api/fleet", commands)
        self.assertIn((*acceptance.engineer.SUDO, "/usr/bin/cat", str(self.settings)), self.fake.commands)
        self.assertTrue(any(f"--unix-socket {self.gateway_data / 'dashboard.sock'}" in call for call in self.fake.command_lines))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("passed after", text)
        evidence = next(self.paths.out.iterdir())
        restart, reapply = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertEqual((restart["action"], restart["outcome"]), ("restart", "unresolved"))
        self.assertEqual((reapply["action"], reapply["outcome"]), ("reapply", "restored"))
        self.assertGreaterEqual(reapply["started"] - restart["started"], 60)
        recovery = json.loads((evidence / "recovery.json").read_text())
        self.assertEqual(recovery["runID"], reapply["id"])
        self.assertEqual(recovery["healthPass"]["lastRunID"], reapply["id"])
        self.assertEqual(text.count("verified: no login sessions"), 1)

    def test_break_gateway_with_the_agent_url_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "agentUrl": "http://127.0.0.1:3001"})
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertTrue(any("http://127.0.0.1:3001/api/v1/me" in call for call in self.fake.command_lines))

    def test_officer_request_not_applicable_is_recorded_not_awaited(self):
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("officer request: not applicable", text)
        self.assertFalse(any("/api/v1/me" in call for call in self.fake.command_lines))

    def test_a_failing_officer_request_keeps_waiting_then_times_out(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        self.fake.officer_up = False
        with patch.object(acceptance.probes, "fleet_input", wraps=acceptance.probes.fleet_input) as parse:
            status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(parse.call_count, 1)
        self.assertEqual(status, 1)
        self.assertIn("officer request", outcome.split("still unmet: ", 1)[1])

    def test_final_capture_does_not_replace_the_successful_polls_recovery_record(self):
        vm = self.fake
        shows = 0

        def commands(*args, **kwargs):
            nonlocal shows
            if args[1:3] == ("show", "--property=ActiveState,SubState,NRestarts") and args[-1] == GATEWAY:
                shows += 1
                if shows == 2:
                    with contextlib.closing(sqlite3.connect(self.db)) as db:
                        journal = engineer_journal.Journal(db)
                        journal.set_status("lastPass", {"at": 999, "checks": {GATEWAY: False}, "lastRunID": 9})
            return vm(*args, **kwargs)

        self.runner = commands
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        evidence = next(self.paths.out.iterdir())
        recovery = json.loads((evidence / "recovery.json").read_text())
        final = json.loads((evidence / "engineer-last-pass.json").read_text())
        self.assertTrue(recovery["healthPass"]["checks"][GATEWAY])
        self.assertFalse(final["checks"][GATEWAY])

    def test_timeout_restores_the_settings_and_starts_the_gateway(self):
        self.fake.repair_works = False
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.startswith("failed: timed out"))
        self.assertIn("restored run", outcome)
        self.assertIn("settings mode/owner", outcome)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn(f"/usr/bin/systemctl start -- {GATEWAY}", self.fake.command_lines)
        evidence = next(self.paths.out.iterdir())
        runs = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertTrue(runs)
        self.assertTrue(all(run["target"] in {GATEWAY, acceptance.model.FLEET} and run["outcome"] != "restored" for run in runs))
        self.assertEqual(json.loads((evidence / "gateway-after.json").read_text())["activeState"], "active")
        self.assertIn("cleaned up: restored the settings file's mode and owner", text)
        self.assertIn("cleaned up: started the gateway", text)

    def test_interrupted_sleep_restores(self):

        def interrupted(_):
            raise KeyboardInterrupt

        self.sleep = interrupted
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertTrue(self.fake.gateway_up)
        self.assertIn("cleaned up: restored", text)

    def test_signal_uses_the_same_interruption_cleanup(self):
        before = signal.getsignal(signal.SIGTERM)
        self.sleep = lambda _: signal.raise_signal(signal.SIGTERM)
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertTrue(self.fake.gateway_up)
        self.assertEqual(signal.getsignal(signal.SIGTERM), before)

    def test_signal_during_final_capture_keeps_diagnostics_private(self):
        vm = self.fake

        def interrupt_capture(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:2] == ("show",) and args[-1] == GATEWAY:
                result = done(result.returncode, result.stdout + "\nfixture output: hunter2-synthetic\n")
                signal.raise_signal(signal.SIGTERM)
            return result

        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=interrupt_capture,
                                     clock=self.clock, sleep=self.sleep)
        self.assertEqual(status, 1)
        self.assertIn("Evidence:", output.getvalue())
        evidence, = self.paths.out.iterdir()
        self.assertIn("fixture output: hunter2-synthetic", (self.private() / "gateway-after.out").read_text())
        self.assertNotIn("hunter2-synthetic", (evidence / "gateway-after.json").read_text())

    def test_signal_during_gateway_stop_keeps_both_cleanups(self):
        vm = self.fake

        def interrupt_after_stop(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:] == ("stop", "--", GATEWAY):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.runner = interrupt_after_stop
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertTrue(vm.gateway_up)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("cleaned up: restored the settings file's mode and owner", text)

    def test_unexpected_error_records_only_its_type(self):

        def failed(_):
            raise RuntimeError("hunter2-synthetic")

        self.sleep = failed
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: RuntimeError"))
        self.assertTrue(self.fake.gateway_up)

    def test_invalid_engineer_config_reports_one_line_without_traceback(self):
        self.config_path.write_text("{")
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=self.runner)
        self.assertEqual(status, 1)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertIn("could not initialise the acceptance run", output.getvalue())
        self.assertEqual(self.fake.commands, [])

    def test_a_stale_last_pass_is_not_a_restoration(self):
        original = self.sleep

        def stale(seconds):
            original(seconds)
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                engineer_journal.Journal(db).set_status("lastPass", {"at": 1, "checks": {GATEWAY: True}})
        self.sleep = stale
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.endswith("still unmet: fresh health pass"), outcome)

    def test_a_healthy_pass_after_harness_start_but_before_stop_is_not_fresh(self):
        vm = self.fake
        tick = self.sleep
        before_stop = {"at": int(self.clock()), "checks": {GATEWAY: True}, "lastRunID": 0}

        def commands(*args, **kwargs):
            if Path(args[0]).name == "loginctl" and not getattr(vm, "pre_break_seeded", False):
                vm.pre_break_seeded = True
                with contextlib.closing(sqlite3.connect(self.db)) as db:
                    engineer_journal.Journal(db).set_status("lastPass", before_stop)
                self.now += 1
            return vm(*args, **kwargs)

        def stale(seconds):
            tick(seconds)
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                engineer_journal.Journal(db).set_status("lastPass", before_stop)

        self.runner, self.sleep = commands, stale
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.endswith("still unmet: fresh health pass"), outcome)

    def run_with_pre_break_gateway_repair(self, scenario):
        vm, tick = self.fake, self.sleep
        seeded = False

        def commands(*args, **kwargs):
            nonlocal seeded
            if Path(args[0]).name == "loginctl" and not seeded:
                seeded = True
                with contextlib.closing(sqlite3.connect(self.db)) as db:
                    journal = engineer_journal.Journal(db, clock=self.clock)
                    fault = acceptance.model.Fault(GATEWAY, "failed", "fixture fault", acceptance.model.Action.RESTART)
                    run = journal.begin(fault, ()).id
                    journal.settle(run, acceptance.model.Settlement(acceptance.model.Outcome.RESTORED,
                                   {"checks": {GATEWAY: True, "unlisted journal field": True},
                                    "unlisted journal detail": "raw fixture text"}, "pre-stop queued", ()))
            return vm(*args, **kwargs)

        def observe_without_repair(seconds):
            vm.fix_gateway_settings()
            vm.gateway_up = True
            tick(seconds)

        self.runner, self.sleep = commands, observe_without_repair
        status, outcome, _ = self.run_scenario(scenario, "--yes")
        self.assertEqual(status, 1)
        evidence = next(self.paths.out.iterdir())
        runs = json.loads((evidence / "engineer-runs.json").read_text())
        run, = [item for item in runs if item["target"] == GATEWAY]
        self.assertEqual(run["outcome"], "restored")
        self.assertEqual(run["checks"], {GATEWAY: True})
        self.assertNotIn("unlisted journal detail", run)
        reports = json.loads((evidence / "engineer-reports.json").read_text())
        self.assertTrue(any(report["run"] == run["id"] for report in reports))
        self.assertNotIn("pre-stop queued", (evidence / "engineer-reports.json").read_text())
        return outcome

    def test_pre_break_restored_run_is_only_evidence_not_proof(self):
        outcome = self.run_with_pre_break_gateway_repair("break-gateway")
        self.assertTrue(outcome.endswith("still unmet: restored run, fresh health pass"), outcome)

    def test_pre_break_queued_gateway_report_is_only_evidence_not_proof(self):
        outcome = self.run_with_pre_break_gateway_repair("queued-report")
        self.assertTrue(outcome.endswith("still unmet: queued report for a restored gateway run"), outcome)

    def test_an_unhealthy_or_deferred_last_pass_is_not_a_restoration(self):
        self.fake.gateway_up = False
        self.sleep(1)
        config = acceptance.engineer.load_config(self.config_path)
        since = int(self.clock())
        harness = acceptance.Harness(SimpleNamespace(run=self.runner), config, 2, self.paths, clock=self.clock)
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            journal = engineer_journal.Journal(db)
            newest = journal.last_run_id()
            self.assertEqual(harness.observe_recovery(journal.snapshot(0), lambda: True, 0)[0], [])
            for updates in ({"checks": {GATEWAY: True, acceptance.model.GATEWAY_CHECK: False}},
                            {"checks": {GATEWAY: False, acceptance.model.GATEWAY_CHECK: True}}, {"deferred": "installer lock held", "heldSince": since}):
                journal.set_status("lastPass", {"at": since, "checks": {GATEWAY: True, acceptance.model.GATEWAY_CHECK: True}, "lastRunID": newest, **updates})
                self.assertEqual(harness.observe_recovery(journal.snapshot(0), lambda: True, 0)[0], ["fresh health pass"])
            # An outage pass records an unavailable check as None: readable, but never a healthy gateway.
            unavailable = {GATEWAY: None, acceptance.model.GATEWAY_CHECK: None}
            journal.set_status("lastPass", {"at": since, "checks": unavailable, "faults": [], "lastRunID": newest})
            self.assertEqual(harness.observe_recovery(journal.snapshot(0), lambda: True, 0)[0], ["fresh health pass"])
            # The next pass sees the gateway back: the recovery is accepted after the outage pass.
            healthy = {GATEWAY: True, acceptance.model.GATEWAY_CHECK: True}
            journal.set_status("lastPass", {"at": since + 1, "checks": healthy, "faults": [], "lastRunID": newest})
            self.assertEqual(harness.observe_recovery(journal.snapshot(0), lambda: True, 0)[0], [])
            journal.set_status("lastPass", {"at": "not a timestamp"})
            with self.assertRaisesRegex(acceptance.Failure, "the Engineer's lastPass is malformed"):
                harness.journal_snapshot(0)

    def test_same_second_repair_is_attributed_to_its_run(self):
        broken_at = int(self.clock())
        steps = iter(range(3))

        def tick(_):
            next(steps)
            self.fake.engineer()

        self.sleep = tick
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        with engineer_journal.Journal.read_only(self.db) as journal:
            run, = journal.runs_after(0, target=GATEWAY, outcome=acceptance.model.Outcome.RESTORED)
            self.assertEqual(run["started"], broken_at)
            self.assertIs(journal.report_states()[run["id"]], acceptance.ReportState.SENT)

    def test_repair_while_stop_returns_is_not_lost(self):
        vm = self.fake

        def commands(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:2] == ("stop",):
                vm.gateway_properties = "LoadState=bad-setting\nActiveState=inactive\n"
                vm.engineer()  # Launch the transient unit.
                vm.engineer()  # Observe its exit and verify the gateway.
            return result

        self.runner = commands
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        self.assertIn("passed after 0s: the Engineer restores", text)

    def test_after_reboot_rejects_the_original_boot(self):
        self.baseline_then_reboot()
        self.paths.boot_id.write_text("11111111-1111-1111-1111-111111111111")
        status, outcome, _ = self.run_scenario("after-reboot", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("has not rebooted since its baseline", outcome)
        self.assertNotIn(("/usr/bin/systemctl", "stop", "--", GATEWAY), self.fake.commands)

    def test_after_reboot_needs_the_engineer_before_the_first_login(self):
        self.baseline_then_reboot()
        self.fake.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [5_000_000],
                           f"MESSAGE_ID={acceptance.SESSION_STARTED}": [9_000_000]}
        status, outcome, text = self.run_scenario("after-reboot", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("started at boot", text)
        self.assertTrue(any(call[:2] == ("/usr/bin/journalctl", "-b") for call in self.fake.commands))
        evidence = next(self.paths.out.iterdir())
        self.assertIn("5000000", (evidence / "journal-engineer-start.out").read_text())
        self.assertIn("9000000", (evidence / "journal-first-login.out").read_text())

    def test_after_reboot_fails_when_a_login_came_first(self):
        self.baseline_then_reboot()
        self.fake.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [9_000_000],
                           f"MESSAGE_ID={acceptance.SESSION_STARTED}": [5_000_000]}
        status, outcome, _ = self.run_scenario("after-reboot", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("did not start before the first login", outcome)

    def test_gateway_injection_waits_until_the_operator_logs_out(self):
        vm, tick = self.fake, self.sleep
        vm.sessions = "12 fixture operator\n"

        def commands(*args, **kwargs):
            if args[1:2] == ("stop",):
                self.assertEqual(vm.sessions, "")
            return vm(*args, **kwargs)

        def logout(seconds):
            vm.sessions = ""
            tick(seconds)

        self.runner, self.sleep = commands, logout
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        self.assertIn("passed after 15s: the operator logs out", text)
        self.assertIn("verified: no login sessions during gateway recovery", text)
        self.assertNotIn("12 fixture operator", text)

    def test_a_login_that_ended_between_polls_still_fails_recovery(self):
        tick = self.sleep

        def login(seconds):
            tick(seconds)
            self.fake.journal[f"MESSAGE_ID={acceptance.SESSION_STARTED}"] = [int(self.clock() * 1_000_000)]

        self.sleep = login
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: a login session appeared during gateway recovery"))
        self.assertFalse(self.fake.blocked)

    def test_after_reboot_fails_closed_when_the_login_journal_query_fails(self):
        self.baseline_then_reboot()
        vm = self.fake
        vm.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [5_000_000]}

        def commands(*args, **kwargs):
            if Path(args[0]).name == "journalctl":
                self.assertEqual(kwargs["timeout"], 30)
                if f"MESSAGE_ID={acceptance.SESSION_STARTED}" in args:
                    return done(125)
            return vm(*args, **kwargs)

        self.runner = commands
        status, outcome, _ = self.run_scenario("after-reboot", "--yes")
        self.assertEqual((status, outcome), (1, "failed: journal query failed (exit 125)"))
        self.assertNotIn(f"/usr/bin/systemctl stop -- {GATEWAY}", vm.command_lines)

    def test_reinstall_runs_the_engineers_installer_and_compares(self):
        accounts = [SimpleNamespace(pw_name=name, pw_uid=1000 + index)
                    for index, name in enumerate((acceptance.ENGINEER_ACCOUNT, "ss-atlas"))]
        with patch.object(acceptance.pwd, "getpwall", return_value=accounts):
            status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        self.assertTrue(any("systemd-run" in call and "engineer_reapply_unit.py" in call for call in self.fake.command_lines))
        pair = json.loads((next(self.paths.out.iterdir()) / "reinstall.json").read_text())
        self.assertEqual(pair, {"beforeCaptured": True, "afterCaptured": True, "problems": []})
        self.assertIn("getent group", (self.private() / "commands.tsv").read_text())
        self.assertNotIn("may run: nothing", text)

    def test_reinstall_detects_enablement_changes_with_identical_unit_names(self):
        vm = self.fake

        def reapply(*args, **kwargs):
            result = vm(*args, **kwargs)
            if "/usr/bin/systemd-run" in args:
                vm.gateway_enablement = "disabled"
            return result

        self.runner = reapply
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: units changed"))
        pair = json.loads((next(self.paths.out.iterdir()) / "reinstall.json").read_text())
        self.assertEqual(pair["problems"], ["units changed"])

    def test_reinstall_never_runs_an_installer_that_differs_from_the_installed_payload(self):
        self.fake.reapply_refusal = acceptance.model.MISMATCH
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer did not complete"))
        self.assertIn("installer reapply: failed", text)
        self.assertIn("does not match the installed payload", (self.private() / "reapply-reason.txt").read_text())
        self.assertFalse(any("install.sh" in call for call in self.fake.command_lines))

    def test_reinstall_reports_contention_separately(self):
        self.fake.reapply_contended = True
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer is busy; retry after it exits"))

    def test_reinstall_does_not_launch_when_the_reapply_unit_is_active(self):
        self.fake.reapplies["subspace-fleet-engineer-reapply-1-0.service"] = "ActiveState=activating"
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer is busy; retry after it exits"))
        self.assertFalse(any("/usr/bin/systemd-run" in call for call in self.fake.commands))

    def test_interrupted_reinstall_holds_the_lock_until_its_unit_finishes(self):
        vm = self.fake
        observations = []

        def commands(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[0] == "/usr/bin/systemd-run":
                signal.raise_signal(signal.SIGHUP)
            if vm.owned_unit is not None and args[-1] == vm.owned_unit and args[1] == "show":
                with self.assertRaisesRegex(acceptance.Failure, "another destructive acceptance scenario"):
                    with acceptance.acceptance_lock(self.paths.lock):
                        self.fail("acceptance lock was released while the reapply was in flight")
                observations.append(result)
                if len(observations) == 1:
                    return done(0, "LoadState=loaded\nActiveState=activating\nSubState=start\nJob=7\n")
            return result

        self.runner = commands
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertEqual(len(observations), 2)
        with acceptance.acceptance_lock(self.paths.lock):
            pass

    def test_installer_contention_prevents_any_gateway_or_irc_fault(self):
        self.fake.reapplies["subspace-fleet-engineer-reapply-1-0.service"] = "ActiveState=activating"
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: " + acceptance.INSTALLER_BUSY))
        self.assertFalse(self.fake.nft_batches)
        self.assertNotIn(("/usr/bin/systemctl", "stop", "--", GATEWAY), self.fake.commands)

    def test_reinstall_requires_the_expected_accounts(self):
        del self.accounts[acceptance.GATEWAY_ACCOUNT]
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: could not resolve an expected fleet account"))
        self.assertIsNone(self.fake.owned_unit)

    def test_reinstall_fails_before_reapply_when_getent_fails(self):
        self.fake.getent_rc = 2
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: getent group failed"))
        self.assertIn("getent group\texit 2", (self.private() / "commands.tsv").read_text())
        self.assertFalse(any("/usr/bin/systemd-run" in call for call in self.fake.commands))

    def test_reinstall_keeps_the_before_snapshot_when_the_after_snapshot_fails(self):
        vm = self.fake

        def reapply(*args, **kwargs):
            result = vm(*args, **kwargs)
            if "/usr/bin/systemd-run" in args:
                vm.getent_rc = 2
            return result

        with patch.object(self, "runner", reapply):
            status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: getent group failed"))
        pair = json.loads((next(self.paths.out.iterdir()) / "reinstall.json").read_text())
        self.assertEqual(pair, {"beforeCaptured": True, "afterCaptured": False})

    def test_reinstall_fails_before_reapply_when_unit_listing_fails(self):
        self.fake.list_units_rc = 1
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: systemctl list-unit-files failed"))
        self.assertFalse(any("/usr/bin/systemd-run" in call for call in self.fake.commands))

    def test_reinstall_detects_a_changed_sudo_policy(self):
        vm = self.fake

        def reapply(*args, **kwargs):
            result = vm(*args, **kwargs)
            if any("systemd-run" in str(arg) for arg in args):
                vm.sudo_list_rc = 1
            return result

        self.runner = reapply
        accounts = [SimpleNamespace(pw_name=acceptance.ENGINEER_ACCOUNT, pw_uid=1000)]
        with patch.object(acceptance.pwd, "getpwall", return_value=accounts):
            status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: sudo changed"))

    def test_reinstall_does_not_treat_sudo_exit_125_as_policy_denial(self):
        self.fake.sudo_list_rc = 125
        with patch.object(acceptance.pwd, "getpwall", return_value=[SimpleNamespace(pw_name=acceptance.ENGINEER_ACCOUNT)]):
            status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: could not observe fleet account sudo policy"))
        self.assertFalse(any("/usr/bin/systemd-run" in args for args in self.fake.commands))

    def test_reinstall_fails_when_the_engineers_journal_goes_back(self):
        self.fake.gateway_up = False
        self.sleep(1)
        original = self.fake.__call__

        def shrinking(*args, **kwargs):
            if any("systemd-run" in str(arg) for arg in args):
                empty = self.db.with_name("empty.sqlite3")
                with contextlib.closing(sqlite3.connect(empty)) as db:
                    engineer_journal.Journal(db)
                empty.replace(self.db)
            return original(*args, **kwargs)
        self.runner = shrinking
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("run IDs did not grow append-only", outcome)

    def test_queued_report_is_sent_once_irc_returns(self):
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        batch, = self.fake.nft_batches
        table = self.fake.nft_table
        self.assertRegex(table, r"^engineer_acceptance_[0-9a-f]{32}$")
        self.assertIn(f"create table inet {table}", batch)
        self.assertIn(f"add chain inet {table} out", batch)
        self.assertIn(f"add rule inet {table} out meta skuid ss-fleet-engineer tcp dport 6697 reject", batch)
        self.assertIn("queued, then sent; no newer report was uncertain at verification", text)
        verdict = json.loads((next(self.paths.out.iterdir()) / "delivery.json").read_text())
        self.assertEqual(verdict["recovery"]["runID"], verdict["run"]["id"])
        self.assertEqual(verdict["reports"][str(verdict["run"]["id"])], "sent")

    def test_queued_report_does_not_start_the_gateway_until_after_the_queue_wait(self):
        self.fake.repair_works = False
        status, outcome, _ = self.run_scenario("queued-report", "--yes", minutes="1")
        self.assertEqual(status, 1)
        self.assertIn("still unmet: queued report for a restored gateway run", outcome)
        evidence = next(self.paths.out.iterdir())
        log = (evidence / "log.txt").read_text()
        self.assertNotIn("is sent and the gateway is restored", log)
        self.assertLess(log.index("IRC egress unblocked"), log.index("cleaned up: started the gateway"))

    def test_queued_report_waits_for_reapply_not_the_unresolved_restart(self):
        vm = self.fake

        def commands(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:2] == ("stop",):
                self.settings.chmod(0o600)
            return result

        self.runner = commands
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        with engineer_journal.Journal.read_only(self.db) as journal:
            restart, reapply = [row for row in journal.runs_after(0) if row["target"] in {GATEWAY, acceptance.model.FLEET}]
        self.assertEqual((restart["action"], restart["outcome"]), ("restart", "unresolved"))
        self.assertEqual((reapply["action"], reapply["outcome"]), ("reapply", "restored"))
        self.assertIn(f"report {reapply['id']} queued, then sent", text)
        self.assertNotIn(f"report {restart['id']} queued, then sent", text)

    def test_queued_report_waits_for_the_gateways_report_not_an_earlier_irc_one(self):
        vm = self.fake

        def observe_irc_before_stop(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args == ("/usr/sbin/nft", "-f", "-") and result.returncode == 0:
                vm.engineer()
            return result

        self.runner = observe_irc_before_stop
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        with engineer_journal.Journal.read_only(self.db) as journal:
            gateway_run = journal.runs_after(0, target=GATEWAY)[0]["id"]
            irc_run = journal.runs_after(0, target="IRC")[0]["id"]
        self.assertLess(irc_run, gateway_run)
        self.assertIn(f"report {gateway_run} queued, then sent", text)
        self.assertIn(f"waiting up to 2 min: report {gateway_run} is sent", text)

    def test_queued_report_fails_if_uncertain_count_grows(self):
        self.seed_report(acceptance.ReportState.QUEUED)
        inbox = self.fake.inbox
        announce = inbox.announce
        inbox.echo_lost = True

        def lose_first_echo(*args):
            try:
                announce(*args)
            finally:
                inbox.echo_lost = False

        with patch.object(inbox, "announce", side_effect=lose_first_echo):
            status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("a report is uncertain", outcome)
        self.assertTrue(self.fake.gateway_up)

    def test_a_later_in_scope_report_can_fail_after_the_gateway_report_is_sent(self):
        vm, tick = self.fake, self.sleep
        announce = vm.inbox.announce
        late = []

        def append_after_restore(seconds):
            tick(seconds)
            if vm.blocked and vm.gateway_up and not late:
                with contextlib.closing(sqlite3.connect(self.db)) as db:
                    journal = engineer_journal.Journal(db, clock=self.clock)
                    fault = acceptance.model.Fault("IRC", "fixture", "fixture")
                    late.append(journal.begin(fault, ()).id)
                    journal.settle(late[-1], acceptance.model.Settlement(acceptance.model.Outcome.OBSERVED, {}, "later report", ()))

        def deliver(room, message):
            vm.inbox.echo_lost = message == "later report"
            announce(room, message)

        self.sleep = append_after_restore
        with patch.object(vm.inbox, "announce", side_effect=deliver):
            status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: a report is uncertain: IRC delivery could not be confirmed"))
        with engineer_journal.Journal.read_only(self.db) as journal:
            restoring, = journal.runs_after(0, target=GATEWAY, outcome=acceptance.model.Outcome.RESTORED)
            self.assertIs(journal.report_states()[restoring["id"]], acceptance.ReportState.SENT)
            self.assertIs(journal.report_states()[late[0]], acceptance.ReportState.UNCERTAIN)

    def test_existing_uncertain_reports_do_not_fail_a_new_scenario(self):
        self.seed_report(acceptance.ReportState.UNCERTAIN)
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))

    def seed_report(self, state):
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            journal = engineer_journal.Journal(db, clock=lambda: self.clock() - 300)
            fault = acceptance.model.Fault("IRC", "unreachable", "fixture fault")
            run = journal.begin(fault, ()).id
            journal.settle(run, acceptance.model.Settlement(acceptance.model.Outcome.UNRESOLVED, {}, "fixture report", ()))
            journal.mark_report(run, state=state)

    def test_signal_after_nft_transaction_still_unblocks_egress(self):
        vm = self.fake

        def interrupt_after_batch(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args == ("/usr/sbin/nft", "-f", "-"):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.runner = interrupt_after_batch
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertFalse(vm.blocked)
        self.assertNotIn(("/usr/bin/systemctl", "stop", "--", GATEWAY), vm.commands)

    def test_failed_atomic_nft_transaction_never_stops_the_gateway(self):
        self.fake.nft_install_rc = 1
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: could not install the nftables block"))
        self.assertFalse(self.fake.blocked)
        self.assertEqual([call[1] for call in self.fake.commands if call[0] == "/usr/sbin/nft"], ["-f", "delete", "list"])
        self.assertNotIn(("/usr/bin/systemctl", "stop", "--", GATEWAY), self.fake.commands)

    def test_a_missing_sudoers_rule_fails_reinstall_with_a_reason(self):
        self.paths.sudoers.unlink()
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("the sudoers drop-in is missing or unreadable before reapply", outcome)
        self.assertIn("sudoers drop-in is unreadable", text)
        self.assertIsNone(self.fake.owned_unit)

    def test_a_failed_nft_cleanup_is_reported_and_fails(self):
        self.fake.nft_delete_rc = 1
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("could not remove the nftables table", outcome)
        self.assertIn("cleanup: could not remove the nftables table", outcome)
        self.assertEqual(sum(call[:2] == ("/usr/sbin/nft", "delete") for call in self.fake.commands), 1)
        self.assertTrue((self.private() / "nft-delete.out").is_file())

    def test_scenario_and_multiple_cleanup_failures_are_kept(self):
        self.sleep = lambda seconds: setattr(self, "now", self.now + seconds)
        self.fake.start_rc = self.fake.nft_delete_rc = 1
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("timed out: the gateway restoration report is queued", outcome)
        self.assertIn("cleanup: could not start the gateway", outcome)
        self.assertIn("cleanup: could not remove the nftables table", outcome)

    def test_inventory_skips_when_the_script_is_absent(self):
        settings = json.loads(self.config_path.read_text())
        settings["components"]["subspace"].update(repo="https://github.com/aiconsultancy/subspace.git", ref="a" * 40)
        settings["components"]["stargate"] = {"repo": "https://git.example.com/private/stargate.git", "ref": "b" * 40}
        self.config_path.write_text(json.dumps(settings))
        status, outcome, text = self.run_scenario("inventory")
        self.assertEqual((status, outcome), (0, "skipped: engineer_inventory.py is not installed"))
        evidence = json.loads((next(self.paths.out.iterdir()) / "source.json").read_text())
        self.assertEqual(evidence["classification"], "unknown")  # The old installer has no clean payload record.
        self.assertFalse(evidence["commitPinned"])
        self.assertEqual(evidence["components"]["stargate"], {"origin": "custom", "pinStatus": "known", "pin": "b" * 40})
        self.assertNotIn("git.example.com/private", text)

    def test_inventory_keeps_structured_credentials_out_of_the_bundle(self):
        (self.app / "lib/engineer_inventory.py").write_text("")
        original = self.fake.__call__
        raw = {"fleet": "ss-fleet-private", "apiKeys": ["fixture-array-secret"], "nested": {"credentials": {"id": "fixture-id"}}}
        self.runner = lambda *args, **kwargs: (done(0, json.dumps(raw),
                                                "warning: irc.private.test unavailable (xhunter2-syntheticy)\n")
                                           if Path(args[0]).name == "runuser" else original(*args, **kwargs))
        status, outcome, text = self.run_scenario("inventory")
        self.assertEqual((status, outcome), (0, "passed"))
        evidence = next(self.paths.out.iterdir())
        self.assertEqual(json.loads((evidence / "inventory.json").read_text()), {"captured": True})
        self.assertEqual(json.loads((self.private() / "inventory.json").read_text()), raw)
        for value in ("apiKeys", "credentials", "fixture-array-secret", "fixture-id", "ss-fleet-private"):
            self.assertNotIn(value, text)

    def test_inventory_private_pin_reads_the_published_cache_without_an_origin(self):
        (self.app / "lib/engineer_inventory.py").write_text("")
        settings = json.loads(self.config_path.read_text())
        components = {name: {"repo": acceptance.PUBLIC_SOURCES[name], "ref": char * 40}
                      for name, char in (("subspace", "a"), ("stargate", "b"))}
        pins = {name: {"repository": item["repo"].removeprefix("https://github.com/").removesuffix(".git"),
                       "commit": item["ref"]} for name, item in components.items()}
        deployment = self.db.parent.parent / "fixture-deployment"
        git("init", "--quiet", str(deployment))
        (deployment / "pins.json").write_text(json.dumps(pins))
        git("add", "pins.json", cwd=deployment)
        git("commit", "--quiet", "-m", "Fixture pins", cwd=deployment)
        cache = self.db.parent / "deployment-survey.git"
        sources = self.db.parent / "sources"
        sources.mkdir(mode=0o700)
        SourceCache(sources, engineer_git.run, schemes=("file",)).refresh_deployment(deployment.as_uri())
        self.assertEqual(git("remote", cwd=cache), "")
        self.assertEqual(git("rev-parse", "HEAD", cwd=cache), git("rev-parse", "refs/engineer/pin", cwd=cache))
        settings.update(components=components, deploymentRepository=str(self.db.parent / "deployment.git"),
                        deploymentRepositoryUrl="https://git.example.com/team/deployment.git")
        self.config_path.write_text(json.dumps(settings))
        payload = {"repo": components["subspace"]["repo"], "commit": components["subspace"]["ref"], "localChanges": False}
        git_calls = []

        def runner(*args, **kwargs):
            if Path(args[0]).name == "runuser":
                self.assertEqual(args[1:4], ("-u", acceptance.ENGINEER_ACCOUNT, "--"))
                if args[4] == "/usr/bin/git":
                    git_calls.append(args[5:])
                    if scenario == "unreadable":
                        return done(128, stderr="permission denied")
                    return subprocess.run(args[4:], capture_output=True, text=True, timeout=kwargs["timeout"])
                if args[4] == "/usr/bin/python3":
                    return done(0, "{}")
            return self.fake(*args, **kwargs)

        self.runner = runner
        for scenario in ("readable", "interrupted-refresh", "unreadable", "missing"):
            with self.subTest(scenario=scenario), patch.object(acceptance, "current_payload", return_value=payload):
                self.paths = replace(self.paths, out=self.paths.out.with_name(scenario))
                if scenario == "interrupted-refresh":
                    git("update-ref", "-d", "refs/engineer/pin", cwd=cache)
                if scenario == "missing":
                    cache.rename(cache.with_name("moved.git"))
                git_calls.clear()
                status, outcome, text = self.run_scenario("inventory", "--fixture-cell", "private-pin")
                self.assertEqual((status, outcome), (0, "passed"))
                report = json.loads((next(self.paths.out.iterdir()) / "source.json").read_text())
                self.assertEqual((report["classification"], report["deploymentPins"]),
                                 ("private-pin", "verified") if scenario in ("readable", "interrupted-refresh")
                                 else ("unknown", "unverified"))
                self.assertEqual(git_calls, [("--no-replace-objects", "--git-dir", str(cache), "show", "HEAD:pins.json")])
                self.assertNotIn(settings["deploymentRepositoryUrl"], text)


class ReinstallProblemsTest(unittest.TestCase):
    def setUp(self):
        account = acceptance.Account(1000, 1000, "/fixture", "/bin/sh")
        self.before = acceptance.ReinstallSnapshot({"fixture": account}, {GATEWAY: "enabled"}, (), {}, "digest",
                                                    frozenset({1, 3}), {1: "queued", 3: "sent"})

    def test_unchanged_install_and_growing_journal_are_accepted(self):
        after = replace(self.before, runs=frozenset({1, 3, 4}), reports={1: "sent", 3: "sent", 4: "queued"})
        self.assertEqual(acceptance.reinstall_problems(self.before, after,
                                                      acceptance.model.Repair(acceptance.model.RepairStatus.APPLIED)), [])

    def test_declined_repair_and_snapshot_regressions_are_all_reported(self):
        # A hole can go missing while count and maximum ID remain unchanged.
        after = replace(self.before, users={"fixture": acceptance.Account(1000, 1001, "/fixture", "/bin/sh")},
                        units={GATEWAY: "disabled"}, sudoers=None,
                        runs=frozenset({2, 3}), reports={2: "queued", 3: "queued"})
        problems = acceptance.reinstall_problems(self.before, after,
                                                 acceptance.model.Repair(acceptance.model.RepairStatus.BUSY))
        self.assertEqual(problems, [acceptance.INSTALLER_BUSY, "the sudoers drop-in is missing after",
                                    "users changed", "units changed", "run IDs did not grow append-only",
                                    "report IDs did not grow append-only", "report state regressed"])


class SourceEvidenceTest(unittest.TestCase):
    def test_derived_irc_keeps_oss_and_private_pin_classification(self):
        components = {name: {"repo": acceptance.PUBLIC_SOURCES[name], "ref": char * 40}
                      for name, char in (("subspace", "a"), ("stargate", "b"))}
        pins = {name: {"repository": item["repo"].removeprefix("https://github.com/").removesuffix(".git"),
                       "commit": item["ref"]} for name, item in components.items()}
        pin = "c" * 40
        components["irc"] = {"derivedFrom": "subspace", "ref": pin}
        payload = {"repo": components["subspace"]["repo"], "commit": "a" * 40, "localChanges": False}
        inventory = {"components": {"subspace": {"deployedSource": payload}, "irc": {"status": "match",
                      "sourceModel": "payload-derived", "desiredPin": {"commit": pin}, "runningRevision": {"commit": pin}}}}
        for configured in (False, True):
            settings = {"components": components, "deploymentRepositoryUrl": "fixture" if configured else None}
            result = acceptance.source_evidence(settings, pins, payload=payload, private_fixture=configured,
                                                inventory=inventory)
            self.assertEqual(result["classification"], "private-pin" if configured else "OSS")
            self.assertTrue(result["commitPinned"])
            self.assertEqual(result["components"]["irc"], {"origin": "public", "pinStatus": "known", "pin": pin})
        inventory["components"]["irc"]["runningRevision"]["commit"] = "d" * 40
        result = acceptance.source_evidence({"components": components}, payload=payload, inventory=inventory)
        self.assertEqual(result["classification"], "unknown")
        self.assertFalse(result["commitPinned"])

    def test_a_private_subspace_from_an_archive_is_pinned_by_the_credentialed_surveys_result(self):
        private = "https://git.example.com/example-org/subspace.git"
        components = {"subspace": {"repo": private, "ref": "a" * 40},
                      "stargate": {"repo": acceptance.PUBLIC_SOURCES["stargate"], "ref": "b" * 40},
                      "irc": {"derivedFrom": "subspace", "ref": "c" * 40}}
        payload = {"repo": private, "commit": "a" * 40, "localChanges": False}  # An archive bootstrap's source.json.
        with tempfile.TemporaryDirectory() as folder:
            settings = {"components": components, "stateDir": folder}
            calls = []

            def run(*args, **_):
                calls.append(args)
                (Path(folder) / "inventory.json").write_text(json.dumps({"at": written, "components": {
                    "subspace": {"deployedSource": payload}, "irc": {
                        "status": "match", "sourceModel": "payload-derived", "desiredPin": {"commit": "c" * 40},
                        "runningRevision": {"commit": "c" * 40}}}}))
                return SimpleNamespace(returncode=code)

            # Only a result the survey wrote after this run started it counts.
            for written, code, fresh in ((100, 0, True), (99, 0, False), (100, 1, False)):
                with self.subTest(written=written, code=code):
                    inventory = acceptance.survey_inventory(run, settings, wall=lambda: 100)
                    self.assertEqual(inventory is not None, fresh)
                    result = acceptance.source_evidence(settings, payload=payload, inventory=inventory)
                    self.assertEqual(result["commitPinned"], fresh)
                    self.assertEqual(result["components"]["irc"]["origin"], "custom" if fresh else "unknown")
            self.assertEqual(calls[0], (acceptance.engineer.SYSTEMCTL, "start", "--wait", "--",
                                        acceptance.model.SURVEY))

    def test_dirty_bootstrap_invalidates_a_clean_source_record(self):
        with tempfile.TemporaryDirectory() as folder:
            tree = Path(folder)
            (tree / "source.json").write_text('{"localChanges":false}')
            with patch.object(acceptance, "repair_source_problem", return_value="changed") as verify:
                self.assertIsNone(acceptance.current_payload(tree, done))
                verify.assert_called_once_with(tree, acceptance.model.APP / "lib/installer-payload.sha256", done)
            def replaced(*_):
                (tree / "source.json").rename(tree / "previous")
                (tree / "source.json").write_text('{"localChanges":false}')
            with patch.object(acceptance, "repair_source_problem", side_effect=replaced):
                self.assertIsNone(acceptance.current_payload(tree, done))

    def test_dirty_unknown_and_undeclared_private_pins_do_not_claim_provenance(self):
        public = {key: {"repo": repo, "ref": "a" * 40} for key, repo in acceptance.PUBLIC_SOURCES.items()}
        pins = {name: {"repository": item["repo"].removeprefix("https://github.com/").removesuffix(".git"),
                       "commit": item["ref"]} for name, item in public.items()}
        settings = {"components": public, "deploymentRepositoryUrl": "fixture"}
        for dirty, declared in ((True, True), (None, True), (False, False)):
            payload = {"repo": public["subspace"]["repo"], "commit": "a" * 40, "localChanges": dirty}
            result = acceptance.source_evidence(settings, pins, payload=payload, private_fixture=declared)
            self.assertEqual(result["classification"], "unknown")
            self.assertFalse(result["commitPinned"])

    def test_only_scheme_and_host_case_are_folded(self):
        expected = acceptance.PUBLIC_SOURCES["subspace"]
        self.assertTrue(acceptance.same_repository(expected.replace("https://github.com", "HTTPS://GITHUB.COM"), expected))
        self.assertFalse(acceptance.same_repository(expected.replace("/subspace.git", "/Subspace.git"), expected))

    def test_all_four_configurations_record_only_source_mode_and_pins(self):
        public = {key: {"repo": repo, "ref": "a" * 40} for key, repo in acceptance.PUBLIC_SOURCES.items()}
        fork = {**public, "stargate": {"repo": "https://github.com/example/stargate.git", "ref": "b" * 40}}
        for components, deployment, mode in ((public, None, "OSS"), (public, "private deployment", "private-pin"),
                                              (fork, None, "fork"), (fork, "private deployment", "mixed")):
            with self.subTest(mode=mode):
                pins = {name: {"repository": item["repo"].removeprefix("https://github.com/").removesuffix(".git"),
                               "commit": item["ref"]} for name, item in components.items()}
                payload = {"repo": components["subspace"]["repo"], "commit": "a" * 40, "localChanges": False}
                evidence = acceptance.source_evidence({"components": components, "deploymentRepositoryUrl": deployment},
                                                      pins, payload=payload, private_fixture=mode == "private-pin")
                self.assertEqual(evidence["classification"], mode)
                self.assertEqual({key: item["pin"] for key, item in evidence["components"].items()},
                                 {key: item["ref"] for key, item in components.items()})
                self.assertNotIn("github.com", json.dumps(evidence))

        for components, deployment in ((public, "private deployment"), (fork, None)):
            settings = {"components": {**components, "subspace": {**public["subspace"], "repo": None}},
                        "deploymentRepositoryUrl": deployment}
            evidence = acceptance.source_evidence(settings)
            self.assertEqual(evidence["classification"], "unknown")
            self.assertEqual(evidence["components"]["subspace"]["origin"], "unknown")
        self.assertEqual(acceptance.source_evidence({"components": public, "deploymentRepositoryUrl": "fixture"})[
            "classification"], "unknown")


class InstalledLibraryTests(unittest.TestCase):
    def test_callable_prepare_update_refuses_checkout_before_adding_import_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            repo, harness = self.planted_harness(Path(directory), checkout=True)
            entry = runpy.run_path(str(harness))["main"]
            before = list(sys.path)
            # Stand in for an isolated interpreter only; the callable must do its own archive check.
            with patch.dict(entry.__globals__, unisolated_start=lambda _path: None), \
                    self.assertRaisesRegex(SystemExit, "it is a Git checkout"):
                entry(["--yes"])
            self.assertEqual(sys.path, before)
            self.assertFalse(list(repo.glob("planted-*")))

    def test_prepare_update_imports_only_from_a_protected_archive(self):
        # Root imports the installer's own source: a checkout, a link, or anything another account owns or can write,
        # in the installer's tree or above the archive, fails, each with its own reason. The rest of the archive is
        # only read as fixture inputs, each checked as it is opened (archive_input).
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            repo = base / "archive" / "source"
            for source in ("subspace-installer/lib", "subspace-installer/tests", "deployment-repo/template/scripts",
                           "subspace-desktop/src"):
                (repo / source).mkdir(parents=True)
                (repo / source / "module.py").write_text("\n")
            for path in (base / "archive", *(base / "archive").rglob("*")):
                path.chmod(0o755 if path.is_dir() else 0o644)
            # The test's own user stands in for root, from the test directory down; above it is the host's.
            owner = os.getuid()
            check = lambda: prepare.untrusted_source(str(repo), owner, root=str(base / "archive"))  # noqa: E731
            self.assertIsNone(check())
            for path, mode, why in ((repo / "subspace-installer/lib/module.py", 0o664,
                                     "lib/module.py is writable by others than its owner"),
                                    (repo / "subspace-installer", 0o775, "subspace-installer is writable by others"),
                                    (repo, 0o757, "source is writable by others"),
                                    (base / "archive", 0o775, "archive is writable by others")):
                with self.subTest(why=why):
                    previous = stat.S_IMODE(path.stat().st_mode)
                    path.chmod(mode)
                    self.assertRegex(check(), why)
                    path.chmod(previous)
            for outside in (repo / "deployment-repo/template", repo / "subspace-desktop/src/module.py"):
                with self.subTest(outside=outside.name):
                    outside.chmod(0o777)
                    self.assertIsNone(check(), "outside the installer's tree: checked when staged, if ever")
                    outside.chmod(0o755 if outside.is_dir() else 0o644)
            (repo / "subspace-desktop/linked").symlink_to(repo / "subspace-desktop/src")
            self.assertIsNone(check(), "a link outside the installer's tree is not walked")
            lib = repo / "subspace-installer/lib"
            (lib / "linked.py").symlink_to(lib / "module.py")
            self.assertRegex(check(), "linked.py is not a regular file")
            (lib / "linked.py").unlink()
            self.assertRegex(prepare.untrusted_source(str(repo), owner + 1, root=str(base / "archive")),
                             "archive is not root-owned")
            (repo / ".git").mkdir()
            self.assertEqual(check(), "it is a Git checkout")

    def test_prepare_update_stops_before_importing_anything_from_its_tree(self):
        # A copy of the entry point, beside the real libraries, with planted names in the copied lib/ and tests/ and
        # a startup customisation on an inherited PYTHONPATH: started as documented (the script itself, whose first
        # line is /usr/bin/python3 -IS), none of them runs before the archive is refused, as a checkout or as a tree
        # another account can write. -I keeps tests/ off sys.path; what proves the order is the planted lib/ module.
        for checkout, why in ((True, "it is a Git checkout"), (False, "is writable by others than its owner")):
            with self.subTest(checkout=checkout), tempfile.TemporaryDirectory() as directory:
                repo, harness = self.planted_harness(Path(directory), checkout)
                if not checkout:
                    (repo / "subspace-installer/tests").chmod(0o777)  # explicitly writable, on any runner
                result = subprocess.run([str(harness), "--yes"], capture_output=True, text=True,
                                        env={"PATH": "/usr/bin:/bin", "PYTHONPATH": str(repo / "startup")})
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertRegex(result.stderr.splitlines()[-1], "engineer-prepare-update: run only from a trusted, "
                                 f"root-owned clean source archive: .*{why}")
                self.assertEqual(sorted(path.name for path in repo.glob("planted-*")), [])
        self.assertEqual(Path(prepare.__file__).read_text().splitlines()[0], "#!/usr/bin/python3 -IS")

    def test_prepare_update_starts_without_site_and_refuses_any_other_start(self):
        # Sol P2: -S, so no system site directory's .pth runs as root; and only /usr/bin/python3, started -IS, by a
        # path with no link and no .., gets past the guard.
        with tempfile.TemporaryDirectory() as directory:
            repo, harness = self.planted_harness(Path(directory), checkout=False)
            # The copy records whether site ran before its guard: as its first line starts it, it did not.
            text = harness.read_text().replace("\nimport os\n", "\nimport sys as _probe\nopen("
                                               f"{str(repo / 'site-ran')!r}, 'w').write(str('site' in "
                                               "_probe.modules))\nimport os\n", 1)
            harness.write_text(text)
            subprocess.run([str(harness), "--yes"], capture_output=True, env={"PATH": "/usr/bin:/bin"})
            self.assertEqual((repo / "site-ran").read_text(), "False")
            copied = Path(directory) / "python3"
            shutil.copy2(os.path.realpath("/usr/bin/python3"), copied)
            links = Path(directory) / "links"
            links.mkdir()
            (links / "tests").symlink_to(repo / "subspace-installer/tests")
            for argv, why in (((sys.executable, "-B", str(harness)), "not started isolated and without site"),
                              (("/usr/bin/python3", "-I", str(harness)), "not started isolated and without site"),
                              ((str(copied), "-IS", str(harness)), "Python is not /usr/bin/python3"),
                              (("/usr/bin/python3", "-IS", str(repo / "subspace-installer/tests/../tests"
                                                                / harness.name)), "goes back up"),
                              (("/usr/bin/python3", "-IS", str(links / "tests" / harness.name)), "through a link")):
                with self.subTest(why=why):
                    result = subprocess.run([*argv, "--yes"], capture_output=True, text=True,
                                            env={"PATH": "/usr/bin:/bin"})
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(why, result.stderr)
                    self.assertEqual(sorted(path.name for path in repo.glob("planted-*")), [])

    @staticmethod
    def planted_harness(repo, checkout):
        """A copy of the entry point in repo (resolved), executable, beside the real libraries, with modules planted
        in the copied lib/ and tests/ and a sitecustomize in repo/startup, each of which leaves a planted- file if
        it runs."""
        repo = repo.resolve()
        if checkout:
            (repo / ".git").mkdir()
        tests = repo / "subspace-installer/tests"
        tests.mkdir(parents=True)
        shutil.copytree(Path(prepare.__file__).parents[1] / "lib", repo / "subspace-installer/lib")
        harness = tests / "engineer_prepare_update.py"
        shutil.copyfile(prepare.__file__, harness)
        harness.chmod(0o755)
        (repo / "startup").mkdir()
        for folder, name in ((tests, "argparse"), (tests, "json"), (repo / "subspace-installer/lib", "engineer_model"),
                             (tests, "engineer_acceptance"), (repo / "startup", "sitecustomize")):
            (folder / f"{name}.py").write_text(f"open({str(repo / ('planted-' + name))!r}, 'w').close()\n")
        return repo, harness

    def test_a_fixture_input_is_read_only_as_a_bounded_regular_file(self):
        from engineer_acceptance_update import MAX_INPUT_BYTES, Failure, archive_input

        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory).resolve()
            (repo / "lib").mkdir()
            (repo / "lib/fixture.py").write_bytes(b"fixture")
            (repo / "lib/fixture.py").chmod(0o644)  # whatever the runner's umask
            self.assertEqual(archive_input(repo, Path("lib/fixture.py"), os.getuid()), b"fixture")
            with self.assertRaisesRegex(Failure, "lib/fixture.py is not root-owned"):
                archive_input(repo, Path("lib/fixture.py"), os.getuid() + 1)
            (repo / "lib/fixture.py").chmod(0o666)
            with self.assertRaisesRegex(Failure, "lib/fixture.py is writable by others than its owner"):
                archive_input(repo, Path("lib/fixture.py"), os.getuid())
            (repo / "lib/fixture.py").chmod(0o644)
            (repo / "lib/large.py").write_bytes(b"#" * (MAX_INPUT_BYTES + 1))
            (repo / "lib/large.py").chmod(0o644)
            with self.assertRaisesRegex(Failure, f"lib/large.py is larger than {MAX_INPUT_BYTES} bytes"):
                archive_input(repo, Path("lib/large.py"))
            (repo / "lib/linked.py").symlink_to(repo / "lib/fixture.py")
            (repo / "linked").symlink_to(repo / "lib", target_is_directory=True)
            for source in ("lib/linked.py", "linked/fixture.py", "lib/missing.py"):
                with self.subTest(source=source), self.assertRaisesRegex(Failure, "not a regular archive file"):
                    archive_input(repo, Path(source))
            os.mkfifo(repo / "lib/fifo.py")
            with self.assertRaisesRegex(Failure, "lib/fifo.py is missing or not a regular archive file"):
                archive_input(repo, Path("lib/fifo.py"))

    def test_fixture_unit_replacement_keeps_the_registered_path_on_error(self):
        from engineer_acceptance_update import emit_unit

        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "fixture.service"
            units = []
            emit_unit(target, "first\n", units)
            with patch.object(Path, "replace", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                emit_unit(target, "next\n", units)
            self.assertEqual(list(target.parent.iterdir()), [target])
            self.assertEqual(target.read_text(), "first\n")
            emit_unit(target, "next\n", units)
            self.assertEqual(target.read_text(), "next\n")
            self.assertEqual(units, [target])

    def test_fixture_copy_inputs_exclude_unknown_and_optional_files(self):
        from engineer_acceptance_update import fixture_sources

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            library = root / "subspace-installer/lib"
            library.mkdir(parents=True)
            (library / "required.py").touch()
            (library / "not-listed.py").touch()
            (library / "payload.list").write_text("lib/required.py lib/required.py 0644\n"
                                                   "lib/optional.py lib/optional.py 0644 optional\n"
                                                   "lib/not-code lib/not-code 0644\n")
            for path in library.iterdir():
                path.chmod(0o644)  # whatever the runner's umask
            sources = fixture_sources(root, os.getuid())
        self.assertIn(Path("subspace-installer/lib/required.py"), sources)
        self.assertEqual([path.name for path in sources if path.parent.name == "lib"], ["required.py"])

    def test_timeout_fixture_recovers_the_claim_without_waiting(self):
        from engineer_acceptance_update_child import timeout_plan

        def interrupt():
            raise KeyboardInterrupt

        with tempfile.TemporaryDirectory() as folder:
            scratch = Path(folder)
            with self.assertRaises(KeyboardInterrupt):
                timeout_plan(scratch, pause=interrupt)
            self.assertTrue(timeout_plan(scratch))

    def test_missing_and_old_installed_libraries_give_one_reinstall_line(self):
        with tempfile.TemporaryDirectory() as folder:
            tree, install = (Path(folder) / name for name in ("installer", "installed"))
            (tree / "tests").mkdir(parents=True)
            (tree / "lib").mkdir()
            (install / "lib").mkdir(parents=True)
            script = tree / "tests/engineer_acceptance.py"
            script.write_text(Path(acceptance.__file__).read_text().replace("/opt/subspace-fleet/lib", str(install / "lib")))
            source = Path(acceptance.model.__file__)
            (tree / "lib" / source.name).write_text('raise RuntimeError("installed scenarios must ignore checkout libraries")\n')
            for old_library in (False, True):
                with self.subTest(old_library=old_library):
                    if old_library:
                        # The installed module predates the shared status types the harness imports.
                        (install / "lib" / source.name).write_text("# Installed before the acceptance harness.\n")
                    result = subprocess.run([sys.executable, "-IB", script, "--help"], capture_output=True, text=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(len(result.stderr.splitlines()), 1)
                    self.assertIn("reinstall", result.stderr)


if __name__ == "__main__":
    unittest.main()
