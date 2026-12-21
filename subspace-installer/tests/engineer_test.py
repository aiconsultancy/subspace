"""Exercise the local Engineer without invoking sudo or any fleet service."""

from contextlib import contextmanager, redirect_stderr
import errno
from io import StringIO
import json
from pathlib import Path
import socket
import os
import io
from contextlib import redirect_stdout
import sqlite3
import subprocess
from subprocess import check_output
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_journal as keys  # noqa: E402
from engineer_model import ReportState  # noqa: E402
import engineer_model  # noqa: E402
import engineer_probes  # noqa: E402
import engineer_reapplier as reapplier  # noqa: E402
import engineer_report  # noqa: E402
import fleet_validate  # noqa: E402
import irc_client  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
from irc_client import IrcSettings  # noqa: E402
from engineer_fakes import (GATEWAY, TIMER, FakeFleet, Fixture, FleetVM, Inbox, fault, reapply_props,  # noqa: E402
                            reapply_unit, unit_of)

Action, RepairStatus = engineer.Action, engineer.RepairStatus


class FleetIntegrationTest(unittest.TestCase):
    """Fleet and Engineer together against FleetVM: the commands, files and probes a pass uses."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.vm = FleetVM(self.path)
        self.inbox = Inbox()
        self.now = 1000
        self.open()

    def open(self):
        """A new Engineer on the same journal, with the settings in self.vm.config as runtime.py would write them."""
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        self.config_path = self.path / "engineer.json"
        self.config_path.write_text(json.dumps(self.vm.config))
        config = engineer.load_config(self.config_path)
        fleet = engineer.Fleet(config, self.vm.run, lambda _: self.inbox.up, lambda: self.now, lambda _: None,
                               self.vm.spawn, boot_clock=lambda: engineer_model.BootTime("example-boot", self.now))
        self.job = engineer.Engineer(self.db, fleet, config, self.inbox.connect, lambda: self.now)

    def rows(self, query, params=()):
        return self.db.execute(query, params).fetchall()

    def last_pass(self):
        return json.loads(self.rows("SELECT value FROM status WHERE key='lastPass'")[0][0])

    def bad_gateway_unit(self):
        self.vm.gateway_properties = "LoadState=bad-setting\nActiveState=inactive\n"

    def test_timers_start_and_status_lists_unsupported_units(self):
        timer = "example-medical.timer"
        daily = "subspace-fleet-engineer-daily.timer"
        disabled = "example-disabled.timer"
        self.vm.config["units"] = [timer, daily, disabled, "example-cleanup.socket", "example.target", "--bad.service"]
        self.open()
        config_path = self.config_path
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
        self.vm.unit_properties[daily] = "LoadState=loaded\nActiveState=failed\nUnitFileState=enabled-runtime\n"
        self.vm.unit_properties[disabled] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, *engineer.INSTALLER_LOCKS, "/bin/sh", "-c",
                                             engineer.LOCKED_REPAIR, "engineer-unit-repair", unit, engineer.SYSTEMCTL,
                                             "start", "--", unit) for unit in (timer, daily)])
        status = json.loads(check_output([sys.executable, "-B", engineer.__file__, "status", "--config", config_path]))
        self.assertEqual(status["skippedUnits"], ["example-cleanup.socket", "example.target", "--bad.service"])
        self.assertTrue(all(status["lastPass"]["checks"][unit] for unit in (timer, daily)))
        self.assertTrue(status["lastRun"]["verification"]["checks"][daily])

    def test_a_reapply_runs_the_configured_checkout_and_reports_why_its_unit_refused_it(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        self.open()
        self.bad_gateway_unit()
        for code, reason in engineer_model.ERRORS.items():
            with self.subTest(code=code):
                self.now += 3600
                self.vm.reapply_refusal = code
                self.job.check()
                self.assertEqual(list(self.vm.reapplies.values()), [reapply_props(code)], "left for a later pass")
                self.job.check()
                self.assertEqual(self.vm.reapplies, {}, "the settled unit is unloaded")
                verification, = self.rows("SELECT verification FROM runs WHERE action='reapply' ORDER BY id DESC")[0]
                self.assertEqual(json.loads(verification)["repairError"], reason)
                self.assertIn(reason, self.inbox.messages[-2])
                self.db.execute("DELETE FROM retry")
                self.db.commit()
        self.vm.reapply_refusal = None
        self.passes(2)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply' ORDER BY id DESC LIMIT 1"),
                         [("restored",)])

    def passes(self, count):
        for _ in range(count):
            self.job.check()

    def test_gateway_configuration_reapplied_and_checked(self):
        self.bad_gateway_unit()
        self.passes(2)
        self.assertEqual(len(self.vm.repairs()), 1)
        self.assertIn("/usr/bin/systemd-run", self.vm.repairs()[0])
        target, observed, cause, action, verification, outcome = self.rows(
            "SELECT target, observed, cause, action, verification, outcome FROM runs")[0]
        self.assertEqual((target, observed, action, outcome), ("fleet", "1 units", "reapply", "restored"))
        self.assertIn("installed unit missing or invalid", cause)
        self.assertTrue(json.loads(verification)["checks"]["gateway endpoint"])
        self.assertTrue(json.loads(verification)["checks"]["officer request"])
        self.assertEqual(self.rows("SELECT state FROM reports"), [(ReportState.SENT.value,)])
        self.assertIn("officer request", self.inbox.messages[0])

    def test_active_process_is_not_a_success_if_officer_request_is_broken(self):
        self.bad_gateway_unit()
        self.vm.officer_up = False
        self.passes(2)
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("unresolved",)])
        # The status and the report say what the verdict saw: the officer request still fails.
        self.assertFalse(self.last_pass()["checks"]["officer request"])
        self.assertIn("installer reapply unresolved, 0/1 units restored", self.inbox.messages[0])
        self.assertIn("officer request", self.inbox.messages[0].split("impact: ")[1])
        # The gateway's own verdict, not the officer request's fault, ends its ladder: its escalation is committed
        # with the settlement, and its rows outlive the pass, though the gateway is no fault itself.
        self.assertEqual(self.rows("SELECT id, target, action, outcome FROM runs WHERE action='escalate'"),
                         [(2, engineer.GATEWAY, "escalate", "observed")])
        self.assertEqual(self.rows("SELECT action, outcome FROM retry WHERE target=? ORDER BY action",
                                   (engineer.GATEWAY,)), [("escalate", "observed"), ("reapply", "unresolved")])
        self.assertIn("officer request failing", self.inbox.messages[1])
        self.passes(1)
        self.assertEqual(self.rows("SELECT count(*) FROM runs WHERE action='escalate'"), [(1,)], "once per ladder")

    def test_transient_fault_uses_reset_and_restart(self):
        self.vm.gateway_setting_broken = False
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, *engineer.INSTALLER_LOCKS, "/bin/sh", "-c",
                                             engineer.LOCKED_REPAIR, "engineer-unit-repair", engineer.GATEWAY,
                                             engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_invalid_input_after_a_free_lock_still_ends_the_held_episode(self):
        self.job.journal.set_status(keys.HELD_SINCE, 500)
        self.vm.gateway_up, self.vm.gateway_setting_broken = True, False
        self.vm.files[self.vm.config["fleetConfig"]] = b'{"rearAdmiral": {}}'
        self.job.check()
        self.assertIsNone(self.job.journal.status(keys.HELD_SINCE))
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"), [(engineer.CONFIG, "observed")])

    def test_another_installer_delays_reading_malformed_input_until_its_lock_is_free(self):
        self.vm.gateway_up, self.vm.gateway_setting_broken = True, False
        self.vm.files[self.vm.config["fleetConfig"]] = b"malformed JSON"
        self.vm.installer_locked = engineer.INSTALL_LOCK
        self.job.check()
        last = self.last_pass()
        self.assertEqual((last["installerLock"], last["deferred"]), ("held", "installer lock held"))
        self.assertEqual(self.rows("SELECT target FROM runs"), [])
        self.vm.installer_locked = None
        self.job.check()
        self.assertEqual(self.rows("SELECT target FROM runs"), [(engineer.CONFIG,)])

    def test_malformed_input_is_reported_once_and_a_good_pass_recovers(self):
        self.vm.gateway_up, self.vm.gateway_setting_broken = True, False
        path = self.vm.config["fleetConfig"]
        self.vm.files[path] = b"{private error text"
        for self.now in (1000, 1015, 1030):
            self.job.check()
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"), [(engineer.CONFIG, "observed")])
        self.assertNotIn("private error text", " ".join(self.inbox.messages))
        del self.vm.files[path]
        self.vm.gateway_up = False
        self.now = 1070
        self.job.check()
        self.assertEqual(self.rows("SELECT target, outcome FROM runs ORDER BY id"),
                         [(engineer.CONFIG, "observed"), (GATEWAY, "restored")])
        self.assertEqual(self.last_pass()["faults"], [])

    def test_a_parser_bug_on_valid_input_reaches_check_with_a_traceback(self):
        with patch.object(engineer, "fleet_input", side_effect=TypeError("fixture parser bug")), \
                redirect_stderr(StringIO()) as errors:
            self.job.check()
        self.assertIn("Traceback", errors.getvalue())
        self.assertIn("TypeError: fixture parser bug", errors.getvalue())
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"), [(engineer_model.PASS_CHECK, "observed")])
        self.assertNotIn("fixture parser bug", self.inbox.messages[0])

    def test_invalid_json_reports_config_and_still_lets_a_timer_start(self):
        self.vm.files[str(engineer_model.ETC / "units")] = TIMER + "\n"
        path = self.vm.config["fleetConfig"]
        for count, document in enumerate((b'{"oversized":' + b"1" * 5000 + b"}",
                                          b'{"nested":' + b"[" * 5000 + b"0" + b"]" * 5000 + b"}",
                                          b'{"ignored":NaN}', b'{"ignored":Infinity}', b'{"ignored":-Infinity}',
                                          b'{"ignored":1e999}'), 1):
            with self.subTest(count=count):
                self.now += 3600
                self.vm.files[path] = document
                self.vm.unit_properties[TIMER] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
                self.job.check()
                self.assertIn(engineer.CONFIG, self.last_pass()["faults"])
                self.assertNotIn(engineer_model.PASS_CHECK, self.last_pass()["faults"])
                self.assertEqual(self.rows("SELECT COUNT(*) FROM runs WHERE target=? AND outcome='restored'", (TIMER,)),
                                 [(count,)])

    def test_receipt_io_errors_leave_the_run_pending_until_the_receipt_can_be_read(self):
        self.vm.gateway_up, self.vm.gateway_setting_broken = True, False
        # Once the unit has ended its receipt decides, whatever the helper's exit: a zero exit is no evidence
        # without it, nor is a nonzero one.
        for code in (1, 0, engineer.BUSY):
            with self.subTest(code=code):
                for table in ("runs", "retry", "reports", "status"):
                    self.db.execute(f"DELETE FROM {table}")
                self.db.commit()
                run = self.job.journal.begin(engineer.Fault(engineer.FLEET, "1 unit", "fixture", Action.REAPPLY),
                                             [GATEWAY])
                name = reapplier.unit(run)
                self.vm.reapplies[name] = reapply_props(code)
                for failure in (OSError(errno.EIO, "fixture I/O failure"),
                                PermissionError(errno.EACCES, "fixture inaccessible")):
                    with patch.object(self.job.fleet, "read", side_effect=failure):
                        self.job.check()
                    self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
                    self.assertEqual(self.rows("SELECT * FROM retry"), [])
                    self.assertEqual(self.last_pass()["deferred"], reapplier.RECEIPT_UNREADABLE)
                    self.assertEqual(self.last_pass()["reapplyRun"], run.id)
                    self.assertIn(name, self.vm.reapplies)
                with patch.object(self.job.fleet, "read", return_value=b'{"started": true, "exit": 0}'):
                    self.job.check()
                self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)], "the receipt decides")
                self.assertNotIn(name, self.vm.reapplies)

    def test_proxy_endpoint_fault_is_not_marked_healthy_by_active_unit(self):
        self.vm.gateway_up = True
        self.vm.gateway_setting_broken = False
        self.vm.proxy_up = False
        self.vm.unit_properties[engineer.PROXY] = ("LoadState=loaded\nActiveState=active\n"
                                                  "StateChangeTimestampMonotonic=1000000\nNRestarts=0\n")
        scan = self.job.fleet.scan()
        self.assertIn(engineer.PROXY, scan.faults)
        self.assertTrue(scan.units[engineer.PROXY], "systemd reported an active unit")
        self.assertFalse(scan.checks()[engineer.PROXY], "the failed catalogue probe still defeats health")
        self.assertFalse(scan.endpoints["model proxy"])
        self.job.check()
        self.assertTrue(self.vm.proxy_up)
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"), [(engineer.PROXY, "restart", "restored")])

    def test_unreadable_fleet_json_neither_restarts_the_proxy_nor_expires_its_ladder(self):
        self.vm.gateway_up, self.vm.gateway_setting_broken = True, False
        self.vm.files[self.vm.config["fleetConfig"]] = "not JSON"
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 900, 'unresolved', 0)", (engineer.PROXY,))
        self.db.commit()
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertFalse(self.last_pass()["checks"][engineer.PROXY])
        self.assertNotIn(engineer_model.PROXY_CHECK, self.last_pass()["checks"])
        self.assertEqual(self.rows("SELECT target FROM retry WHERE action='restart'"), [(engineer.PROXY,)])
        del self.vm.files[self.vm.config["fleetConfig"]]
        self.job.check()
        self.assertEqual(self.rows("SELECT target FROM retry WHERE action='restart'"), [])

    def test_local_api_probes_run_with_the_lockdown_identities(self):
        self.vm.gateway_up = True
        self.vm.gateway_setting_broken = False
        health = "http://127.0.0.1:3000/health"
        runuser = (*engineer.SUDO, "/usr/sbin/runuser", "-u", "ss-example-officer", "--")
        for signed, api, executable, request in (
            (False, {"agentUrl": "http://127.0.0.1:3001"}, "/usr/bin/curl", "http://127.0.0.1:3001/api/v1/me"),
            (True, {"enrolment": True}, "/bin/sh", "/api/v1/me"),
        ):
            with self.subTest(signed=signed):
                self.vm.commands.clear()
                self.vm.settings["api"] = {"url": "http://127.0.0.1:3000", **api}
                scan = self.job.fleet.scan()
                self.assertTrue(scan.endpoints["Subspace API"])
                self.assertTrue(scan.endpoints["officer request"])
                self.assertTrue(any(args[:3] == (*engineer.SUDO, "/usr/bin/curl") and args[-1] == health
                                    for args in self.vm.commands))
                self.assertTrue(any(args[:len(runuser) + 1] == (*runuser, executable) and args[-1] == request
                                    for args in self.vm.commands))

    def test_agent_url_officer_probe_runs_as_rear_admiral(self):
        self.vm.gateway_up = True
        self.vm.gateway_setting_broken = False
        self.vm.settings["api"] = {"url": "https://api.example.com/api", "agentUrl": "http://127.0.0.1:3001"}
        self.vm.officer_up = False
        scan = self.job.fleet.scan()
        self.assertIn("officer request", scan.faults)
        self.assertFalse(scan.endpoints["officer request"])
        self.vm.officer_up = True
        self.assertTrue(self.job.fleet.scan().endpoints["officer request"])

    def test_daemon_reload_rechecks_without_reinstall_when_restored(self):
        self.vm.gateway_properties = "LoadState=bad-setting\nActiveState=failed\nNeedDaemonReload=yes\n"
        self.job.check()
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("reload", "restored")])
        self.assertEqual(len(self.vm.repairs()), 1)

    def test_wrong_installed_shapes_are_fleet_config_faults(self):
        cases = [(self.vm.config["fleetConfig"], "[]"),
                 (self.vm.config["fleetConfig"], json.dumps({**self.vm.settings, "rearAdmiral": {"id": "a" * 21}})),
                 (self.vm.config["fleetConfig"], json.dumps({**self.vm.settings, "proxy": {"port": True}})),
                 (self.vm.config["fleetConfig"], json.dumps({**self.vm.settings, "proxy": {"port": 65536}})),
                 (str(engineer_model.ETC / "stargate.json"), '{"dashboard":true,"dataDirectory":[]}'),
                 (str(engineer_model.ETC / "proxy.json"), '{"access":{"api-keys":123}}')]
        for path, data in cases:
            with self.subTest(path=path, data=data):
                self.vm.files = {path: data}
                scan = self.job.fleet.scan()
                self.assertFalse(scan.config_ok)
                self.assertIn(Path(path).name, scan.faults[engineer.CONFIG].cause)

    def test_text_no_subprocess_can_carry_is_a_config_fault_and_other_repairs_go_on(self):
        unit, files = "example-added.timer", dict(self.vm.files)
        for path, data in ((self.vm.config["fleetConfig"],
                            json.dumps({**self.vm.settings, "api": {"url": "https://api.example.com/\ud800"}})),
                           (self.vm.config["fleetConfig"],
                            json.dumps({**self.vm.settings, "api": {"url": "https://api.example.com/api",
                                                                    "agentUrl": "http://127.0.0.1:3001/\u0000"}})),
                           (str(engineer_model.ETC / "stargate.json"),
                            json.dumps({"dashboard": True, "dataDirectory": "/var/lib/example\u0001"})),
                           (str(engineer_model.ETC / "stargate.json"),
                            json.dumps({"dashboard": True, "dataDirectory": "/var/lib/example\u0085"})),
                           (str(engineer_model.ETC / "stargate.json"),
                            json.dumps({"dashboard": True, "dataDirectory": "/var/lib/\udcff"}))):
            with self.subTest(path=Path(path).name, data=data[-40:]):
                for table in ("runs", "retry", "reports"):
                    self.db.execute(f"DELETE FROM {table}")
                self.db.commit()
                self.vm.files = {**files, path: data, str(engineer_model.ETC / "units"): f"{GATEWAY}\n{unit}\n"}
                self.vm.unit_properties[unit] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
                self.assertEqual(self.job.fleet.scan().faults[engineer.CONFIG].cause, Path(path).name)
                self.job.check()
                self.assertIn(engineer.CONFIG, self.last_pass()["faults"])
                self.assertNotIn(engineer_model.PASS_CHECK, self.last_pass()["faults"], "no probe ever ran on it")
                self.assertIn((unit, "start", "restored"), self.rows("SELECT target, action, outcome FROM runs"))

    def test_live_unit_list_wins_over_the_snapshot(self):
        unit = "example-added.timer"
        self.vm.files[str(engineer_model.ETC / "units")] = unit + "\n"
        self.vm.unit_properties[unit] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"), [(unit, "start", "restored")])

    def test_each_installer_lock_defers_the_whole_pass(self):
        for lock in (engineer.SETUP_LOCK, engineer.INSTALL_LOCK):
            self.vm.installer_locked = lock
            self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [])
        self.assertFalse(any("show" in args for args in self.vm.commands))

    def test_repairs_report_their_status_from_the_command_results(self):
        unit = reapply_unit(7, 1000)
        Repair, WAITING, ENDED = engineer.Repair, reapplier.WAITING, reapplier.ENDED
        # ENDED is settled from a completed receipt, else as INCOMPLETE_RUN (poll).
        # Result decides: an exit status is read only for a normal exit with an exit-code result.
        killed = "LoadState=loaded\nActiveState=failed\nResult=signal\nExecMainCode=1\nExecMainStatus=75\n"
        disagree = "LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainCode=2\nExecMainStatus=4\n"
        named = disagree.replace("ExecMainCode=2", "ExecMainCode=exited")  # systemctl show gives the number.

        for props, expected in ((None, None), ("queued", WAITING), ("running", WAITING),
                                (0, Repair(RepairStatus.APPLIED)), (75, Repair(RepairStatus.BUSY, "installer busy")),
                                (4, Repair(RepairStatus.FAILED, engineer_model.ERRORS[4])), (killed, ENDED),
                                (disagree, ENDED), (named, ENDED)):
            with self.subTest(props=props):
                self.vm.reapplies = {} if props is None else {
                    unit: props if isinstance(props, str) and "=" in props else reapply_props(props)}
                self.assertEqual(self.job.reapplies.state(unit), expected)
        self.vm.reapplies, self.vm.reapply_show_rc = {}, 1
        self.assertIsNone(self.job.reapplies.state(unit), "said outright, whatever the rc")
        self.vm.reapply_show_silent = True
        self.assertIs(self.job.reapplies.state(unit), reapplier.UNREADABLE, "no answer is its own state")
        self.assertEqual(self.job.fleet.repair(fault(action=Action.RELOAD)).status,
                         engineer.RepairStatus.APPLIED)
        # Python alone knows which actions take a unit: a reload resets none, a restart resets its own.
        locked = (*engineer.SUDO, *engineer.INSTALLER_LOCKS, "/bin/sh", "-c", engineer.LOCKED_REPAIR,
                  "engineer-unit-repair")
        self.assertEqual(self.vm.commands[-1], (*locked, "", engineer.SYSTEMCTL, "daemon-reload"))
        self.assertEqual(self.job.fleet.repair(fault()).status, engineer.RepairStatus.APPLIED)
        self.assertEqual(self.vm.commands[-1], (*locked, GATEWAY, engineer.SYSTEMCTL, "restart", "--", GATEWAY))
        self.vm.installer_locked = engineer.INSTALL_LOCK
        self.assertEqual(self.job.fleet.repair(fault()).status,
                         engineer.RepairStatus.BUSY)
        # An action that only records has no repair.
        for action in engineer.OBSERVED:
            with self.subTest(action=action), self.assertRaisesRegex(ValueError, "only records and reports"):
                self.job.fleet.repair(fault(action=action))

    def test_locked_command_does_not_pass_through_a_childs_exit_75(self):
        child = self.path / "systemctl"
        log = self.path / "calls"
        child.write_text(f'#!/bin/sh\necho "$*" >> {log}\nexit 75\n')
        child.chmod(0o755)
        for reset, args in (("", ("daemon-reload",)), (GATEWAY, ("restart", "--", GATEWAY))):
            log.unlink(missing_ok=True)
            result = subprocess.run(["sh", "-c", engineer.LOCKED_REPAIR, "repair", reset, child, *args], check=False)
            self.assertEqual(result.returncode, 1)
            resets = [f"reset-failed -- {reset}"] if reset else []
            self.assertEqual(log.read_text().splitlines(), [*resets, " ".join(args)])

    def test_config_uses_immutable_component_pins_without_setup_inputs(self):
        config_path = self.path / "engineer.json"
        self.assertNotIn("setupInputs", self.vm.config)
        component = self.vm.config["components"]["subspace"]
        component["checkout"] = str(self.path / "bootstrap")
        for pin in (None, "a" * 40, "b" * 64, "A" * 40, "main", "123"):
            component["ref"] = pin
            config_path.write_text(json.dumps(self.vm.config))
            if pin in (None, "a" * 40):
                engineer.load_config(config_path)
                self.assertEqual(engineer_model.reapply_paths(self.vm.config).checkout, self.path / "bootstrap")
            else:
                with self.assertRaisesRegex(Invalid, "full lowercase commit SHA"):
                    engineer.load_config(config_path)

    def test_run_takes_local_requests_and_check_does_not(self):
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        for verb, started in (("run", True), ("check", False)):
            with self.subTest(verb=verb), patch.object(engineer, "ENGINEER_CONFIG", config_path), patch.object(engineer.intake, "start") as start, \
                    patch.object(engineer, "run_passes") as passes, patch.object(engineer.os, "umask"):
                engineer.main([verb, "--config", str(config_path)])
            self.assertEqual(start.called, started)
            if started:
                start.assert_called_once_with(self.path / "engineer.sqlite3")
            self.assertEqual(passes.call_args.kwargs.get("once", False), verb == "check")

    def test_the_engineer_takes_only_its_service_verbs_and_sets_its_umask_once(self):
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        for argv in (["--config", str(config_path), "check"], ["check", "--config", str(config_path)]):
            with self.subTest(argv=argv), patch.object(engineer, "ENGINEER_CONFIG", config_path), patch.object(engineer, "run_passes") as passes, \
                    patch.object(engineer.os, "umask") as umask:
                engineer.main(argv)
            self.assertEqual(passes.call_args.args[0].config.state_dir, self.path)
            umask.assert_called_once_with(0o077)
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            engineer.main(["request", "text"])  # The client is engineer_requests.py.

    def test_status_shows_a_dead_listener_as_stopped(self):
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        absent = self.path / "absent" / "request.sock"  # systemd removed the runtime directory
        grant = self.path / "engineer-requests.json"
        grant.write_text('{"0": "root"}')
        with patch.object(engineer.intake, "SOCKET", absent), redirect_stdout(io.StringIO()) as out, \
                patch.object(engineer.intake.engineer_grant, "PATH", grant), \
                patch.object(engineer.intake.engineer_grant, "OWNER", os.getuid()):
            engineer.main(["status", "--config", str(config_path)])
        self.assertEqual(json.loads(out.getvalue())["localIntake"],
                         {"grant": {"0": "root"}, "listener": "stopped", "publicationGuard": False,
                          "lockHealth": "missing"})

    def test_status_reports_intake_without_valid_settings(self):
        socket_path = self.path / "request.sock"
        path = self.path / "engineer.json"
        path.unlink()
        for data in (None, "not JSON"):
            with self.subTest(data=data), \
                    patch.object(engineer.intake.engineer_grant, "PATH", self.path / "engineer-requests.json"), \
                    patch.object(engineer.intake, "SOCKET", socket_path), redirect_stdout(io.StringIO()) as out:
                if data is not None:
                    path.write_text(data)
                engineer.main(["status", "--config", str(path)])
                result = json.loads(out.getvalue())
                self.assertIn("configError", result)
                self.assertIn("summaryError", result)
                self.assertEqual(result["localIntake"], {"grant": None, "listener": "retrying", "publicationGuard": False,
                                                         "lockHealth": "missing"})

    def test_irc_probe_connects_to_the_normalised_configured_host(self):
        self.vm.config["irc"].update(host="IRC.Example.com.", tls=False)
        self.open()
        self.job.fleet.irc_probe = engineer.irc_reachable
        with patch("irc_client.socket.create_connection") as connect:
            self.job.fleet.scan()
        connect.assert_called_once_with(("irc.example.com", 6697), timeout=5)

    def test_a_failed_systemctl_show_is_an_unavailable_unit_not_a_crash(self):
        for code in (1, 125):
            with self.subTest(code=code):
                self.vm.show_rc = code
                item = self.job.fleet.scan().faults[engineer.GATEWAY]
                self.assertEqual((item.observed, item.action), ("unit unavailable", engineer.Action.OBSERVE))

    def test_a_unit_that_crashes_seconds_after_restarting_keeps_its_ladder(self):
        self.vm.gateway_setting_broken = False
        crashed = ("LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nNRestarts=1\n"
                   "StateChangeTimestampMonotonic=2000000\n")
        self.vm.unit_properties[GATEWAY] = "LoadState=loaded\nActiveState=failed\n"

        def restart_then_crash(*args, **kwargs):
            if args[-1] == GATEWAY and "restart" in args:
                # Up when the scan after the restart looks, then crashed when the settle check looks again.
                self.vm.unit_properties[GATEWAY] = ("LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                                                   "StateChangeTimestampMonotonic=1000000\n")
                self.vm.restarts_after[GATEWAY] = (1, crashed)
            return run(*args, **kwargs)
        run, self.vm.run = self.vm.run, restart_then_crash
        self.open()
        self.job.check()
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("restart", "unresolved")])
        self.assertIn("restarted again", self.inbox.messages[0])
        self.assertIn("restart: unresolved (restarted again)", self.inbox.messages[0])
        last = self.last_pass()
        self.assertFalse(last["checks"][GATEWAY])
        self.assertIn(GATEWAY, last["faults"])
        self.assertEqual(self.rows("SELECT action, outcome FROM retry"), [("restart", "unresolved")])

    def test_a_timer_failure_seen_only_during_restart_verification_is_journalled(self):
        timer, job = TIMER, "example-medical.service"
        self.vm.files[str(engineer_model.ETC / "units")] = f"{GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_setting_broken = False  # The initial gateway fault calls for a restart.
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\n"
        waiting = "LoadState=loaded\nType=oneshot\nActiveState=inactive\n"
        failed = "LoadState=loaded\nType=oneshot\nActiveState=failed\n"
        self.vm.unit_properties[job] = waiting

        def during_verification(seconds):
            self.vm.unit_properties[job] = failed if seconds == engineer.SETTLE_SECONDS else waiting

        self.job.fleet.sleep = during_verification
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs ORDER BY id"),
                         [(GATEWAY, "restart", "restored"), (engineer_model.runs(job), "watch", "observed")])
        self.assertEqual(len(self.vm.repairs()), 1)

    def test_failure_success_failure_across_one_passs_scans_are_two_timer_episodes(self):
        timer, job = TIMER, "example-medical.service"
        self.vm.files[str(engineer_model.ETC / "units")] = f"{GATEWAY}\n{timer}\n{job}\n"
        self.vm.gateway_properties, self.vm.gateway_setting_broken = None, False
        self.vm.gateway_up = self.vm.dashboard = True
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        failed = "LoadState=loaded\nType=oneshot\nActiveState=failed\nResult=exit-code\n"
        succeeded = ("LoadState=loaded\nType=oneshot\nActiveState=inactive\nResult=success\n"
                     "ExecMainExitTimestampMonotonic=1000000\nExecMainCode=1\nExecMainStatus=0\n")
        self.vm.unit_properties[job] = failed
        self.job.check()  # The first episode.
        # Within its backoff, the next pass's scan sees a run succeed, and the restart's verification another fail.
        self.vm.unit_properties[job] = succeeded
        self.vm.gateway_up = False

        def during_verification(seconds):
            if seconds == engineer.STARTUP_GRACE:
                self.vm.unit_properties[job] = failed

        self.job.fleet.sleep = during_verification
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action FROM runs ORDER BY id"),
                         [(engineer_model.runs(job), "watch"), (GATEWAY, "restart"),
                          (engineer_model.runs(job), "watch")])
        self.assertEqual(self.rows("SELECT target, action FROM retry WHERE action='watch'"),
                         [(engineer_model.runs(job), "watch")])

    def test_timer_jobs_come_from_the_live_inventory_when_it_is_read(self):
        timer, job = "example-new.timer", "example-new.service"
        self.vm.files[str(engineer_model.ETC / "units")] = f"{GATEWAY}\n{timer}\n{job}\n"
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        self.vm.unit_properties[job] = "LoadState=loaded\nActiveState=failed\n"  # No TriggeredBy, not a oneshot.
        self.assertIn(job, self.job.fleet.scan().jobs, "a timer the startup snapshot never named")
        config = self.job.fleet.config
        self.job.fleet.config = engineer.replace(config, units=(*config.units, timer))
        self.vm.files[str(engineer_model.ETC / "units")] = f"{GATEWAY}\n{job}\n"
        self.assertNotIn(job, self.job.fleet.scan().jobs, "a timer only the startup snapshot still names")
        del self.vm.files[str(engineer_model.ETC / "units")]  # No live inventory: the snapshot stands in for it.
        self.vm.unit_properties[engineer.PROXY] = "LoadState=loaded\nActiveState=active\n"
        self.assertIn(timer, self.job.fleet.scan().properties)

    def test_a_failed_lock_check_is_reported_once_and_changes_nothing(self):
        self.vm.lock_check_rc = 1
        self.job.check()
        self.now += 60
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"),
                         [(engineer.INSTALLER_CHECK, "observe", "observed")])
        self.assertEqual(len(self.inbox.messages), 1)
        self.assertNotIn(engineer.CONFIG, self.last_pass()["checks"])
        self.assertIn("could not check the installer locks", self.inbox.messages[0])
        self.assertEqual(self.vm.repairs(), [])
        self.assertFalse(any("show" in args for args in self.vm.commands))
        # Once the check works again, its backoff clears, so a later failure is reported afresh.
        self.vm.lock_check_rc = None
        self.now += 3600
        self.job.check()
        self.assertEqual(self.rows("SELECT * FROM retry WHERE target=?", (engineer.INSTALLER_CHECK,)), [])
        self.vm.lock_check_rc = 1
        self.now += 60
        self.job.check()
        reported = [message for message in self.inbox.messages if "could not check the installer locks" in message]
        self.assertEqual(len(reported), 2, "a later failure is reported again")

    def test_a_held_lock_ends_the_failed_probe_episode(self):
        self.vm.lock_check_rc = 1
        self.job.check()
        self.now += 3600
        self.vm.lock_check_rc = 75  # The probe reported a held lock, not an error.
        self.job.check()
        self.assertEqual(self.rows("SELECT * FROM retry WHERE target=?", (engineer.INSTALLER_CHECK,)), [])
        self.assertFalse(any("show" in args for args in self.vm.commands))
        self.vm.lock_check_rc = 1
        self.now += 60
        self.job.check()
        self.assertEqual(sum("could not check the installer locks" in message for message in self.inbox.messages), 2)


class EngineerTest(unittest.TestCase):
    """The Engineer's decisions, journal and reports against FakeFleet."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.inbox = Inbox()
        self.fleet = FakeFleet(self.inbox, boot_clock=lambda: engineer_model.BootTime("example-boot", self.now))
        self.now = 1000
        self.open()

    def open(self):
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        config = engineer.EngineerConfig(self.path, str(self.path / "fleet.json"), 15,
                                         IrcSettings(host="irc.example.com", port=6697, tls=True,
                                                     account="example-engineer", password="fixture-password",
                                                     channel="#example-fleet"),
                                         tuple(self.fleet.units), ())
        self.job = engineer.Engineer(self.db, self.fleet, config, self.inbox.connect, lambda: self.now)
        self.novel = []
        self.job.novel_fault = self.novel.append

    def rows(self, query, params=()):
        return self.db.execute(query, params).fetchall()

    def passes(self, *times):
        for self.now in times:
            self.job.check()

    def test_a_failed_restart_reapplies_and_a_failed_reapply_is_one_novel_fault(self):
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.works.update({Action.RESTART: False, Action.REAPPLY: False})
        self.passes(1000, 1060, 1120, 1180)
        self.assertEqual(self.fleet.repairs, [(Action.RESTART, GATEWAY), (Action.REAPPLY, None)])
        self.assertEqual(self.rows("SELECT target, state FROM model_jobs"), [(GATEWAY, "queued")])
        self.assertEqual(self.rows("SELECT cause FROM runs WHERE action='reapply'"),
                         [("restart did not restore the unit",)])

    def test_a_timer_that_keeps_failing_to_start_escalates(self):
        self.fleet.faults[TIMER] = fault(TIMER, Action.START, "inactive")
        self.fleet.works.update({Action.START: False, Action.REAPPLY: False})
        self.passes(1000, 1060, 1120)
        self.assertEqual(self.fleet.repairs, [(Action.START, TIMER), (Action.REAPPLY, None)])
        self.assertEqual(self.rows("SELECT target, state FROM model_jobs"), [(TIMER, "queued")])
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"),
                         [("start", "unresolved"), ("reapply", "unresolved"), ("escalate", "observed")])

    def test_a_reload_that_does_not_restore_the_unit_reapplies_on_the_next_pass(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.RELOAD)
        self.fleet.works[Action.RELOAD] = False
        self.passes(1000, 1000, 1000)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("reload", "unresolved"), ("reapply", "restored")])

    def test_next_steps_are_planned_from_the_journal_before_reapply_goes_first(self):
        other = "example-other.service"
        self.fleet.units.append(other)
        self.fleet.faults.update({other: fault(other), GATEWAY: fault()})
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 0, 'unresolved', 0)", (other,))
        self.db.commit()
        self.job.check()
        # The other unit's failed restart makes its fault a reapply, which runs first and restores both units.
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])

    def test_repeated_failure_backs_off_across_restart(self):
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.works = dict.fromkeys(Action, False)
        self.job.check()
        self.db.close()
        self.open()
        self.passes(1015, 1030, 1045)
        self.assertEqual(len(self.fleet.repairs), 1)
        self.passes(1060, 1075)
        self.assertEqual(len(self.fleet.repairs), 2)
        # The fleet-wide reapply has its own cooldown; the unit's row says only how it ended there, and escalates.
        self.assertEqual(self.rows("SELECT target, action, attempts, after FROM retry ORDER BY after, target"),
                         [(GATEWAY, "restart", 1, 1060), (GATEWAY, "reapply", 1, 1075), ("fleet", "reapply", 1, 1135),
                          (GATEWAY, "escalate", 1, 1135)])

    def test_a_busy_installer_defers_a_reapply_without_using_an_attempt(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY, observed="bad-setting")
        self.fleet.faults[TIMER] = fault(TIMER, Action.RESTART)
        self.fleet.status = RepairStatus.BUSY
        self.job.check()
        self.assertEqual(self.rows("SELECT attempts, outcome FROM retry"), [])
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.inbox.messages, [])
        self.fleet.status = None
        self.passes(1060, 1060)  # The busy reapply settles, then the next one runs and settles.
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("reapply", "deferred"), ("reapply", "restored")])

    def test_a_busy_restart_defers_later_repairs(self):
        self.fleet.faults.update({GATEWAY: fault(), TIMER: fault(TIMER, Action.START)})
        self.fleet.status = RepairStatus.BUSY
        self.job.check()
        self.assertEqual(self.fleet.repairs, [(Action.RESTART, GATEWAY)])
        self.assertEqual(self.rows("SELECT attempts, outcome FROM retry"), [])
        self.assertEqual(self.job.journal.status("lastPass")["deferred"], "installer lock held")

    def test_an_installer_or_reapply_in_progress_defers_the_whole_pass(self):
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.busy = True
        self.job.check()
        self.fleet.busy = False
        run = self.job.journal.begin(engineer.Fault(engineer.FLEET, TIMER, "fixture cause", Action.REAPPLY), [TIMER])
        for _ in range(3):
            self.fleet.reapplies[unit_of(self.db, run.id)] = reapplier.WAITING
            self.job.check()
        self.assertEqual(self.fleet.repairs, [])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])

    def test_an_interrupted_repair_is_observed_and_not_replayed(self):
        self.fleet.faults[GATEWAY] = fault()
        self.job.journal.begin(self.fleet.faults[GATEWAY], [GATEWAY])
        self.fleet.busy = True
        self.passes(1120)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.fleet.busy = False
        self.job.check()
        self.assertEqual(self.fleet.repairs, [])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("unresolved",)])
        self.assertEqual(len(self.inbox.messages), 1)

    def test_a_crash_before_a_reapply_launch_is_confirmed_uses_no_rung(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        # The run, its units and the launch clock are recorded before systemd-run; then the Engineer stopped.
        self.job.journal.begin(engineer.Fault(engineer.FLEET, GATEWAY, "fixture cause", Action.REAPPLY), [GATEWAY],
                               launch_at=self.fleet.boot_clock())
        self.passes(1059)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)], "systemd may not show it yet")
        self.passes(1060)
        verification, = self.rows("SELECT verification FROM runs WHERE id=1")[0]
        self.assertEqual(json.loads(verification)["launch"], "unconfirmed")
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("deferred",)])
        self.assertEqual(self.rows("SELECT * FROM retry WHERE target<>'fleet'"), [])
        self.assertEqual(self.rows("SELECT attempts, after FROM retry WHERE target='fleet'"), [(0, 1120)],
                         "a short wait, no attempt")
        self.passes(1120, 1120)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("deferred",), ("restored",)])

    def test_a_brief_lock_does_not_recharge_an_expired_high_backoff(self):
        self.fleet.faults[GATEWAY] = fault()
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 7, 999, 'restored', 0)", (GATEWAY,))
        self.db.commit()
        self.fleet.status = RepairStatus.BUSY
        self.passes(1000)
        self.assertEqual(self.rows("SELECT attempts, after, outcome FROM retry"), [(7, 999, "restored")])
        self.fleet.status = None
        self.passes(1001)
        self.assertEqual(self.rows("SELECT outcome FROM runs ORDER BY id"), [("deferred",), ("restored",)])
        self.assertEqual(self.rows("SELECT attempts FROM retry"), [(8,)])

    def test_offline_repairs_queue_their_reports_until_irc_returns(self):
        self.inbox.up = False
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.passes(1000, 1000)
        self.assertEqual((self.fleet.faults, self.inbox.messages), ({}, []))
        queued = [row[0] for row in self.rows("SELECT message FROM reports ORDER BY run")]
        self.db.close()
        self.open()
        self.inbox.up = self.inbox.fail_to_join = True
        self.job.check()
        self.assertEqual(self.inbox.messages, [])
        self.inbox.fail_to_join = False
        self.passes(1000, 1000)
        self.assertEqual(self.inbox.messages, queued)
        self.assertEqual(self.rows("SELECT DISTINCT state FROM reports"), [(ReportState.SENT.value,)])

    def test_a_lost_echo_is_held_for_inspection_and_not_replayed(self):
        self.fleet.faults[GATEWAY] = fault()
        self.inbox.echo_lost = True
        self.job.check()
        self.assertEqual(self.rows("SELECT state FROM reports"), [(ReportState.UNCERTAIN.value,)])
        self.inbox.echo_lost = False
        self.job.check()
        self.assertEqual(len(self.inbox.messages), 1)

    def test_a_lock_held_across_passes_stays_in_status_and_is_reported_once(self):
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.busy = True
        self.passes(1000, 1000 + 20 * 60)
        last = json.loads(self.rows("SELECT value FROM status WHERE key='lastPass'")[0][0])
        self.assertEqual((last["deferred"], last["heldSince"]), ("installer lock held", 1000))
        self.assertEqual((self.rows("SELECT * FROM runs"), self.inbox.messages), ([], []))
        self.passes(1000 + 31 * 60, 1000 + 45 * 60, 1000 + 90 * 60)
        self.assertEqual(self.rows("SELECT target, observed, action, outcome FROM runs"),
                         [(engineer.INSTALLER, "held for 31 min", "observe", "observed")])
        self.assertEqual(len(self.inbox.messages), 1)
        last = self.job.journal.status("lastPass")
        self.assertEqual(last["heldSince"], 1000)
        self.assertEqual(self.fleet.repairs, [])
        self.fleet.busy = False
        self.passes(1000 + 95 * 60)
        self.assertEqual(self.rows("SELECT * FROM status WHERE key='installerHeldSince'"), [])
        self.assertEqual(self.fleet.repairs, [(Action.RESTART, GATEWAY)])

    def test_a_unit_that_crashes_after_its_restart_is_not_restored(self):
        self.fleet.faults[GATEWAY] = fault()
        self.fleet.crashes.add(GATEWAY)
        self.job.check()
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("restart", "unresolved")])
        self.assertEqual(self.rows("SELECT action, outcome FROM retry"), [("restart", "unresolved")])
        self.fleet.crashes.clear()
        self.fleet.faults[GATEWAY] = fault()
        self.passes(1060)
        self.assertEqual(self.fleet.repairs, [(Action.RESTART, GATEWAY), (Action.REAPPLY, None)])

    def test_later_repairs_use_the_fault_the_latest_scan_sees(self):
        self.fleet.faults.update({GATEWAY: fault(action=Action.REAPPLY), TIMER: fault(TIMER, Action.RESTART)})
        self.fleet.units.remove(TIMER)  # A reapply does not restore it, but turns its fault into a start.
        self.fleet.after_reapply = lambda: self.fleet.faults.update({TIMER: fault(TIMER, Action.START, "inactive")})
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None), (Action.START, TIMER)])

    def test_one_backoff_is_policy(self):
        self.assertEqual([engineer.exponential(tries) for tries in (0, 1, 5, 6, 40)], [60, 120, 1920, 3600, 3600])

    def test_every_outcome_has_its_next_step(self):
        self.assertEqual(set(engineer.REPORT_NEXT_STEP), set(engineer.Outcome))

    def test_report_line_is_bounded_and_includes_cause(self):
        item = engineer.Fault("x" * 155 + ".service", "failed", "restart did not restore the unit", Action.REAPPLY)
        channel = "#" + "c" * 49
        scan = engineer.ScanResult({item.key: False}, {"IRC": True}, True, {}, sampled_at=self.fleet.boot_clock())
        message = engineer_report.report_line(4, item, engineer.Outcome.RESTORED, "responding", scan, channel, "monitor")
        self.assertIn("restart did not restore the unit", message)
        self.assertIn("installer reapply: restored", message)
        self.assertIn("passed: IRC;", message)
        self.assertTrue(message.endswith("next: monitor."))
        self.assertLessEqual(len(f"PRIVMSG {channel} :{message}\r\n".encode()), 512)

    def test_the_journal_is_created_once_and_an_unknown_version_is_refused(self):
        engineer_journal.prepare(self.db)
        self.assertEqual(self.db.execute("PRAGMA user_version").fetchone(), (engineer_journal.VERSION,))
        plan = self.db.execute(f"EXPLAIN QUERY PLAN SELECT {engineer_journal.RUN_COLUMNS}, verification FROM runs "
                               f"WHERE {engineer_journal.AWAITING} ORDER BY id")
        self.assertRegex(" ".join(row[-1] for row in plan), r"USING (COVERING )?INDEX awaiting_runs", "awaiting()")
        self.db.execute("PRAGMA user_version=1")
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            engineer_journal.prepare(self.db)

    def test_status_never_creates_or_upgrades_the_journal(self):
        path = self.path / "absent.sqlite3"
        self.assertEqual(engineer_journal.Journal.summary_at(path),
                         {"modelJobs": {}, "plans": {}, "updates": [], "lastPass": None, "lastRun": None, "reports": {},
                          "ircRejected": None})
        self.assertFalse(path.exists())
        path.touch()
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            engineer_journal.Journal.summary_at(path)
        self.assertEqual(path.read_bytes(), b"")
        database = self.path / "engineer.sqlite3"
        with engineer_journal.Journal.read_only(database) as journal:
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                journal.set_status("fixture", True)


