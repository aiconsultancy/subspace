"""Fakes shared by the Engineer's tests: FleetVM, a fleet VM answering the commands a pass runs, and Inbox, the IRC
side of a pass. engineer_test.py and engineer_acceptance_test.py both use them."""

from contextlib import contextmanager
import json
from pathlib import Path
from subprocess import CompletedProcess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402

GATEWAY = engineer.GATEWAY


class FleetVM:
    def __init__(self, path, fleet_path=None):
        self.path = path
        self.fleet_path = fleet_path
        self.config = {
            "stateDir": str(path), "checkIntervalSeconds": 15, "fleetConfig": str(path / "fleet.json"),
            "components": {"subspace": {"checkout": None, "ref": "a" * 40}},
            "units": [engineer.GATEWAY, engineer.PROXY],
            "irc": {"host": "irc.example.com", "port": 6697, "tls": True,
                    "account": "example-engineer", "password": "synthetic-password", "channel": "#example-fleet"},
        }
        self.fleet_settings = {"rearAdmiral": {"id": "example-officer"},
                               "api": {"url": "https://api.example.com/api", "enrolment": True}}
        self.gateway_up = False
        self.gateway_setting_broken = True
        self.gateway_data = Path("/var/lib/example-gateway")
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

    @property
    def settings(self):
        """The installed fleet.json, as the Engineer reads it."""
        return json.loads(self.fleet_path.read_text()) if self.fleet_path is not None else self.fleet_settings

    def settings_broken(self):
        return self.gateway_setting_broken

    def fix_gateway_settings(self):
        self.gateway_setting_broken = False
        self.files.pop(str(engineer.ETC / "stargate.json"), None)

    def start_unit(self, unit):
        if self.repair_works:
            self.unit_properties[unit] = "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
        return 0

    def read_file(self, path):
        files = {self.config["fleetConfig"]: json.dumps(self.settings),
                 str(engineer.ETC / "stargate.json"): json.dumps(
                     {"dataDirectory": str(self.gateway_data), "dashboard": self.dashboard}),
                 str(engineer.ETC / "proxy.json"): json.dumps({"access": {"api-keys": ["synthetic-model-key"]}}),
                 **self.files}
        return files.get(path)

    def run(self, *args, **kwargs):
        args = tuple(map(str, args))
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
            path = next(arg for arg in args[1:] if arg.startswith("/"))
            contents = self.read_file(path)
            rc, output = (1, "") if contents is None else (0, contents)
        elif exe == "systemctl":
            if args[1] == "show":
                if args[-1] == engineer.REAPPLY:
                    output = "active\n" if self.reapply_active else "inactive\n"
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
                    if args[-1] == engineer.GATEWAY and not self.settings_broken():
                        self.gateway_up = True
                        self.gateway_properties = None
                    if args[-1] == engineer.PROXY:
                        self.proxy_up = True
                if args[1] == "start":
                    rc = self.start_unit(args[-1])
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
            rc = 75 if self.reapply_contended else int(not self.repair_works)
            if not rc:
                self.gateway_up, self.gateway_properties, self.dashboard = True, None, True
                self.fix_gateway_settings()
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
            self.assert_root(root)
            url = args[-1]
            if url == "http://stargate/api/fleet":
                assert "--unix-socket" in args and str(self.gateway_data / "dashboard.sock") in args
                output = "200" if self.gateway_up and not self.settings_broken() and self.dashboard else "000"
            elif url == "http://127.0.0.1:8317/v1/models":
                assert "synthetic-model-key" not in " ".join(args)
                assert kwargs["input"] == "Authorization: Bearer synthetic-model-key\n"
                output = "200" if self.proxy_up else "000"
            elif (api := self.settings.get("api")) and url == api["url"].removesuffix("/api") + "/health":
                output = "200" if self.api_up else "000"
            else:
                raise AssertionError(url)
        elif exe == "runuser":
            self.assert_root(root)
            rear = self.settings["rearAdmiral"]
            assert args[1:4] == ("-u", "ss-" + rear["id"], "--")
            if args[4] == "/usr/bin/curl":
                assert args[-2:] == ("--", "http://127.0.0.1:3001/api/v1/me")
                assert kwargs["input"] == f"X-Subspace-Agent: {rear.get('account', rear['id'])}\n"
                output = "200" if self.officer_up else "000"
            else:
                assert args[4:] == (str(engineer.APP / "bin/subspace-request"), "/api/v1/me")
                rc = int(not (self.gateway_up and not self.settings_broken() and self.officer_up))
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
