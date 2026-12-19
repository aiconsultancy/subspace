#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
from dataclasses import replace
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

from medical import PollError, irc_connection
import engineer_jobs as jobs
import engineer_requests as requests
from engineer_probes import (APP, ETC, GATEWAY, PROXY, REAPPLY, SELF, SLUG, UNIT, Fault, Probe, Probes,
                             fleet_input, gateway_list, irc_reachable, live_units)


BOOTSTRAP = Path("/opt/subspace/bootstrap/subspace-installer/install.sh")
SYSTEMCTL = "/usr/bin/systemctl"
SUDO = ("/usr/bin/sudo", "-n")
LOCK = ("/usr/bin/flock", "-n", "-E", "75")
SETUP_LOCK = "/run/subspace-setup.lock"
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
INVALID_LOAD = {"not-found", "bad-setting", "error"}
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,"
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec")
LADDER = ("restart", "reapply", "escalate")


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


def number(value):
    return int(value) if value and value.isascii() and value.isdecimal() and len(value) < 20 else 0


def start_timeout(value):
    # systemctl formats timespans such as "1min 30s"; zero and infinity disable the deadline.
    seconds = {"w": 604800, "d": 86400, "h": 3600, "min": 60, "s": 1, "ms": .001, "us": .000001}
    tokens = re.findall(r"([0-9]{1,12})(w|d|h|min|s|ms|us)(?: |$)", value or "")
    if " ".join(amount + unit for amount, unit in tokens) != value:
        return number(value) / 1e6
    return sum(int(amount) * seconds[unit] for amount, unit in tokens)


