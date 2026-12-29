"""Restart an installed fleet's services, or reboot its VM, only while no agent is working.

Stargate's hold on new work ends with the process that took it, so it cannot outlast a failure or a reboot. The restart
record can: new requests reach agents through a gateway, and no gateway starts while the record exists
(runtime.restart_record), except to be checked (runtime.restart_permit). The record goes once every check has passed.
The installer removes it too, before it restarts the fleet and checks it itself. The record alone does not stop an
engine telling its captain that crew work has finished. Neither stops a person typing in an attached OpenCode
session."""

from contextlib import contextmanager, suppress
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time

import crew_mapping
import fleet_checkout
import fleet_job
import runtime
from engineer_reapply_unit import installer_locks
from engineer_systemd import ATTEMPT_PREFIX
from fleet_sections import UNITS, decode_unit_list
from fleet_validate import Invalid, require
from systemd_show import show_blocks

# How long a unit must stay active, without a restart, to count as steady.
SETTLE = 10
HEALTH_SECONDS = 90
RETRY_SECONDS = 15
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM)
UNREADABLE = (*crew_mapping.READ_ERRORS, sqlite3.Error, subprocess.SubprocessError)


class Busy(Invalid):
    """The fleet is working, or another run holds the installer locks. Nothing was stopped or restarted."""


def systemctl(verb, units):
    if units and subprocess.run(["systemctl", verb, "--", *units], check=False).returncode:
        raise Invalid(f"systemctl {verb} failed. systemd names the unit above.")


def show(units):
    """{unit: its properties} as systemd reports them now."""
    shown = subprocess.run(["systemctl", "show", "--property=Id,Type,ActiveState,InvocationID", "--", *units],
                           capture_output=True, text=True, check=False, timeout=30)
    require(shown.returncode == 0, "systemd did not report the state of the fleet's units.")
    return show_blocks(shown.stdout)


def settle(units):
    """Wait until every unit has stayed active, in one invocation, from one look to the next."""
    deadline, before = time.monotonic() + HEALTH_SECONDS, {}
    while units:
        now = {unit: props.get("InvocationID") for unit, props in show(units).items()
               if props.get("ActiveState") == "active"}
        steady = {unit for unit, _ in now.items() & before.items()}
        if steady >= set(units):
            return
        require(time.monotonic() < deadline, f"Not running steadily: {', '.join(sorted(set(units) - steady))}.")
        before = now
        time.sleep(SETTLE)