class RejectedReportTest(Fixture):
    def queue(self, *runs):
        for run in runs:
            self.job.journal.queue_report(run, f"Engineer #{run}: fixture report")
        self.db.commit()

    def test_a_refused_report_waits_on_its_own_and_is_held_as_rejected_a_day_after_its_first_refusal(self):
        self.queue(1, 2)

        def refuse_first(channel, message):
            self.inbox.messages.append(message)
            if message.startswith("Engineer #1:"):
                raise irc_client.IrcRejected("IRC rejected the command.")

        with patch.object(self.inbox, "announce", refuse_first):
            self.job.flush()
            self.assertEqual(self.rows("SELECT run, state, refusals, due FROM reports"),
                             [(1, "queued", 1, 1060), (2, "sent", 0, 0)])
            self.now = 1030
            self.job.flush()
            self.assertEqual(len(self.inbox.messages), 2, "not resent before its own retry time")
            for self.now in (1060, 1200, 1500, 2500, 6100, 8020):
                self.job.flush()
            self.assertEqual(self.rows("SELECT state, refusals, due FROM reports WHERE run=1"),
                             [("queued", 7, 8020 + 3600)], "retried, at most hourly")
            self.now = 1000 + engineer.REFUSAL_WINDOW
            self.job.flush()
        self.assertEqual(self.rows("SELECT state, refusals FROM reports WHERE run=1"), [("rejected", 7)],
                         "held as rejected at its deadline, before another send")
        self.assertEqual(engineer.Journal.summary_at(self.path / "engineer.sqlite3")["reports"],
                         {"rejected": 1, "sent": 1})

    def test_a_refusal_past_its_window_is_rejected_while_irc_is_down_and_never_sent_after(self):
        self.queue(1)
        with patch.object(self.inbox, "announce", side_effect=irc_client.IrcRejected("IRC rejected the command.")):
            self.job.flush()
        self.inbox.up = False
        self.passes(1000 + engineer.REFUSAL_WINDOW)  # A pass that sees IRC down sends nothing, but expires it.
        self.assertEqual(self.rows("SELECT state FROM reports"), [("rejected",)])
        self.inbox.up, self.now = True, self.now + 60
        self.job.flush()
        self.assertEqual(self.inbox.messages, [])

    def test_a_refused_sign_in_backs_off_and_a_lost_send_stays_uncertain(self):
        self.queue(1)

        @contextmanager
        def refused(config, realname):
            raise irc_client.IrcRejected("IRC rejected the command.")
            yield

        with patch.object(self.inbox, "connect", refused):
            self.job.connect = self.inbox.connect
            self.job.flush()
        self.assertEqual(self.job.journal.status(keys.REJECTED), {"at": 1000, "failures": 1, "retryAfter": 1060})
        self.assertEqual(self.rows("SELECT state FROM reports"), [("queued",)])
        self.job.connect, self.inbox.echo_lost, self.now = self.inbox.connect, True, 1060
        self.job.flush()
        self.assertEqual(self.rows("SELECT state FROM reports"), [("uncertain",)])
        self.assertIsNone(self.job.journal.status(keys.REJECTED))
        self.now = 9000
        self.job.flush()
        self.assertEqual(len(self.inbox.messages), 1, "an uncertain send is never retried")

    def test_a_server_error_rejects_and_a_closed_link_is_unconfirmed(self):
        client, server = socket.socketpair()
        with client, server:
            connection = irc_client.IRC(client)
            with connection.stream:
                server.sendall(b":localhost 404 bot #fleet :Cannot send to channel\r\nERROR :Closing link\r\n")
                with self.assertRaises(irc_client.IrcRejected):
                    connection.wait(lambda *_: False, ("404",))
                with self.assertRaises(irc_client.IrcError) as closed:
                    connection.wait(lambda *_: False, ("404",))
                self.assertNotIsInstance(closed.exception, irc_client.IrcRejected)


