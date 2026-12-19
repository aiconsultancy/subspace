#!/usr/bin/env python3
"""Dry runs of tests/engineer_acceptance.py against a fake VM: each test gives the fake its own behaviour."""
import contextlib
import io
import json
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import engineer_acceptance as acceptance  # noqa: E402
import engineer_install  # noqa: E402
import engineer_journal  # noqa: E402
from engineer_fixtures import FleetVM, Inbox  # noqa: E402
from engineer_model import OfficerRoute  # noqa: E402

GATEWAY = "subspace-fleet-gateway.service"
SECRETS = ("vm-private-host", "10.20.30.40", "hunter2-synthetic", "user:tok@", "atlas", "Rigel", "irc.private.test")


def done(code=0, stdout="", stderr=""):
    return subprocess.CompletedProcess([], code, stdout, stderr)


class FakeVM(FleetVM):
    """Run the Engineer against FleetVM, with passes scheduled by the test clock."""

    def __init__(self, test):
        super().__init__(test.db.parent)
        self.test, self.calls, self.gateway_up, self.blocked = test, [], True, False
        self.nft_batches = []
        self.exit_codes: dict[str, int] = {}
        self.config = json.loads(test.config_path.read_text())
        self.gateway_data = test.gateway_data
        self.unit_properties[acceptance.ENGINEER_UNIT] = "ActiveState=active\nUnitFileState=enabled\nSubState=running\n"
        self.inbox = Inbox()
        self.journal = {}

    @property
    def settings(self):
        """The test's fleet.json, which the harness and the Engineer read."""
        return json.loads(self.test.fleet.read_text())

    def settings_broken(self):
        return not (self.test.settings.stat().st_mode & 0o040)

    def fix_gateway_settings(self):
        self.test.settings.chmod(0o640)

    def read_file(self, path):
        actual = Path(path)
        if actual in {self.test.settings, self.test.fleet}:
            return actual.read_text() if actual.is_file() else None
        return super().read_file(path)

    def engineer(self):
        self.inbox.up = not self.blocked
        config = acceptance.engineer.load_config(self.test.config_path)
        fleet = acceptance.engineer.Fleet(config, run=self.run, irc_probe=lambda _: not self.blocked,
                                          clock=self.test.clock, sleep=lambda _: None)
        with contextlib.closing(sqlite3.connect(self.test.db)) as db:
            job = acceptance.engineer.Engineer(db, fleet, config, self.inbox.connect, self.test.clock)
            job.check()

    def __call__(self, *args, **kwargs):
        args = tuple(map(str, args))
        self.calls.append(" ".join(args))
        name = Path(args[0]).name
        if name == "runuser":
            assert args[1:4] == ("-u", acceptance.ENGINEER_ACCOUNT, "--")
            return self.run(*args[4:], **kwargs)
        if name == "systemctl":
            if args[1] == "stop":
                self.gateway_up = False
                return done()
            elif args[1] == "start":
                assert args[2:] == ("--", GATEWAY)
                code = self.exit_codes.get("start", 0) or int(self.settings_broken())
                self.gateway_up = not code
                return done(code)
            elif args[1] == "is-active":
                return done(0 if self.gateway_up else 3)
            elif args[1] == "list-unit-files":
                return done(self.exit_codes.get("list-unit-files", 0),
                            f"{GATEWAY} enabled enabled\nsubspace-fleet-engineer.service enabled enabled\n")
        if name == "journalctl":
            match = next((key for key in self.journal if key in args), None)
            entries = self.journal.get(match, [])
            return done(0, "\n".join(json.dumps({"__MONOTONIC_TIMESTAMP": str(at)}) for at in entries))
        if name == "nft":
            if args[1] == "delete":
                code = self.exit_codes.get("nft delete", 0)
                if not code:
                    self.blocked = False
                return done(code)
            if args[1:] == ("-f", "-"):
                self.nft_batches.append(kwargs["input"])
                code = self.exit_codes.get("nft -f", 0)
                self.blocked = not code
                if self.blocked:
                    self.engineer()  # The IRC observation can arrive before the gateway is stopped.
                return done(code)
            raise AssertionError(f"unexpected nft call: {args}")
        if name == "getent":
            return done(self.exit_codes.get("getent", 0), "root:x:0:\nss-fleet-repos:x:990:ss-atlas\n")
        if args[:4] == (*acceptance.engineer.SUDO, "-l", "-U"):
            return done(self.exit_codes.get("sudo -l", 0), f"User {args[-1]} may run: nothing\n")
        # Only the harness itself runs as root. Engineer passes and officer probes still go through
        # the shared fixture's privilege checks with their original argv.
        if args[:2] != acceptance.engineer.SUDO:
            args = (*acceptance.engineer.SUDO, *args)
        return self.run(*args, **kwargs)


