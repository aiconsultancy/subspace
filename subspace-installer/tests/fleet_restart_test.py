"""Planned restarts and reboots, against a systemd that honours the gateways' restart record condition."""

from contextlib import closing, contextmanager, redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import crew_mapping
import fleet_checkout
import fleet_job
import fleet_restart
import runtime
from fleet_restart import Busy
from fleet_validate import Invalid

GATEWAY = "subspace-fleet-gateway.service"
NATIVE = "subspace-fleet-gateway-agent-teal.service"
ENGINE = "subspace-fleet-engine-ouzel.service"
ENGINEER = "subspace-fleet-engineer-model.service"
PROXY = "subspace-fleet-proxy.service"
FIREWALL = "subspace-fleet-firewall.service"
TIMER = "subspace-fleet-mirrors.timer"
MIRRORS = "subspace-fleet-mirrors.service"
JOB = "20260101T000000Z-0123abcd"


class Systemd:
    """The systemctl calls a restart makes. No gateway starts while the record exists without the permit. broken units
    never become active, and crashing ones are active at every look, each time in a new invocation. sessions are
    transient."""

    def __init__(self, record, permit):
        self.record, self.permit, self.sessions = record, permit, []
        self.units = {name: {"Type": kind, "ActiveState": state} for name, kind, state in (
            (GATEWAY, "simple", "active"), (NATIVE, "simple", "active"), (ENGINE, "simple", "active"),
            (PROXY, "simple", "active"), (ENGINEER, "simple", "active"), (FIREWALL, "oneshot", "active"),
            (TIMER, "", "active"), (MIRRORS, "oneshot", "inactive"))}
        self.broken, self.crashing, self.refused, self.changes, self.invocations = set(), set(), set(), [], 0
        self.before_change, self.unlisted = lambda verb: None, None

    def start(self, unit):
        if unit in (GATEWAY, NATIVE) and self.gate() == "gated":
            return  # The conditions skip the start, which systemctl does not count as a failure.
        self.invocations += 1
        self.units[unit].update(ActiveState="activating" if unit in self.broken else "active",
                                InvocationID=str(self.invocations))

    def gate(self):
        return "checking" if self.permit.exists() else "gated" if self.record.exists() else "open"

    def __call__(self, argv, **_options):
        verb, units = argv[1], [name for name in argv[2:] if name in self.units]
        if verb == "show":
            return subprocess.CompletedProcess(argv, 0, self.show(argv, units))
        if verb == "list-units":
            if self.unlisted:
                raise self.unlisted
            return subprocess.CompletedProcess(argv, 0, "".join(f"{unit} loaded active running Fixture\n"
                                                                for unit in [ENGINEER, *self.sessions]))
        self.before_change(verb)
        self.changes.append((verb, tuple(units), self.gate()))
        if verb in self.refused:
            return subprocess.CompletedProcess(argv, 1)
        for unit in units:
            if verb in ("stop", "restart"):
                self.units[unit]["ActiveState"] = "inactive"
            if verb in ("start", "restart") and self.units[unit]["ActiveState"] != "active":
                self.start(unit)
        return subprocess.CompletedProcess(argv, 0)

    def show(self, argv, units):
        if "--value" in argv:
            return {"LoadState": "loaded"}.get(argv[3], self.units[units[0]]["ActiveState"]) + "\n"
        for unit in self.crashing.intersection(units):
            self.start(unit)
        return "\n\n".join("\n".join(f"{key}={value}" for key, value in {"Id": unit, **self.units[unit]}.items())
                           for unit in units)

    def boot(self):
        self.permit.unlink(missing_ok=True)  # /run is empty after a boot.
        for unit in self.units.values():
            unit["ActiveState"] = "inactive"
        for unit in (GATEWAY, NATIVE, ENGINE, PROXY, ENGINEER, FIREWALL, TIMER):
            self.start(unit)

    def running(self, unit):
        return self.units[unit]["ActiveState"] == "active"


