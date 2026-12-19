#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
from dataclasses import dataclass, field, replace
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import time

import engineer_jobs as jobs
import engineer_requests as requests
from irc_client import LINE_LIMIT, IrcError, connection
from engineer_probes import (API_CHECK, APP, CONFIG, DEPENDENT_CHECKS, ETC, GATEWAY, INSTALLER, INVALID_LOAD,
                             IRC_CHECK, NEXT_STEP, OBSERVED, OFFICER_CHECK, PROXY, REAPPLY, REPORTED_CHECKS, SELF,
                             SKIP, SLUG, SYSTEMCTL_VERBS, UNIT, Action, Fault, InputError, LockState, Probes, Repair,
                             RepairStatus, ScanResult, absolute, classify, fleet_input, irc_reachable, live_units,
                             mapping, port, require)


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
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"  # install.sh's own (exec 9>…; flock 9)
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,"
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec")
SHA = re.compile(r"[0-9a-f]{40}")  # As runtime.py writes a pin.
CHANNEL = re.compile(r"#[a-zA-Z0-9_-]{1,49}")
# A report is one IRC line. These bound its variable fields, longest first, so the cause and next step survive.
TARGET_LIMIT, DETAIL_LIMIT, IMPACT_LIMIT, PASSED_LIMIT = 75, 140, 65, 75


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
    # The model worker's: every component's pin for its diagnostics, and its model and proxy port, which
    # engineer_jobs.config_for checks against the model template.
    components: dict = field(default_factory=dict)
    model: str | None = None
    model_proxy_port: int | None = None
    # Who may make local requests: root and the operators. engineer_requests.background checks it and turns local
    # intake off, rather than the Engineer, if it is malformed.
    request_operator_uids: object = ()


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
            serving = all(health.get(unit, False) for unit, check in DEPENDENT_CHECKS.items() if check == OFFICER_CHECK)
            if (api_ok and (serving or not installed.enrolment)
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

    def trusted_checkout(self, path):
        # A writable ancestor can replace the checkout. Require a real .git directory too;
        # a gitfile or symlink can point Git at metadata outside the checked tree.
        paths = (*reversed(path.parents), path, path / ".git")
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
            if self.root("/usr/bin/env", "-C", installer.parent, "/usr/bin/sha256sum", "--check", "--status",
                         APP / "lib/installer-payload.sha256", timeout=30).returncode:
                return Repair(RepairStatus.FAILED, "bootstrap does not match the installed payload")
        # Do not run guided setup (it can resolve newer releases). Use installed inputs, without pruning.
        # A transient service survives a restart of the calling Engineer during activation.
        result = self.root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + REAPPLY,
                           "--property=StandardOutput=null", "--property=StandardError=null", *TRY_LOCK, SETUP_LOCK,
                           installer, "upgrade", "--no-wait", "--config", self.config.fleet_config, timeout=None)
        if result.returncode == INSTALLER_BUSY:
            return Repair(RepairStatus.BUSY, "installer busy")
        if result.returncode:
            return Repair(RepairStatus.FAILED, "installer reapply did not complete")
        return Repair(RepairStatus.APPLIED)


SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, target TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retry (
    target TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL, after INTEGER NOT NULL,
    outcome TEXT NOT NULL, PRIMARY KEY (target, action)
);
CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued');
CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT);
"""


def prepare(db):
    db.execute("PRAGMA busy_timeout = 5000")
    version, = db.execute("PRAGMA user_version").fetchone()
    if version == 0:
        db.executescript(SCHEMA + "PRAGMA user_version=1;")
        version, = db.execute("PRAGMA user_version").fetchone()
    if version != 1:
        raise ValueError("Unsupported Engineer journal schema")


def report_line(run, fault, outcome, after, scan, channel, repair_error=None):
    label = {Action.REAPPLY: "installer reapply", Action.ESCALATE: "novel fault"}.get(fault.action, fault.action.value)
    next_step = {"restored": "monitor", "observed": "check dependency", "deferred": "retry after installer exits",
                 "cleared": "monitor", "retry scheduled": "wait for next attempt", "held": "operator inspection"}
    impact = ", ".join(name for name, ok in scan.checks().items() if not ok)[:IMPACT_LIMIT] or "none observed"
    if (dependent := DEPENDENT_CHECKS.get(fault.key)) and dependent not in scan.endpoints:
        impact += f"; {dependent} unverified"
    passed = ", ".join(name for name, ok in scan.endpoints.items() if ok)[:PASSED_LIMIT]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    summary = (f"Engineer #{run}: {fault.key[:TARGET_LIMIT]} {fault.observed}; {detail[:DETAIL_LIMIT]}; {label}: "
               f"{outcome} ({after}); passed: {passed or 'no endpoint checks'}; impact: {impact}")
    suffix = f"; next: {next_step.get(outcome, 'inspect after backoff')}."
    limit = LINE_LIMIT - len(f"PRIVMSG {channel} :\r\n") - len(suffix)
    return summary[:limit] + suffix


class Engineer:
    def __init__(self, db, fleet, config, connect=irc_connection, clock=time.time, sleep=time.sleep):
        self.db, self.fleet, self.config = db, fleet, config
        self.connect, self.clock, self.sleep = connect, clock, sleep
        prepare(db)
        jobs.prepare(db)

    def start(self, fault):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, 'started')",
                               (fault.key, int(self.clock()), fault.observed, fault.cause,
                                fault.action.value)).lastrowid

    def finish(self, run, fault, scan, repair=None):
        target, action = fault.key, fault.action
        remaining = scan.faults.get(target)
        dependent_failed = target in DEPENDENT_CHECKS and scan.endpoints.get(DEPENDENT_CHECKS[target]) is False
        not_checked = not scan.covers(target)
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        outcome = ("deferred" if deferred else "observed" if action in OBSERVED else
                   "unresolved" if remaining or dependent_failed or not_checked else "restored")
        after = remaining.observed if remaining else "not checked" if not_checked else "responding"
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied}
        reason = repair.reason if repair else None
        if reason:
            verification["repairError"] = reason
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome, json.dumps(verification), run))
        if not deferred:
            message = report_line(run, fault, outcome, after, scan, self.config.irc["channel"], reason)
            self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))
        return outcome

    def reconcile(self, scan):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
            for run, target, observed, cause, action in self.db.execute(
                    "SELECT id, target, observed, cause, action FROM runs WHERE outcome='started'").fetchall():
                fault = Fault(target, observed, cause, Action(action))
                outcome = self.finish(run, fault, scan)
                self.db.execute("UPDATE retry SET outcome=?, after=max(after, ?) WHERE target=? AND action=?",
                                (outcome, int(self.clock()) + 60, target, action))

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""
        jobs.enqueue_fault(self.db, fault.key)

    def next_fault(self, fault):
        """The fault with the first action on its ladder (NEXT_STEP) that has not already failed for its target."""
        failed = {action for action, in self.db.execute(
            "SELECT action FROM retry WHERE target=? AND outcome='unresolved'", (fault.key,))}
        action, previous = fault.action, None
        while action in NEXT_STEP and action.value in failed:
            previous, action = action, NEXT_STEP[action]
        if previous is None:
            return fault
        return replace(fault, cause=f"{previous.value} did not restore the unit", action=action)

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        now = int(self.clock())
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?",
                              (target, action.value)).fetchone()
        attempts = row[0] if row else 0
        observe = action in OBSERVED
        if not observe and jobs.conflicts(self.db, fault):
            return scan
        if action is Action.REAPPLY:
            # One reinstall can cover several broken units. Do not retry it under a new unit name.
            if self.db.execute("SELECT 1 FROM retry WHERE action='reapply' AND target<>? AND after>?",
                               (target, now)).fetchone():
                return scan
        blocked = self.db.execute("SELECT 1 FROM retry WHERE target=? AND after>?", (target, now)).fetchone()
        if blocked or observe and attempts:
            return scan
        with self.db:
            run = self.start(fault)
            delay = min(3600, 60 * 2 ** min(attempts, 6))
            self.db.execute("INSERT OR REPLACE INTO retry VALUES (?, ?, ?, ?, 'started')",
                            (target, action.value, attempts + 1, now + delay))
        repair = None
        if observe:
            self.novel_fault(fault)
        else:
            repair = self.fleet.reapply() if action is Action.REAPPLY else self.fleet.start_unit(target, action)
            # Units can start before their sockets open. Verify the actual service after a short grace period.
            if repair.status is RepairStatus.APPLIED:
                self.sleep(2)
            if repair.status is not RepairStatus.BUSY:
                scan = self.fleet.scan()
        with self.db:
            outcome = self.finish(run, fault, scan, repair)
            # A reload only refreshes systemd's definitions; a persistent fault can reapply next pass.
            after = int(self.clock()) + (0 if action is Action.RELOAD and outcome == "unresolved" else delay)
            self.db.execute("UPDATE retry SET after=?, outcome=?, attempts=? WHERE target=? AND action=?",
                            (after, outcome, attempts if outcome == "deferred" else attempts + 1, target,
                             action.value))
            if outcome == "restored":
                self.db.execute("DELETE FROM retry WHERE target=? AND action<>?", (target, action.value))
        return scan

    def record_pass(self, scan):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO status VALUES ('lastPass', ?)", (json.dumps(
                {"at": int(self.clock()), "checks": scan.checks(), "faults": list(scan.faults)}),))

    def flush(self):
        queued = self.db.execute("SELECT run, message FROM reports WHERE state='queued' ORDER BY run LIMIT 10").fetchall()
        if not queued:
            return
        config = self.config.irc
        try:
            with self.connect(config) as irc:
                for run, message in queued:
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    with self.db:
                        self.db.execute("UPDATE reports SET state='sending' WHERE run=?", (run,))
                    irc.announce(config["channel"], message)
                    with self.db:
                        self.db.execute("UPDATE reports SET state='sent' WHERE run=?", (run,))
        except (OSError, IrcError):
            with self.db:
                self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")

    def check(self):
        lock = self.fleet.installer_lock()
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            fault = Fault(INSTALLER, "check failed", "could not check the installer locks")
            self.record_pass(self.attempt(fault, ScanResult({}, {}, True, {INSTALLER: fault})))
            self.flush()
            return
        if lock is LockState.HELD or self.fleet.reapply_busy():
            return
        scan = self.fleet.scan()
        self.reconcile(scan)
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # Re-scan after each action so one repair cannot cause redundant restarts of other affected units.
        planned = {key: self.next_fault(fault) for key, fault in scan.faults.items()}
        for key in sorted(planned, key=lambda key: planned[key].action is not Action.REAPPLY):
            if key in scan.faults:
                scan = self.attempt(planned[key], scan)
        with self.db:
            for target, action, after in self.db.execute("SELECT target, action, after FROM retry").fetchall():
                if target not in scan.faults and (int(self.clock()) >= after or Action(action) in OBSERVED
                                                  and jobs.healthy(target, scan)):
                    self.db.execute("DELETE FROM retry WHERE target=? AND action=?", (target, action))
            jobs.retire(self.db, scan)
        self.record_pass(scan)
        if scan.endpoints.get(IRC_CHECK):
            self.flush()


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
    require(isinstance(irc.get("host"), str) and irc["host"].strip(), "irc.host must be a host name")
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
                          tuple(unit for unit in supported if unit not in SELF), skipped, dict(components),
                          data.get("model"), data.get("modelProxyPort"),
                          data.get("requestOperatorUids", []))


def run_passes(engineer, lock, once=False, sleep=time.sleep, worker=None):
    while True:
        if worker is not None and worker.poll() is not None:
            sys.exit("Engineer model worker stopped; restarting supervision.")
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
                fault = Fault(CONFIG, "invalid or unreadable", "installed health input was invalid")
                scan = ScanResult({}, {}, False, {CONFIG: fault})
                engineer.record_pass(engineer.attempt(fault, scan))
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if once:
                return
        sleep(engineer.config.interval)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=("run", "check", "status", "model-worker", "request", "request-status"))
    parser.add_argument("argument", nargs="?", help="request text or request number for request-status")
    parser.add_argument("--request-id", help="reuse this UUID when retrying an unconfirmed request")
    parser.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
    args = parser.parse_intermixed_args()
    if args.verb in {"request", "request-status"}:
        if args.argument is None or args.verb == "request-status" and args.request_id is not None:
            parser.error("Expected request text or a request-status number")
        requests.client(args.verb, args.argument, args.request_id)
        return
    if args.argument is not None or args.request_id is not None:
        parser.error("Request arguments are only valid for local requests")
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
        engineer = Engineer(db, Fleet(config), config)
        if args.verb == "model-worker":
            jobs.work_forever(engineer, lock, directory, report_line)
        elif args.verb == "check":
            run_passes(engineer, lock, once=True)
        else:
            def stop(*_):
                raise SystemExit(0)

            signal.signal(signal.SIGTERM, stop)
            worker = subprocess.Popen([sys.executable, __file__, "model-worker", "--config", str(args.config)])
            try:
                with requests.background(database, config.request_operator_uids):
                    run_passes(engineer, lock, worker=worker)
            finally:
                worker.terminate()
                worker.wait()


if __name__ == "__main__":
    try:
        main()
    except InputError as error:
        sys.exit(f"Engineer configuration: {error}.")
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