class Fleet:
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

    def unit_fault(self, name, props):
        load, state = props.get("LoadState"), props.get("ActiveState")
        if props.get("NeedDaemonReload") == "yes":
            return Fault(name, state or "unit changed", "unit or drop-in changed on disk", "reload")
        if load in INVALID_LOAD:
            return Fault(name, load, "installed unit missing or invalid", "reapply")
        if load != "loaded":
            return Fault(name, "unit unavailable", "systemd state unreadable or unit masked")
        if name.endswith(".timer"):
            if state in {"failed", "inactive"}:
                return Fault(name, state, "timer stopped", "start")
            return None
        changed = number(props.get("StateChangeTimestampMonotonic"))
        timeout = start_timeout(props.get("TimeoutStartUSec"))
        stuck = props.get("Type") != "oneshot" and changed and timeout and self.clock() - changed / 1e6 >= timeout
        if (props.get("SubState") == "auto-restart" and number(props.get("NRestarts")) >= 2
                or state == "activating" and stuck):
            return Fault(name, "activation loop", "unit did not settle", "restart")
        if state in {"failed", "inactive"}:
            return Fault(name, state, "service stopped", "restart")
        return None

    def scan(self):
        probes = Probes(self.run, self.root)
        installed = probes.read(self.config["fleetConfig"], fleet_input, "fleet.json")
        units = probes.read(ETC / "units", live_units, "units", missing=tuple(self.config["units"])) or ()
        gateways = probes.read(ETC / "gateway-checks.json", gateway_list, "gateway-checks.json")
        if gateways is not None and not gateways <= set(units):
            probes.invalid.add("gateway-checks.json")
        faults, monitored, results = {}, set(), []
        unit_probes = {GATEWAY: probes.gateway, PROXY: lambda: probes.proxy(installed)}
        for unit in units:
            props = self.unit_properties(unit)
            enabled = props.get("UnitFileState") in {"enabled", "enabled-runtime"}
            disabled = props.get("UnitFileState") in {"disabled", "masked", "masked-runtime"}
            if props.get("ActiveState") == "inactive" and (disabled or props.get("Type") == "oneshot"
                    or props.get("LoadState") == "loaded" and not enabled):
                # Do not let a failed endpoint probe override an intentional stop either.
                continue
            monitored.add(unit)
            fault = self.unit_fault(unit, props)
            if unit in unit_probes:
                result = unit_probes[unit]()
                results.append(result)
                if props.get("ActiveState") != "activating":
                    fault = fault or result.fault
            if fault:
                faults[unit] = fault
        gateway_ok = next((p.ok for p in results if p.check == "gateway endpoint"), False)
        if installed and installed.api:
            api_ok = probes.http(installed.api + "/health")
            results.append(Probe("Subspace API", api_ok))
            if api_ok and (gateway_ok or not installed.enrolment) and (officer := probes.officer(installed)) is not None:
                results.append(officer)
        results.append(Probe("IRC", self.irc_probe(self.config["irc"])))
        for result in results:
            if not result.ok and result.check in {"IRC", "Subspace API", "officer request"}:
                faults[result.check] = Fault(result.check, "unreachable", "request did not succeed")
        if probes.invalid:
            faults["fleet config"] = Fault("fleet config", "invalid or unreadable", ", ".join(sorted(probes.invalid)))
        return faults, {**{unit: unit not in faults for unit in sorted(monitored)},
                        **{p.check: p.ok for p in results}, "fleet config": not probes.invalid}

    def start_unit(self, unit, action):
        if action == "reload":
            return self.root(SYSTEMCTL, "daemon-reload").returncode == 0
        self.root(SYSTEMCTL, "reset-failed", "--", unit)
        return self.root(SYSTEMCTL, action, "--", unit, timeout=65).returncode == 0

    def reapply_busy(self):
        result = self.run(SYSTEMCTL, "show", "--property=ActiveState", "--value", REAPPLY, capture=True)
        return (result.stdout or "").strip() in {"active", "activating", "deactivating"}

    def installer_busy(self):
        return self.root(*LOCK, SETUP_LOCK, *LOCK, INSTALL_LOCK, "/usr/bin/true").returncode != 0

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
        """Return the command result and a safe reason on failure."""
        # A supplied source pin wins; never fall back to another source on a mismatch. A guided
        # install without a checkout uses its deployed payload, not a freshly downloaded installer.
        component = self.config["components"]["subspace"]
        checkout, ref = component.get("checkout"), component.get("ref")
        if checkout and Path(checkout) != BOOTSTRAP.parents[1]:
            path = Path(checkout)
            if not ref or not path.is_absolute() or ".." in path.parts or path == path.parent:
                return False, "installer checkout path or pin missing or invalid"
            if not self.trusted_checkout(path):
                return False, "installer checkout is not a protected root-owned Git tree"
            git = ("/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1",
                   "GIT_CONFIG_GLOBAL=/dev/null", "/usr/bin/git", "-c", f"safe.directory={path}",
                   "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", "-C", path)
            head = self.root(*git, "rev-parse", "HEAD", capture=True)
            if head.returncode or head.stdout.strip() != ref:
                return False, "installer checkout is unreadable or not at the installed pin"
            dirty = self.root(*git, "status", "--porcelain", capture=True)
            if dirty.returncode or dirty.stdout:
                return False, "installer checkout is dirty or unreadable"
            installer = path / "subspace-installer/install.sh"
        else:
            installer = BOOTSTRAP
            if self.root("/usr/bin/env", "-C", installer.parent, "/usr/bin/sha256sum", "--check", "--status",
                         APP / "lib/installer-payload.sha256", timeout=30).returncode:
                return False, "bootstrap does not match the installed payload"
        # Do not run guided setup (it can resolve newer releases). Use installed inputs, without pruning.
        # A transient service survives a restart of the calling Engineer during activation.
        result = self.root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + REAPPLY,
                           "--property=StandardOutput=null", "--property=StandardError=null", *LOCK, SETUP_LOCK,
                           installer, "upgrade", "--no-wait", "--config", self.config["fleetConfig"], timeout=None)
        if result.returncode == 75:
            return None, "installer busy"
        return (True, None) if result.returncode == 0 else (False, "installer reapply did not complete")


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
    with db:
        db.execute("BEGIN IMMEDIATE")
        migrate(db)


def migrate(db):
    version, = db.execute("PRAGMA user_version").fetchone()
    if version == 1:
        return
    if version != 0:
        raise ValueError("Unsupported Engineer journal schema")
    legacy = {row[1] for row in db.execute("PRAGMA table_info(runs)")}
    migration = """
        ALTER TABLE runs RENAME COLUMN key TO target;
        ALTER TABLE retry RENAME TO old_retry;
    """ if "key" in legacy else ""
    recover = """
        INSERT INTO retry
        SELECT substr(old.key, instr(old.key, ':') + 1), run.action, old.attempts, old.after, run.outcome
        FROM old_retry AS old JOIN runs AS run ON run.id = (
            SELECT max(id) FROM runs WHERE target=old.key AND action!='none'
        );
        UPDATE runs SET target=substr(target, instr(target, ':') + 1) WHERE instr(target, ':')>0;
        DROP TABLE old_retry;
    """ if migration else ""
    for sql in (migration + SCHEMA + recover).split(";"):
        if sql.strip():
            db.execute(sql)
    db.execute("PRAGMA user_version=1")