class Engine:
    def __init__(self):
        self.answers = {"/api/session/active": {}, "/api/debug/location": [], "/api/form": [],
                        "/api/permission/request": []}

    def request(self, _method, path, **_options):
        if self.answers is None:
            raise ConnectionRefusedError
        return self.answers[path]


class PlannedRestartTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.state, etc, run = root / "state", root / "etc", root / "run"
        jobs = self.state / "jobs/ouzel"
        jobs.mkdir(parents=True)
        etc.mkdir()
        run.mkdir()
        self.job = jobs / f"{JOB}.json"
        self.engine, self.locks, self.held, self.ready = Engine(), (1, 2), None, True
        self.start(patch.multiple(runtime, STATE=self.state, ETC=etc))
        self.start(patch.object(runtime.installer_io, "ROOT_UID", self.state.stat().st_uid))
        self.start(patch.object(runtime.installer_io, "ROOT_GID", self.state.stat().st_gid))
        self.start(patch.object(runtime.fleet_sections, "RUN_ROOT", run))
        self.record, self.permit = runtime.restart_record(), runtime.restart_permit()
        self.systemd = Systemd(self.record, self.permit)
        self.start(patch.object(subprocess, "run", self.systemd))

        checks, self.outboxes = [], {}
        for stem, user in (("gateway", runtime.GATEWAY), ("gateway-agent-teal", "ss-teal")):
            data = self.state / stem
            data.mkdir()
            (data / "api-token").write_text("fixture\n")
            self.outboxes[stem] = data / "stargate.sqlite"
            with closing(sqlite3.connect(self.outboxes[stem])) as db:
                db.execute("create table jobs (status text, botKey text, response text)")
                db.commit()
            (etc / f"{stem}-config.json").write_text(json.dumps({"dataDirectory": str(data)}))
            (etc / f"{stem}.json").write_text(json.dumps({"config": str(etc / f"{stem}-config.json")}))
            checks.append(runtime.GatewayCheck(user, str(etc / f"{stem}.json")))
        for name in ("ouzel", "wren"):
            (etc / f"engine-{name}.json").write_text("{}")
        (etc / "units").write_text("".join(f"{unit}\n" for unit in [*self.systemd.units,
                                                                     "subspace-fleet-crew-mapping@.service"]))
        self.start(patch.object(fleet_restart, "UNITS", etc / "units"))

        def person(name, harness):
            return {"id": name, "harness": {"type": harness}}

        self.config = {"members": [person("ouzel", "opencode"), person("teal", "claude-sdk"),
                                   person("wren", "opencode")],
                       "stargate": {"api": {"port": 8484}},
                       "integrations": {"slack": {"channel": "fixture"}, "teams": None}}
        self.crew = {"activity": "idle"}
        self.ship = {"available": True, "crewMembers": [{"contexts": [self.crew]}]}
        self.overview = {"admiral": {"activity": "idle"}, "ships": [
            {"id": ship, "captain": {"activity": "idle"}} for ship in ("wren", "fleet-stakeholder-slack")]}
        self.api = {"fleet": self.overview, "ships/wren": self.ship}
        self.start(patch.object(crew_mapping, "read", lambda _port, _token, path: self.api[path]))
        self.start(patch.object(runtime, "checked_config", lambda _etc: self.config))
        self.start(patch.object(runtime, "gateway_record", lambda: checks))
        self.start(patch.object(runtime, "applied_stargate", lambda: root / "stargate"))
        self.start(patch.object(runtime, "stargate_features",
                                lambda path: SimpleNamespace(path=path, bun=path / "bun")))
        self.start(patch.object(runtime, "wait_gateway_ready", self.gateway_ready))
        self.irc_keys = self.start(patch.object(fleet_checkout, "active_irc_keys", return_value=set()))
        self.start(patch.object(fleet_checkout, "drain_source"))
        self.start(patch.object(fleet_checkout, "hold_admission", self.hold))
        self.start(patch.object(fleet_checkout, "engine_client", lambda _engine: self.engine))
        self.start(patch.object(fleet_job, "fleet_lock_held", lambda _path: self.fleet_lock))
        self.fleet_lock = False
        self.start(patch.object(fleet_restart, "installer_locks", self.installer_locks))
        self.signal = self.start(patch.object(fleet_restart.signal, "signal"))
        self.now, self.on_sleep = 0, lambda: None
        self.start(patch.object(fleet_restart.time, "monotonic", lambda: self.now))
        self.start(patch.object(fleet_restart.time, "sleep", self.sleep))
        self.stderr = self.start(patch.object(sys, "stderr", io.StringIO()))

    def start(self, patcher):
        value = patcher.start()
        self.addCleanup(patcher.stop)
        return value

    def sleep(self, seconds):
        self.now += seconds
        self.on_sleep()

    @contextmanager
    def installer_locks(self):
        yield self.locks

    @contextmanager
    def hold(self, _bun, _source, users, purpose):
        self.assertEqual((users, purpose), ([runtime.GATEWAY, "ss-teal", "ss-ouzel", "ss-wren"], "fleet-restart"))
        self.held = True
        self.on_hold()
        try:
            yield
        finally:
            self.held = False

    def on_hold(self):
        pass

    def gateway_ready(self, _generation, _seconds):
        self.assertTrue(self.held and self.record.exists(), "the restart was over before the gateways' checks")
        return self.ready and self.systemd.running(GATEWAY)

    def assert_untouched(self):
        self.assertEqual(self.systemd.changes, [])
        self.assertFalse(self.record.exists())

    def assert_gated(self):
        """Work is kept out, and stays out whatever starts the gateways."""
        self.assertTrue(self.record.exists())
        self.assertFalse(self.held or self.permit.exists())
        self.systemd(["systemctl", "start", GATEWAY, NATIVE])
        self.assertFalse(self.systemd.running(GATEWAY) or self.systemd.running(NATIVE))

    def assert_serving(self):
        self.assertFalse(self.record.exists() or self.permit.exists() or self.held)
        self.assertTrue(all(self.systemd.running(unit) for unit in (GATEWAY, NATIVE, ENGINE, PROXY)))

    def test_an_idle_fleet_restarts_its_services_between_the_gateways_stop_and_start(self):
        self.assertIn(ENGINE, fleet_restart.run("restart"))
        gateways, services = (GATEWAY, NATIVE), (ENGINE, ENGINEER, PROXY)
        self.assertEqual(self.systemd.changes, [
            ("stop", gateways, "gated"), ("restart", services, "gated"), ("start", services, "gated"),
            ("start", gateways, "checking")])
        self.assert_serving()
        self.assertEqual([call.args[3] for call in self.irc_keys.call_args_list], [runtime.GATEWAY, "ss-teal"])
        self.signal.assert_any_call(fleet_restart.signal.SIGHUP, fleet_restart.signal.SIG_IGN)

    def test_a_permit_an_earlier_run_left_does_not_let_the_gateways_start_early(self):
        self.permit.touch()
        fleet_restart.run("restart")
        self.assertEqual([gate for *_, gate in self.systemd.changes], ["gated", "gated", "gated", "checking"])
        self.assert_serving()

    def test_a_fleet_without_the_fleet_api_restarts_too(self):
        self.config["stargate"]["api"] = None
        self.api.clear()
        fleet_restart.run("restart")
        self.assert_serving()

    def test_named_units_restart_alone_with_the_gateways(self):
        fleet_restart.run("restart", [PROXY, GATEWAY])
        self.assertIn(("restart", (PROXY,), "gated"), self.systemd.changes)
        for unit in (MIRRORS, FIREWALL, TIMER, "ssh.service"):
            with self.subTest(unit=unit), self.assertRaisesRegex(Invalid, "Not a running fleet service"):
                fleet_restart.run("restart", [unit])

    def test_any_work_refuses_before_the_fleet_is_held(self):
        def session():
            self.engine.answers["/api/session/active"] = {"ses_fixture": {}}

        def form():
            self.engine.answers["/api/form"] = [{}]

        def permission():
            self.engine.answers["/api/permission/request"] = [{}]

        def admiral():
            self.overview["admiral"]["activity"] = "working"

        def crew():
            self.crew["activity"] = "working"

        def engineer():
            self.systemd.sessions = ["subspace-fleet-engineer-attempt-7.service"]

        def unlisted_units():
            self.systemd.unlisted = subprocess.TimeoutExpired("systemctl", 30)

        def queued_job():
            self.job.write_text(json.dumps({"job": JOB, "state": "queued", "queuedAt": "2026-01-01T00:00:00Z"}))
            self.start(patch.object(fleet_job, "lock_free", return_value=False))

        def detached_job():
            self.job.write_text(json.dumps({"job": JOB, "state": "started", "startedAt": "2026-01-01T00:00:00Z"}))
            self.start(patch.object(fleet_job, "lock_free", return_value=False))

        def unrecorded_job():
            self.fleet_lock = True

        def delivery():
            with closing(sqlite3.connect(self.outboxes["gateway-agent-teal"])) as db:
                db.execute("insert into jobs values ('running', '', null)")
                db.commit()

        def stopped_engine():
            self.engine.answers = None

        def locked():
            self.locks = None

        for work in (session, form, permission, admiral, crew, engineer, unlisted_units, queued_job, detached_job,
                     unrecorded_job, delivery, stopped_engine, locked):
            for command in ("restart", "reboot"):
                with self.subTest(work=work.__name__, command=command):
                    self.doCleanups()
                    self.setUp()
                    work()
                    with self.assertRaises(Busy):
                        fleet_restart.run(command)
                    self.assertIsNone(self.held)
                    self.assert_untouched()

    def test_work_that_started_before_the_hold_stops_the_restart(self):
        self.on_hold = lambda: self.engine.answers.update({"/api/session/active": {"ses_fixture": {}}})
        with self.assertRaises(Busy):
            fleet_restart.run("restart")
        self.assertFalse(self.held)
        self.assert_untouched()

    def test_waiting_tries_again_until_the_fleet_is_idle(self):
        self.locks = None
        self.on_sleep = lambda: setattr(self, "locks", (1, 2))
        fleet_restart.run("restart", minutes=1)
        self.assert_serving()

    def test_a_waiting_resume_ends_once_another_run_has_taken_over(self):
        """The installer holds the locks and may wait for the boot unit, which waits for the locks."""
        self.locks = None
        self.record.write_text("[]")
        self.on_sleep = self.record.unlink
        self.assertIn("No planned restart is left", fleet_restart.run("resume", minutes=30))
        self.assertEqual((self.now, self.systemd.changes), (fleet_restart.RETRY_SECONDS, []))

    def test_an_unhealthy_service_keeps_the_gateways_down_until_resume(self):
        self.systemd.broken.add(PROXY)
        with self.assertRaisesRegex(Invalid, PROXY):
            fleet_restart.run("restart")
        self.assertIn("subspace-fleetctl resume", self.stderr.getvalue())
        self.assert_gated()
        with self.assertRaisesRegex(Invalid, "resume"):
            fleet_restart.run("restart")
        with self.assertRaisesRegex(Invalid, PROXY):
            fleet_restart.run("resume")
        self.assert_gated()

        self.systemd.broken.clear()
        self.systemd.changes.clear()
        fleet_restart.run("resume")
        self.assertNotIn("restart", [verb for verb, *_ in self.systemd.changes])
        self.assert_serving()

    def test_a_service_that_keeps_crashing_is_the_only_one_named(self):
        self.systemd.before_change = lambda verb: self.systemd.crashing.add(PROXY)
        with self.assertRaisesRegex(Invalid, f"steadily: {PROXY}\\.$"):
            fleet_restart.run("restart")
        self.assert_gated()

    def test_a_failed_check_of_the_engines_or_gateways_stops_the_gateways_again(self):
        def engine():
            self.systemd.before_change = lambda verb: setattr(self.engine, "answers", None)

        def gateway():
            self.ready = False

        def crash_loop():
            self.systemd.before_change = lambda verb: self.systemd.crashing.add(NATIVE)

        def fleet_map():
            self.systemd.before_change = lambda verb: self.overview.update(overviewStale=True)

        for failure in (engine, gateway, crash_loop, fleet_map):
            with self.subTest(failure=failure.__name__):
                self.doCleanups()
                self.setUp()
                failure()
                with self.assertRaises(Invalid):
                    fleet_restart.run("restart")
                self.assert_gated()

    def test_a_refused_restart_or_an_interruption_leaves_the_record(self):
        def interrupt(verb):
            if verb == "restart":
                raise SystemExit

        for refused, hook, expected in (({"restart"}, lambda verb: None, Invalid), (set(), interrupt, SystemExit)):
            with self.subTest(expected=expected):
                self.doCleanups()
                self.setUp()
                self.systemd.refused, self.systemd.before_change = refused, hook
                with self.assertRaises(expected):
                    fleet_restart.run("restart")
                self.assert_gated()

    def test_a_run_killed_during_the_gateways_checks_can_still_be_resumed(self):
        """Killed, a run cleans nothing up: its record and /run's permit stay, and only the gateways' checks remain."""
        for boot in (False, True):
            with self.subTest(boot=boot):
                self.doCleanups()
                self.setUp()
                self.record.write_text(json.dumps([ENGINE, PROXY]))
                self.record.chmod(0o600)
                self.permit.touch()
                with self.assertRaisesRegex(Invalid, "resume"):
                    fleet_restart.run("restart")
                if boot:
                    self.systemd.boot()
                    self.assert_gated()
                self.systemd.broken.add(PROXY)
                self.systemd.units[PROXY]["ActiveState"] = "inactive"
                with self.assertRaisesRegex(Invalid, PROXY):
                    fleet_restart.run("resume")
                self.assert_gated()
                self.systemd.broken.clear()
                fleet_restart.run("resume")
                self.assert_serving()

    def test_a_reboot_lets_no_work_in_until_resume_has_checked_the_fleet(self):
        with patch.object(runtime, "write", wraps=runtime.write) as write:
            fleet_restart.run("reboot")
        self.assertTrue(write.call_args.kwargs["durable"], "the record must outlast the reboot")
        self.assertEqual(self.systemd.changes[-1], ("reboot", (), "gated"))
        self.assertFalse(self.systemd.running(GATEWAY))
        self.assertIn(TIMER, json.loads(self.record.read_text()))

        self.systemd.boot()
        self.assertTrue(self.systemd.running(ENGINE))
        self.assert_gated()
        fleet_restart.run("resume")
        self.assert_serving()
        self.systemd.changes.clear()
        self.assertIn("No planned restart", fleet_restart.run("resume"))
        self.assertEqual(self.systemd.changes, [])

    def test_a_reboot_systemd_refuses_brings_the_fleet_back(self):
        self.systemd.refused.add("reboot")
        with self.assertRaisesRegex(Invalid, "running again"):
            fleet_restart.run("reboot")
        self.assert_serving()

    def test_a_reboot_waits_for_a_maintenance_job(self):
        self.systemd.units[MIRRORS]["ActiveState"] = "activating"
        with self.assertRaisesRegex(Busy, MIRRORS):
            fleet_restart.run("reboot")
        self.assert_untouched()

    def test_a_gateway_that_already_fails_refuses_before_the_hold(self):
        self.systemd.units[NATIVE]["ActiveState"] = "activating"
        for command in ("restart", "reboot"):
            with self.subTest(command=command), self.assertRaisesRegex(
                    Invalid, f"^Nothing was restarted.*{NATIVE}"):
                fleet_restart.run(command)
        self.assertIsNone(self.held)
        self.assert_untouched()

    def test_an_unfinished_checkout_comes_first(self):
        receipt = self.state / "pending-fleet-checkouts"
        receipt.write_text(json.dumps({"phase": "activating"}))
        receipt.chmod(0o600)
        with self.assertRaisesRegex(Invalid, "checkout"):
            fleet_restart.run("restart")
        self.assert_untouched()
        receipt.write_text(json.dumps({"phase": "staging"}))
        fleet_restart.run("restart")
        self.assert_serving()

    def test_an_unfinished_install_comes_first(self):
        (self.state / "pending").touch()
        for command in ("restart", "reboot", "resume"):
            with self.subTest(command=command), self.assertRaisesRegex(Invalid, "installer"):
                fleet_restart.run(command)
        self.assert_untouched()


