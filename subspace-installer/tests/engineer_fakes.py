"""The Engineer's fakes for its tests: FleetVM, the commands a pass runs, and FakeFleet, its I/O boundary as plain
state, with Inbox for IRC."""

from contextlib import contextmanager
import fcntl
import json
from pathlib import Path
import re
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_model  # noqa: E402
import engineer_probes  # noqa: E402
import engineer_reapplier as reapplier  # noqa: E402
import engineer_reapply_unit as helper  # noqa: E402
from irc_client import IrcSettings  # noqa: E402

Action, RepairStatus = engineer.Action, engineer.RepairStatus
GATEWAY, TIMER = engineer.GATEWAY, "example-medical.timer"
OTHER = "example-other.service"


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
        self.reapply_refusal = None  # engineer_reapply_unit.py's exit status when it refuses the tree.
        self.partial_reapply = False  # install.sh can start the gateway before returning failure.
        self.proxy_up, self.api_up, self.officer_up = True, True, True
        self.repair_works = True
        self.reapplies = {}  # Loaded reapply units, as systemctl show gives their properties.
        self.list_units_rc, self.unload_rc = 0, 0
        self.unloads_on_error = False
        self.launch_rc = 0  # systemd-run's exit status; 125 is command()'s timeout.
        self.launch_queues = True  # Whether systemd took the unit, whatever systemd-run returned.
        self.reapply_show_rc, self.reapply_show_silent = 0, False  # systemctl show on a reapply unit it lacks
        self.reapply_waits = None  # A state, such as "queued", to leave a new reapply in instead of finishing it.
        self.installer_locked = None
        self.lock_check_rc = None  # The lock check's own exit status, as when sudo refuses or times out.
        self.show_rc = None  # systemctl show's exit status for fleet units, as on a D-Bus error or timeout.
        self.show_stalls = False  # A batched systemctl show times out (command()'s 125).
        self.show_omits = set()  # Units a batched systemctl show gives no block for, exiting non-zero.
        self.reapply_contended = False
        self.reload_repairs = True
        self.files = {}
        self.restarts_after = {}  # unit: properties systemctl show gives once it has been shown this many times
        self.commands = []
        self.lock_paths = (path / "setup-lease.lock", path / "install-lease.lock")
        self.lease_silent = self.lease_stuck = self.lease_unsignalled = False
        self.officer_wrapper, self.curl_wrapper_fails = None, False
        self.gateway_status = None
        self.job_list = (0, "")  # systemctl list-jobs's exit status and output.

    @property
    def leased(self):
        """Both real advisory locks are held on fixture files by open descriptions other than these probes."""
        for path in self.lock_paths:
            with path.open("a") as probe:
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                return False
        return True

    def spawn(self, args, **kwargs):
        """The fixture broker transfers real locked descriptors, then closes its own copies before returning."""
        assert args == [*engineer.SUDO, "/usr/bin/python3", "-B", str(engineer_model.APP / "lib/engineer_reapply_unit.py"),
                        "--lease"], args
        broker = kwargs["stdin"]
        holder = MagicMock()
        holder.wait.return_value = 0
        if self.lease_silent:
            peer = broker.dup()
            holder.wait.side_effect = lambda **_: peer.close() or 0
        elif self.installer_locked:
            broker.sendall(b"B")
        elif self.lock_check_rc is None:
            with patch.multiple(helper, SETUP_LOCK=self.lock_paths[0], INSTALL_LOCK=self.lock_paths[1],
                                ROOT=self.path.stat().st_uid):
                helper.send_lease(broker)
        if self.lease_stuck:
            holder.wait.side_effect = [subprocess.TimeoutExpired(args, 1)] * 2 + [-9]
        if self.lease_unsignalled:
            holder.wait.side_effect = subprocess.TimeoutExpired(args, 1)
            holder.terminate.side_effect = holder.kill.side_effect = PermissionError("not permitted")
        return holder

    def run(self, *args, **kwargs):
        self.commands.append(args)
        root = args[:2] == engineer.SUDO
        if root:
            args = args[2:]
        exe = Path(args[0]).name
        rc, output = 0, ""
        if exe == "flock":
            self.assert_root(root)
            assert args[:len(engineer.INSTALLER_LOCKS)] == engineer.INSTALLER_LOCKS
            locked = self.installer_locked in args or self.leased
            args = args[len(engineer.INSTALLER_LOCKS):]
            if args == ("/usr/bin/true",):
                code = self.lock_check_rc if self.lock_check_rc is not None else (75 if locked else 0)
                return engineer.CommandResult(code, "")
            if locked:
                return engineer.CommandResult(75, "")
            if args[0] == "/bin/sh":
                assert args[1:4] == ("-c", engineer.LOCKED_REPAIR, "engineer-unit-repair")
                args = args[5:]
            exe = Path(args[0]).name
        if exe in {"cat", "test"}:
            self.assert_root(root)
            files = {self.config["fleetConfig"]: json.dumps(self.settings),
                     str(engineer_model.ETC / "stargate.json"): json.dumps(
                         {"dataDirectory": "/var/lib/example-gateway", "dashboard": self.dashboard}),
                     str(engineer_model.ETC / "proxy.json"):
                         json.dumps({"access": {"api-keys": ["synthetic-model-key"]}}),
                     **self.files}
            path = next(arg for arg in args[1:] if arg.startswith("/"))
            rc, output = (1, "") if path not in files else (0, files[path])
            if exe == "cat" and kwargs.get("text") is False and isinstance(output, str):
                output = output.encode("utf-8")
        elif exe == "systemctl":
            names = args[args.index("--") + 1:] if "--" in args else ()
            property_arg = (args[3] if args[2] == "--all" else args[2]) if args[1] == "show" else ""
            if args[1] == "show" and property_arg.startswith("--property=Id,"):
                logged = len(self.commands)
                fields = property_arg.removeprefix("--property=Id,").removeprefix("Names,")
                single = (*args[:2], "--property=" + fields, "--")
                shown = [self.run(*single, name) for name in names]
                del self.commands[logged:]  # The fake's own per-unit reads: systemctl ran once.
                if self.show_stalls:
                    return engineer.CommandResult(engineer.COMMAND_TIMEOUT, "")
                blocks = [f"Id={name}\n{part.stdout.strip(chr(10))}" for name, part in zip(names, shown)
                          if name not in self.show_omits]
                rc = max([part.returncode for part in shown] + [1 if self.show_omits.intersection(names) else 0])
                return engineer.CommandResult(rc, "\n\n".join(blocks) + "\n")
            if args[1] == "show":
                if args[-1].startswith(engineer_model.REAPPLY):
                    properties = "--property=" + reapplier.PROPERTIES
                    assert args[2:4] == (properties, "--")
                    output = self.reapplies.get(args[-1], "LoadState=not-found\nActiveState=inactive\nJob=0\n")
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
                    output += "StateChangeTimestampMonotonic=1000000\nNRestarts=0\nJob=\n"
            elif args[1] == "daemon-reload":
                self.assert_root(root)
                if self.reload_repairs:
                    self.gateway_up, self.gateway_setting_broken = True, False
                    self.gateway_properties = None
            elif args[1] == "list-jobs":
                assert args[2:5] == ("--no-legend", "--full", "--"), args
                rc, output = self.job_list
            elif args[1] == "list-units":
                assert args[-1] == engineer_model.REAPPLY + "-*.service"
                rc = self.list_units_rc
                output = "".join(f"{unit} loaded active exited Fixture\n" for unit in self.reapplies)
            elif args[1] in ("stop", "reset-failed") and args[-1].startswith(engineer_model.REAPPLY):
                self.assert_root(root)
                rc = self.unload_rc if args[1] == "stop" else 0
                for name in names:
                    # A stop unloads a finished transient unit; reset-failed only one systemd shows failed.
                    failed = "ActiveState=failed" in self.reapplies.get(name, "")
                    if (rc == 0 or self.unloads_on_error) if args[1] == "stop" else failed:
                        self.reapplies.pop(name, None)
            elif args[1] in ("restart", "start", "reset-failed"):
                self.assert_root(root)
                if args[1] == "restart" and self.repair_works:
                    if args[-1] == engineer.GATEWAY and not self.gateway_setting_broken:
                        self.gateway_up = True
                        self.gateway_properties = None
                    if args[-1] == engineer.PROXY:
                        self.proxy_up = True
                if args[1] == "start" and self.repair_works:
                    self.unit_properties[args[-1]] = ("LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"
                                                       "StateChangeTimestampMonotonic=1000000\n")
            else:
                raise AssertionError(args)
        elif exe == "systemd-run":
            self.assert_root(root)
            unit = args[3].removeprefix("--unit=")
            assert args[1:3] == ("--quiet", "--no-block")
            assert re.fullmatch(engineer_model.REAPPLY + r"-\d+-\d+\.service", unit)
            assert args[4:8] == ("--service-type=oneshot", "--property=RemainAfterExit=yes",
                                 "--property=LogNamespace=subspace-fleet", "--property=StandardOutput=journal")
            receipt = engineer_model.receipt_path(Path(self.config["stateDir"]), unit)
            assert args[9:] == ("/usr/bin/python3", "-B", str(engineer_model.APP / "lib/engineer_reapply_unit.py"),
                                unit), args
            # Queued without waiting: the unit finishes on its own and a later pass reads its result.
            assert kwargs["timeout"] == 30 and unit not in self.reapplies
            rc = self.launch_rc
            code = 75 if self.reapply_contended else self.reapply_refusal or int(not self.repair_works)
            if self.launch_queues:
                self.reapplies[unit] = reapply_props(self.reapply_waits or code)
                # As engineer_reapply_unit.py records a run the installer started: before it starts, then its status.
                if self.reapply_waits != "queued" and code not in (75, *engineer_model.ERRORS):
                    receipt.parent.mkdir(exist_ok=True)
                    receipt.write_text(json.dumps({"started": True, **({} if self.reapply_waits else {"exit": code})}))
            if self.launch_queues and not self.reapply_waits and (code == 0 or self.partial_reapply):
                self.gateway_up = True
                self.gateway_properties = None
                self.gateway_setting_broken = False
                self.dashboard = True
                self.files.pop(str(engineer_model.ETC / "stargate.json"), None)
        elif exe == "curl" and self.curl_wrapper_fails:
            rc, output = 1, ""  # sudo refused, or could not start curl: no status line.
        elif exe == "curl":
            url = args[-1]
            if url == "http://stargate/api/fleet":
                self.assert_root(root)
                assert "--unix-socket" in args and "/var/lib/example-gateway/dashboard.sock" in args
                output = "200" if self.gateway_up and not self.gateway_setting_broken and self.dashboard else "000"
                output = self.gateway_status or output  # An answer other than 200, from a request that ran.
            elif url == "http://127.0.0.1:8317/v1/models":
                assert "synthetic-model-key" not in " ".join(args)
                assert kwargs["input"] == "Authorization: Bearer synthetic-model-key\n"
                output = "200" if self.proxy_up else "000"
            elif url in ("https://api.example.com/health", "https://api.private.test/health", "http://127.0.0.1:3000/health"):
                self.assert_root(root)
                output = "200" if self.api_up else "000"
            else:
                raise AssertionError(url)
        elif exe == "runuser":
            self.assert_root(root)
            if args[4] == "/usr/bin/curl":
                assert args[1:4] == ("-u", "ss-" + self.settings["rearAdmiral"]["id"], "--")
                assert args[-1] == "http://127.0.0.1:3001/api/v1/me"
                assert kwargs["input"] == "X-Subspace-Agent: " + self.settings["rearAdmiral"]["id"] + "\n"
                output = "200" if self.officer_up else "000"
            else:
                assert {"-u", "ss-" + self.settings["rearAdmiral"]["id"], "/api/v1/me"} <= set(args) and args[4:6] == ("/bin/sh", "-c")
                rc = int(not (self.gateway_up and not self.gateway_setting_broken and self.officer_up))
                output = engineer_probes.PROBE_STARTED + "\n"
                if self.officer_wrapper is not None:  # The wrapper failed: (exit, whether the shell started).
                    rc, started = self.officer_wrapper
                    output = output if started else ""
        elif exe == "python3" and args[3:4] == ("--sweep",):
            self.assert_root(root)
            assert args[1:3] == ("-B", str(engineer_model.APP / "lib/engineer_reapply_unit.py")), args
            keep = args[4] if len(args) == 5 else None
            complete = helper.sweep_units(lambda *verb: self.run(*engineer.SUDO, engineer.SYSTEMCTL, *verb), keep)
            rc = 0 if complete else engineer_model.SWEEP_INCOMPLETE
        else:
            raise AssertionError(args)
        return engineer.CommandResult(rc, output)

    @staticmethod
    def assert_root(root):
        assert root, "expected sudo -n"

    def repairs(self):
        verbs = {"/usr/bin/systemd-run", "restart", "start", "daemon-reload"}
        return [args for args in self.commands if set(args) & verbs]