def report_line(run, fault, outcome, after, checks, channel, repair_error=None):
    label = {"reapply": "installer reapply", "escalate": "novel fault"}.get(fault.action, fault.action)
    next_step = {"restored": "monitor", "observed": "check dependency", "deferred": "retry after installer exits",
                 "cleared": "monitor", "retry scheduled": "wait for next attempt", "held": "operator inspection"}
    impact = ", ".join(name for name, ok in checks.items() if not ok)[:65] or "none observed"
    if fault.key == GATEWAY and "officer request" not in checks:
        impact += "; officer request unverified"
    passed = ", ".join(name for name, ok in checks.items()
                       if ok and name != "fleet config" and not UNIT.fullmatch(name))[:75]
    detail = "; ".join(part for part in (fault.cause, repair_error) if part)
    summary = (f"Engineer #{run}: {fault.key[:75]} {fault.observed}; {detail[:140]}; {label}: {outcome} ({after}); "
               f"passed: {passed or 'no endpoint checks'}; impact: {impact}")
    suffix = f"; next: {next_step.get(outcome, 'inspect after backoff')}."
    limit = 510 - len(f"PRIVMSG {channel} :") - len(suffix)
    return summary[:limit] + suffix


class Engineer:
    def __init__(self, db, fleet, connect=irc_connection, clock=time.time, sleep=time.sleep):
        self.db, self.fleet, self.connect, self.clock, self.sleep = db, fleet, connect, clock, sleep
        prepare(db)
        jobs.prepare(db)

    def start(self, fault):
        return self.db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, 'started')",
                               (fault.key, int(self.clock()), fault.observed, fault.cause, fault.action)).lastrowid

    def finish(self, run, fault, faults, checks, applied, repair_error=None):
        target, action = fault.key, fault.action
        remaining = faults.get(target)
        officer_failed = target == GATEWAY and checks.get("officer request") is False
        not_checked = UNIT.fullmatch(target) and target not in checks
        deferred = applied is None and repair_error == "installer busy"
        outcome = ("deferred" if deferred else "observed" if action in {"observe", "escalate"} else
                   "unresolved" if remaining or officer_failed or not_checked else "restored")
        after = remaining.observed if remaining else "not checked" if not_checked else "responding"
        verification = {"checks": checks, "after": after, "actionSucceeded": applied}
        if repair_error:
            verification["repairError"] = repair_error
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome, json.dumps(verification), run))
        if not deferred:
            message = report_line(run, fault, outcome, after, checks, self.fleet.config["irc"]["channel"], repair_error)
            self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))
        return outcome

    def reconcile(self, faults, checks):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
            for run, *fields in self.db.execute(
                    "SELECT id, target, observed, cause, action FROM runs WHERE outcome='started'").fetchall():
                fault = Fault(*fields)
                outcome = self.finish(run, fault, faults, checks, None)
                self.db.execute("UPDATE retry SET outcome=?, after=max(after, ?) WHERE target=? AND action=?",
                                (outcome, int(self.clock()) + 60, fault.key, fault.action))

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""
        jobs.enqueue_fault(self.db, fault.key)

    def next_fault(self, fault):
        if fault.action not in {"restart", "reapply", "reload"}:
            return fault
        failed = {action for action, in self.db.execute("SELECT action FROM retry WHERE target=? AND outcome='unresolved'",
                                                       (fault.key,))}
        if fault.action == "reload" and "reload" not in failed:
            return fault
        previous = next((action for action in ("reapply", "restart", "reload") if action in failed), None)
        if previous is None:
            return fault
        step = LADDER[LADDER.index(previous) + 1] if previous in LADDER else "reapply"
        return replace(fault, cause=f"{previous} did not restore the unit", action=step)

    def attempt(self, fault, faults, checks):
        target, action = fault.key, fault.action
        now = int(self.clock())
        row = self.db.execute("SELECT attempts FROM retry WHERE target=? AND action=?", (target, action)).fetchone()
        attempts = row[0] if row else 0
        observe = action in {"observe", "escalate"}
        if not observe and jobs.conflicts(self.db, fault):
            return faults, checks
        if action == "reapply":
            # One reinstall can cover several broken units. Do not retry it under a new unit name.
            if self.db.execute("SELECT 1 FROM retry WHERE action='reapply' AND target<>? AND after>?",
                               (target, now)).fetchone():
                return faults, checks
        blocked = self.db.execute("SELECT 1 FROM retry WHERE target=? AND after>?", (target, now)).fetchone()
        if blocked or observe and attempts:
            return faults, checks
        with self.db:
            run = self.start(fault)
            delay = min(3600, 60 * 2 ** min(attempts, 6))
            self.db.execute("INSERT OR REPLACE INTO retry VALUES (?, ?, ?, ?, 'started')",
                            (target, action, attempts + 1, now + delay))
        applied, repair_error = None, None
        if observe:
            self.novel_fault(fault)
        else:
            if action == "reapply":
                applied, repair_error = self.fleet.reapply()
            else:
                applied = self.fleet.start_unit(fault.key, fault.action)
            # Units can start before their sockets open. Verify the actual service after a short grace period.
            if applied:
                self.sleep(2)
            if applied is not None:
                faults, checks = self.fleet.scan()
        with self.db:
            outcome = self.finish(run, fault, faults, checks, applied, repair_error)
            # A reload only refreshes systemd's definitions; a persistent fault can reapply next pass.
            after = int(self.clock()) + (0 if action == "reload" and outcome == "unresolved" else delay)
            self.db.execute("UPDATE retry SET after=?, outcome=?, attempts=? WHERE target=? AND action=?",
                            (after, outcome, attempts if outcome == "deferred" else attempts + 1, target, action))
            if outcome == "restored":
                self.db.execute("DELETE FROM retry WHERE target=? AND action<>?", (target, action))
        return faults, checks

    def flush(self):
        queued = self.db.execute("SELECT run, message FROM reports WHERE state='queued' ORDER BY run LIMIT 10").fetchall()
        if not queued:
            return
        config = self.fleet.config["irc"]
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
        except (OSError, PollError):
            with self.db:
                self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")

    def check(self):
        if self.fleet.installer_busy() or self.fleet.reapply_busy():
            return
        faults, checks = self.fleet.scan()
        self.reconcile(faults, checks)
        # Apply configuration before restarting services that might depend on it. Re-scan after
        # each action so one repair cannot cause redundant restarts of other affected units.
        for key in sorted(faults, key=lambda key: faults[key].action != "reapply"):
            if key in faults:
                faults, checks = self.attempt(self.next_fault(faults[key]), faults, checks)
        with self.db:
            for target, action, after in self.db.execute("SELECT target, action, after FROM retry").fetchall():
                if target not in faults and (int(self.clock()) >= after or action in {"observe", "escalate"}
                                             and checks.get(target) is True):
                    self.db.execute("DELETE FROM retry WHERE target=? AND action=?", (target, action))
            jobs.retire(self.db, faults, checks)
            self.db.execute("INSERT OR REPLACE INTO status VALUES ('lastPass', ?)",
                            (json.dumps({"at": int(self.clock()), "checks": checks, "faults": list(faults)}),))
        if checks.get("IRC"):
            self.flush()


