"""Exercise the local Engineer without invoking sudo or any fleet service."""

from contextlib import contextmanager
import io
import json
import re
from pathlib import Path
import sqlite3
import subprocess
from subprocess import CompletedProcess, check_output
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_journal  # noqa: E402
import engineer_model  # noqa: E402
import engineer_report  # noqa: E402
import fleet_validate  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
from irc_client import IrcSettings  # noqa: E402

Action, RepairStatus = engineer.Action, engineer.RepairStatus
GATEWAY, TIMER = engineer.GATEWAY, "example-medical.timer"


class FleetVM:
    def __init__(self, path):
        self.path = path
        self.config = {
            "stateDir": str(path), "checkIntervalSeconds": 15, "fleetConfig": str(path / "fleet.json"),
            "components": {"subspace": {"checkout": None, "ref": "a" * 40}},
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
        self.reapply_refusal = None  # engineer_reapply.py's exit status when it refuses the tree.
        self.proxy_up, self.api_up, self.officer_up = True, True, True
        self.repair_works = True
        self.reapplies = {}  # Loaded reapply units, as systemctl show gives their properties.
        self.launch_rc = 0  # systemd-run's exit status; 125 is command()'s timeout.
        self.launch_queues = True  # Whether systemd took the unit, whatever systemd-run returned.
        self.reapply_show_rc, self.reapply_show_silent = 0, False  # systemctl show on a reapply unit it lacks
        self.reapply_waits = None  # A state, such as "queued", to leave a new reapply in instead of finishing it.
        self.installer_locked = None
        self.lock_check_rc = None  # The lock check's own exit status, as when sudo refuses or times out.
        self.show_rc = None  # systemctl show's exit status for fleet units, as on a D-Bus error or timeout.
        self.reapply_contended = False
        self.reload_repairs = True
        self.files = {}
        self.restarts_after = {}  # unit: properties systemctl show gives once it has been shown this many times
        self.commands = []
        self.leased = False  # Whether the Engineer's lease child holds both installer locks.

    def spawn(self, args, **kwargs):
        """The lease's root child (Fleet.lease): it holds both locks, if free, until it exits with the block."""
        assert args == [*engineer.SUDO, *engineer.INSTALLER_LOCKS, "/bin/sh", "-c", engineer.LEASE], args
        self.leased = self.installer_locked is None and self.lock_check_rc is None
        holder = MagicMock(stdout=io.StringIO("held\n" if self.leased else ""))
        holder.__exit__.side_effect = lambda *_: setattr(self, "leased", False)
        return holder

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
            locked = self.installer_locked in args or self.leased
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
                if args[-1].startswith(engineer.REAPPLY):
                    properties = "--property=LoadState,ActiveState,Job,Result,ExecMainCode,ExecMainStatus"
                    assert args[2:4] == (properties, "--")
                    output = self.reapplies.get(args[-1], "LoadState=not-found\nActiveState=inactive\n")
                    # systemctl can exit non-zero for a unit it says is not found, or say nothing at all.
                    rc = self.reapply_show_rc if args[-1] not in self.reapplies else 0
                    output = "" if rc and self.reapply_show_silent else output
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
            elif args[1] == "list-units":
                assert args[-1] == engineer.REAPPLY + "-*.service"
                output = "".join(f"{unit} loaded active exited Fixture\n" for unit in self.reapplies)
            elif args[1] in ("stop", "reset-failed") and args[-1].startswith(engineer.REAPPLY):
                self.assert_root(root)
                self.reapplies.pop(args[-1], None)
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
            unit = args[3].removeprefix("--unit=")
            assert args[1:3] == ("--quiet", "--no-block")
            assert re.fullmatch(engineer.REAPPLY + r"-\d+-\d+\.service", unit)
            assert args[4:8] == ("--service-type=oneshot", "--property=RemainAfterExit=yes",
                                 "--property=LogNamespace=subspace-fleet", "--property=StandardOutput=journal")
            assert args[9:] == ("/usr/bin/python3", "-B", str(engineer.APP / "lib/engineer_reapply.py"),
                                str(self.tree()), self.config["fleetConfig"]), args
            # Queued without waiting: the unit finishes on its own and a later pass reads its result.
            assert kwargs["timeout"] == 30 and unit not in self.reapplies
            rc = self.launch_rc
            code = 75 if self.reapply_contended else self.reapply_refusal or int(not self.repair_works)
            if self.launch_queues:
                self.reapplies[unit] = reapply_props(self.reapply_waits or code)
            if self.launch_queues and not self.reapply_waits and code == 0:
                self.gateway_up = True
                self.gateway_properties = None
                self.gateway_setting_broken = False
                self.dashboard = True
                self.files.pop(str(engineer.ETC / "stargate.json"), None)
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


def reapply_props(state):
    """systemctl show's properties of a reapply unit: "queued", "running", or finished with an exit status."""
    if state == "queued":
        return "LoadState=loaded\nActiveState=inactive\nJob=42\nExecMainCode=0\n"
    if state == "running":
        return "LoadState=loaded\nActiveState=activating\nJob=42\nExecMainCode=0\n"
    return (f"LoadState=loaded\nActiveState={'active' if state == 0 else 'failed'}\nJob=\n"
            f"Result={'success' if state == 0 else 'exit-code'}\nExecMainCode=1\nExecMainStatus={state}\n")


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
                               self.vm.spawn)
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

    def test_a_reapply_runs_the_configured_checkout_and_reports_why_its_unit_refused_it(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        self.open()
        self.bad_gateway_unit()
        for code, reason in engineer.ERRORS.items():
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
        self.assertEqual(self.rows("SELECT state FROM reports"), [("sent",)])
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
        unit = engineer_model.reapply_unit(7, 1000)
        UnitState, Repair, Unit = engineer.UnitState, engineer.Repair, engineer.ReapplyUnit
        incomplete = Unit(UnitState.FINISHED, Repair(RepairStatus.FAILED, engineer_model.INCOMPLETE))
        # Result decides: an exit status is read only for a normal exit with an exit-code result.
        killed = "LoadState=loaded\nActiveState=failed\nResult=signal\nExecMainCode=1\nExecMainStatus=75\n"
        disagree = "LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainCode=2\nExecMainStatus=4\n"
        named = disagree.replace("ExecMainCode=2", "ExecMainCode=exited")  # systemctl show gives the number.

        def done(*repair):
            return Unit(UnitState.FINISHED, Repair(*repair))
        for props, expected in ((None, Unit(UnitState.ABSENT)), ("queued", Unit(UnitState.QUEUED)),
                                ("running", Unit(UnitState.RUNNING)), (0, done(RepairStatus.APPLIED)),
                                (75, done(RepairStatus.BUSY, "installer busy")),
                                (4, done(RepairStatus.FAILED, engineer.ERRORS[4])), (killed, incomplete),
                                (disagree, incomplete), (named, incomplete)):
            with self.subTest(props=props):
                self.vm.reapplies = {} if props is None else {
                    unit: props if isinstance(props, str) and "=" in props else reapply_props(props)}
                self.assertEqual(self.job.fleet.reapply_state(unit), expected)
        self.vm.reapplies, self.vm.reapply_show_rc = {}, 1
        self.assertEqual(self.job.fleet.reapply_state(unit).state, UnitState.ABSENT, "said outright, whatever the rc")
        self.vm.reapply_show_silent = True
        self.assertEqual(self.job.fleet.reapply_state(unit).state, UnitState.UNREADABLE, "no answer stays fail-closed")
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
                self.assertEqual(engineer.load_config(config_path).checkout, self.path / "bootstrap")
            else:
                with self.assertRaisesRegex(Invalid, "full lowercase commit SHA"):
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

    def test_a_failed_lock_check_is_reported_once_and_changes_nothing(self):
        self.vm.lock_check_rc = 1
        self.job.check()
        self.now += 60
        self.job.check()
        self.assertEqual(self.rows("SELECT target, action, outcome FROM runs"),
                         [(engineer.INSTALLER, "observe", "observed")])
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
        self.busy, self.repairs = False, []
        self.reapplies, self.hung = {}, False  # Loaded reapply units' ReapplyUnit, as Fleet gives them.
        self.leased, self.lease_refused, self.verified_leased = False, False, []
        self.lost = False  # Whether systemd silently drops each reapply launch.
        self.crashes = set()  # Units that start, then crash moments later.
        self.after_reapply = None

    def scan(self):
        units = {unit: unit not in self.faults for unit in self.units}
        return engineer.ScanResult(units, {"IRC": self.inbox.up}, engineer.CONFIG not in self.faults, dict(self.faults))

    def apply(self, action, targets):
        self.repairs.append((action, None if action in engineer.FLEET_WIDE else targets[0]))
        if self.status:
            return engineer.Repair(self.status, "installer busy" if self.status is RepairStatus.BUSY else None)
        if not self.works[action]:
            return engineer.Repair(RepairStatus.FAILED, "fixture failure" if action is Action.REAPPLY else None)
        for target in targets:
            self.faults.pop(target, None)
        return engineer.Repair(RepairStatus.APPLIED)

    def repair(self, fault):
        # A daemon-reload reloads every unit's definition.
        reloads = [key for key, item in self.faults.items() if item.action is Action.RELOAD]
        return self.apply(fault.action, reloads if fault.action is Action.RELOAD else [fault.key])

    def launch_reapply(self, unit):
        """Queue the reapply, which finishes on its own (unless hung): one reinstall restores every installed unit."""
        if self.hung or self.lost:
            self.repairs.append((Action.REAPPLY, None))
            if self.lost:
                return
            self.reapplies[unit] = engineer.ReapplyUnit(engineer.UnitState.RUNNING)
            return
        repair = self.apply(Action.REAPPLY, [unit for unit in self.faults if unit in self.units])
        if self.after_reapply:
            self.after_reapply()
        self.reapplies[unit] = finished(repair)

    def reapply_state(self, unit):
        return self.reapplies.get(unit, engineer.ReapplyUnit(engineer.UnitState.ABSENT))

    def loaded_reapplies(self):
        return list(self.reapplies)

    @contextmanager
    def lease(self):
        self.leased = not (self.busy or self.lease_refused)
        try:
            yield self.leased
        finally:
            self.leased = False

    def release(self, unit):
        self.reapplies.pop(unit, None)

    def verify(self, fault, repair, units):
        self.verified_leased.append(self.leased)
        scan = self.scan()
        for unit in units:
            if repair.status is RepairStatus.APPLIED and unit in self.crashes:
                scan = scan.with_fault(engineer.Fault(unit, "restarted again", "fixture crash", fault.action))
        return scan

    def installer_lock(self):
        return engineer.LockState.HELD if self.busy else engineer.LockState.FREE


def unit_of(db, run):
    """The reapply unit of the journal's run."""
    started, = db.execute("SELECT started FROM runs WHERE id=?", (run,)).fetchone()
    return engineer_model.reapply_unit(run, started)


def finished(repair):
    return engineer.ReapplyUnit(engineer.UnitState.FINISHED, repair)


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
                                         None, tuple(self.fleet.units), ())
        self.job = engineer.Engineer(self.db, self.fleet, config, self.inbox.connect, lambda: self.now)
        self.novel = []
        self.job.novel_fault = self.novel.append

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
        self.assertEqual([(item.key, item.action) for item in self.novel], [(GATEWAY, Action.ESCALATE)])
        self.assertEqual(self.rows("SELECT cause FROM runs WHERE action='reapply'"),
                         [("restart did not restore the unit",)])

    def test_a_timer_that_keeps_failing_to_start_escalates(self):
        self.fleet.faults[TIMER] = fault(TIMER, Action.START, "inactive")
        self.fleet.works.update({Action.START: False, Action.REAPPLY: False})
        self.passes(1000, 1060, 1120)
        self.assertEqual(self.fleet.repairs, [(Action.START, TIMER), (Action.REAPPLY, None)])
        self.assertEqual([(item.key, item.action) for item in self.novel], [(TIMER, Action.ESCALATE)])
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
        for state in (engineer.UnitState.QUEUED, engineer.UnitState.RUNNING, engineer.UnitState.UNREADABLE):
            self.fleet.reapplies[unit_of(self.db, run.id)] = engineer.ReapplyUnit(state)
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
        # The run and its units are recorded before systemd-run; then the Engineer stopped.
        self.job.journal.begin(engineer.Fault(engineer.FLEET, GATEWAY, "fixture cause", Action.REAPPLY), [GATEWAY])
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
        self.passes(1000, 1000)
        self.assertEqual(self.fleet.repairs, [(Action.REAPPLY, None), (Action.START, TIMER)])

    def test_one_backoff_is_policy(self):
        self.assertEqual([engineer.exponential(tries) for tries in (0, 1, 5, 6, 40)], [60, 120, 1920, 3600, 3600])

    def test_every_outcome_has_its_next_step(self):
        self.assertEqual(set(engineer.REPORT_NEXT_STEP), set(engineer.Outcome))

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
        self.assertEqual(self.db.execute("PRAGMA user_version").fetchone(), (2,))
        self.db.execute("PRAGMA user_version=1")
        with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
            engineer_journal.prepare(self.db)

    def test_status_never_creates_or_upgrades_the_journal(self):
        path = self.path / "absent.sqlite3"
        self.assertEqual(engineer_journal.Journal.summary_at(path),
                         {"lastPass": None, "lastRun": None, "reports": {}, "ircRejected": None})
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


if __name__ == "__main__":
    unittest.main()
