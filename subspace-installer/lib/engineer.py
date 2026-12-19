#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
from dataclasses import dataclass, replace
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import time

from engineer_journal import Journal, report_line
from engineer_model import (API_CHECK, APP, CONFIG, ETC, GATEWAY, INSTALLER, IRC_CHECK, NEXT_STEP, OBSERVED,
                            OFFICER_CHECK, PROXY, REAPPLY, REPORTED_CHECKS, SELF, SYSTEMCTL_VERBS, Action, Fault,
                            LockState, Repair, RepairStatus, ScanResult)
from engineer_probes import (INVALID_LOAD, SKIP, SLUG, UNIT, InputError, Probes, absolute, classify, fleet_input,
                             irc_reachable, live_units, mapping, port, require)
from irc_client import IrcError, connection


# Guided setup's copy of the setup payload. runtime.py names it as components.subspace.checkout; it carries no Git
# metadata, so a reapply checks it against the installed payload's manifest instead of a pinned commit.
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
BOOTSTRAP = BOOTSTRAP_CHECKOUT / "subspace-installer/install.sh"
SYSTEMCTL = "/usr/bin/systemctl"
SUDO = ("/usr/bin/sudo", "-n")
# Take a lock without waiting. 75 (EX_TEMPFAIL) is also what install.sh --no-wait exits with when its lock is held.
TRY_LOCK = ("/usr/bin/flock", "-n", "-E", "75")
INSTALLER_BUSY = 75
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (exec 9>…; flock 9), which runtime.py maintain() also holds for the maintenance timers' work, so it
# can stay held across several passes.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,"
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec")
SHA = re.compile(r"[0-9a-f]{40}")  # As runtime.py writes a pin.
CHANNEL = re.compile(r"#[a-zA-Z0-9_-]{1,49}")
LABEL = re.compile(r"(?!-)[A-Za-z0-9-]{1,63}(?<!-)")
# How long a repaired unit must keep its restart count and state-change time before it counts as restored.
SETTLE_SECONDS = 10
# After this long with an installer's lock held across passes, the Engineer reports it once.
HELD_LIMIT = 30 * 60
NEXT_STEPS = {"restored": "monitor", "observed": "check dependency", "deferred": "retry after installer exits"}


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


def irc_connection(config):
    return connection(config, "Subspace Chief Engineer")


@dataclass(frozen=True)
class EngineerConfig:
    """The settings the Engineer uses, from engineer.json (runtime.py engineer_units)."""
    state_dir: Path
    fleet_config: str
    interval: int
    irc: dict
    subspace: dict  # components.subspace: the installer's checkout and pin, for a reapply.
    units: tuple
    skipped_units: tuple