def load_config(path):
    config = json.loads(path.read_text())
    units = config["units"]
    components = config["components"]
    if (not SLUG.fullmatch(config["fleet"]) or not isinstance(units, list)
            or type(config["checkIntervalSeconds"]) is not int or config["checkIntervalSeconds"] < 1
            or not all(Path(config[key]).is_absolute() for key in ("stateDir", "fleetConfig"))
            or not isinstance(components, dict) or "subspace" not in components
            or any(not isinstance(value, dict) or "ref" not in value or value["ref"] is not None and (
                not isinstance(value["ref"], str) or not re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", value["ref"]))
                   for value in components.values())):
        raise ValueError("Invalid Engineer configuration")
    irc = config["irc"]
    if (not re.fullmatch(r"#[a-zA-Z0-9_-]{1,49}", irc["channel"])
            or not SLUG.fullmatch(irc["account"]) or type(irc["tls"]) is not bool
            or type(irc["port"]) is not int or not 1 <= irc["port"] <= 65535
            or not irc["host"] or not irc["password"]
            or ("caFile" in irc and not Path(irc["caFile"]).is_absolute())):
        raise ValueError("Invalid Engineer IRC configuration")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    config["skippedUnits"] = [unit if isinstance(unit, str) else "<invalid unit name>"
                              for unit in units if unit not in supported]
    config["units"] = [unit for unit in supported if unit not in SELF]
    return config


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
                # Never expose malformed input or let it end supervision.
                fault = Fault("fleet config", "invalid or unreadable", "installed health input was invalid")
                with engineer.db:
                    run = engineer.start(fault)
                    engineer.finish(run, fault, {fault.key: fault}, {fault.key: False}, None)
                    engineer.db.execute("INSERT OR REPLACE INTO status VALUES ('lastPass', ?)",
                                        (json.dumps({"at": int(engineer.clock()), "checks": {fault.key: False},
                                                     "faults": [fault.key]}),))
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if once:
                return
        sleep(engineer.fleet.config["checkIntervalSeconds"])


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
    directory = Path(config["stateDir"])
    database = directory / "engineer.sqlite3"
    if args.verb == "status":
        skipped = {"skippedUnits": config["skippedUnits"]}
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
        engineer = Engineer(db, Fleet(config))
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
                with requests.background(database, config.get("requestOperatorUids", [])):
                    run_passes(engineer, lock, worker=worker)
            finally:
                worker.terminate()
                worker.wait()


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
