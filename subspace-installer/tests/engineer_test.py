"""Exercise the local Engineer without invoking sudo or any fleet service."""

from contextlib import contextmanager, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import subprocess
from subprocess import CompletedProcess, check_output
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_report  # noqa: E402
from engineer_model import MODEL_WORKER, REPORT_NEXT_STEP  # noqa: E402
import fleet_validate  # noqa: E402
from engineer_launcher import ModelResult  # noqa: E402
from engineer_model import JobState, ModelStatus, Outcome  # noqa: E402
from engineer_settlement import retirement, settle  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
from irc_client import IrcSettings  # noqa: E402


# engineer.json's model settings and local request operators, which every Engineer's settings carry.
MODEL_SETTINGS = {"requestOperatorUids": [0], "opencodeConfig": "/etc/example/engineer-opencode.json",
                  "proxyKey": "fixture-proxy-key",
                  "sessionModel": {"providerID": "example-proxy", "id": "example-model", "variant": "medium"}}

Action, RepairStatus = engineer.Action, engineer.RepairStatus
GATEWAY, TIMER = engineer.GATEWAY, "example-medical.timer"


class FleetVM:
    def __init__(self, path):
        self.path = path
        self.config = {
            "stateDir": str(path), "checkIntervalSeconds": 15, "fleetConfig": str(path / "fleet.json"),
            "components": {"subspace": {"checkout": None, "ref": "a" * 40}}, "requestOperatorUids": [0],
            "units": [engineer.GATEWAY, engineer.PROXY],
            "irc": {"host": "irc.example.com", "port": 6697, "tls": True,
                    "account": "example-engineer", "password": "synthetic-password", "channel": "#example-fleet"},
        }
        self.settings = {"rearAdmiral": {"id": "example-officer"},
                         "api": {"url": "https://api.example.com/api", "enrolment": True}}
        self.gateway_up = False
        self.gateway_setting_broken = True
        self.dashboard = True
        self.gateway_properties = None
        self.unit_properties = {}
        self.checkout_uid = 0
        self.checkout_mode = "41ed"
        self.checkout_unsafe_entry = False
        self.proxy_up, self.api_up, self.officer_up = True, True, True
        self.repair_works = True
        self.reapply_active = False
        self.installer_locked = None
        self.lock_check_rc = None  # The lock check's own exit status, as when sudo refuses or times out.
        self.show_rc = None  # systemctl show's exit status for fleet units, as on a D-Bus error or timeout.
        self.reapply_contended = False
        self.reload_repairs = True
        self.manifest_ok = True
        self.files = {}
        self.restarts_after = {}  # unit: properties systemctl show gives once it has been shown this many times
        self.commands = []

    def run(self, *args, **kwargs):
        self.commands.append(args)
        root = args[:2] == engineer.SUDO
        if root:
            args = args[2:]
        exe = Path(args[0]).name
        rc, output, error = 0, "", ""
        if exe == "flock":
            self.assert_root(root)
            assert args[:len(engineer.INSTALLER_LOCKS)] == engineer.INSTALLER_LOCKS
            locked = self.installer_locked in args
            args = args[len(engineer.INSTALLER_LOCKS):]
            if args == ("/usr/bin/true",):
                return CompletedProcess(args, self.lock_check_rc if self.lock_check_rc is not None else (75 if locked else 0), "", "")
            if locked:
                return CompletedProcess(args, 75, "", "")
            if args[0] == "/bin/sh":
                assert args[1:4] == ("-c", engineer.LOCKED_REPAIR, "engineer-unit-repair")
                args = args[5:]
            exe = Path(args[0]).name
        if exe in {"cat", "test"}:
            self.assert_root(root)
            files = {self.config["fleetConfig"]: json.dumps(self.settings),
                     str(engineer.ETC / "stargate.json"): json.dumps(
                         {"dataDirectory": "/var/lib/example-gateway", "dashboard": self.dashboard}),
                     str(engineer.ETC / "proxy.json"): json.dumps({"access": {"api-keys": ["synthetic-model-key"]}}),
                     **self.files}
            path = next(arg for arg in args[1:] if arg.startswith("/"))
            rc, output = (1, "") if path not in files else (0, files[path])
        elif exe == "systemctl":
            if args[1] == "show":
                if args[-1] == engineer.REAPPLY:
                    output = "ActiveState=" + ("active" if self.reapply_active else "inactive") + "\n"
                elif self.show_rc is not None:
                    rc = self.show_rc
                elif args[-1] == engineer.GATEWAY and self.gateway_properties:
                    output = self.gateway_properties
                elif args[-1] in self.unit_properties:
                    output = self.unit_properties[args[-1]]
                    shown, later = self.restarts_after.get(args[-1], (None, None))
                    if shown is not None:
                        self.restarts_after[args[-1]] = (shown - 1, later)
                        if shown <= 0:
                            output = later
                else:
                    up = self.gateway_up if args[-1] == engineer.GATEWAY else self.proxy_up
                    output = "LoadState=loaded\nActiveState=" + ("active" if up else "failed") + "\n"
            elif args[1] == "daemon-reload":
                self.assert_root(root)
                if self.reload_repairs:
                    self.gateway_up, self.gateway_setting_broken = True, False
                    self.gateway_properties = None
            elif args[1] in ("restart", "start", "reset-failed"):
                self.assert_root(root)
                if args[1] == "restart" and self.repair_works:
                    if args[-1] == engineer.GATEWAY and not self.gateway_setting_broken:
                        self.gateway_up = True
                        self.gateway_properties = None
                    if args[-1] == engineer.PROXY:
                        self.proxy_up = True
                if args[1] == "start" and self.repair_works:
                    self.unit_properties[args[-1]] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
            else:
                raise AssertionError(args)
        elif exe == "systemd-run":
            self.assert_root(root)
            assert {"upgrade", "--config", self.config["fleetConfig"], "--no-wait", "--wait", "75"} <= set(args)
            # Its output goes to the root-only journal namespace, not to null or a report.
            assert {"--property=LogNamespace=subspace-fleet", "--property=StandardOutput=journal",
                    "--property=StandardError=journal"} <= set(args)
            assert kwargs["timeout"] is None and not any("RuntimeMaxSec" in arg for arg in args)
            assert str(self.tree() / "subspace-installer/install.sh") in args and "/run/subspace-setup.lock" in args
            if self.reapply_contended:
                rc = 75
            elif self.repair_works:
                self.gateway_up = True
                self.gateway_properties = None
                self.gateway_setting_broken = False
                self.dashboard = True
                self.files.pop(str(engineer.ETC / "stargate.json"), None)
            else:
                rc = 1
        elif exe == "stat":
            self.assert_root(root)
            tree = str(self.tree())
            paths = [arg for arg in args if arg.startswith("/") and arg != "/usr/bin/stat"]
            assert paths[-1] == tree
            output = "".join(f"{self.checkout_uid} {self.checkout_mode}\n" if path == tree else "0 41ed\n"
                             for path in paths)
        elif exe == "find":
            self.assert_root(root)
            output = "unsafe" if self.checkout_unsafe_entry else ""
        elif exe == "env" and "/usr/bin/sha256sum" in args:
            self.assert_root(root)
            assert {"-C", str(self.tree() / "subspace-installer"), str(engineer.APP / "lib/installer-payload.sha256"),
                    "--check", "--status"} <= set(args)
            rc = int(not self.manifest_ok)
        elif exe == "curl":
            url = args[-1]
            if url == "http://stargate/api/fleet":
                self.assert_root(root)
                assert "--unix-socket" in args and "/var/lib/example-gateway/dashboard.sock" in args
                output = "200" if self.gateway_up and not self.gateway_setting_broken and self.dashboard else "000"
            elif url == "http://127.0.0.1:8317/v1/models":
                assert "synthetic-model-key" not in " ".join(args)
                assert kwargs["input"] == "Authorization: Bearer synthetic-model-key\n"
                output = "200" if self.proxy_up else "000"
            elif url == "https://api.example.com/health":
                assert not root
                output = "200" if self.api_up else "000"
            elif url == "http://127.0.0.1:3001/api/v1/me":
                assert not root and kwargs["input"] == "X-Subspace-Agent: example-officer\n"
                output = "200" if self.officer_up else "000"
            else:
                raise AssertionError(url)
        elif exe == "runuser":
            self.assert_root(root)
            assert {"-u", "ss-example-officer", "/api/v1/me"} <= set(args)
            rc = int(not (self.gateway_up and not self.gateway_setting_broken and self.officer_up))
        else:
            raise AssertionError(args)
        return CompletedProcess(args, rc, output, error)

    def tree(self):
        return Path(self.config["components"]["subspace"]["checkout"] or engineer.BOOTSTRAP_CHECKOUT)

    @staticmethod
    def assert_root(root):
        assert root, "expected sudo -n"

    def repairs(self):
        return [args for args in self.commands if set(args) & {"/usr/bin/systemd-run", "restart", "start", "daemon-reload"}]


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
        fleet = engineer.Fleet(config, self.vm.run, lambda _: self.inbox.up, lambda: self.now, lambda _: None)
        self.job = engineer.Engineer(self.db, fleet, config, self.inbox.connect, lambda: self.now)

    def rows(self, query):
        return self.db.execute(query).fetchall()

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

    def test_an_unsafe_configured_checkout_is_refused_before_its_manifest(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        self.open()
        self.bad_gateway_unit()
        for uid, mode, unsafe_entry in ((1000, "41ed", False), (0, "41fd", False),
                                        (0, "a1ff", False), (0, "41ed", True)):
            with self.subTest(uid=uid, mode=mode, unsafe_entry=unsafe_entry):
                self.now += 3600
                self.vm.checkout_uid, self.vm.checkout_mode, self.vm.checkout_unsafe_entry = uid, mode, unsafe_entry
                self.job.check()
                self.assertEqual(self.vm.repairs(), [])
                self.assertFalse(any("/usr/bin/sha256sum" in args for args in self.vm.commands))
                verification, = self.rows("SELECT verification FROM runs ORDER BY id DESC LIMIT 1")[0]
                self.assertIn("protected root-owned tree", json.loads(verification)["repairError"])
                self.assertIn("protected root-owned tree", self.inbox.messages[-1])
                self.db.execute("DELETE FROM retry")
                self.db.commit()

    def test_a_configured_checkout_is_reapplied_only_if_it_matches_the_installed_payload(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        self.open()
        self.bad_gateway_unit()
        self.vm.manifest_ok = False
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertIn("installer checkout does not match the installed payload", self.inbox.messages[0])
        self.db.execute("DELETE FROM retry")
        self.db.commit()
        self.vm.manifest_ok = True
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("unresolved",), ("restored",)])

    def test_gateway_configuration_reapplied_and_checked(self):
        self.bad_gateway_unit()
        self.job.check()
        self.assertEqual(len(self.vm.repairs()), 1)
        self.assertIn("/usr/bin/systemd-run", self.vm.repairs()[0])
        observed, cause, action, verification, outcome = self.rows(
            "SELECT observed, cause, action, verification, outcome FROM runs")[0]
        self.assertEqual((observed, action, outcome), ("bad-setting", "reapply", "restored"))
        self.assertIn("installed unit missing or invalid", cause)
        self.assertTrue(json.loads(verification)["checks"]["gateway endpoint"])
        self.assertTrue(json.loads(verification)["checks"]["officer request"])
        self.assertEqual(self.rows("SELECT state FROM reports"), [("sent",)])
        self.assertIn("officer request", self.inbox.messages[0])

    def test_active_process_is_not_a_success_if_officer_request_is_broken(self):
        self.bad_gateway_unit()
        self.vm.officer_up = False
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("unresolved",)])
        # The status and the report say what the verdict saw: the officer request still fails.
        self.assertFalse(self.last_pass()["checks"]["officer request"])
        self.assertIn("installer reapply: unresolved", self.inbox.messages[0])
        self.assertIn("officer request", self.inbox.messages[0].split("impact: ")[1])

    def test_transient_fault_uses_reset_and_restart(self):
        self.vm.gateway_setting_broken = False
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, *engineer.INSTALLER_LOCKS, "/bin/sh", "-c",
                                             engineer.LOCKED_REPAIR, "engineer-unit-repair", engineer.GATEWAY,
                                             engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_proxy_endpoint_fault_is_not_marked_healthy_by_active_unit(self):
        self.vm.gateway_up = True
        self.vm.gateway_setting_broken = False
        self.vm.proxy_up = False
        self.vm.unit_properties[engineer.PROXY] = "LoadState=loaded\nActiveState=active\n"
        scan = self.job.fleet.scan()
        self.assertIn(engineer.PROXY, scan.faults)
        self.assertFalse(scan.units[engineer.PROXY])
        self.assertFalse(scan.endpoints["model proxy"])
        self.job.check()
        self.assertTrue(self.vm.proxy_up)
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"), [(engineer.PROXY, "restart", "restored")])

    def test_agent_url_officer_probe_is_unprivileged(self):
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
                 (str(engineer.ETC / "stargate.json"), '{"dashboard":true,"dataDirectory":[]}'),
                 (str(engineer.ETC / "proxy.json"), '{"access":{"api-keys":123}}')]
        for path, data in cases:
            with self.subTest(path=path, data=data):
                self.vm.files = {path: data}
                scan = self.job.fleet.scan()
                self.assertFalse(scan.config_ok)
                self.assertIn(Path(path).name, scan.faults[engineer.CONFIG].cause)

    def test_proxy_health_is_unknown_when_fleet_input_cannot_be_read(self):
        self.vm.files[self.vm.config["fleetConfig"]] = "[]"
        scan = self.job.fleet.scan()
        self.assertIsNone(scan.endpoints["model proxy"])
        self.assertNotIn(engineer.PROXY, scan.faults)
        self.assertFalse(scan.restored(engineer.PROXY))

    def test_unreadable_fleet_file_leaves_a_proxy_fault_job_open(self):
        target = self.vm.config["fleetConfig"]
        fleet = self.job.fleet
        run = fleet.run

        def unreadable(*args, **kwargs):
            if args[-2:] == ("/usr/bin/cat", target):
                return CompletedProcess(args, 1, "")
            return run(*args, **kwargs)

        journal = self.job.journal
        escalation = engineer.Fault(engineer.PROXY, "unreachable", "fixture proxy fault", Action.ESCALATE)
        escalated = journal.begin_escalation(escalation)
        journal.settle(escalated, escalation, Outcome.OBSERVED, {}, retry_after=None)
        fleet.run = unreadable
        scan = fleet.scan()
        self.assertIsNone(scan.endpoints["model proxy"])
        queued = journal.due_job()
        self.assertIsNone(retirement(queued, scan))
        running = journal.claim(queued)
        self.assertTrue(journal.settle_job(running, settle(running, ModelResult(ModelStatus.VERIFIED), scan), {}))
        held, = journal.open_jobs()
        self.assertIs(held.state, JobState.HELD)
        self.assertIsNone(retirement(held, scan))

    def test_gateway_socket_that_opens_during_settle_counts_as_restored(self):
        self.vm.gateway_up = self.vm.gateway_setting_broken = False
        sleeps, probes = [], []

        def sleep(seconds):
            sleeps.append(seconds)

        def run(*args, **kwargs):
            result = self.vm.run(*args, **kwargs)
            if args[-1] == "http://stargate/api/fleet":
                if sleeps == [2]:
                    result.stdout = "000"
                probes.append((sum(sleeps), result.stdout))
            return result

        self.job.fleet.run, self.job.fleet.sleep = run, sleep
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"), [(GATEWAY, "restart", "restored")])
        self.assertEqual(sleeps, [2, engineer.SETTLE_SECONDS])
        self.assertIn((2, "000"), probes)
        self.assertIn((2 + engineer.SETTLE_SECONDS, "200"), probes)

    def test_live_unit_list_wins_over_the_snapshot(self):
        unit = "example-added.timer"
        self.vm.files[str(engineer.ETC / "units")] = unit + "\n"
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
        self.vm.reapply_contended = True
        self.assertEqual(self.job.fleet.reapply(), engineer.Repair(engineer.RepairStatus.BUSY, "installer busy"))
        self.vm.reapply_contended, self.vm.repair_works = False, False
        self.assertEqual(self.job.fleet.reapply(),
                         engineer.Repair(engineer.RepairStatus.FAILED, "installer reapply did not complete"))
        self.vm.repair_works = True
        self.assertEqual(self.job.fleet.reapply().status, engineer.RepairStatus.APPLIED)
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

    def test_mismatched_bootstrap_manifest_prevents_reapply(self):
        self.bad_gateway_unit()
        self.vm.manifest_ok = False
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertIn("installer checkout does not match the installed payload", self.inbox.messages[0])

    def test_config_uses_immutable_component_pins_without_setup_inputs(self):
        config_path = self.path / "engineer.json"
        self.assertNotIn("setupInputs", self.vm.config)
        component = self.vm.config["components"]["subspace"]
        component["checkout"] = str(self.path / "bootstrap")
        self.vm.config["components"]["other"] = {"checkout": str(self.path / "other"), "ref": None}
        for pin in (None, "a" * 40, "b" * 64, "A" * 40, "main", "123"):
            component["ref"] = pin
            config_path.write_text(json.dumps(self.vm.config))
            if pin in (None, "a" * 40):
                config = engineer.load_config(config_path)
                self.assertEqual(config.checkout, self.path / "bootstrap")
                self.assertEqual(config.pins, {"subspace": pin, "other": None})
            else:
                with self.assertRaisesRegex(Invalid, "full lowercase commit SHA"):
                    engineer.load_config(config_path)

    def test_run_takes_local_requests_and_check_does_not(self):
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        for verb, started in (("run", True), ("check", False)):
            with self.subTest(verb=verb), patch.object(engineer.requests, "start") as start, \
                    patch.object(engineer, "run_passes") as passes, patch.object(engineer.os, "umask"):
                engineer.main([verb, "--config", str(config_path)])
            self.assertEqual(start.called, started)
            if started:
                start.assert_called_once_with(self.path / "engineer.sqlite3", frozenset({0}))
            self.assertEqual(passes.call_args.kwargs.get("once", False), verb == "check")

    def test_status_shows_a_dead_listener_as_stopped(self):
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        engineer_journal.Journal(self.db).set_status("localIntake", {"state": "listening", "at": 1})
        absent = self.path / "absent.sock"
        with patch.object(engineer.requests, "SOCKET", absent), redirect_stdout(io.StringIO()) as out:
            engineer.main(["status", "--config", str(config_path)])
        self.assertEqual(json.loads(out.getvalue())["localIntake"], {"state": "stopped", "at": 1})

    def test_local_request_operators_come_from_the_installer_alone(self):
        config_path = self.path / "engineer.json"
        for value, expected in (([0, 1700, 1700], frozenset({0, 1700})), ([], frozenset())):
            with self.subTest(value=value):
                config_path.write_text(json.dumps({**self.vm.config, "requestOperatorUids": value}))
                # Root is an operator only if the installer listed it.
                self.assertEqual(engineer.load_config(config_path).request_operator_uids, expected)
        config = dict(self.vm.config)
        del config["requestOperatorUids"]
        config_path.write_text(json.dumps(config))
        with self.assertRaisesRegex(Invalid, "requestOperatorUids must be a list of Linux user IDs"):
            engineer.load_config(config_path)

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
        crashed = "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nNRestarts=1\n"
        self.vm.unit_properties[GATEWAY] = "LoadState=loaded\nActiveState=failed\n"

        def restart_then_crash(*args, **kwargs):
            if args[-1] == GATEWAY and "restart" in args:
                # Up when first looked at after the restart, then crashed by the settle check's second look.
                self.vm.unit_properties[GATEWAY] = "LoadState=loaded\nActiveState=active\nNRestarts=0\n"
                self.vm.restarts_after[GATEWAY] = (2, crashed)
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

    def test_an_unprotected_bootstrap_is_refused_before_its_manifest(self):
        self.bad_gateway_unit()
        self.vm.checkout_uid = 1000
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertFalse(any("/usr/bin/sha256sum" in args for args in self.vm.commands))
        self.assertIn("installer checkout is not a protected root-owned tree", self.inbox.messages[0])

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
        self.assertEqual(self.rows("SELECT * FROM retry WHERE target='installer locks'"), [])