class AcceptanceDryRun(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.now = 1_000_000.0
        app, etc, state = root / "app", root / "etc", root / "engineer"
        for module in (acceptance.model, acceptance.probes, acceptance.engineer):  # each imports APP and ETC
            patcher = patch.multiple(module, APP=app, ETC=etc)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.app = app
        for path in (app / "lib", etc, state):
            path.mkdir(parents=True)
        self.db = state / "engineer.sqlite3"
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            engineer_journal.prepare(db)
        self.settings = etc / "stargate.json"
        self.gateway_data = root / "gateway-data"
        self.settings.write_text(json.dumps({"dashboard": True, "dataDirectory": str(self.gateway_data)}))
        self.settings.chmod(0o640)
        self.fleet = etc / "fleet.json"
        self.write_fleet({})
        self.config_path = etc / "engineer.json"
        self.config_path.write_text(json.dumps({
            "fleet": "example-fleet", "checkIntervalSeconds": 300, "stateDir": str(state),
            "fleetConfig": str(self.fleet), "setupInputs": str(root / "inputs"), "units": [GATEWAY],
            "components": {"subspace": {"checkout": "/opt/subspace/bootstrap", "ref": None}},
            "irc": {"host": "irc.private.test", "port": 6697, "tls": True, "account": "example-engineer",
                    "password": "hunter2-synthetic", "channel": "#example-fleet"}}))
        sudoers = root / "sudoers"
        sudoers.write_text(engineer_install.SUDO_RULE)
        self.marker = root / "disposable"
        self.marker.write_text("")
        self.paths = acceptance.Paths(out=root / "evidence", marker=self.marker, sudoers=sudoers)
        # self.fake is the fake VM; self.run, the runner the harness gets, which a test may wrap or replace.
        self.fake = self.run = FakeVM(self)
        self.addCleanup(vars(self).pop, "run", None)  # unittest.TestCase.run is a method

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
            status = acceptance.main([*argv, "--minutes", minutes], self.paths, require_root=False, run=self.run,
                                     clock=self.clock, sleep=self.sleep, poll=15)
        evidence, = self.paths.out.iterdir()
        self.assertIn(f"Evidence: {evidence}", output.getvalue())
        text = "\n".join(path.read_text() for path in evidence.rglob("*") if path.is_file())
        names = " ".join(str(path.relative_to(evidence)) for path in evidence.rglob("*"))
        for secret in SECRETS:
            self.assertNotIn(secret, text)
            self.assertNotIn(secret, names)
        return status, (evidence / "outcome.txt").read_text().strip(), text

    def test_destructive_scenarios_need_yes_and_a_disposable_vm(self):
        with self.assertRaisesRegex(SystemExit, "pass --yes"):
            acceptance.main(["break-gateway"], self.paths, require_root=False, run=self.run)
        self.marker.unlink()
        with self.assertRaisesRegex(SystemExit, "not marked disposable"):
            acceptance.main(["reinstall", "--yes"], self.paths, require_root=False, run=self.run)
        self.assertEqual(self.fake.calls, [])
        self.assertFalse(self.paths.out.exists())

    def test_minutes_must_be_positive(self):
        for minutes in ("0", "-1"):
            with self.subTest(minutes=minutes), contextlib.redirect_stderr(io.StringIO()) as error:
                with self.assertRaises(SystemExit) as exit:
                    acceptance.main(["break-gateway", "--yes", "--minutes", minutes], self.paths,
                                    require_root=False, run=self.run)
                self.assertEqual(exit.exception.code, 2)
                self.assertIn("--minutes must be a positive integer", error.getvalue())
        self.assertEqual(self.fake.calls, [])
        self.assertFalse(self.paths.out.exists())

    def test_break_gateway_with_an_enrolled_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn(f"officer request: checking {OfficerRoute.ENROLMENT.value}", text)
        self.assertIn(f"/usr/bin/systemctl stop -- {GATEWAY}", self.fake.calls)
        self.assertTrue(any(call.startswith(f"/usr/sbin/runuser -u {acceptance.ENGINEER_ACCOUNT} -- /usr/bin/sudo -n ")
                            and call.endswith("subspace-request /api/v1/me") for call in self.fake.calls))
        self.assertIn("subspace-request /api/v1/me", text)
        self.assertIn("http://stargate/api/fleet", text)
        self.assertIn(f"/usr/bin/cat {self.settings}", self.fake.calls)
        self.assertTrue(any(f"--unix-socket {self.gateway_data / 'dashboard.sock'}" in call for call in self.fake.calls))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("passed after", text)
        evidence = next(self.paths.out.iterdir())
        restart, reapply = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertEqual((restart["action"], restart["outcome"]), ("restart", "unresolved"))
        self.assertEqual((reapply["action"], reapply["outcome"]), ("reapply", "restored"))
        self.assertGreaterEqual(reapply["started"] - restart["started"], 60)

    def test_break_gateway_with_the_agent_url_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "agentUrl": "http://127.0.0.1:3001"})
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn(f"officer request: checking {OfficerRoute.AGENT_URL.value}", text)
        self.assertTrue(any("http://127.0.0.1:3001/api/v1/me" in call for call in self.fake.calls))

    def test_officer_request_not_applicable_is_recorded_not_awaited(self):
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("officer request: not applicable", text)
        self.assertFalse(any("/api/v1/me" in call for call in self.fake.calls))

    def test_a_failing_officer_request_keeps_waiting_then_times_out(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        self.fake.officer_up = False
        with patch.object(acceptance.probes, "fleet_input", wraps=acceptance.probes.fleet_input) as parse:
            status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(parse.call_count, 1)
        self.assertEqual(status, 1)
        self.assertIn("officer request", outcome.split("still unmet: ", 1)[1])

    def test_timeout_restores_the_settings_and_starts_the_gateway(self):
        self.fake.repair_works = False
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.startswith("failed: timed out"))
        self.assertIn("restored run", outcome)
        self.assertIn("settings mode/owner", outcome)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn(f"/usr/bin/systemctl start -- {GATEWAY}", self.fake.calls)
        evidence = next(self.paths.out.iterdir())
        runs = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertTrue(runs)
        self.assertTrue(all(run["target"] == GATEWAY and run["outcome"] != "restored" for run in runs))
        self.assertIn("ActiveState=active", (evidence / "gateway-after.out").read_text())
        self.assertIn("cleaned up: restored the settings file's mode and owner", text)
        self.assertIn("cleaned up: started the gateway", text)

    def test_interrupted_sleep_restores_and_redacts(self):

        def interrupted(_):
            raise KeyboardInterrupt

        self.sleep = interrupted
        with patch.object(acceptance, "redact_text", wraps=acceptance.redact_text) as redact:
            status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertTrue(self.fake.gateway_up)
        self.assertIn("cleaned up: restored", text)
        self.assertTrue(redact.called)

    def test_signal_uses_the_same_interruption_cleanup(self):
        before = signal.getsignal(signal.SIGTERM)
        self.sleep = lambda _: signal.raise_signal(signal.SIGTERM)
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertTrue(self.fake.gateway_up)
        self.assertEqual(signal.getsignal(signal.SIGTERM), before)

    def test_signal_during_final_capture_still_redacts_evidence(self):
        vm = self.fake

        def interrupt_capture(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:2] == ("show",) and args[-1] == GATEWAY:
                result.stdout += "\nfixture output: hunter2-synthetic\n"
                signal.raise_signal(signal.SIGTERM)
            return result

        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=interrupt_capture,
                                     clock=self.clock, sleep=self.sleep)
        self.assertEqual(status, 1)
        self.assertNotIn("Evidence:", output.getvalue())
        evidence, = self.paths.out.iterdir()
        self.assertIn("fixture output: <redacted>", (evidence / "gateway-after.out").read_text())

    def test_signal_during_gateway_stop_keeps_both_cleanups(self):
        vm = self.fake

        def interrupt_after_stop(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:] == ("stop", "--", GATEWAY):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.run = interrupt_after_stop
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

    def test_redaction_failure_removes_private_evidence_without_printing_path(self):
        output = io.StringIO()
        with (patch.object(acceptance, "redact_text", side_effect=ValueError("hunter2-synthetic")),
              contextlib.redirect_stdout(output), contextlib.redirect_stderr(output)):
            status = acceptance.main(["break-gateway", "--yes"], self.paths, require_root=False, run=self.run,
                                     clock=self.clock, sleep=self.sleep)
        self.assertEqual(status, 1)
        self.assertEqual(list(self.paths.out.iterdir()), [])
        self.assertNotIn(str(self.paths.out), output.getvalue())
        self.assertNotIn("hunter2-synthetic", output.getvalue())
        self.assertIn("redaction failed", output.getvalue())

    def test_unparseable_fleet_file_fails_redaction_closed(self):
        self.fleet.write_text("{")
        output = io.StringIO()
        with contextlib.redirect_stderr(output), contextlib.redirect_stdout(output):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=self.run)
        self.assertEqual(status, 1)
        self.assertEqual(list(self.paths.out.iterdir()), [])
        self.assertNotIn("Evidence:", output.getvalue())

    def test_invalid_engineer_config_reports_one_line_without_traceback(self):
        self.config_path.write_text("{")
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=self.run)
        self.assertEqual(status, 1)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertIn("could not read Engineer settings", output.getvalue())
        self.assertEqual(self.fake.calls, [])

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
        before_stop = {"at": int(self.clock()), "checks": {GATEWAY: True}}

        def commands(*args, **kwargs):
            if args[1:2] == ("stop",):
                with contextlib.closing(sqlite3.connect(self.db)) as db:
                    engineer_journal.Journal(db).set_status("lastPass", before_stop)
                self.now += 1
            return vm(*args, **kwargs)

        def stale(seconds):
            tick(seconds)
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                engineer_journal.Journal(db).set_status("lastPass", before_stop)

        self.run, self.sleep = commands, stale
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.endswith("still unmet: fresh health pass"), outcome)

    def run_with_pre_break_gateway_repair(self, scenario):
        vm, tick = self.fake, self.sleep

        def commands(*args, **kwargs):
            if args[1:2] == ("stop",):
                with contextlib.closing(sqlite3.connect(self.db)) as db:
                    journal = engineer_journal.Journal(db, clock=self.clock)
                    fault = acceptance.model.Fault(GATEWAY, "failed", "fixture fault", acceptance.model.Action.RESTART)
                    run = journal.begin(fault)
                    journal.settle(run, fault, acceptance.model.Outcome.RESTORED, {}, "pre-stop queued", retry_after=0)
                self.now += 1
            return vm(*args, **kwargs)

        def observe_without_repair(seconds):
            vm.fix_gateway_settings()
            vm.gateway_up = True
            tick(seconds)

        self.run, self.sleep = commands, observe_without_repair
        status, outcome, _ = self.run_scenario(scenario, "--yes")
        self.assertEqual(status, 1)
        evidence = next(self.paths.out.iterdir())
        runs = json.loads((evidence / "engineer-runs.json").read_text())
        run, = [item for item in runs if item["target"] == GATEWAY]
        self.assertEqual(run["outcome"], "restored")
        self.assertIn("pre-stop queued", (evidence / "engineer-reports.json").read_text())
        return outcome

    def test_pre_break_restored_run_is_only_evidence_not_proof(self):
        outcome = self.run_with_pre_break_gateway_repair("break-gateway")
        self.assertTrue(outcome.endswith("still unmet: restored run"), outcome)

    def test_pre_break_queued_gateway_report_is_only_evidence_not_proof(self):
        outcome = self.run_with_pre_break_gateway_repair("queued-report")
        self.assertTrue(outcome.endswith("still unmet: queued gateway report"), outcome)

    def test_an_unhealthy_or_deferred_last_pass_is_not_a_restoration(self):
        self.fake.gateway_up = False
        self.sleep(1)
        config = acceptance.engineer.load_config(self.config_path)
        evidence = acceptance.Evidence(self.paths.out, "break-gateway", lambda: (set(), ()), lambda _: None)
        with contextlib.redirect_stdout(io.StringIO()), evidence, contextlib.closing(sqlite3.connect(self.db)) as db:
            harness = acceptance.Harness(evidence, config, 2, self.paths, run=self.run, clock=self.clock)
            journal = engineer_journal.Journal(db)
            self.assertEqual(harness.gateway_restored(lambda: True, harness.t0), [])
            for updates in ({"checks": {GATEWAY: False}}, {"deferred": "installer lock held"}):
                journal.set_status("lastPass", {"at": harness.t0, "checks": {GATEWAY: True}, **updates})
                self.assertEqual(harness.gateway_restored(lambda: True, harness.t0), ["fresh health pass"])

    def test_after_reboot_needs_the_engineer_before_the_first_login(self):
        self.fake.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [5_000_000],
                           f"MESSAGE_ID={acceptance.SESSION_STARTED}": [9_000_000]}
        status, outcome, text = self.run_scenario("after-reboot", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("started at boot", text)
        self.assertTrue(any(call.startswith("/usr/bin/journalctl -b") for call in self.fake.calls))
        evidence = next(self.paths.out.iterdir())
        self.assertIn("5000000", (evidence / "journal-engineer-start.out").read_text())
        self.assertIn("9000000", (evidence / "journal-first-login.out").read_text())

    def test_after_reboot_fails_when_a_login_came_first(self):
        self.fake.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [9_000_000],
                           f"MESSAGE_ID={acceptance.SESSION_STARTED}": [5_000_000]}
        status, outcome, _ = self.run_scenario("after-reboot", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("did not start before the first login", outcome)

    def test_reinstall_runs_the_engineers_installer_and_compares(self):
        accounts = [SimpleNamespace(pw_name=name, pw_uid=1000 + index)
                    for index, name in enumerate((acceptance.ENGINEER_ACCOUNT, "ss-atlas"))]
        with patch.object(acceptance.pwd, "getpwall", return_value=accounts):
            status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        self.assertTrue(any("systemd-run" in call and "install.sh upgrade" in call for call in self.fake.calls))
        pair = json.loads((next(self.paths.out.iterdir()) / "reinstall.json").read_text())
        before, after = pair["before"], pair["after"]
        self.assertEqual(set(before["state"]), {"runs", "reports"})
        self.assertEqual(before["state"]["runs"], {"count": 0, "lastID": 0})
        self.assertEqual(before["sudo"][acceptance.ENGINEER_ACCOUNT]["exitCode"], 0)
        self.assertEqual(before["sudo"], after["sudo"])
        self.assertIn("systemd-run", text)
        self.assertIn("getent group", text)

    def test_reinstall_never_runs_an_installer_that_differs_from_the_installed_payload(self):
        self.fake.manifest_ok = False
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer did not complete"))
        self.assertIn("installer reapply: failed (installer checkout does not match the installed payload)", text)
        self.assertFalse(any("systemd-run" in call for call in self.fake.calls))

    def test_reinstall_reports_contention_separately(self):
        self.fake.reapply_contended = True
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer is busy; retry after it exits"))

    def test_reinstall_does_not_launch_when_the_reapply_unit_is_active(self):
        self.fake.reapply_active = True
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer is busy; retry after it exits"))
        self.assertFalse(any("systemd-run" in call for call in self.fake.calls))

    def test_reinstall_fails_before_reapply_when_getent_fails(self):
        self.fake.exit_codes["getent"] = 2
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: getent group failed"))
        self.assertIn("getent group\texit 2", text)
        self.assertFalse(any("systemd-run" in call for call in self.fake.calls))

    def test_reinstall_fails_before_reapply_when_unit_listing_fails(self):
        self.fake.exit_codes["list-unit-files"] = 1
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: systemctl list-unit-files failed"))
        self.assertFalse(any("systemd-run" in call for call in self.fake.calls))

    def test_reinstall_detects_a_changed_sudo_exit_code_with_identical_stdout(self):
        vm = self.fake

        def reapply(*args, **kwargs):
            result = vm(*args, **kwargs)
            if any("systemd-run" in str(arg) for arg in args):
                vm.exit_codes["sudo -l"] = 1
            return result

        self.run = reapply
        accounts = [SimpleNamespace(pw_name=acceptance.ENGINEER_ACCOUNT, pw_uid=1000)]
        with patch.object(acceptance.pwd, "getpwall", return_value=accounts):
            status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: sudo changed"))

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
        self.run = shrinking
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("runs went back", outcome)

    def test_queued_report_is_sent_once_irc_returns(self):
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        batch, = self.fake.nft_batches
        self.assertIn("create table inet engineer_acceptance", batch)
        self.assertIn("add chain inet engineer_acceptance out", batch)
        self.assertIn("add rule inet engineer_acceptance out meta skuid ss-fleet-engineer tcp dport 6697 reject", batch)
        self.assertIn("queued, then sent, with no report left uncertain", text)

    def test_queued_report_does_not_start_the_gateway_until_after_the_second_wait(self):
        self.fake.repair_works = False
        status, outcome, _ = self.run_scenario("queued-report", "--yes", minutes="1")
        self.assertEqual(status, 1)
        self.assertIn("is sent and the gateway is restored; still unmet: gateway active", outcome)
        self.assertNotRegex(outcome.split("still unmet: ", 1)[1], r"report \d+ sent")
        evidence = next(self.paths.out.iterdir())
        log = (evidence / "log.txt").read_text()
        self.assertLess(log.index("IRC egress unblocked"), log.index("is sent and the gateway is restored"))
        self.assertLess(log.index("is sent and the gateway is restored"), log.index("cleaned up: started the gateway"))

    def test_queued_report_waits_for_the_gateways_report_not_an_earlier_irc_one(self):
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        with engineer_journal.Journal.read_only(self.db) as journal:
            gateway_run = journal.runs_since(0, target=GATEWAY)[0]["id"]
            irc_run = journal.runs_since(0, target="IRC")[0]["id"]
        self.assertLess(irc_run, gateway_run)
        self.assertIn(f"report {gateway_run} queued, then sent", text)
        self.assertIn(f"waiting up to 2 min: report {gateway_run} is sent", text)

    def test_queued_report_fails_if_an_earlier_irc_report_is_uncertain(self):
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

    def test_signal_after_nft_transaction_still_unblocks_egress(self):
        vm = self.fake

        def interrupt_after_batch(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args == ("/usr/sbin/nft", "-f", "-"):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.run = interrupt_after_batch
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertFalse(vm.blocked)
        self.assertFalse(any(f"systemctl stop -- {GATEWAY}" in call for call in vm.calls))

    def test_failed_atomic_nft_transaction_never_stops_the_gateway(self):
        self.fake.exit_codes["nft -f"] = 1
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: could not install the nftables block"))
        self.assertFalse(self.fake.blocked)
        self.assertEqual([call for call in self.fake.calls if call.startswith("/usr/sbin/nft")], ["/usr/sbin/nft -f -"])
        self.assertFalse(any(f"systemctl stop -- {GATEWAY}" in call for call in self.fake.calls))

    def test_a_missing_sudoers_rule_fails_reinstall_with_a_reason(self):
        self.paths.sudoers.unlink()
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("the sudoers drop-in is missing before", outcome)
        self.assertIn("sudoers drop-in is unreadable: No such file or directory", text)

    def test_a_failed_nft_cleanup_is_reported_and_fails(self):
        self.fake.exit_codes["nft delete"] = 1
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("could not remove the nftables table", outcome)
        self.assertIn("cleanup: could not remove the nftables table", outcome)
        self.assertEqual(sum(call.startswith("/usr/sbin/nft delete") for call in self.fake.calls), 1)
        evidence = next(self.paths.out.iterdir())
        self.assertTrue((evidence / "nft-delete.out").is_file())

    def test_scenario_and_multiple_cleanup_failures_are_kept(self):
        self.sleep = lambda seconds: setattr(self, "now", self.now + seconds)
        self.fake.exit_codes.update({"start": 1, "nft delete": 1})
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("timed out: a gateway repair report is queued", outcome)
        self.assertIn("cleanup: could not start the gateway", outcome)
        self.assertIn("cleanup: could not remove the nftables table", outcome)

    def test_inventory_skips_when_the_script_is_absent_and_saves_it_when_present(self):
        status, outcome, _ = self.run_scenario("inventory")
        self.assertEqual((status, outcome), (0, "skipped: engineer_inventory.py is not installed"))
        for path in self.paths.out.iterdir():
            shutil.rmtree(path)
        (self.app / "lib/engineer_inventory.py").write_text("")
        original = self.fake.__call__
        self.run = lambda *args, **kwargs: (done(0, json.dumps({"fleet": "example", "irc": "irc.private.test"}),
                                                "warning: irc.private.test unavailable (xhunter2-syntheticy)\n")
                                           if Path(args[0]).name == "runuser" else original(*args, **kwargs))
        status, outcome, _ = self.run_scenario("inventory")
        self.assertEqual((status, outcome), (0, "passed"))
        evidence = next(self.paths.out.iterdir())
        self.assertEqual(json.loads((evidence / "inventory.json").read_text())["fleet"], "example")
        self.assertIn("warning:", (evidence / "inventory.err").read_text())
        self.assertIn("x<redacted>y", (evidence / "inventory.err").read_text())
        self.assertTrue((evidence / "gateway-after.out").is_file())


class RedactionTests(unittest.TestCase):
    def test_secret_values_with_spaces_commas_and_escaped_quotes(self):
        raw = r'''{"password": "correct horse", "apiKey": "part\" second"} token=abc,def'''
        masked = r'''{"password": "<redacted>", "apiKey": "<redacted>"} token=<redacted>'''
        self.assertEqual(acceptance.redact_text(raw, set()), masked)

    def test_names_ips_and_secrets(self):
        names = {"atlas", "gateway", "dashboard", "vm-private-host"}
        text = acceptance.redact_text(
            "subspace-fleet-gateway-agent-atlas.service subspace-fleet-gateway.service "
            "subspace-fleet-dashboard.service ss-atlas ss-fleet-engineer "
            "vm-private-host 10.20.30.40 fe80::1 999.1.1.1 20:24:29 ircPassword=hunter2 \"apiKey\": \"abc\" "
            "Authorization: Bearer xyz https://user:tok@git.example.com/a", names)
        self.assertIn("subspace-fleet-gateway-agent-<name-", text)
        self.assertIn("subspace-fleet-gateway.service", text)
        self.assertIn("subspace-fleet-dashboard.service", text)
        self.assertIn("ss-<name-", text)
        self.assertIn("ss-fleet-engineer", text)
        for gone in ("atlas", "vm-private-host", "10.20.30.40", "fe80::1", "hunter2", "abc", "xyz", "user:tok@"):
            self.assertNotIn(gone, text)
        for kept in ("999.1.1.1", "20:24:29", "ircPassword=<redacted>", "https://git.example.com/a"):
            self.assertIn(kept, text)


class InstalledLibraryTests(unittest.TestCase):
    def test_missing_and_old_installed_libraries_give_one_reinstall_line(self):
        with tempfile.TemporaryDirectory() as folder:
            tree, install = (Path(folder) / name for name in ("installer", "installed"))
            (tree / "tests").mkdir(parents=True)
            (tree / "lib").mkdir()
            (install / "lib").mkdir(parents=True)
            script = tree / "tests/engineer_acceptance.py"
            shutil.copyfile(acceptance.__file__, script)
            source = Path(acceptance.model.__file__)
            # The source constant locates installed modules, even when the script is elsewhere.
            (tree / "lib" / source.name).write_text(source.read_text() + f"\nAPP = Path({str(install)!r})\n")
            for old_library in (False, True):
                with self.subTest(old_library=old_library):
                    if old_library:
                        # An installed engineer_model.py from before this harness lacks LastPass, OfficerRoute and
                        # ReportState, so importing them fails.
                        (install / "lib" / source.name).write_text("# Installed before the acceptance harness.\n")
                    result = subprocess.run([sys.executable, "-IB", script, "--help"], capture_output=True, text=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(len(result.stderr.splitlines()), 1)
                    self.assertIn("reinstall", result.stderr)


if __name__ == "__main__":
    unittest.main()