class Fleet:
    """The installed fleet: what it is working on, how to hold it and whether it is healthy."""

    def __init__(self, cfg):
        self.generation = runtime.applied_stargate()
        self.source = runtime.stargate_features(self.generation)
        checks = runtime.gateway_record()
        require(checks, "No Stargate gateway is installed.")
        self.gateways = [check.unit for check in checks]
        self.engines = [runtime.read_json(runtime.ETC / f"engine-{person['id']}.json") for person in cfg["members"]
                        if person["harness"]["type"] == "opencode"]
        self.users = list(dict.fromkeys([*(check.user for check in checks),
                                         *(runtime.officer_account(person)[0] for person in cfg["members"])]))
        self.outboxes = [(self.data(check) / "stargate.sqlite", fleet_checkout.active_irc_keys(
            self.source.bun, self.source.path, Path(check.settings), check.user)) for check in checks]
        self.api = cfg["stargate"]["api"]
        primary = next(check for check in checks if check.primary)
        self.token = self.data(primary) / "api-token"
        # A captain with a gateway of its own is not on the primary gateway's map.
        self.ships = [person["id"] for person in cfg["members"][1:]
                      if runtime.gateway_account(person)[0] == primary.user]
        self.auxiliary = runtime.auxiliary_ships(cfg)
        # Not the templates, which only their instances run.
        self.units = [unit for unit in decode_unit_list(UNITS.read_bytes().decode("utf-8"))[0] if "@." not in unit]

    @staticmethod
    def data(check):
        """The data directory of the gateway that check describes."""
        return Path(runtime.read_json(Path(runtime.read_json(Path(check.settings))["config"]))["dataDirectory"])

    def observe(self):
        return fleet_checkout.observe(self.api["port"], self.token, self.ships)

    def work(self):
        """What a restart would interrupt, or None once every source confirms that there is nothing."""
        try:
            if self.engineer_sessions():
                return "the Chief Engineer is working"
            # A detached job outlives the session that started it, but not the engine's unit.
            jobs = fleet_job.status({"root": runtime.jobs_directory(), "fleetLock": fleet_job.FLEET_LOCK}, 0)
            if jobs["running"] or jobs["waiting"] or jobs["fleetLockHeld"] is not False:
                return "a fleet job is running or waiting"
            if self.api:
                overview, details = self.observe()
                if not fleet_checkout.idle(overview, details.__getitem__, self.ships, self.auxiliary):
                    return "an officer or crew member is working, or the Fleet API cannot confirm that none is"
            if not fleet_checkout.engines_idle(self.engines):
                return "an OpenCode session is working, or has an open form or permission prompt"
            if not all(fleet_checkout.gateway_idle(*outbox) for outbox in self.outboxes):
                return "a gateway is running a job or sending a reply"
        except UNREADABLE as error:
            return f"the fleet's work could not be read ({type(error).__name__}). Check that its services are healthy"
        return None

    def engineer_sessions(self):
        """The Chief Engineer's running sessions. Each is a transient unit, which the installed unit list leaves out.
        A finished one can stay active, but not running, until the Engineer has read its result."""
        listed = subprocess.run(["systemctl", "list-units", "--plain", "--no-legend", "--state=running,activating",
                                 "--", f"{ATTEMPT_PREFIX}-*.service"], capture_output=True, text=True, check=True,
                                timeout=30)
        return {line.split()[0] for line in listed.stdout.splitlines()} - set(self.units)

    def require_idle(self, seconds=0):
        work = None

        def idle():
            nonlocal work
            work = self.work()
            return work is None

        if not fleet_checkout.wait_for(idle, seconds):
            raise Busy(f"Nothing was restarted: {work}.")

    def hold(self):
        return fleet_checkout.hold_admission(str(self.source.bun), fleet_checkout.drain_source(self.source.path),
                                             self.users, "fleet-restart")

    @contextmanager
    def while_idle(self, units):
        """Hold new work for the block, or refuse without disturbing anyone who is working."""
        self.require_idle()
        # A service that is failing already would fail the same check afterwards, with the gateways down.
        try:
            settle([*units, *self.gateways])
        except Invalid as error:
            raise Invalid(f"Nothing was restarted. {error}") from error
        with self.hold():
            # As in the checkout job, work that slipped in before the hold may finish. No more can follow it.
            self.require_idle(HEALTH_SECONDS)
            yield

    def installed(self):
        """{unit: its properties} for the installed units, except the gateways."""
        return show([unit for unit in self.units if unit not in self.gateways])

    def engines_answer(self):
        try:
            for engine in self.engines:
                fleet_checkout.engine_client(engine).request("GET", "/api/session/active")
        except UNREADABLE:
            return False
        return True

    def map_answers(self):
        try:
            return fleet_checkout.map_current(*self.observe(), self.ships, self.auxiliary)
        except UNREADABLE:
            return False

    def bring_back(self, units):
        """Start units and check them, then the gateways. Work is let in only once all of them pass."""
        systemctl("start", units)
        settle(units)
        require(fleet_checkout.wait_for(self.engines_answer, HEALTH_SECONDS), "An OpenCode engine does not answer.")
        permit = runtime.restart_permit()
        try:
            permit.touch()
            systemctl("start", self.gateways)
            require(runtime.wait_gateway_ready(self.generation, HEALTH_SECONDS),
                    "The Stargate gateway does not answer.")
            settle(self.gateways)
            require(not self.api or fleet_checkout.wait_for(self.map_answers, HEALTH_SECONDS),
                    "The Fleet API does not report every ship.")
            runtime.restart_record().unlink()
        finally:
            permit.unlink(missing_ok=True)

    @contextmanager
    def unfinished(self, units):
        """Record the restart for bring_back to finish. If the block fails first, leave the gateways stopped."""
        runtime.restart_permit().unlink(missing_ok=True)  # A killed run may have left it.
        try:
            runtime.write(runtime.restart_record(), runtime.json_text(units), pending=False, durable=True)
            yield
        except BaseException:
            for stop in STOP_SIGNALS:
                signal.signal(stop, signal.SIG_IGN)
            runtime.restart_permit().unlink(missing_ok=True)  # A second signal may have left it.
            if not runtime.restart_record().exists():
                raise  # Nothing was stopped yet, or every check had passed.
            stopped = runtime.stop_units(self.gateways)
            with suppress(OSError):
                print("subspace-fleet: The restart did not finish. "
                      + ("The gateways stay stopped, also across a reboot, so no new requests reach agents. "
                         "Fix the cause"
                         if stopped else "A gateway may still be running. Stop it, fix the cause")
                      + ", then run 'sudo subspace-fleetctl resume'.", file=sys.stderr)
            raise


