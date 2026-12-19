#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
from dataclasses import dataclass
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import subprocess
import sys
import time

from medical import PollError, irc_connection


APP = Path("/opt/subspace-fleet")
BOOTSTRAP = Path("/opt/subspace/bootstrap/subspace-installer/install.sh")
SYSTEMCTL = "/usr/bin/systemctl"
SUDO = ("/usr/bin/sudo", "-n")
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.service")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,34}")
PROPERTIES = "LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,NeedDaemonReload"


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


def irc_reachable(config):
    try:
        with socket.create_connection((config["host"], config["port"]), timeout=5) as sock:
            if config["tls"]:
                context = ssl.create_default_context(cafile=config.get("caFile"))
                with context.wrap_socket(sock, server_hostname=config["host"]):
                    pass
        return True
    except OSError:
        return False


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: str = "observe"


class Fleet:
    def __init__(self, config, run=command, irc_probe=irc_reachable):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe

    def root(self, *args, **kwargs):
        return self.run(*SUDO, *map(str, args), **kwargs)

    def json_file(self, path):
        result = self.root("/usr/bin/cat", path, capture=True)
        try:
            value = json.loads(result.stdout) if result.returncode == 0 else None
        except ValueError:
            return None
        return value if isinstance(value, dict) else None

    def http(self, url, *, unix=None, header=None):
        args = ["/usr/bin/curl", "-q", "--proto", "=http,https", "--noproxy", "*", "--silent", "--max-time", "5",
                "--output", "/dev/null", "--write-out", "%{http_code}"]
        if unix:
            args += ["--unix-socket", str(unix)]
        if header:
            args += ["--header", "@-"]
        result = self.root(*args, "--", url, capture=True, input=header)
        return result.returncode == 0 and result.stdout == "200"

    def unit(self, name):
        result = self.run(SYSTEMCTL, "show", "--property=" + PROPERTIES, "--", name, capture=True)
        props = flags(result.stdout)
        load, state = props.get("LoadState"), props.get("ActiveState")
        if load in {"not-found", "bad-setting", "error"}:
            return Fault(name, load, "installed unit missing or invalid", "reapply")
        if load != "loaded" or result.returncode != 0:
            return Fault(name, "unit unavailable", "systemd state unreadable or unit masked")
        if state in {"failed", "inactive", "activating"} and props.get("NeedDaemonReload") == "yes":
            return Fault(name, state, "unit or drop-in changed on disk", "reapply")
        changed = number(props.get("StateChangeTimestampMonotonic"))
        stuck = changed and time.monotonic() - changed / 1e6 >= 90
        if (props.get("SubState") == "auto-restart" and number(props.get("NRestarts")) >= 2
                or state == "activating" and stuck):
            return Fault(name, "activation loop", "unit did not settle", "restart")
        if state == "failed" or state == "inactive" and props.get("Type") != "oneshot":
            return Fault(name, state, "service stopped", "restart")
        return None

    def gateway_diagnosis(self, fault):
        # This is the installer's own Stargate config-check path. Do not copy or report its output.
        if fault and fault.action == "restart":
            result = self.root(APP / "lib/runtime.py", "check", timeout=25, capture=True)
            if result.returncode == 1 and "subspace-fleet:" in (result.stderr or ""):
                return Fault(GATEWAY, fault.observed, "installed Stargate configuration check failed", "reapply")
        return fault

    def officer(self, fleet, api):
        rear = fleet.get("rearAdmiral", {})
        officer = rear.get("id", "")
        if not SLUG.fullmatch(officer):
            return None
        if api.get("enrolment"):
            result = self.root("/usr/sbin/runuser", "-u", "ss-" + officer, "--",
                               APP / "bin/subspace-request", "/api/v1/me")
            return result.returncode == 0
        if api.get("agentUrl"):
            account = rear.get("account", officer)
            if SLUG.fullmatch(account):
                return self.http(api["agentUrl"].rstrip("/") + "/api/v1/me",
                                 header=f"X-Subspace-Agent: {account}\n")
        return None

    def scan(self):
        units = self.config["units"]
        faults = {unit: self.unit(unit) for unit in units}
        checks = {name: fault is None for name, fault in faults.items()}
        fleet = self.json_file(self.config["fleetConfig"])
        checks["fleet config"] = fleet is not None
        if fleet is None:
            faults["fleet config"] = Fault("fleet config", "unreadable", "installed fleet inputs unavailable")
        api = (fleet or {}).get("api") or {}
        if api.get("url"):
            origin = api["url"].rstrip("/").removesuffix("/api")
            checks["Subspace API"] = self.http(origin + "/health")
        if GATEWAY in units:
            # The dashboard socket belongs to the primary gateway itself (not the HTTP shim).
            # Native gateways use the rear admiral's home instead of the shared gateway home.
            settings = self.json_file(Path(self.config["fleetConfig"]).parent / "stargate.json") or {}
            data = settings.get("dataDirectory")
            checks["gateway endpoint"] = bool(isinstance(data, str) and data.startswith("/") and
                                             self.http("http://stargate/api/fleet", unix=Path(data) / "dashboard.sock"))
            if not checks["gateway endpoint"] and (faults[GATEWAY] is None or faults[GATEWAY].action == "restart"):
                observed = faults[GATEWAY].observed if faults[GATEWAY] else "dashboard not responding"
                if settings and (settings.get("dashboard") is not True or not isinstance(data, str)
                                 or not data.startswith("/")):
                    faults[GATEWAY] = Fault(GATEWAY, observed, "installed dashboard setting changed", "reapply")
                elif faults[GATEWAY] is None:
                    faults[GATEWAY] = Fault(GATEWAY, observed, "gateway endpoint unavailable", "restart")
            faults[GATEWAY] = self.gateway_diagnosis(faults[GATEWAY])
        if (checks.get("Subspace API") and checks.get("gateway endpoint", True)
                and (officer := self.officer(fleet, api)) is not None):
            checks["officer request"] = officer
        if PROXY in units:
            proxy = self.json_file(Path(self.config["fleetConfig"]).parent / "proxy.json") or {}
            keys = proxy.get("access", {}).get("api-keys", [])
            port = (fleet or {}).get("proxy", {}).get("port", 8317)
            checks["model proxy"] = bool(keys and re.fullmatch(r"[!-~]+", keys[0]) and
                                         self.http(f"http://127.0.0.1:{port}/v1/models",
                                                   header=f"Authorization: Bearer {keys[0]}\n"))
            if not checks["model proxy"] and faults[PROXY] is None:
                faults[PROXY] = Fault(PROXY, "model catalogue not responding", "proxy endpoint unavailable", "restart")
        checks["IRC"] = self.irc_probe(self.config["irc"])
        for name in ("IRC", "Subspace API", "officer request"):
            if checks.get(name) is False:
                faults[name] = Fault(name, "unreachable", "request did not succeed")
        return {key: fault for key, fault in faults.items() if fault}, checks

    def restart(self, unit):
        self.root(SYSTEMCTL, "reset-failed", "--", unit)
        return self.root(SYSTEMCTL, "restart", "--", unit, timeout=65).returncode == 0

    def reapply_busy(self):
        result = self.run(SYSTEMCTL, "show", "--property=ActiveState", "--value", REAPPLY, capture=True)
        return (result.stdout or "").strip() in {"active", "activating", "deactivating"}

    def reapply(self):
        # A supplied source pin wins; never fall back to another source on a mismatch. A guided
        # install without a checkout uses its deployed payload, not a freshly downloaded installer.
        component = self.config["components"]["subspace"]
        checkout, ref = component.get("checkout"), component.get("ref")
        if checkout and Path(checkout) != BOOTSTRAP.parents[1]:
            if not ref or not Path(checkout).is_absolute():
                return False
            git = ("/usr/bin/git", "-C", checkout)
            head = self.root(*git, "rev-parse", "HEAD", capture=True)
            dirty = self.root(*git, "status", "--porcelain", capture=True)
            if head.returncode or head.stdout.strip() != ref or dirty.returncode or dirty.stdout:
                return False
            installer = Path(checkout) / "subspace-installer/install.sh"
        else:
            installer = BOOTSTRAP
            if self.root("/usr/bin/cmp", "-s", installer.parent / "lib/runtime.py",
                         APP / "lib/runtime.py").returncode:
                return False
        # Do not run guided setup (it can resolve newer releases). Use installed inputs, without pruning.
        # A transient service survives a restart of the calling Engineer during activation.
        return self.root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + REAPPLY,
                         "--property=RuntimeMaxSec=600", "--property=StandardOutput=null",
                         "--property=StandardError=null", "/usr/bin/flock", "-n", "/run/subspace-setup.lock",
                         installer, "upgrade", "--config", self.config["fleetConfig"], timeout=620).returncode == 0


SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL, started INTEGER NOT NULL,
    observed TEXT NOT NULL, cause TEXT NOT NULL, action TEXT NOT NULL,
    verification TEXT, outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retry (key TEXT PRIMARY KEY, attempts INTEGER, after INTEGER, deferred INTEGER);
CREATE TABLE IF NOT EXISTS reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT DEFAULT 'queued');
CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT);
"""


class Engineer:
    def __init__(self, db, fleet, connect=irc_connection, clock=time.time, sleep=time.sleep):
        self.db, self.fleet, self.connect, self.clock, self.sleep = db, fleet, connect, clock, sleep
        db.executescript(SCHEMA)

    def start(self, fault, key):
        return self.db.execute("INSERT INTO runs (key, started, observed, cause, action, outcome) "
                               "VALUES (?, ?, ?, ?, ?, 'started')",
                               (key, int(self.clock()), fault.observed, fault.cause, fault.action)).lastrowid

    def finish(self, run, key, observed, action, faults, checks, applied):
        target = key.removeprefix("reapply:")
        remaining = faults.get(target)
        officer_failed = target == GATEWAY and checks.get("officer request") is False
        outcome = ("observed" if action == "observe" else
                   "unresolved" if remaining or officer_failed else "restored")
        after = remaining.observed if remaining else "responding"
        verification = {"checks": checks, "after": after,
                        "actionSucceeded": applied}
        label = "installer reapply" if action == "reapply" else action
        next_step = "monitor" if outcome == "restored" else (
            "check dependency" if action == "observe" else "retry after backoff; inspect if recurring")
        impact = ", ".join(name for name, ok in checks.items() if not ok)[:65] or "none observed"
        if target == GATEWAY and "officer request" not in checks:
            impact += "; officer request unverified"
        passed = ", ".join(name for name, ok in checks.items()
                           if ok and name != "fleet config" and not UNIT.fullmatch(name))[:75]
        message = (f"Engineer #{run}: {target[:75]} {observed}; {label}: {outcome} ({after}); "
                   f"passed: {passed or 'no endpoint checks'}; impact: {impact}; next: {next_step}.")
        self.db.execute("UPDATE runs SET outcome=?, verification=? WHERE id=?",
                        (outcome, json.dumps(verification), run))
        self.db.execute("INSERT INTO reports (run, message) VALUES (?, ?)", (run, message))

    def reconcile(self, faults, checks):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        with self.db:
            self.db.execute("UPDATE reports SET state='uncertain' WHERE state='sending'")
            for run, key, observed, action in self.db.execute(
                    "SELECT id, key, observed, action FROM runs WHERE outcome='started'").fetchall():
                self.finish(run, key, observed, action, faults, checks, None)
                self.db.execute("UPDATE retry SET after=max(after, ?) WHERE key=?",
                                (int(self.clock()) + 60, key))

    def novel_fault(self, fault):
        """Extension point for diagnosis without a known safe repair."""

    def attempt(self, fault, faults, checks):
        key = "reapply:" + fault.key if fault.action == "reapply" else fault.key
        now = int(self.clock())
        attempts, after, deferred = self.db.execute(
            "SELECT attempts, after, deferred FROM retry WHERE key=?", (key,)).fetchone() or (0, 0, 0)
        if fault.action == "reapply":
            # One reinstall can cover several broken units. Do not retry it under a new unit name.
            if self.db.execute("SELECT 1 FROM retry WHERE key LIKE 'reapply:%' AND key<>? AND after>?",
                               (key, now)).fetchone():
                return faults, checks
        if now < after or fault.action == "observe" and attempts:
            if fault.action != "observe" and not deferred:
                with self.db:
                    run = self.start(fault, key)
                    self.db.execute("UPDATE runs SET action='none', outcome='backoff', verification=? WHERE id=?",
                                    (json.dumps({"retryAt": after, "checks": checks}), run))
                    self.db.execute("UPDATE retry SET deferred=1 WHERE key=?", (key,))
            return faults, checks
        with self.db:
            run = self.start(fault, key)
            delay = min(3600, 60 * 2 ** min(attempts, 6))
            self.db.execute("INSERT OR REPLACE INTO retry VALUES (?, ?, ?, 0)", (key, attempts + 1, now + delay))
        applied = None
        if fault.action == "observe":
            self.novel_fault(fault)
        else:
            applied = self.fleet.reapply() if fault.action == "reapply" else self.fleet.restart(fault.key)
            # Units can start before their sockets open. Verify the actual service after a short grace period.
            if applied:
                self.sleep(2)
            faults, checks = self.fleet.scan()
        with self.db:
            self.finish(run, key, fault.observed, fault.action, faults, checks, applied)
            self.db.execute("UPDATE retry SET after=? WHERE key=?", (int(self.clock()) + delay, key))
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
        if self.fleet.reapply_busy():
            return
        faults, checks = self.fleet.scan()
        self.reconcile(faults, checks)
        # Apply configuration before restarting services that might depend on it. Re-scan after
        # each action so one repair cannot cause redundant restarts of other affected units.
        for key in sorted(faults, key=lambda key: faults[key].action != "reapply"):
            if key in faults:
                faults, checks = self.attempt(faults[key], faults, checks)
        with self.db:
            for key, after in self.db.execute("SELECT key, after FROM retry").fetchall():
                if key.removeprefix("reapply:") not in faults and int(self.clock()) >= after:
                    self.db.execute("DELETE FROM retry WHERE key=?", (key,))
            self.db.execute("INSERT OR REPLACE INTO status VALUES ('lastPass', ?)",
                            (json.dumps({"at": int(self.clock()), "checks": checks, "faults": list(faults)}),))
        if checks["IRC"]:
            self.flush()


def initial_inventory(config_path):
    """Return true once a future engineer_inventory.py integration has saved its first snapshot."""
    return False


def load_config(path):
    config = json.loads(path.read_text())
    units = config["units"]
    if (not SLUG.fullmatch(config["fleet"]) or not isinstance(units, list)
            or any(not UNIT.fullmatch(unit) for unit in units)
            or type(config["checkIntervalSeconds"]) is not int or config["checkIntervalSeconds"] < 1
            or not all(Path(config[key]).is_absolute() for key in ("stateDir", "fleetConfig", "setupInputs"))):
        raise ValueError("Invalid Engineer configuration")
    irc = config["irc"]
    if (not re.fullmatch(r"#[a-zA-Z0-9_-]{1,49}", irc["channel"])
            or not SLUG.fullmatch(irc["account"]) or type(irc["tls"]) is not bool
            or type(irc["port"]) is not int or not 1 <= irc["port"] <= 65535
            or not irc["host"] or not irc["password"]
            or ("caFile" in irc and not Path(irc["caFile"]).is_absolute())):
        raise ValueError("Invalid Engineer IRC configuration")
    config["units"] = [unit for unit in units if not unit.startswith("subspace-fleet-engineer")]
    return config


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=("run", "check", "status"))
    parser.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
    args = parser.parse_args()
    os.umask(0o077)
    config = load_config(args.config)
    directory = Path(config["stateDir"])
    database = directory / "engineer.sqlite3"
    if args.verb == "status":
        if not database.exists():
            print("No Engineer pass recorded.")
            return
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
            last = db.execute("SELECT value FROM status WHERE key='lastPass'").fetchone()
            run = db.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
            print(json.dumps({"lastPass": json.loads(last[0]) if last else None, "lastRun": run,
                              "reports": dict(db.execute("SELECT state, COUNT(*) FROM reports GROUP BY state"))}))
        return
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "check.lock").open("a") as lock, closing(sqlite3.connect(database)) as db:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                if args.verb == "check":
                    print("Engineer pass already running.")
                    return
            else:
                try:
                    engineer = Engineer(db, Fleet(config))
                    if (not db.execute("SELECT 1 FROM status WHERE key='inventory'").fetchone()
                            and initial_inventory(args.config)):
                        with db:
                            db.execute("INSERT INTO status VALUES ('inventory', '1')")
                    engineer.check()
                finally:
                    fcntl.flock(lock, fcntl.LOCK_UN)
                if args.verb == "check":
                    return
            time.sleep(config["checkIntervalSeconds"])


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
