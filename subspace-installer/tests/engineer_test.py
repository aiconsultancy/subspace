#!/usr/bin/env python3
"""Exercise the local Engineer without invoking sudo or any fleet service."""

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3
from subprocess import CompletedProcess, check_output
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402


class FleetVM:
    def __init__(self, path):
        self.path = path
        self.config = {
            "fleet": "example-fleet", "stateDir": str(path), "setupInputs": str(path / "inputs"),
            "deploymentRepository": None, "checkIntervalSeconds": 15, "fleetConfig": str(path / "fleet.json"),
            "components": {"subspace": {"checkout": None, "repo": "https://example.com/subspace", "ref": "a" * 40}},
            "units": [engineer.GATEWAY, engineer.PROXY], "model": "example/model",
            "irc": {"host": "irc.example.com", "port": 6697, "tls": True,
                    "account": "example-engineer", "password": "synthetic-password", "channel": "#example-fleet"},
        }
        self.settings = {"slug": "example-fleet", "rearAdmiral": {"id": "example-officer"},
                         "api": {"url": "https://api.example.com/api", "enrolment": True}}
        self.gateway_up, self.gateway_config_ok = False, False
        self.gateway_setting_broken = False
        self.dashboard = True
        self.gateway_properties = None
        self.unit_properties = {}
        self.checkout_uid = 0
        self.checkout_mode = "41ed"
        self.checkout_unsafe_entry = False
        self.proxy_up, self.api_up, self.officer_up, self.irc_up = True, True, True, True
        self.repair_works = True
        self.echo_lost = False
        self.fail_to_join = False
        self.reapply_active = False
        self.commands, self.inbox = [], []

    def run(self, *args, **kwargs):
        self.commands.append(args)
        root = args[:2] == engineer.SUDO
        if root:
            args = args[2:]
        exe = Path(args[0]).name
        rc, output, error = 0, "", ""
        if exe == "cat":
            self.assert_root(root)
            output = json.dumps({
                "fleet.json": self.settings,
                "stargate.json": {"dataDirectory": "/var/lib/example-gateway", "dashboard": self.dashboard},
                "proxy.json": {"access": {"api-keys": ["synthetic-model-key"]}},
            }[Path(args[-1]).name])
        elif exe == "systemctl":
            if args[1] == "show":
                if args[-1] == engineer.REAPPLY:
                    output = "active\n" if self.reapply_active else "inactive\n"
                elif args[-1] == engineer.GATEWAY and self.gateway_properties:
                    output = self.gateway_properties
                elif args[-1] in self.unit_properties:
                    output = self.unit_properties[args[-1]]
                else:
                    up = self.gateway_up if args[-1] == engineer.GATEWAY else self.proxy_up
                    output = "LoadState=loaded\nActiveState=" + ("active" if up else "failed") + "\n"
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
        elif exe == "runtime.py" and args[1:] == ("check",):
            self.assert_root(root)
            rc = int(not self.gateway_config_ok)
            if rc:
                error = "subspace-fleet: runtime command or configuration failed.\n"
        elif exe == "systemd-run":
            self.assert_root(root)
            assert args[-3:] == ("upgrade", "--config", self.config["fleetConfig"])
            checkout = self.config["components"]["subspace"]["checkout"]
            installer = Path(checkout) / "subspace-installer/install.sh" if checkout else engineer.BOOTSTRAP
            assert str(installer) in args and "/run/subspace-setup.lock" in args
            if self.repair_works:
                self.gateway_up = self.gateway_config_ok = True
                self.gateway_properties = None
                self.gateway_setting_broken = False
                self.dashboard = True
            else:
                rc = 1
        elif exe == "cmp":
            self.assert_root(root)
        elif exe == "stat":
            self.assert_root(root)
            checkout = self.config["components"]["subspace"]["checkout"]
            assert args[-2:] == (checkout, checkout + "/.git")
            output = "0 41ed\n" * len(args[3:-2]) + f"{self.checkout_uid} {self.checkout_mode}\n0 41ed\n"
        elif exe == "find":
            self.assert_root(root)
            output = "unsafe" if self.checkout_unsafe_entry else ""
        elif exe == "env":
            self.assert_root(root)
            checkout = self.config["components"]["subspace"]["checkout"]
            assert args[1:6] == ("-i", "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1",
                                "GIT_CONFIG_GLOBAL=/dev/null", "/usr/bin/git")
            assert args[6:15] == ("-c", "safe.directory=" + checkout, "-c", "core.fsmonitor=false",
                                  "-c", "core.hooksPath=/dev/null", "--no-optional-locks", "-C", checkout)
            assert args[15:] in (("rev-parse", "HEAD"), ("status", "--porcelain"))
            if args[15] == "rev-parse":
                output = self.config["components"]["subspace"]["ref"] + "\n"
        elif exe == "curl":
            url = args[-1]
            if url == "http://stargate/api/fleet":
                assert "--unix-socket" in args and "/var/lib/example-gateway/dashboard.sock" in args
                output = "200" if self.gateway_up and self.gateway_config_ok and self.dashboard else "000"
            elif url == "http://127.0.0.1:8317/v1/models":
                assert "synthetic-model-key" not in " ".join(args)
                assert kwargs["input"] == "Authorization: Bearer synthetic-model-key\n"
                output = "200" if self.proxy_up else "000"
            elif url == "https://api.example.com/health":
                output = "200" if self.api_up else "000"
            else:
                raise AssertionError(url)
        elif exe == "runuser":
            self.assert_root(root)
            assert args[1:4] == ("-u", "ss-example-officer", "--") and args[-1] == "/api/v1/me"
            rc = int(not (self.gateway_up and self.gateway_config_ok and self.officer_up))
        else:
            raise AssertionError(args)
        return CompletedProcess(args, rc, output, error)

    @staticmethod
    def assert_root(root):
        assert root, "expected sudo -n"

    @contextmanager
    def connect(self, config):
        assert config["account"] == "example-engineer"
        assert config["password"] == "synthetic-password"
        if not self.irc_up or self.fail_to_join:
            raise OSError("IRC unavailable")
        yield self

    def announce(self, channel, message):
        assert channel == "#example-fleet" and "synthetic-" not in message
        assert len(f"PRIVMSG {channel} :{message}\r\n".encode()) <= 512
        self.inbox.append(message)
        if self.echo_lost:
            raise OSError("Connection lost before echo")

    def repairs(self):
        return [args for args in self.commands if "/usr/bin/systemd-run" in args or "restart" in args or "start" in args]


class EngineerTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.vm = FleetVM(self.path)
        self.now = 1000
        self.open()

    def open(self):
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        fleet = engineer.Fleet(self.vm.config, self.vm.run, lambda _: self.vm.irc_up)
        self.job = engineer.Engineer(self.db, fleet, self.vm.connect, lambda: self.now, lambda _: None)

    def rows(self, query):
        return self.db.execute(query).fetchall()

    def test_timers_start_and_status_lists_unsupported_units(self):
        timer = "example-medical.timer"
        daily = "subspace-fleet-engineer-daily.timer"
        disabled = "example-disabled.timer"
        self.vm.config["units"] = [timer, daily, disabled, "example-cleanup.socket", "example.target", "--bad.service"]
        config_path = self.path / "engineer.json"
        config_path.write_text(json.dumps(self.vm.config))
        self.vm.config = engineer.load_config(config_path)
        self.job.fleet.config = self.vm.config
        self.vm.unit_properties[timer] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"
        self.vm.unit_properties[daily] = "LoadState=loaded\nActiveState=failed\nUnitFileState=enabled-runtime\n"
        self.vm.unit_properties[disabled] = "LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, engineer.SYSTEMCTL, "start", "--", unit)
                                             for unit in (timer, daily)])
        status = json.loads(check_output([sys.executable, "-B", engineer.__file__, "status", "--config", config_path]))
        self.assertEqual(status["skippedUnits"], ["example-cleanup.socket", "example.target", "--bad.service"])
        self.assertTrue(all(status["lastPass"]["checks"][unit] for unit in (timer, daily)))

    def test_inactive_disabled_gateway_is_left_alone_even_if_endpoint_is_down(self):
        self.vm.gateway_properties = ("LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
                                      "NeedDaemonReload=yes\n")
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertNotIn("http://stargate/api/fleet", [args[-1] for args in self.vm.commands])
        self.vm.gateway_properties = "LoadState=loaded\nActiveState=failed\nUnitFileState=disabled\n"
        self.vm.gateway_config_ok = True
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])

    def test_inactive_runtime_enabled_gateway_is_restarted(self):
        self.vm.gateway_config_ok = True
        self.vm.gateway_properties = "LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled-runtime\n"
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])

    def test_failed_restart_escalates_to_installed_reapply_on_next_attempt(self):
        self.vm.gateway_config_ok = True
        self.vm.gateway_setting_broken = True
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])
        self.db.close()
        self.open()
        self.now += 15
        self.job.check()
        self.assertEqual(len(self.vm.repairs()), 1)
        self.now += 45
        self.job.check()
        self.assertIn("/usr/bin/systemd-run", self.vm.repairs()[1])
        cause, outcome, verification = self.rows("SELECT cause, outcome, verification FROM runs WHERE action='reapply'")[0]
        self.assertEqual((cause, outcome), ("restart did not restore the unit", "restored"))
        self.assertIn("restart did not restore the unit", self.vm.inbox[-1])
        self.assertTrue(json.loads(verification)["checks"]["officer request"])

    def test_exhausted_restart_and_reapply_yield_one_novel_fault(self):
        self.vm.gateway_config_ok = True
        self.vm.repair_works = False
        seen = []
        self.job.novel_fault = seen.append
        for self.now in (1000, 1060, 1120, 1180):
            self.job.check()
        self.assertEqual(len(self.vm.repairs()), 2)
        self.assertEqual([(fault.key, fault.action) for fault in seen], [(engineer.GATEWAY, "escalate")])

    def test_unsafe_checkout_is_refused_and_journalled_before_git(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        for uid, mode, unsafe_entry in ((1000, "41ed", False), (0, "41fd", False),
                                        (0, "a1ff", False), (0, "41ed", True)):
            with self.subTest(uid=uid, mode=mode, unsafe_entry=unsafe_entry):
                self.now += 3600
                self.vm.checkout_uid, self.vm.checkout_mode, self.vm.checkout_unsafe_entry = uid, mode, unsafe_entry
                self.job.check()
                self.assertEqual(self.vm.repairs(), [])
                self.assertFalse(any("/usr/bin/git" in args for args in self.vm.commands))
                verification, = self.rows("SELECT verification FROM runs ORDER BY id DESC LIMIT 1")[0]
                self.assertIn("protected root-owned Git tree", json.loads(verification)["repairError"])
                self.assertIn("protected root-owned Git tree", self.vm.inbox[-1])

    def test_protected_pinned_checkout_uses_hardened_git(self):
        self.vm.config["components"]["subspace"]["checkout"] = str(self.path / "checkout")
        self.job.check()
        self.assertEqual(len([args for args in self.vm.commands if "/usr/bin/git" in args]), 2)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_gateway_configuration_reapplied_and_checked(self):
        self.job.check()
        self.assertEqual(len(self.vm.repairs()), 1)
        self.assertIn("/usr/bin/systemd-run", self.vm.repairs()[0])
        observed, cause, action, verification, outcome = self.rows(
            "SELECT observed, cause, action, verification, outcome FROM runs")[0]
        self.assertEqual((observed, action, outcome), ("failed", "reapply", "restored"))
        self.assertIn("configuration check failed", cause)
        self.assertTrue(json.loads(verification)["checks"]["gateway endpoint"])
        self.assertTrue(json.loads(verification)["checks"]["officer request"])
        self.assertEqual(self.rows("SELECT state FROM reports"), [("sent",)])
        self.assertIn("officer request", self.vm.inbox[0])

    def test_active_process_is_not_a_success_if_officer_request_is_broken(self):
        self.vm.officer_up = False
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs WHERE action='reapply'"), [("unresolved",)])

    def test_valid_but_changed_dashboard_setting_is_reapplied(self):
        self.vm.gateway_config_ok = True
        self.vm.dashboard = False
        self.job.check()
        self.assertEqual(self.rows("SELECT cause, action, outcome FROM runs"), [
            ("installed dashboard setting changed", "reapply", "restored"),
        ])

    def test_transient_fault_uses_reset_and_restart(self):
        self.vm.gateway_config_ok = True
        self.job.check()
        self.assertEqual(self.vm.repairs(), [(*engineer.SUDO, engineer.SYSTEMCTL, "restart", "--", engineer.GATEWAY)])
        reset = (*engineer.SUDO, engineer.SYSTEMCTL, "reset-failed", "--", engineer.GATEWAY)
        self.assertLess(self.vm.commands.index(reset), self.vm.commands.index(self.vm.repairs()[0]))
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("restored",)])

    def test_activation_loop_and_bad_systemd_setting_use_distinct_repairs(self):
        for observed, properties, action in (
            ("activation loop", "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nNRestarts=4\n",
             "restart"),
            ("bad-setting", "LoadState=bad-setting\nActiveState=inactive\n", "reapply"),
        ):
            with self.subTest(observed=observed):
                self.now += 61
                self.vm.gateway_up = False
                self.vm.gateway_config_ok = True
                self.vm.gateway_properties = properties
                self.job.check()
                self.assertEqual(self.rows("SELECT observed, action, outcome FROM runs ORDER BY id DESC LIMIT 1"),
                                 [(observed, action, "restored")])

    def test_repeated_failure_backs_off_across_restart(self):
        self.vm.repair_works = False
        self.job.check()
        self.db.close()
        self.open()
        for self.now in (1015, 1030, 1045):
            self.job.check()
        self.assertEqual(len(self.vm.repairs()), 1)
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("unresolved",), ("backoff",)])
        self.now = 1060
        self.job.check()
        self.assertEqual(len(self.vm.repairs()), 2)
        self.assertEqual(self.rows("SELECT attempts, after FROM retry"), [(2, 1180)])

    def test_offline_repair_and_deliver_queued_reports_after_restart(self):
        self.vm.irc_up = self.vm.api_up = False
        self.job.check()
        self.assertTrue(self.vm.gateway_up)
        self.assertEqual(self.vm.inbox, [])
        queued = [row[0] for row in self.rows("SELECT message FROM reports ORDER BY run")]
        self.assertGreaterEqual(len(queued), 1)
        self.db.close()
        self.open()
        self.vm.irc_up = True
        self.vm.fail_to_join = True
        self.job.check()
        self.assertEqual(self.vm.inbox, [])
        self.vm.fail_to_join = False
        self.job.check()
        self.job.check()
        self.assertEqual(len(self.vm.repairs()), 1)
        self.assertEqual(self.vm.inbox, queued)
        self.assertEqual(self.rows("SELECT DISTINCT state FROM reports"), [("sent",)])

    def test_interrupted_repair_is_observed_and_not_replayed(self):
        self.vm.reapply_active = True
        self.db.execute("INSERT INTO runs (key, started, observed, cause, action, outcome) VALUES (?, ?, ?, ?, ?, ?)",
                        ("reapply:" + engineer.GATEWAY, 1000, "failed", "drift", "reapply", "started"))
        self.db.execute("INSERT INTO retry VALUES (?, 1, 1060, 0)", ("reapply:" + engineer.GATEWAY,))
        self.db.commit()
        self.db.close()
        self.open()
        self.now = 1120
        self.job.check()
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("started",)])
        self.vm.reapply_active = False
        self.job.check()
        self.assertEqual(self.vm.repairs(), [])
        self.assertEqual(self.rows("SELECT outcome FROM runs"), [("unresolved",), ("backoff",)])
        self.assertEqual(len(self.vm.inbox), 1)

    def test_lost_echo_is_visible_and_not_automatically_replayed(self):
        self.vm.echo_lost = True
        self.job.check()
        self.assertEqual(self.rows("SELECT state FROM reports"), [("uncertain",)])
        self.db.close()
        self.open()
        self.vm.echo_lost = False
        self.job.check()
        self.assertEqual(len(self.vm.inbox), 1)


if __name__ == "__main__":
    unittest.main()