class ClassifyTest(unittest.TestCase):
    def test_systemd_properties_map_to_skip_fault_or_health(self):
        skip, ok = engineer_probes.SKIP, engineer_probes.UnitAssessment()
        loaded = {"LoadState": "loaded"}
        cases = [
            ("a.service", {**loaded, "ActiveState": "active"}, ok),
            ("a.service", {**loaded, "ActiveState": "inactive", "UnitFileState": "disabled"}, skip),
            ("a.service", {**loaded, "ActiveState": "inactive", "UnitFileState": "disabled", "NeedDaemonReload": "yes"},
             skip),
            ("a.service", {**loaded, "ActiveState": "inactive", "UnitFileState": "static"}, skip),
            ("a.service", {**loaded, "ActiveState": "inactive", "UnitFileState": "enabled", "Type": "oneshot"}, skip),
            ("a.service", {**loaded, "ActiveState": "inactive", "UnitFileState": "enabled-runtime"},
             ("inactive", Action.RESTART)),
            ("a.service", {**loaded, "ActiveState": "failed", "UnitFileState": "disabled"}, ("failed", Action.RESTART)),
            ("a.service", {**loaded, "ActiveState": "failed", "NeedDaemonReload": "yes"}, ("failed", Action.RELOAD)),
            ("a.service", {"LoadState": "bad-setting", "ActiveState": "failed"}, ("bad-setting", Action.REAPPLY)),
            ("a.service", {"LoadState": "masked", "ActiveState": "failed"}, ("unit unavailable", Action.OBSERVE)),
            ("a.service", {}, ("unit unavailable", Action.OBSERVE)),
            ("a.service", {**loaded, "ActiveState": "activating", "SubState": "auto-restart", "NRestarts": "4"},
             ("activation loop", Action.RESTART)),
            ("a.service", {**loaded, "ActiveState": "activating", "TimeoutStartUSec": "1min 30s",
                           "StateChangeTimestampMonotonic": "1000000"}, ("activation loop", Action.RESTART)),
            ("a.service", {**loaded, "ActiveState": "activating", "TimeoutStartUSec": "20min",
                           "StateChangeTimestampMonotonic": "1000000"}, engineer_probes.STARTING),
            ("a.service", {**loaded, "ActiveState": "reloading", "NeedDaemonReload": "yes"}, engineer_probes.STARTING),
            # A oneshot has no activation loop: past its own deadline when sampled, its start is overdue.
            ("a.service", {**loaded, "ActiveState": "activating", "Type": "oneshot", "TimeoutStartUSec": "30s",
                           "StateChangeTimestampMonotonic": "1000000"},
             engineer_probes.UnitAssessment(transition=engineer_model.Transition.STARTING, overdue=True)),
            ("a.service", {**loaded, "ActiveState": "activating", "Type": "oneshot", "TimeoutStartUSec": "30min",
                           "StateChangeTimestampMonotonic": "1000000"}, engineer_probes.STARTING),
            ("a.service", {**loaded, "ActiveState": "deactivating"}, engineer_probes.STOPPING),
            ("a.timer", {**loaded, "ActiveState": "inactive", "UnitFileState": "enabled"}, ("inactive", Action.START)),
            ("a.timer", {**loaded, "ActiveState": "failed", "UnitFileState": "enabled"}, ("failed", Action.START)),
            ("a.timer", {**loaded, "ActiveState": "active", "UnitFileState": "enabled"}, ok),
        ]
        for name, props, expected in cases:
            with self.subTest(name=name, props=props):
                result = engineer.classify(name, props, 1000, False)
                if isinstance(expected, tuple):
                    self.assertEqual((result.fault.key, result.fault.observed, result.fault.action), (name, *expected))
                else:
                    self.assertEqual(result, expected)