class CommandLineTests(unittest.TestCase):
    """fleetctl's own part: what it passes on, and how it exits."""

    def fleetctl(self, *arguments, **outcome):
        """(exit status, what the command printed, the call it made)."""
        printed = io.StringIO()
        with (patch.object(sys, "argv", ["subspace-fleetctl", *arguments]), patch.object(os, "geteuid", return_value=0),
              patch.object(os, "umask"), patch.object(fleet_restart, "run", **outcome) as run,
              redirect_stdout(printed), redirect_stderr(printed)):
            try:
                runpy.run_path(str(Path(fleet_restart.__file__).with_name("fleetctl.py")), run_name="__main__")
                status = 0
            except SystemExit as stopped:
                status = stopped.code
        return status, printed.getvalue(), run.call_args.args

    def test_units_and_the_wait_reach_the_restart(self):
        self.assertEqual(self.fleetctl("restart", ENGINE, "--wait", "60", return_value="Restarted."),
                         (0, "Restarted.\n", ("restart", [ENGINE], 60)))
        self.assertEqual(self.fleetctl("reboot", return_value="Rebooting."), (0, "Rebooting.\n", ("reboot", (), 0)))

    def test_only_a_busy_fleet_exits_75(self):
        self.assertEqual(self.fleetctl("reboot", side_effect=Busy("Nothing was restarted.")),
                         (75, "subspace-fleet: Nothing was restarted.\n", ("reboot", (), 0)))
        self.assertEqual(self.fleetctl("resume", side_effect=Invalid("A check failed.")),
                         ("subspace-fleet: A check failed.", "", ("resume", (), 0)))