def reapply_props(state):
    """systemctl show's properties of a reapply unit: "queued", "running", or finished with an exit status."""
    if state == "queued":
        return "LoadState=loaded\nTransient=yes\nActiveState=inactive\nJob=42\nExecMainCode=0\n"
    if state == "running":
        return "LoadState=loaded\nTransient=yes\nActiveState=activating\nJob=42\nExecMainCode=0\n"
    return (f"LoadState=loaded\nTransient=yes\nActiveState={'active' if state == 0 else 'failed'}\n"
            f"SubState={'exited' if state == 0 else 'failed'}\nJob=\n"
            f"Result={'success' if state == 0 else 'exit-code'}\nExecMainCode=1\nExecMainStatus={state}\n")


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

    def __init__(self, inbox, *, boot_clock=engineer.boot_time):
        self.inbox, self.units, self.faults = inbox, [GATEWAY, TIMER], {}
        self.boot_clock = boot_clock
        self.works = dict.fromkeys(Action, True)
        self.status = None  # Every repair returns this status instead, for example BUSY.
        self.busy, self.repairs, self.swept, self.sweep_rc = False, [], [], 0
        self.reapplies, self.hung = {}, False  # Loaded reapply units' WAITING or Repair, as show() says.
        self.abandoned = False  # Whether the lease child is left unreaped after each lease.
        self.leased, self.lease_refused, self.lease_unavailable, self.verified_leased = False, False, False, []
        self.lost = False  # Whether systemd silently drops each reapply launch.
        self.inventory = True  # Whether the unit inventory can be read.
        self.jobs = set()  # Timer jobs among the units, whose run state each scan reads.
        self.skipped = set()  # Units listed but stopped on purpose (classify's SKIP): neither healthy nor faulty.
        self.receipts = {}  # engineer_reapply_unit.py's receipts, by unit.
        self.crashes = set()  # Units that start, then crash moments later.
        self.starting, self.stopping, self.unread, self.missing_samples = (set() for _ in range(4))
        self.after_reapply = None

    def scan(self):
        sampled_at = self.boot_clock()
        if not self.inventory:  # No unit is observed, and the scan says so.
            faults = {key: item for key, item in self.faults.items()
                      if engineer_model.unit_of(key) not in self.units}
            faults[engineer.CONFIG] = engineer.Fault(engineer.CONFIG, "invalid or unreadable", "units")
            return engineer.ScanResult({}, {"IRC": self.inbox.up}, False, faults, sampled_at=sampled_at)
        units = {unit: None if unit in (self.starting | self.stopping | self.unread) else unit not in self.faults
                 for unit in self.units if unit not in self.skipped}
        jobs = frozenset(self.jobs & set(self.units))
        faults = {key: item for key, item in self.faults.items() if engineer_model.unit_of(key) not in self.skipped}
        properties = {unit: self.properties(unit) for unit in self.units if unit not in self.unread}
        return engineer.ScanResult(units, {"IRC": self.inbox.up}, engineer.CONFIG not in self.faults, faults,
                                   jobs=jobs, listed=frozenset(self.units), runs_read=frozenset(map(engineer_model.runs, jobs)),
                                   assessments=self.assessments(), properties=properties, sampled_at=sampled_at)

    def assessments(self):
        """Each listed unit's assessment, as classify would give it here."""
        transition = engineer_model.Transition
        return {unit: engineer_model.UnitAssessment(
                    skipped=unit in self.skipped, unread=unit in self.unread,
                    transition=transition.STOPPING if unit in self.stopping else
                    transition.STARTING if unit in self.starting else None)
                for unit in self.units}

    def apply(self, action, targets):
        self.repairs.append((action, None if action in engineer.FLEET_WIDE else targets[0]))
        if self.status:
            return engineer.Repair(self.status, "installer busy" if self.status is RepairStatus.BUSY else None)
        if not self.works[action]:
            return (reapplier.exited(1) if action is Action.REAPPLY else engineer.Repair(RepairStatus.FAILED))
        for target in targets:
            self.faults.pop(target, None)
        return engineer.Repair(RepairStatus.APPLIED)

    def repair(self, fault):
        # A daemon-reload reloads every unit's definition.
        reloads = [key for key, item in self.faults.items() if item.action is Action.RELOAD]
        return self.apply(fault.action, reloads if fault.action is Action.RELOAD else [fault.key])

    def root(self, *args, timeout=None):
        """Queue or unload a reapply unit, or ask the helper to sweep leftovers."""
        if args[0] == "/usr/bin/systemd-run":
            self.launch_reapply(args[3].removeprefix("--unit="))
        elif args[1:2] in (("stop",), ("reset-failed",)):
            for name in args[3:]:
                self.reapplies.pop(name, None)
        elif args[3:4] == ("--sweep",):
            keep = args[4] if len(args) == 5 else None
            complete = helper.sweep_units(self.sweep_systemd, keep)
            self.swept.append(frozenset(self.reapplies))
            return engineer.CommandResult(self.sweep_rc or (0 if complete else engineer_model.SWEEP_INCOMPLETE), "")
        return engineer.CommandResult(0, "")

    def sweep_systemd(self, verb, *args):
        if verb == "list-units":
            return engineer.CommandResult(0, "\n".join(self.reapplies))
        names = args[args.index("--") + 1:]
        if verb == "show":
            blocks = []
            for name in names:
                props, ok = self.show(name, engineer.PROPERTIES)
                if not ok:
                    return engineer.CommandResult(1, "")
                blocks.append(f"Id={name}\n" + "\n".join(f"{key}={value}" for key, value in props.items()))
            return engineer.CommandResult(0, "\n\n".join(blocks))
        return self.root(engineer.SYSTEMCTL, verb, "--", *names)

    def launch_reapply(self, unit):
        """Queue the reapply, which finishes on its own (unless hung): one reinstall restores every installed unit."""
        if self.hung or self.lost:
            self.repairs.append((Action.REAPPLY, None))
            if self.lost:
                return
            self.reapplies[unit], self.receipts[unit] = reapplier.WAITING, {"started": True}
            return
        repair = self.apply(Action.REAPPLY, [unit for unit in self.faults if unit in self.units])
        if self.after_reapply:
            self.after_reapply()
        self.reapplies[unit] = repair
        if not reapplier.refused(repair):  # A busy or refusing helper stops before it writes a receipt.
            self.receipts[unit] = {"started": True, "exit": int(repair.status is not RepairStatus.APPLIED)}

    def show(self, unit, properties):
        """What systemctl show says of a reapply unit in the state self.reapplies gives it."""
        repair = self.reapplies.get(unit)
        if repair is None:
            return {"LoadState": "not-found", "ActiveState": "inactive", "Job": "0"}, True
        if repair is reapplier.WAITING:
            return {"LoadState": "loaded", "ActiveState": "activating", "Job": "42"}, True
        if repair is reapplier.UNREADABLE:
            return {}, False
        if repair is reapplier.ENDED:  # Its helper killed: no normal exit.
            return {"LoadState": "loaded", "Transient": "yes", "ActiveState": "failed", "Result": "signal", "ExecMainCode": "2",
                    "ExecMainStatus": "9", "Job": "0"}, True
        code = {RepairStatus.APPLIED: 0, RepairStatus.BUSY: 75}.get(repair.status, next(
            (code for code, reason in engineer_model.ERRORS.items() if reason == repair.reason), 1))
        return {"LoadState": "loaded", "Transient": "yes", "ActiveState": "active" if code == 0 else "failed",
                "SubState": "exited" if code == 0 else "failed", "Job": "",
                "Result": "success" if code == 0 else "exit-code", "ExecMainCode": "1",
                "ExecMainStatus": str(code)}, True

    def read(self, path):
        if (receipt := self.receipts.get(Path(path).name.removesuffix(".json"))) is None:
            raise FileNotFoundError(path)
        return receipt if isinstance(receipt, bytes) else json.dumps(receipt).encode()

    @contextmanager
    def lease(self):
        self.leased = not (self.busy or self.lease_refused or self.lease_unavailable)
        lease = SimpleNamespace(lock=engineer.LockState.FREE if self.leased else engineer.LockState.UNKNOWN
                                if self.lease_unavailable else engineer.LockState.HELD, released=False,
                                why=f"{reapplier.LEASE_UNAVAILABLE}: fixture" if self.lease_unavailable else None)
        try:
            yield lease
        finally:
            self.leased, lease.released = False, not self.abandoned

    verify = engineer.Fleet.verify

    @staticmethod
    def sleep(_seconds):
        pass

    def show_all(self, units, _properties):
        self.verified_leased.append(self.leased)
        return {unit: self.properties(unit, baseline=True) for unit in units
                if self.inventory and unit in self.units and unit not in self.unread}

    def properties(self, unit, *, baseline=False):
        state = ("inactive" if unit in self.skipped else "deactivating" if unit in self.stopping
                 else "activating" if unit in self.starting else "active")
        props = {"LoadState": "loaded", "ActiveState": state,
                 "UnitFileState": "disabled" if unit in self.skipped else "enabled",
                 "NRestarts": "1" if unit in self.crashes and not baseline else "0"}
        if baseline or unit not in self.missing_samples:
            props["StateChangeTimestampMonotonic"] = "1000000"
        return props

    def installer_lock(self):
        return engineer.LockState.HELD if self.busy else engineer.LockState.FREE