def restart(fleet, names):
    installed = fleet.installed()
    running = {unit for unit, props in installed.items()
               if unit.endswith(".service") and props.get("ActiveState") == "active" and props.get("Type") != "oneshot"}
    unknown = set(names) - running - set(fleet.gateways)
    require(not unknown, f"Not a running fleet service: {', '.join(sorted(unknown))}.")
    units = sorted((set(names) or running) & running)
    with fleet.while_idle(units), fleet.unfinished(units):
        systemctl("stop", fleet.gateways)
        systemctl("restart", units)
        fleet.bring_back(units)
    return f"Restarted and checked: {', '.join([*units, *fleet.gateways])}."


def reboot(fleet):
    installed = fleet.installed()
    if changing := sorted(unit for unit, props in installed.items()
                          if props.get("ActiveState") in {"activating", "deactivating", "reloading"}):
        raise Busy(f"Nothing was restarted: {', '.join(changing)} has not finished.")
    units = sorted(unit for unit, props in installed.items() if props.get("ActiveState") == "active")
    with fleet.while_idle(units), fleet.unfinished(units):
        systemctl("stop", fleet.gateways)
        if subprocess.run(["systemctl", "reboot"], check=False).returncode == 0:
            return ("The VM is rebooting. subspace-fleet-resume.service lets new work in once the fleet passes its "
                    "checks.")
        fleet.bring_back(units)
    raise Invalid("systemd refused the reboot. The fleet is running again.")


def resume(fleet):
    units = runtime.read_json(runtime.restart_record(), private=True)
    with fleet.hold(), fleet.unfinished(units):
        fleet.bring_back(units)
    return "The fleet passed its checks and accepts new work."


def attempt(command, names):
    with installer_locks() as locks:
        unfinished = runtime.restart_record().exists()
        if locks is None:
            if command == "resume" and not unfinished:
                # An installer that starts every unit may be waiting for this one, the boot unit, to end.
                return "No planned restart is left to finish."
            raise Busy("Nothing was restarted: an installer, maintenance or repair run holds the fleet's locks.")
        require(not (runtime.STATE / "pending").exists(),
                "The last installer run did not finish. Run the installer again, which also finishes a restart.")
        if command == "resume" and not unfinished:
            return "No planned restart is unfinished."
        require(command == "resume" or not unfinished,
                "An earlier restart is unfinished. Run 'sudo subspace-fleetctl resume' first.")
        checkouts = runtime.STATE / "pending-fleet-checkouts"
        require(not checkouts.exists() or runtime.read_json(checkouts, private=True)["phase"] != "activating",
                "A repository checkout did not finish. Run 'sudo systemctl start subspace-fleet-checkouts.service'.")
        fleet = Fleet(runtime.checked_config(runtime.ETC))
        if command == "restart":
            return restart(fleet, names)
        return reboot(fleet) if command == "reboot" else resume(fleet)


def run(command, names=(), minutes=0):
    """Run one of fleetctl's restart, reboot and resume commands, trying again for minutes while the fleet is busy."""
    signal.signal(signal.SIGHUP, signal.SIG_IGN)  # A lost connection must not leave the restart half done.
    for stop in STOP_SIGNALS:
        signal.signal(stop, lambda *_: sys.exit("subspace-fleet: stopped."))
    deadline = time.monotonic() + minutes * 60
    while True:
        try:
            return attempt(command, names)
        except Busy:
            if time.monotonic() >= deadline:
                raise
        time.sleep(RETRY_SECONDS)