class Fleet:
    """The Engineer's view of the VM: systemd, installed inputs and endpoints in, repairs out."""

    def __init__(self, config, run=command, irc_probe=irc_reachable, clock=time.monotonic):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe
        self.clock = clock

    def root(self, *args, **kwargs):
        return self.run(*SUDO, *map(str, args), **kwargs)

    def unit_properties(self, name):
        result = self.run(SYSTEMCTL, "show", "--property=" + PROPERTIES, "--", name, capture=True)
        props = flags(result.stdout)
        return props if result.returncode == 0 or props.get("LoadState") in INVALID_LOAD else {}

    def scan(self):
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config.fleet_config, fleet_input, "fleet.json")
        units = probes.read(ETC / "units", live_units, "units", missing=self.config.units) or ()
        unit_probes = {GATEWAY: probes.gateway, PROXY: lambda: probes.proxy(installed)}
        faults, health, endpoints = {}, {}, {}
        now = self.clock()
        for unit in units:
            props = self.unit_properties(unit)
            fault = classify(unit, props, now)
            if fault is SKIP:
                continue
            if unit in unit_probes:
                probe = unit_probes[unit]()
                endpoints[probe.check] = probe.ok
                if props.get("ActiveState") != "activating":
                    fault = fault or probe.fault
            health[unit] = fault is None
            if fault:
                faults[unit] = fault
        if installed and installed.api:
            endpoints[API_CHECK] = api_ok = probes.http(installed.api + "/health")
            # An enrolled officer's request goes through the gateway, so it is checked only once the gateway is up.
            if (api_ok and (health.get(GATEWAY, False) or not installed.enrolment)
                    and (officer := probes.officer(installed)) is not None):
                endpoints[officer.check] = officer.ok
        endpoints[IRC_CHECK] = self.irc_probe(self.config.irc)
        for check in REPORTED_CHECKS:
            if endpoints.get(check) is False:
                faults[check] = Fault(check, "unreachable", "request did not succeed")
        if probes.invalid:
            faults[CONFIG] = Fault(CONFIG, "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return ScanResult(dict(sorted(health.items())), endpoints, not probes.invalid, faults)

    def start_unit(self, unit, action):
        verb = SYSTEMCTL_VERBS[action]
        if action is Action.RELOAD:
            done = self.root(SYSTEMCTL, verb).returncode == 0
        else:
            self.root(SYSTEMCTL, "reset-failed", "--", unit)
            done = self.root(SYSTEMCTL, verb, "--", unit, timeout=65).returncode == 0
        return Repair(RepairStatus.APPLIED if done else RepairStatus.FAILED)

    def reapply_busy(self):
        result = self.run(SYSTEMCTL, "show", "--property=ActiveState", "--value", REAPPLY, capture=True)
        return (result.stdout or "").strip() in {"active", "activating", "deactivating"}

    def installer_lock(self):
        code = self.root(*TRY_LOCK, SETUP_LOCK, *TRY_LOCK, INSTALL_LOCK, "/usr/bin/true").returncode
        return {0: LockState.FREE, INSTALLER_BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

    def stays_up(self, unit, sleep):
        """Whether a just-repaired unit keeps running: its restart count and state-change time hold still."""
        keys = ("ActiveState", "NRestarts", "StateChangeTimestampMonotonic")
        before = self.unit_properties(unit)
        sleep(SETTLE_SECONDS)
        after = self.unit_properties(unit)
        return after.get("ActiveState") == "active" and all(before.get(key) == after.get(key) for key in keys)

    def root_owned_tree(self, path, *inside):
        """Whether root alone can change path: it, every directory above it and the directories inside are root's
        and writable by nobody else, and nothing under it is another account's, writable by others or special.
        A writable ancestor could replace the tree."""
        paths = (*reversed(path.parents), path, *inside)
        result = self.root("/usr/bin/stat", "--format=%u %f", "--", *paths, capture=True)
        rows = (result.stdout or "").splitlines()
        if result.returncode or len(rows) != len(paths):
            return False
        for row in rows:
            owner, _, raw_mode = row.partition(" ")
            mode = int(raw_mode, 16) if re.fullmatch(r"[0-9a-f]{1,6}", raw_mode) else 0
            if owner != "0" or not stat.S_ISDIR(mode) or mode & 0o022:
                return False
        result = self.root("/usr/bin/find", "-P", path, "(", "!", "-uid", "0", "-o", "-perm", "/022", "-o",
                           "!", "(", "-type", "d", "-o", "-type", "f", ")", ")", "-printf", "unsafe",
                           "-quit", timeout=30, capture=True)
        return result.returncode == 0 and not result.stdout

    def trusted_checkout(self, path):
        # Require a real .git directory too; a gitfile or symlink can point Git at metadata outside the tree.
        return self.root_owned_tree(path, path / ".git")

    def reapply(self):
        """Reapply the installer with the installed inputs. A failure's reason names no private detail."""
        # A supplied source pin wins; never fall back to another source on a mismatch. A guided
        # install without a checkout uses its deployed payload, not a freshly downloaded installer.
        component = self.config.subspace
        checkout, ref = component.get("checkout"), component.get("ref")
        if checkout and Path(checkout) != BOOTSTRAP_CHECKOUT:
            path = Path(checkout)
            if not ref or not path.is_absolute() or ".." in path.parts or path == path.parent:
                return Repair(RepairStatus.FAILED, "installer checkout path or pin missing or invalid")
            if not self.trusted_checkout(path):
                return Repair(RepairStatus.FAILED, "installer checkout is not a protected root-owned Git tree")
            git = ("/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1",
                   "GIT_CONFIG_GLOBAL=/dev/null", "/usr/bin/git", "-c", f"safe.directory={path}",
                   "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", "-C", path)
            head = self.root(*git, "rev-parse", "HEAD", capture=True)
            if head.returncode or head.stdout.strip() != ref:
                return Repair(RepairStatus.FAILED, "installer checkout is unreadable or not at the installed pin")
            dirty = self.root(*git, "status", "--porcelain", capture=True)
            if dirty.returncode or dirty.stdout:
                return Repair(RepairStatus.FAILED, "installer checkout is dirty or unreadable")
            installer = path / "subspace-installer/install.sh"
        else:
            installer = BOOTSTRAP
            if not self.root_owned_tree(BOOTSTRAP_CHECKOUT):
                return Repair(RepairStatus.FAILED, "bootstrap is not a protected root-owned tree")
            if self.root("/usr/bin/env", "-C", installer.parent, "/usr/bin/sha256sum", "--check", "--status",
                         APP / "lib/installer-payload.sha256", timeout=30).returncode:
                return Repair(RepairStatus.FAILED, "bootstrap does not match the installed payload")
        # Do not run guided setup (it can resolve newer releases). Use installed inputs, without pruning.
        # A transient service survives a restart of the calling Engineer during activation. Its output goes to the
        # fleet's root-only journal namespace, never to a report.
        result = self.root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + REAPPLY,
                           "--property=LogNamespace=subspace-fleet", "--property=StandardOutput=journal",
                           "--property=StandardError=journal", *TRY_LOCK, SETUP_LOCK,
                           installer, "upgrade", "--no-wait", "--config", self.config.fleet_config, timeout=None)
        if result.returncode == INSTALLER_BUSY:
            return Repair(RepairStatus.BUSY, "installer busy")
        if result.returncode:
            return Repair(RepairStatus.FAILED, "installer reapply did not complete")
        return Repair(RepairStatus.APPLIED)


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record and the Fleet does the work."""

    def __init__(self, db, fleet, config, connect=irc_connection, clock=time.time, sleep=time.sleep):
        self.fleet, self.config = fleet, config
        self.connect, self.clock, self.sleep = connect, clock, sleep
        self.journal = Journal(db, clock)

    def verdict(self, fault, scan, repair=None, stayed_up=True):
        """(outcome, what was seen after, verification) for a run on fault, given the pass after it."""
        target = fault.key
        remaining = scan.faults.get(target)
        if not stayed_up:
            remaining = Fault(target, "restarted again", "unit did not stay up after the repair", fault.action)
        # The gateway serves the officers' requests: it is restored only once an officer request works.
        officer_failed = target == GATEWAY and scan.endpoints.get(OFFICER_CHECK) is False
        not_checked = not scan.covers(target)
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        outcome = ("deferred" if deferred else "observed" if fault.action in OBSERVED else
                   "unresolved" if remaining or officer_failed or not_checked else "restored")
        after = remaining.observed if remaining else "not checked" if not_checked else "responding"
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied}
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, after, verification

    def report(self, run, fault, outcome, after, scan, repair=None):
        unverified = [OFFICER_CHECK] if fault.key == GATEWAY and OFFICER_CHECK not in scan.endpoints else []
        return report_line(run, fault, outcome, after, scan, self.config.irc["channel"],
                           NEXT_STEPS.get(outcome, "inspect after backoff"), repair.reason if repair else None,
                           unverified)

    def reconcile(self, scan):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        for run, fault in self.journal.recover():
            outcome, after, verification = self.verdict(fault, scan)
            self.journal.settle(run, fault, outcome, verification, int(self.clock()) + 60,
                                report=self.report(run, fault, outcome, after, scan))

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def next_fault(self, fault):
        """The fault with the first action on its ladder (NEXT_STEP) that has not already failed for its target."""
        failed = self.journal.failed_actions(fault.key)
        action, previous = fault.action, None
        while action in NEXT_STEP and action.value in failed:
            previous, action = action, NEXT_STEP[action]
        if previous is None:
            return fault
        return replace(fault, cause=f"{previous.value} did not restore the unit", action=action)

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        attempts = self.journal.attempts(target, action.value)
        observe = action in OBSERVED
        if self.journal.blocked(target, action.value) or observe and attempts:
            return scan
        delay = min(3600, 60 * 2 ** min(attempts, 6))
        run = self.journal.begin(fault, attempts, delay)
        repair, stayed_up = None, True
        if observe:
            self.novel_fault(fault)
        else:
            repair = self.fleet.reapply() if action is Action.REAPPLY else self.fleet.start_unit(target, action)
            # Units can start before their sockets open. Verify the actual service after a short grace period.
            if repair.status is RepairStatus.APPLIED:
                self.sleep(2)
            if repair.status is not RepairStatus.BUSY:
                scan = self.fleet.scan()
                # A unit that is up now may still crash moments later: it must also hold still for a while.
                if repair.status is RepairStatus.APPLIED and scan.units.get(target) and target not in scan.faults:
                    stayed_up = self.fleet.stays_up(target, self.sleep)
        outcome, after, verification = self.verdict(fault, scan, repair, stayed_up)
        # A reload only refreshes systemd's definitions; a persistent fault can reapply next pass.
        retry = int(self.clock()) + (0 if action is Action.RELOAD and outcome == "unresolved" else delay)
        self.journal.settle(run, fault, outcome, verification, retry,
                            attempts if outcome == "deferred" else attempts + 1,
                            None if outcome == "deferred" else self.report(run, fault, outcome, after, scan, repair))
        return scan

    def record_pass(self, scan, **extra):
        self.journal.set_status("lastPass", {"at": int(self.clock()), "checks": scan.checks(),
                                             "faults": list(scan.faults), **extra})

    def observe_only(self, fault, config_ok=True, **extra):
        """Record fault without changing anything, report it once, and send any queued reports."""
        self.record_pass(self.attempt(fault, ScanResult({}, {}, config_ok, {fault.key: fault})), **extra)
        self.flush()

    def flush(self):
        queued = self.journal.pending_reports()
        if not queued:
            return
        config = self.config.irc
        try:
            with self.connect(config) as irc:
                for run, message in queued:
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    self.journal.mark_report(run, "sending")
                    irc.announce(config["channel"], message)
                    self.journal.mark_report(run, "sent")
        except (OSError, IrcError):
            self.journal.mark_report(None, "uncertain")

    def defer(self):
        """A pass an installer, maintenance or a reapply holds off. Held across passes past HELD_LIMIT, it is
        reported once; the time it was first seen held stays in status until it is free."""
        now = int(self.clock())
        since = self.journal.status("installerHeldSince") or now
        self.journal.set_status("installerHeldSince", since)
        held = {"deferred": "installer lock held", "heldSince": since}
        if now - since >= HELD_LIMIT:
            minutes = (now - since) // 60
            fault = Fault(INSTALLER, f"held for {minutes} min", "an installer or maintenance has held its lock "
                          "across passes")
            self.observe_only(fault, **held)
        else:
            self.journal.set_status("lastPass", {"at": now, **held})

    def check(self):
        lock = self.fleet.installer_lock()
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"))
            return
        if lock is LockState.HELD or self.fleet.reapply_busy():
            self.defer()
            return
        self.journal.set_status("installerHeldSince", None)
        scan = self.fleet.scan()
        self.reconcile(scan)
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # Re-scan after each action so one repair cannot cause redundant restarts of other affected units, and
        # attempt each later fault as the latest scan sees it.
        planned = {key: self.next_fault(fault) for key, fault in scan.faults.items()}
        for key in sorted(planned, key=lambda key: planned[key].action is not Action.REAPPLY):
            if key in scan.faults:
                scan = self.attempt(self.next_fault(scan.faults[key]), scan)
        self.journal.expire(scan.faults)
        self.record_pass(scan)
        if scan.endpoints.get(IRC_CHECK):
            self.flush()


def host_name(value):
    """value if it is an IP address or a host name whose IDNA form has labels of 1 to 63 letters, digits or
    hyphens, at most 253 characters in all."""
    require(isinstance(value, str) and value == value.strip() and value, "irc.host must be a host name")
    try:
        ipaddress.ip_address(value.strip("[]"))
        return value
    except ValueError:
        pass
    try:
        ascii_name = value.rstrip(".").encode("idna").decode("ascii")
    except UnicodeError:
        ascii_name = ""
    require(0 < len(ascii_name) <= 253 and all(LABEL.fullmatch(label) for label in ascii_name.split(".")),
            "irc.host must be a host name")
    return value


def load_config(path):
    """The Engineer's settings. Other keys runtime.py writes, such as the other components, the model and the
    deployment repository, are for the inventory and later work, and are left to them."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    state_dir, fleet_config = (absolute(data.get(key), key) for key in ("stateDir", "fleetConfig"))
    components = mapping(data.get("components"), "components")
    require("subspace" in components, "components must include subspace")
    # The inventory reads every component; a reapply only components.subspace. Each is checked the same way.
    for name, component in components.items():
        component = mapping(component, f"components.{name}")
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and SHA.fullmatch(ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        if component.get("checkout") is not None:
            absolute(component["checkout"], f"components.{name}.checkout")
    irc = mapping(data.get("irc"), "irc")
    require(isinstance(irc.get("channel"), str) and CHANNEL.fullmatch(irc["channel"]), "irc.channel must be a channel")
    require(isinstance(irc.get("account"), str) and SLUG.fullmatch(irc["account"]), "irc.account must be an account")
    host_name(irc.get("host"))
    require(type(irc.get("tls")) is bool, "irc.tls must be true or false")
    port(irc.get("port"), "irc.port")
    require(isinstance(irc.get("password"), str) and irc["password"], "irc.password must be set")
    if "caFile" in irc:
        absolute(irc["caFile"], "irc.caFile")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    return EngineerConfig(Path(state_dir), fleet_config, interval, irc, dict(components["subspace"]),
                          tuple(unit for unit in supported if unit not in SELF), skipped)


def run_passes(engineer, lock, once=False, sleep=time.sleep):
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if once:
                print("Engineer pass already running.")
                return
        else:
            try:
                engineer.check()
            except (KeyError, TypeError, ValueError):
                # Never expose malformed input or let it end supervision. As any other fault, it is reported once
                # and then backs off until a pass succeeds.
                engineer.observe_only(Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"),
                                      config_ok=False)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if once:
                return
        sleep(engineer.config.interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=("run", "check", "status"))
    parser.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
    args = parser.parse_args()
    os.umask(0o077)
    config = load_config(args.config)
    directory = config.state_dir
    database = directory / "engineer.sqlite3"
    if args.verb == "status":
        skipped = {"skippedUnits": list(config.skipped_units)}
        if not database.exists():
            print(json.dumps({**skipped, "lastPass": None, "lastRun": None, "reports": {}}))
            return
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            last = db.execute("SELECT value FROM status WHERE key='lastPass'").fetchone()
            run = db.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
            print(json.dumps({**skipped, "lastPass": json.loads(last[0]) if last else None,
                              "lastRun": dict(run) if run else None,
                              "reports": dict(db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}))
        return
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "check.lock").open("a") as lock, closing(sqlite3.connect(database)) as db:
        run_passes(Engineer(db, Fleet(config), config), lock, once=args.verb == "check")


if __name__ == "__main__":
    try:
        main()
    except InputError as error:
        sys.exit(f"Engineer configuration: {error}.")
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