class LoadConfigTest(unittest.TestCase):
    def config(self):
        return {"fleet": "example-fleet", "stateDir": "/var/lib/example", "fleetConfig": "/etc/example/fleet.json",
                "checkIntervalSeconds": 300, "units": [GATEWAY],
                "components": {"subspace": {"checkout": "/opt/example", "ref": None}},
                "irc": {"host": "irc.example.com", "port": 6697, "tls": True, "account": "example-engineer",
                        "channel": "#example-fleet", "password": "synthetic-password"}}

    def test_repairs_reject_noncanonical_config_before_reading_it(self):
        path = Path("/etc/example/alternate.json")
        with patch.object(engineer, "load_config") as load:
            for verb in ("run", "check"):
                with self.subTest(verb=verb), self.assertRaisesRegex(Invalid, "require the installed configuration"):
                    engineer.main([verb, "--config", str(path)])
            load.assert_not_called()

    def test_shared_reapply_paths_refuse_invalid_subprocess_text_but_keep_literals(self):
        for field in ("stateDir", "fleetConfig", "checkout"):
            for suffix in ("\ud800", "\n"):
                with self.subTest(field=field, suffix=repr(suffix)), self.assertRaises(Invalid):
                    config = self.config()
                    owner = config["components"]["subspace"] if field == "checkout" else config
                    owner[field] = "/example" + suffix
                    engineer_model.reapply_paths(config)
        config = self.config()
        config.update(stateDir="/example/%state", fleetConfig="/example/$fleet.json")
        config["components"]["subspace"]["checkout"] = "/example/%$tree"
        paths = engineer_model.reapply_paths(config)
        self.assertEqual((paths.state, paths.config, paths.checkout),
                         (Path("/example/%state"), "/example/$fleet.json", Path("/example/%$tree")))
        self.assertEqual(paths.components, config["components"])

    def test_host_names_and_addresses_are_accepted(self):
        for host, name in (("irc.example.com", "irc.example.com"), ("IRC.Example.com.", "irc.example.com"),
                           ("bücher.example", "xn--bcher-kva.example"), ("192.0.2.10", "192.0.2.10"),
                           ("2001:DB8::1", "2001:db8::1"), ("localhost", "localhost")):
            with self.subTest(host=host):
                self.assertEqual(fleet_validate.host(host, "irc.host"), name)

    def test_each_wrong_setting_is_named(self):
        cases = [
            (lambda c: c["components"]["subspace"].update(ref="A" * 40), "full lowercase commit SHA"),
            (lambda c: c.update(checkIntervalSeconds=0), "checkIntervalSeconds must be a positive whole number"),
            (lambda c: c.update(stateDir="relative"), "stateDir must be an absolute path"),
            (lambda c: c.update(components=[]), "components must be an object"),
            (lambda c: c.update(components={}), "components must include subspace"),
            (lambda c: c["components"]["subspace"].update(ref="main"), "components.subspace.ref must be a full lowercase commit"),
            (lambda c: c["components"]["subspace"].pop("ref"), "components.subspace.ref must be a full lowercase commit"),
            (lambda c: c["components"]["subspace"].update(checkout="relative"),
             "components.subspace.checkout must be an absolute path"),
            (lambda c: c["components"]["subspace"].update(checkout=7), "components.subspace.checkout must be an absolute"),
            (lambda c: c["components"]["subspace"].update(checkout="/"), "components.subspace.checkout must name a non-root"),
            (lambda c: c["components"]["subspace"].update(checkout="/a/../b"), "components.subspace.checkout must not contain"),
            (lambda c: c["irc"].update(host=""), "irc.host must be a host name"),
            (lambda c: c["irc"].update(host=["irc.example.com"]), "irc.host must be a host name"),
            (lambda c: c["irc"].update(port=70000), "irc.port must be a port number"),
            (lambda c: c["irc"].update(tls="yes"), "irc.tls must be true or false"),
            (lambda c: c["irc"].update(caFile="ca.pem"), "irc.caFile must be an absolute path"),
            (lambda c: c.update(units="all"), "units must be a list"),
        ]
        for host in ("-irc.example.com", "irc-.example.com", "a" * 64 + ".example.com", "irc example.com",
                     ".", "irc..example.com", "x" * 250 + ".com", " irc.example.com"):
            cases.append((lambda c, host=host: c["irc"].update(host=host), "irc.host must be a host name"))
        with TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            for change, message in cases:
                with self.subTest(message=message):
                    config = self.config()
                    change(config)
                    path.write_text(json.dumps(config))
                    with self.assertRaisesRegex(Invalid, message):
                        engineer.load_config(path)
            path.write_text(json.dumps({**self.config(), "irc": {**self.config()["irc"], "host": ""}}))
            result = subprocess.run([sys.executable, "-B", engineer.__file__, "check", "--config", path],
                                    capture_output=True, text=True)
            self.assertIn("Engineer repairs require the installed configuration", result.stderr)
            self.assertNotIn("synthetic-password", result.stderr)
            path.write_text("{not json")
            result = subprocess.run([sys.executable, "-B", engineer.__file__, "status", "--config", path],
                                    capture_output=True, text=True)
            self.assertIn("configError", json.loads(result.stdout))
            self.assertNotIn("synthetic-password", result.stdout)


if __name__ == "__main__":
    unittest.main()