class Inbox:
    """The IRC side of a pass: reports announced, or the connection failing before or after a send."""

    def __init__(self):
        self.up, self.fail_to_join, self.echo_lost, self.messages = True, False, False, []

    @contextmanager
    def connect(self, config, realname):
        assert realname == "Subspace Chief Engineer"
        assert config.account == "example-engineer"
        if not self.up or self.fail_to_join:
            raise OSError("IRC unavailable")
        yield self

    def announce(self, channel, message):
        assert channel == "#example-fleet" and "synthetic-" not in message
        assert len(f"PRIVMSG {channel} :{message}\r\n".encode()) <= 512
        self.messages.append(message)
        if self.echo_lost:
            raise OSError("Connection lost before echo")


class FakeFleet:
    """The Engineer's I/O boundary as plain state: the faults present, and whether each kind of repair works."""

    def __init__(self, inbox):
        self.inbox, self.units, self.faults = inbox, [GATEWAY, TIMER], {}
        self.works = dict.fromkeys(Action, True)
        self.status = None  # Every repair returns this status instead, for example BUSY.
        self.busy, self.reapplying, self.repairs = False, False, []
        self.crashes = set()  # Units that start, then crash moments later.
        self.after_reapply = None

    def scan(self):
        units = {unit: unit not in self.faults for unit in self.units}
        return engineer.ScanResult(units, {"IRC": self.inbox.up}, engineer.CONFIG not in self.faults, dict(self.faults))

    def apply(self, action, targets):
        self.repairs.append((action, targets[0] if action is not Action.REAPPLY else None))
        if self.status:
            return engineer.Repair(self.status, "installer busy" if self.status is RepairStatus.BUSY else None)
        if not self.works[action]:
            return engineer.Repair(RepairStatus.FAILED, "fixture failure" if action is Action.REAPPLY else None)
        for target in targets:
            self.faults.pop(target, None)
        return engineer.Repair(RepairStatus.APPLIED)

    def repair(self, fault):
        if fault.action is not Action.REAPPLY:
            return self.apply(fault.action, [fault.key])
        # One reinstall restores every installed unit.
        repair = self.apply(Action.REAPPLY, [unit for unit in self.faults if unit in self.units])
        if self.after_reapply:
            self.after_reapply()
        return repair

    def verify(self, fault, repair):
        scan = self.scan()
        if repair.status is RepairStatus.APPLIED and fault.key in self.crashes:
            scan = scan.with_fault(engineer.Fault(fault.key, "restarted again", "fixture crash", fault.action))
        return scan

    def installer_lock(self):
        return engineer.LockState.HELD if self.busy else engineer.LockState.FREE

    def reapply_busy(self):
        return self.reapplying