class InstallerTests(unittest.TestCase):
    """install.sh's part, with its functions run apart from an install."""

    def bash(self, name, folder, program):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{function}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for function in ("replace_file", name))
        functions = functions.replace("/etc/needrestart", folder)
        subprocess.run(["bash", "-euc", f"scratch=$1 state=$1\n{functions}{program}", "fixture", folder],
                       check=True, timeout=10)

    def test_an_install_takes_over_an_unfinished_restart_before_it_starts_the_fleet(self):
        with TemporaryDirectory() as folder:
            record, calls = Path(folder) / "restart.json", Path(folder) / "calls"
            record.write_text("[]")
            self.bash("submit_services", folder, r"""
etc=$1 service_units=(subspace-fleet-gateway.service) collector_retirement_failed=false
systemctl() { [[ ! -e $state/restart.json ]] && printf '%s\n' "$*" >"$state/calls"; }
submit_services
""")
            # The boot unit may be waiting for the installer's lock, so it is restarted: a start would wait for it.
            self.assertEqual(calls.read_text(), "restart -- subspace-fleet-gateway.service\n")
            self.assertTrue((Path(folder) / "pending").exists(), "a failure from here on needs the installer again")

    def test_library_updates_leave_only_subspace_services_pending(self):
        with TemporaryDirectory() as folder:
            self.bash("defer_library_restarts", folder, "defer_library_restarts\n")
            conf = Path(folder) / "conf.d/subspace-fleet.conf"
            self.assertEqual([line for line in conf.read_text().splitlines() if not line.startswith("#")],
                             ["$nrconf{override_rc}->{qr(^subspace-)} = 0;"])
            self.assertEqual(conf.stat().st_mode & 0o777, 0o644)


if __name__ == "__main__":
    unittest.main()