def reapply_unit(run_id, started):
    """The reapply unit of the run with run_id that started then."""
    return reapplier.unit(engineer_model.Run(run_id, started, None, None))


def unit_of(db, run_id):
    """The reapply unit of the journal's run."""
    started, = db.execute("SELECT started FROM runs WHERE id=?", (run_id,)).fetchone()
    return reapply_unit(run_id, started)


def fault(key=GATEWAY, action=Action.RESTART, observed="failed"):
    return engineer.Fault(key, observed, "fixture cause", action)


class Fixture(unittest.TestCase):
    """An Engineer on FakeFleet and a fresh journal, at self.now."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.inbox = Inbox()
        self.now = 1000
        self.boot_id, self.elapsed = "example-boot", None
        self.fleet = FakeFleet(self.inbox, boot_clock=self.boot_clock)
        self.fleet.units.append(OTHER)
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        irc = IrcSettings(host="irc.example.com", port=6697, tls=True, account="example-engineer",
                          password="fixture-password", channel="#example-fleet")
        config = engineer.EngineerConfig(self.path, str(self.path / "fleet.json"), 15, irc,
                                         tuple(self.fleet.units), ())
        self.job = engineer.Engineer(self.db, self.fleet, config, self.inbox.connect, lambda: self.now)
        self.novel = []
        self.job.novel_fault = self.novel.append

    def rows(self, query, params=()):
        return self.db.execute(query, params).fetchall()

    def boot_clock(self):
        return engineer_model.BootTime(self.boot_id, self.now if self.elapsed is None else self.elapsed)

    def passes(self, *times):
        for self.now in times:
            self.job.check()

    def fleet_backoff(self):
        return self.rows("SELECT action, attempts, after FROM retry WHERE target='fleet'")