def fault(key=GATEWAY, action=Action.RESTART, observed="failed"):
    return engineer.Fault(key, observed, "fixture cause", action)


class EngineerTest(unittest.TestCase):
    """The Engineer's decisions, journal and reports against FakeFleet."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.inbox = Inbox()
        self.fleet = FakeFleet(self.inbox)
        self.now = 1000
        self.open()

    def open(self):
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        config = engineer.EngineerConfig(self.path, str(self.path / "fleet.json"), 15,
                                         IrcSettings(host="irc.example.com", port=6697, tls=True,
                                                     account="example-engineer", password="fixture-password",
                                                     channel="#example-fleet"),
                                         None, tuple(self.fleet.units), (), {"subspace": None},
                                         frozenset({0}))
        self.job = engineer.Engineer(self.db, self.fleet, config, self.inbox.connect, lambda: self.now)

    def rows(self, query):
        return self.db.execute(query).fetchall()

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
        self.passes(1000, 1000)
        self.assertEqual(self.rows("SELECT action, outcome FROM runs"), [("reload", "unresolved"), ("reapply", "restored")])

    def test_next_steps_are_planned_from_the_journal_before_reapply_goes_first(self):
        other = "example-other.service"
        self.fleet.units.append(other)
        self.fleet.faults.update({other: fault(other), GATEWAY: fault()})
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 1, 0, 'unresolved')", (other,))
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
        self.passes(1060)
        self.assertEqual(len(self.fleet.repairs), 2)
        self.assertEqual(self.rows("SELECT action, attempts, after FROM retry ORDER BY after"),
                         [("restart", 1, 1060), ("reapply", 1, 1120)])

    def test_a_busy_installer_defers_a_reapply_without_using_an_attempt(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY, observed="bad-setting")
        self.fleet.faults[TIMER] = fault(TIMER, Action.RESTART)
        self.fleet.status = RepairStatus.BUSY
        self.job.check()
        self.assertEqual(self.rows("SELECT attempts, outcome FROM retry"), [])
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None)])
        self.assertEqual(self.inbox.messages, [])
        self.fleet.status = None
        self.passes(1060)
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
        for flag in ("busy", "reapplying"):
            setattr(self.fleet, flag, True)
            self.job.check()
            setattr(self.fleet, flag, False)
        self.assertEqual((self.fleet.repairs, self.rows("SELECT * FROM runs")), ([], []))

    def test_an_interrupted_repair_is_observed_and_not_replayed(self):
        self.fleet.faults[GATEWAY] = fault(action=Action.REAPPLY)
        self.job.journal.begin(self.fleet.faults[GATEWAY])
        self.fleet.reapplying = True
        self.passes(1120)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.fleet.reapplying = False
        self.job.check()
        self.assertEqual(self.fleet.repairs, [])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("unresolved",)])
        self.assertEqual(len(self.inbox.messages), 1)

    def test_a_brief_lock_does_not_recharge_an_expired_high_backoff(self):
        self.fleet.faults[GATEWAY] = fault()
        self.db.execute("INSERT INTO retry VALUES (?, 'restart', 7, 999, 'restored')", (GATEWAY,))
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
        self.job.check()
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
        self.assertEqual(self.rows("SELECT DISTINCT state FROM reports"), [("sent",)])

    def test_a_lost_echo_is_held_for_inspection_and_not_replayed(self):
        self.fleet.faults[GATEWAY] = fault()
        self.inbox.echo_lost = True
        self.job.check()
        self.assertEqual(self.rows("SELECT state FROM reports"), [("uncertain",)])
        self.inbox.echo_lost = False
        self.job.check()
        self.assertEqual(len(self.inbox.messages), 1)

    def test_a_persistent_error_is_reported_once_then_backs_off_and_a_good_pass_recovers(self):
        broken = 3
        scan = self.fleet.scan

        def malformed():
            if broken:
                raise TypeError("private error text")
            return scan()

        def sleep(interval):
            nonlocal broken
            self.assertEqual(interval, 15)
            self.now += interval
            if not broken:
                raise StopIteration
            broken -= 1

        self.fleet.scan = malformed
        self.fleet.faults[GATEWAY] = fault()
        with (self.path / "check.lock").open("a") as lock, self.assertRaises(StopIteration):
            engineer.run_passes(self.job, lock, sleep=sleep)
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"),
                         [(engineer.CONFIG, "observe", "observed"), (GATEWAY, "restart", "restored")])
        self.assertEqual(len(self.rows("SELECT * FROM reports")), 2)
        self.assertNotIn("private error text", " ".join(self.inbox.messages))
        self.assertEqual(json.loads(self.rows("SELECT value FROM status")[0][0])["faults"], [])

    def test_a_failed_lock_check_does_not_silence_a_later_held_lock(self):
        held = self.fleet.installer_lock
        self.fleet.installer_lock = lambda: engineer.LockState.UNKNOWN
        self.passes(1000)
        self.fleet.installer_lock, self.fleet.busy = held, True
        self.passes(1060, 1060 + 31 * 60)
        self.assertEqual(self.rows("SELECT target, outcome FROM runs"),
                         [(engineer.INSTALLER_CHECK, "observed"), (engineer.INSTALLER, "observed")])
        self.assertEqual(len(self.inbox.messages), 2)
        self.assertIn("could not check the installer locks", self.inbox.messages[0])
        self.assertIn("held for 31 min", self.inbox.messages[1])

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
        self.assertNotIn(engineer.CONFIG, last["checks"])
        self.assertFalse(engineer.ScanResult({}, {}, None, {}).covers(engineer.CONFIG))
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
        self.job.check()
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None), (Action.START, TIMER)])

    def test_backoff_is_policy(self):
        restart, reload = fault(), fault(action=Action.RELOAD)
        cases = ((restart, engineer.Outcome.UNRESOLVED, 0, True, 60),
                 (reload, engineer.Outcome.UNRESOLVED, 2, False, 0), (reload, engineer.Outcome.RESTORED, 0, False, 60),
                 (restart, engineer.Outcome.UNRESOLVED, 0, False, 60), (restart, engineer.Outcome.UNRESOLVED, 1, False, 120),
                 (restart, engineer.Outcome.RESTORED, 5, False, 1920), (restart, engineer.Outcome.UNRESOLVED, 6, False, 3600),
                 (restart, engineer.Outcome.UNRESOLVED, 40, False, 3600),
                 (fault(action=Action.ESCALATE), engineer.Outcome.OBSERVED, 0, False, 60))
        for item, outcome, attempts, recovered, delay in cases:
            with self.subTest(action=item.action, outcome=outcome, attempts=attempts, recovered=recovered):
                self.assertEqual(engineer.backoff(item, outcome, attempts, recovered), delay)

    def test_reportable_outcomes_have_next_steps(self):
        excluded = {engineer.Outcome.STARTED, engineer.Outcome.ANSWERED, engineer.Outcome.DEFERRED,
                    engineer.Outcome.MODEL_CONFLICT}
        self.assertEqual(set(REPORT_NEXT_STEP), set(engineer.Outcome) - excluded)

    def test_health_pass_requires_each_repaired_units_dependent_endpoint(self):
        for unit, endpoint in ((GATEWAY, "gateway endpoint"), (GATEWAY, "officer request"),
                               ("subspace-fleet-proxy.service", "model proxy")):
            with self.subTest(unit=unit, endpoint=endpoint):
                self.now += 60
                self.fleet.units = [unit]
                self.fleet.faults = {unit: fault(unit)}
                original = self.fleet.scan

                def scan_with_failed_endpoint():
                    result = original()
                    return engineer.ScanResult(result.units, {**result.endpoints, endpoint: False}, True, result.faults)

                with patch.object(self.fleet, "scan", side_effect=scan_with_failed_endpoint):
                    self.job.check()
                self.assertEqual(self.rows("SELECT outcome FROM runs ORDER BY id DESC LIMIT 1"), [("unresolved",)])

    def test_report_line_is_bounded_and_includes_cause(self):
        item = engineer.Fault("x" * 155 + ".service", "failed", "restart did not restore the unit", Action.REAPPLY)
        channel = "#" + "c" * 49
        scan = engineer.ScanResult({item.key: False}, {"IRC": True}, True, {})
        message = engineer_report.report_line(4, item, engineer.Outcome.RESTORED, "responding", scan, channel, "monitor")
        self.assertIn("restart did not restore the unit", message)
        self.assertIn("installer reapply: restored", message)
        self.assertIn("passed: IRC;", message)
        self.assertTrue(message.endswith("next: monitor."))
        self.assertLessEqual(len(f"PRIVMSG {channel} :{message}\r\n".encode()), 512)

    def test_the_journal_is_created_once_and_an_unknown_version_is_refused(self):
        engineer_journal.prepare(self.db)
        self.assertEqual(self.db.execute("PRAGMA user_version").fetchone(), (1,))
        self.db.execute("PRAGMA user_version=3")
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            engineer_journal.prepare(self.db)

    def test_status_never_creates_or_upgrades_the_journal(self):
        path = self.path / "absent.sqlite3"
        self.assertEqual(engineer_journal.Journal.summary_at(path), {"lastPass": None, "lastRun": None,
                                                                  "reports": {}, "modelJobs": {},
                                                                  "localIntake": None})
        self.assertFalse(path.exists())
        path.touch()
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            engineer_journal.Journal.summary_at(path)
        self.assertEqual(path.read_bytes(), b"")
        database = self.path / "engineer.sqlite3"
        with engineer_journal.Journal.read_only(database) as journal:
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                journal.set_status("fixture", True)


class ClassifyTest(unittest.TestCase):
    def test_worker_is_observed_even_when_disabled_or_missing(self):
        for props in ({}, {"ActiveState": "inactive", "UnitFileState": "disabled"},
                      {"ActiveState": "failed", "NeedDaemonReload": "yes"}):
            self.assertIs(engineer.classify(MODEL_WORKER, props, 1000).action, Action.OBSERVE)
        self.assertIsNone(engineer.classify(MODEL_WORKER, {"ActiveState": "active"}, 1000))

    def test_systemd_properties_map_to_skip_fault_or_health(self):
        skip, ok = engineer.SKIP, None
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
                           "StateChangeTimestampMonotonic": "1000000"}, ok),
            ("a.service", {**loaded, "ActiveState": "activating", "Type": "oneshot", "TimeoutStartUSec": "30s",
                           "StateChangeTimestampMonotonic": "1000000"}, ok),
            ("a.timer", {**loaded, "ActiveState": "inactive", "UnitFileState": "enabled"}, ("inactive", Action.START)),
            ("a.timer", {**loaded, "ActiveState": "failed", "UnitFileState": "enabled"}, ("failed", Action.START)),
            ("a.timer", {**loaded, "ActiveState": "active", "UnitFileState": "enabled"}, ok),
        ]
        for name, props, expected in cases:
            with self.subTest(name=name, props=props):
                result = engineer.classify(name, props, now=1000)
                if isinstance(expected, tuple):
                    self.assertEqual((result.key, result.observed, result.action), (name, *expected))
                else:
                    self.assertIs(result, expected)


class LoadConfigTest(unittest.TestCase):
    def config(self):
        return {"fleet": "example-fleet", "stateDir": "/var/lib/example", "fleetConfig": "/etc/example/fleet.json",
                "checkIntervalSeconds": 300, "units": [GATEWAY],
                "components": {"subspace": {"checkout": "/opt/example", "ref": None}},
                "irc": {"host": "irc.example.com", "port": 6697, "tls": True, "account": "example-engineer",
                        "channel": "#example-fleet", "password": "synthetic-password"}}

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
            (lambda c: c["components"]["subspace"].update(checkout="/a/../b"), "components.subspace.checkout must name a non-root"),
            (lambda c: c["irc"].update(host=""), "irc.host must be a host name"),
            (lambda c: c["irc"].update(host=["irc.example.com"]), "irc.host must be a host name"),
            (lambda c: c["irc"].update(port=70000), "irc.port must be a port number"),
            (lambda c: c["irc"].update(tls="yes"), "irc.tls must be true or false"),
            (lambda c: c["irc"].update(caFile="ca.pem"), "irc.caFile must be an absolute path"),
            (lambda c: c.update(units="all"), "units must be a list"),
            (lambda c: c.update(requestOperatorUids=[0, True]), "requestOperatorUids must be a list of Linux user IDs"),
            (lambda c: c.update(requestOperatorUids="0"), "requestOperatorUids must be a list of Linux user IDs"),
            (lambda c: c.update(requestOperatorUids=[2**32 - 1]), "requestOperatorUids must be a list of Linux user"),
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
            result = subprocess.run([sys.executable, "-B", engineer.__file__, "status", "--config", path],
                                    capture_output=True, text=True)
            self.assertEqual(result.stderr.strip(), "Engineer configuration: irc.host must be a host name.")
            self.assertNotIn("synthetic-password", result.stderr)

    def test_only_the_model_worker_requires_the_model_group(self):
        fields = {"opencodeConfig": "opencodeConfig must be an absolute path", "proxyKey": "proxyKey must be set",
                  "sessionModel": "sessionModel must be an object"}
        with TemporaryDirectory() as folder, patch.object(engineer.os, "umask"):
            path = Path(folder) / "engineer.json"
            valid = {**self.config(), **MODEL_SETTINGS, "stateDir": str(Path(folder) / "engineer")}
            for key, message in fields.items():
                with self.subTest(key=key):
                    invalid = {**valid, key: None}
                    path.write_text(json.dumps(invalid))
                    with patch.object(engineer, "run_passes") as run:
                        engineer.main(["check", "--config", str(path)])
                    run.assert_called_once()
                    with self.assertRaisesRegex(Invalid, message):
                        engineer.main(["model-worker", "--config", str(path)])


if __name__ == "__main__":
    unittest.main()
