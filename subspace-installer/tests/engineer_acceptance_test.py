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
import engineer_journal  # noqa: E402
from engineer_test import Inbox  # noqa: E402

GATEWAY = "subspace-fleet-gateway.service"
SECRETS = ("vm-private-host", "10.20.30.40", "hunter2-synthetic", "user:tok@", "atlas", "Rigel", "irc.private.test")


def done(code=0, stdout="", stderr=""):
    return subprocess.CompletedProcess([], code, stdout, stderr)


class FakeVM:
    """systemd, curl, nft and friends as a test describes them. engineer() is the Engineer's repair, which the test
    triggers from the polls it chooses."""

    def __init__(self, test):
        self.test, self.calls, self.gateway_up, self.blocked = test, [], True, False
        self.polls, self.repair_after, self.nft_delete_code, self.officer_code = 0, 2, 0, 0
        self.nft_install_code, self.nft_batches, self.start_code = 0, [], 0
        self.getent_code, self.unit_list_code, self.sudo_code = 0, 0, 0
        self.reapply_code = 0
        self.manifest_ok = True  # the installer tree matches the installed payload's manifest
        self.inbox = Inbox()
        self.repair_works = True
        self.journal = {}

    def engineer(self):
        self.inbox.up = not self.blocked
        config = acceptance.engineer.load_config(self.test.config_path)
        fleet = acceptance.engineer.Fleet(config, run=self, irc_probe=lambda _: not self.blocked, clock=self.test.clock)
        with contextlib.closing(sqlite3.connect(self.test.db)) as db:
            job = acceptance.engineer.Engineer(db, fleet, config, self.inbox.connect, self.test.clock, lambda _: None)
            job.check()

    def __call__(self, *args, timeout=8, capture=False, input=None):
        args = [str(arg) for arg in args]
        self.calls.append(" ".join(args))
        if args[:2] == list(acceptance.engineer.SUDO) and "-l" not in args:
            args = args[2:]
        name = Path(args[0]).name
        if name == "flock":
            locks = list(acceptance.engineer.INSTALLER_LOCKS)
            assert args[:len(locks)] == locks
            child = args[len(locks):]
            if child == ["/usr/bin/true"]:
                return done()
            assert child[:4] == ["/bin/sh", "-c", acceptance.engineer.LOCKED_REPAIR, "engineer-unit-repair"]
            reset, *command = child[4:]
            if reset:
                self(command[0], "reset-failed", "--", reset)
            return self(*command)
        if name == "systemctl":
            if args[1] == "stop":
                self.gateway_up = False
                if self.blocked:
                    self.engineer()
                return done()
            elif args[1] == "start":
                if self.start_code == 0 and not self.settings_restricted():
                    self.gateway_up = True
                    return done()
                return done(self.start_code or 1)
            elif args[1] == "restart":
                self.gateway_up = self.repair_works and not self.settings_restricted()
                return done(0 if self.gateway_up else 1)
            elif args[1] == "reset-failed":
                return done()
            elif args[1] == "is-active":
                self.polls += 1
                if not self.gateway_up and not self.blocked and self.repair_after and self.polls >= self.repair_after:
                    self.engineer()
                return done(0 if self.gateway_up else 3)
            elif args[1] == "show":
                if "--value" in args and args[-1] == acceptance.model.REAPPLY:
                    return done(0, "inactive\n")
                state = "inactive" if args[-1] == GATEWAY and not self.gateway_up else "active"
                return done(0, f"LoadState=loaded\nActiveState={state}\nUnitFileState=enabled\nSubState=running\n")
            elif args[1] == "list-unit-files":
                return done(self.unit_list_code, f"{GATEWAY} enabled enabled\nsubspace-fleet-engineer.service enabled enabled\n")
            raise AssertionError(f"unexpected systemctl call: {args}")
        if name == "cat":
            path = Path(args[-1])
            return done(0, path.read_text()) if path in {self.test.settings, self.test.fleet} and path.is_file() else done(1)
        if name == "test":
            return done(0 if Path(args[-1]).exists() else 1)
        if name == "curl":
            ok = self.gateway_up if args[-1].endswith("/api/fleet") else (
                self.officer_code == 0 if args[-1].endswith("/api/v1/me") else True)
            return done(0, "200" if ok else "000")
        if name == "runuser":
            if args[2] == acceptance.ENGINEER_ACCOUNT:
                return self(*args[4:], timeout=timeout, capture=capture, input=input)
            assert args[2] == "ss-atlas" and args[-1] == "/api/v1/me"
            return done(self.officer_code)
        if name == "journalctl":
            match = next((key for key in self.journal if key in args), None)
            entries = self.journal.get(match, [])
            return done(0, "\n".join(json.dumps({"__MONOTONIC_TIMESTAMP": str(at)}) for at in entries))
        if name == "nft":
            if args[1] == "delete":
                if self.nft_delete_code == 0:
                    self.blocked = False
                    self.engineer()
                    if self.inbox.echo_lost:
                        self.inbox.echo_lost = False
                        self.engineer()
                return done(self.nft_delete_code)
            if args[1:] == ["-f", "-"]:
                self.nft_batches.append(input)
                self.blocked = self.nft_install_code == 0
                if self.blocked:
                    self.engineer()  # The IRC observation can arrive before the gateway is stopped.
                return done(self.nft_install_code)
            raise AssertionError(f"unexpected nft call: {args}")
        if name == "getent":
            return done(self.getent_code, "root:x:0:\nss-fleet-repos:x:990:ss-atlas\n")
        if name == "sudo":
            return done(self.sudo_code, f"User {args[-1]} may run: nothing\n")
        if name == "stat":  # the installer tree and every directory above it: root's, writable by root alone
            return done(0, "".join("0 41ed\n" for arg in args[1:] if arg.startswith("/")))
        if name == "find":
            return done(0, "")
        if name == "env" and "/usr/bin/sha256sum" in args:
            return done(int(not self.manifest_ok))
        if name == "systemd-run":
            if self.reapply_code:
                return done(self.reapply_code)
            if self.repair_works:
                self.test.settings.chmod(0o640)
                self.gateway_up = True
                return done()
            return done(1)
        raise AssertionError(f"unexpected fake VM call: {args}")

    def settings_restricted(self):
        return self.test.settings.stat().st_mode & 0o777 == 0o600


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
        sudoers.write_text(acceptance.engineer_install.SUDO_RULE)
        self.marker = root / "disposable"
        self.marker.write_text("")
        self.paths = acceptance.Paths(out=root / "evidence", marker=self.marker, sudoers=sudoers)
        self.vm = FakeVM(self)

    def tearDown(self):
        self.temp.cleanup()

    def write_fleet(self, api):
        self.fleet.write_text(json.dumps({"rearAdmiral": {"id": "atlas", "name": "Atlas"},
                                          "captains": [{"id": "ouzel", "crewNames": {"claude-1": "Rigel"}}],
                                          **({"api": api} if api else {})}))

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += max(seconds, 1)

    def run_scenario(self, *argv, minutes="2"):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = acceptance.main([*argv, "--minutes", minutes], self.paths, require_root=False, run=self.vm,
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
            acceptance.main(["break-gateway"], self.paths, require_root=False, run=self.vm)
        self.marker.unlink()
        with self.assertRaisesRegex(SystemExit, "not marked disposable"):
            acceptance.main(["reinstall", "--yes"], self.paths, require_root=False, run=self.vm)
        self.assertEqual(self.vm.calls, [])
        self.assertFalse(self.paths.out.exists())

    def test_break_gateway_with_an_enrolled_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn(f"/usr/bin/systemctl stop -- {GATEWAY}", self.vm.calls)
        self.assertTrue(any(call.startswith(f"/usr/sbin/runuser -u {acceptance.ENGINEER_ACCOUNT} -- /usr/bin/sudo -n ")
                            and call.endswith("subspace-request /api/v1/me") for call in self.vm.calls))
        self.assertIn("subspace-request /api/v1/me", text)
        self.assertIn("http://stargate/api/fleet", text)
        self.assertIn(f"/usr/bin/cat {self.settings}", self.vm.calls)
        self.assertTrue(any(f"--unix-socket {self.gateway_data / 'dashboard.sock'}" in call for call in self.vm.calls))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("passed after", text)
        evidence = next(self.paths.out.iterdir())
        restart, reapply = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertEqual((restart["action"], restart["outcome"]), ("restart", "unresolved"))
        self.assertEqual((reapply["action"], reapply["outcome"]), ("reapply", "restored"))
        self.assertGreaterEqual(reapply["started"] - restart["started"], 60)

    def test_break_gateway_with_the_agent_url_officer_request(self):
        self.write_fleet({"url": "https://api.private.test/api", "agentUrl": "http://127.0.0.1:3001"})
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertTrue(any("http://127.0.0.1:3001/api/v1/me" in call for call in self.vm.calls))

    def test_officer_request_not_applicable_is_recorded_not_awaited(self):
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("officer request: not applicable", text)
        self.assertFalse(any("/api/v1/me" in call for call in self.vm.calls))

    def test_a_failing_officer_request_keeps_waiting_then_times_out(self):
        self.write_fleet({"url": "https://api.private.test/api", "enrolment": True})
        self.vm.officer_code = 1
        with patch.object(acceptance.probes, "fleet_input", wraps=acceptance.probes.fleet_input) as parse:
            status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(parse.call_count, 1)
        self.assertEqual(status, 1)
        self.assertIn("timed out", outcome)

    def test_timeout_restores_the_settings_and_starts_the_gateway(self):
        self.vm.repair_after = 1
        self.vm.repair_works = False
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)
        self.assertTrue(outcome.startswith("failed: timed out"))
        self.assertIn("restored run", outcome)
        self.assertIn("settings mode/owner", outcome)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn(f"/usr/bin/systemctl start -- {GATEWAY}", self.vm.calls)
        evidence = next(self.paths.out.iterdir())
        runs = json.loads((evidence / "engineer-runs.json").read_text())
        self.assertTrue(runs)
        self.assertTrue(all(run["target"] == GATEWAY and run["outcome"] != "restored" for run in runs))
        self.assertIn("ActiveState=active", (evidence / "gateway-after.out").read_text())
        self.assertIn("cleaned up: restored the settings file's mode and owner", text)
        self.assertIn("cleaned up: started the gateway", text)

    def test_interrupted_sleep_restores_and_redacts(self):
        self.vm.repair_after = 0

        def interrupted(_):
            raise KeyboardInterrupt

        self.sleep = interrupted
        with patch.object(acceptance, "redact_text", wraps=acceptance.redact_text) as redact:
            status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertTrue(self.vm.gateway_up)
        self.assertIn("cleaned up: restored", text)
        self.assertTrue(redact.called)

    def test_signal_uses_the_same_interruption_cleanup(self):
        self.vm.repair_after = 0
        before = signal.getsignal(signal.SIGTERM)
        self.sleep = lambda _: signal.raise_signal(signal.SIGTERM)
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertTrue(self.vm.gateway_up)
        self.assertEqual(signal.getsignal(signal.SIGTERM), before)

    def test_signal_during_gateway_stop_keeps_both_cleanups(self):
        vm = self.vm

        def interrupt_after_stop(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args[1:] == ("stop", "--", GATEWAY):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.vm = interrupt_after_stop
        status, outcome, text = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertTrue(vm.gateway_up)
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("cleaned up: restored the settings file's mode and owner", text)

    def test_unexpected_error_records_only_its_type(self):
        self.vm.repair_after = 0

        def failed(_):
            raise RuntimeError("hunter2-synthetic")

        self.sleep = failed
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual((status, outcome), (1, "failed: RuntimeError"))
        self.assertTrue(self.vm.gateway_up)

    def test_redaction_failure_removes_private_evidence_without_printing_path(self):
        output = io.StringIO()
        with (patch.object(acceptance, "redact_text", side_effect=ValueError("hunter2-synthetic")),
              contextlib.redirect_stdout(output), contextlib.redirect_stderr(output)):
            status = acceptance.main(["break-gateway", "--yes"], self.paths, require_root=False, run=self.vm,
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
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=self.vm)
        self.assertEqual(status, 1)
        self.assertEqual(list(self.paths.out.iterdir()), [])
        self.assertNotIn("Evidence:", output.getvalue())

    def test_invalid_engineer_config_reports_one_line_without_traceback(self):
        self.config_path.write_text("{")
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            status = acceptance.main(["inventory"], self.paths, require_root=False, run=self.vm)
        self.assertEqual(status, 1)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertIn("could not read Engineer settings", output.getvalue())
        self.assertEqual(self.vm.calls, [])

    def test_a_stale_last_pass_is_not_a_restoration(self):
        original = self.vm.engineer

        def stale():
            original()
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                engineer_journal.Journal(db).set_status("lastPass", {"at": 1, "checks": {GATEWAY: True}})
        self.vm.engineer = stale
        status, outcome, _ = self.run_scenario("break-gateway", "--yes")
        self.assertEqual(status, 1)

    def test_an_unhealthy_or_deferred_last_pass_is_not_a_restoration(self):
        self.vm.gateway_up = False
        self.vm.engineer()
        harness = acceptance.Harness("break-gateway", 2, [], self.paths, run=self.vm, clock=self.clock)
        harness.t0 = int(self.now)
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            journal = engineer_journal.Journal(db)
            self.assertEqual(harness.gateway_restored(lambda: True), [])
            for updates in ({"checks": {GATEWAY: False}}, {"deferred": "installer lock held"}):
                journal.set_status("lastPass", {"at": harness.t0, "checks": {GATEWAY: True}, **updates})
                self.assertEqual(harness.gateway_restored(lambda: True), ["fresh health pass"])

    def test_after_reboot_needs_the_engineer_before_the_first_login(self):
        self.vm.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [5_000_000],
                           f"MESSAGE_ID={acceptance.SESSION_STARTED}": [9_000_000]}
        status, outcome, text = self.run_scenario("after-reboot", "--yes")
        self.assertEqual((status, outcome), (0, "passed"))
        self.assertIn("started at boot", text)
        self.assertTrue(any(call.startswith("/usr/bin/journalctl -b") for call in self.vm.calls))
        evidence = next(self.paths.out.iterdir())
        self.assertIn("5000000", (evidence / "journal-engineer-start.out").read_text())
        self.assertIn("9000000", (evidence / "journal-first-login.out").read_text())

    def test_after_reboot_fails_when_a_login_came_first(self):
        self.vm.journal = {f"MESSAGE_ID={acceptance.UNIT_STARTED}": [9_000_000],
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
        self.assertTrue(any("systemd-run" in call and "install.sh upgrade" in call for call in self.vm.calls))
        pair = json.loads((next(self.paths.out.iterdir()) / "reinstall.json").read_text())
        before, after = pair["before"], pair["after"]
        self.assertEqual(set(before["state"]), {"runs", "reports"})
        self.assertEqual(before["state"]["runs"], {"count": 0, "lastID": 0})
        self.assertEqual(before["sudo"][acceptance.ENGINEER_ACCOUNT]["exitCode"], 0)
        self.assertEqual(before["sudo"], after["sudo"])
        self.assertIn("systemd-run", text)
        self.assertIn("getent group", text)

    def test_reinstall_never_runs_an_installer_that_differs_from_the_installed_payload(self):
        self.vm.manifest_ok = False
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer did not complete"))
        self.assertIn("installer reapply: failed (installer checkout does not match the installed payload)", text)
        self.assertFalse(any("systemd-run" in call for call in self.vm.calls))

    def test_reinstall_reports_contention_separately(self):
        self.vm.reapply_code = acceptance.engineer.INSTALLER_BUSY
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: the installer is busy; retry after it exits"))

    def test_reinstall_fails_before_reapply_when_getent_fails(self):
        self.vm.getent_code = 2
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: getent group failed"))
        self.assertIn("getent group\texit 2", text)
        self.assertFalse(any("systemd-run" in call for call in self.vm.calls))

    def test_reinstall_fails_before_reapply_when_unit_listing_fails(self):
        self.vm.unit_list_code = 1
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: systemctl list-unit-files failed"))
        self.assertFalse(any("systemd-run" in call for call in self.vm.calls))

    def test_reinstall_detects_a_changed_sudo_exit_code_with_identical_stdout(self):
        vm = self.vm

        def reapply(*args, **kwargs):
            result = vm(*args, **kwargs)
            if any("systemd-run" in str(arg) for arg in args):
                vm.sudo_code = 1
            return result

        self.vm = reapply
        accounts = [SimpleNamespace(pw_name=acceptance.ENGINEER_ACCOUNT, pw_uid=1000)]
        with patch.object(acceptance.pwd, "getpwall", return_value=accounts):
            status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual((status, outcome), (1, "failed: sudo changed"))

    def test_reinstall_fails_when_the_engineers_journal_goes_back(self):
        self.vm.gateway_up = False
        self.vm.engineer()
        original = self.vm.__call__

        def shrinking(*args, **kwargs):
            if any("systemd-run" in str(arg) for arg in args):
                empty = self.db.with_name("empty.sqlite3")
                with contextlib.closing(sqlite3.connect(empty)) as db:
                    engineer_journal.Journal(db)
                empty.replace(self.db)
            return original(*args, **kwargs)
        self.vm = shrinking
        status, outcome, _ = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("runs went back", outcome)

    def test_queued_report_is_sent_once_irc_returns(self):
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (0, "passed"), text)
        batch, = self.vm.nft_batches
        self.assertIn("create table inet engineer_acceptance", batch)
        self.assertIn("add chain inet engineer_acceptance out", batch)
        self.assertIn("add rule inet engineer_acceptance out meta skuid ss-fleet-engineer tcp dport 6697 reject", batch)
        self.assertIn("queued, then sent, with no report left uncertain", text)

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
        self.vm.inbox.echo_lost = True
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("a report is uncertain", outcome)
        self.assertTrue(self.vm.gateway_up)

    def test_signal_after_nft_transaction_still_unblocks_egress(self):
        vm = self.vm

        def interrupt_after_batch(*args, **kwargs):
            result = vm(*args, **kwargs)
            if args == ("/usr/sbin/nft", "-f", "-"):
                signal.raise_signal(signal.SIGHUP)
            return result

        self.vm = interrupt_after_batch
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: interrupted"))
        self.assertFalse(vm.blocked)
        self.assertFalse(any(f"systemctl stop -- {GATEWAY}" in call for call in vm.calls))

    def test_failed_atomic_nft_transaction_never_stops_the_gateway(self):
        self.vm.nft_install_code = 1
        status, outcome, _ = self.run_scenario("queued-report", "--yes")
        self.assertEqual((status, outcome), (1, "failed: could not install the nftables block"))
        self.assertFalse(self.vm.blocked)
        self.assertEqual([call for call in self.vm.calls if call.startswith("/usr/sbin/nft")], ["/usr/sbin/nft -f -"])
        self.assertFalse(any(f"systemctl stop -- {GATEWAY}" in call for call in self.vm.calls))

    def test_a_missing_sudoers_rule_fails_reinstall_with_a_reason(self):
        self.paths.sudoers.unlink()
        status, outcome, text = self.run_scenario("reinstall", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("the sudoers drop-in is missing before", outcome)
        self.assertIn("sudoers drop-in is unreadable: No such file or directory", text)

    def test_state_database_paths_with_special_characters_open_read_only(self):
        special = self.db.with_name("state #1?.sqlite3")
        self.db.rename(special)
        with engineer_journal.Journal.read_only(special) as journal:
            self.assertEqual(journal.totals()["runs"], {"count": 0, "lastID": 0})
            with self.assertRaises(sqlite3.OperationalError):
                journal.set_status("x", "y")

    def test_a_failed_nft_cleanup_is_reported_and_fails(self):
        self.vm.nft_delete_code = 1
        status, outcome, text = self.run_scenario("queued-report", "--yes")
        self.assertEqual(status, 1)
        self.assertIn("could not remove the nftables table", outcome)
        self.assertIn("cleanup: could not remove the nftables table", outcome)
        self.assertEqual(sum(call.startswith("/usr/sbin/nft delete") for call in self.vm.calls), 1)
        evidence = next(self.paths.out.iterdir())
        self.assertTrue((evidence / "nft-delete.out").is_file())

    def test_scenario_and_multiple_cleanup_failures_are_kept(self):
        self.vm.engineer = lambda **_: None
        self.vm.start_code = self.vm.nft_delete_code = 1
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
        original = self.vm.__call__
        self.vm = lambda *args, **kwargs: (done(0, json.dumps({"fleet": "example", "irc": "irc.private.test"}),
                                                "warning: irc.private.test unavailable\n")
                                           if Path(args[0]).name == "runuser" else original(*args, **kwargs))
        status, outcome, _ = self.run_scenario("inventory")
        self.assertEqual((status, outcome), (0, "passed"))
        evidence = next(self.paths.out.iterdir())
        self.assertEqual(json.loads((evidence / "inventory.json").read_text())["fleet"], "example")
        self.assertIn("warning:", (evidence / "inventory.err").read_text())
        self.assertTrue((evidence / "gateway-after.out").is_file())


class RedactionTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
