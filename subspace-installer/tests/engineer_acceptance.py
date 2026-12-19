#!/usr/bin/env python3
"""Chief Engineer acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").

Run as root on the VM. It uses the Engineer's own installed modules from /opt/subspace-fleet/lib and reads its
state database directly. Evidence goes to /root/engineer-acceptance/<timestamp>-<scenario>.<suffix>/, redacted,
and its path is printed.

  engineer_acceptance.py break-gateway --yes [--minutes N] [--keep NAME]...
  engineer_acceptance.py after-reboot  --yes [--minutes N] [--keep NAME]...   (after the operator reboots)
  engineer_acceptance.py reinstall     --yes [--keep NAME]...
  engineer_acceptance.py queued-report --yes [--minutes N] [--keep NAME]...
  engineer_acceptance.py inventory     [--keep NAME]...

Every scenario but inventory changes the VM: it needs --yes and the marker file /etc/subspace-disposable.
--keep names a fixture account or officer that may stay in the evidence; every other one is replaced.
"""

import argparse
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import importlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

NFT_TABLE = "engineer_acceptance"
ENGINEER_ACCOUNT = "ss-fleet-engineer"
ENGINEER_UNIT = "subspace-fleet-engineer.service"
# journald's message IDs for a unit that finished starting and for a new login session.
UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf"
SESSION_STARTED = "8d45620c1a4348dbb17410da57c60c66"
# Fixed installer names that stay in the evidence even if an officer shares a word with them.
FIXED = re.compile(r"ss-fleet-[a-z]+(?:-[a-z]+)*|subspace-fleet-(?:gateway-agent|gateway|engine|engineer-daily|"
                   r"engineer-reapply|engineer|proxy|irc|web|firewall|medical|repo-refresh|crew-mapping|view|usage|"
                   r"maintenance)(?=[.@-]|\b)")
SECRET_WORDS = {"password", "passwd", "token", "secret", "key", "apikey", "credential", "credentials", "bearer"}
ASSIGNMENT = re.compile(r"(?P<key>[A-Za-z][A-Za-z0-9_-]*)(?P<sep>[\"']?\s*[:=]\s*[\"']?)(?P<value>[^\s\"',}]+)")
IP_TEXT = re.compile(r"(?<![\w.:])(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7})(?![\w.:])")


class Failure(Exception):
    """A scenario's check did not pass."""


class Skipped(Exception):
    """A scenario that has nothing to do here."""


@dataclass
class Paths:
    app: Path = Path("/opt/subspace-fleet")
    etc: Path = Path("/etc/subspace-fleet")
    out: Path = Path("/root/engineer-acceptance")
    marker: Path = Path("/etc/subspace-disposable")
    sudoers: Path = Path("/etc/sudoers.d/ss-fleet-engineer")


def command(*args, timeout=60, capture=False, input=None):
    """engineer.command's contract: never raises, 125 when the program could not run."""
    try:
        return subprocess.run([str(arg) for arg in args], timeout=timeout, check=False, input=input, text=True,
                              capture_output=True, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "", "")


def secret_key(key):
    words = re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+", key)
    return any(word.lower() in SECRET_WORDS for word in words) or key.lower() in SECRET_WORDS


def redact_text(text, names):
    """text without URL credentials, secret values, IP addresses or the given names; fixed installer names stay."""
    kept = []
    text = FIXED.sub(lambda m: kept.append(m.group(0)) or f"\0{len(kept) - 1}\0", text)
    text = re.sub(r"(?i)([a-z][a-z0-9+.-]*://)[^/@\s]+@", r"\1", text)
    text = re.sub(r"(?i)\b(bearer|basic)\s+[^\s\"']+", r"\1 <redacted>", text)
    text = ASSIGNMENT.sub(lambda m: m.group("key") + m.group("sep") + "<redacted>"
                          if secret_key(m.group("key")) else m.group(0), text)

    def address(match):
        try:
            ipaddress.ip_address(match.group(0))
        except ValueError:
            return match.group(0)
        return "<ip>"
    text = IP_TEXT.sub(address, text)
    for index, name in enumerate(sorted(names, key=len, reverse=True), 1):
        text = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(name)}(?![A-Za-z0-9_])", f"<name-{index}>", text)
    return re.sub(r"\0(\d+)\0", lambda m: kept[int(m.group(1))], text)


class Harness:
    def __init__(self, scenario, minutes, keep, paths=Paths(), run=command, clock=time.time, sleep=time.sleep,
                 poll=15):
        self.scenario, self.minutes, self.keep, self.paths = scenario, minutes, set(keep), paths
        self.run, self.clock, self.sleep, self.poll = run, clock, sleep, poll
        sys.path.insert(0, str(paths.app / "lib"))
        self.engineer = importlib.import_module("engineer")
        self.probes = importlib.import_module("engineer_probes")
        self.config = self.engineer.load_config(paths.etc / "engineer.json")
        self.database = Path(self.config["stateDir"]) / "engineer.sqlite3"
        self.gateway = self.probes.GATEWAY
        paths.out.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.out = Path(tempfile.mkdtemp(prefix=f"{stamp}-{scenario}.", dir=paths.out))  # mode 0700
        self.cleanups, self.officer_noted = [], False

    # Evidence --------------------------------------------------------------------------------------------------

    def log(self, message):
        line = f"{datetime.now(timezone.utc):%H:%M:%SZ} {message}"
        print(line, flush=True)
        with (self.out / "log.txt").open("a") as log:
            log.write(line + "\n")

    def record(self, name, *args, timeout=60):
        start = self.clock()
        result = self.run(*args, timeout=timeout, capture=True)
        (self.out / f"{name}.out").write_text((result.stdout or "") + (result.stderr or ""))
        with (self.out / "commands.tsv").open("a") as commands:
            commands.write(f"{name}\t{' '.join(map(str, args))}\texit {result.returncode}\t"
                           f"{int(self.clock() - start)}s\n")
        return result

    def wait_for(self, description, check):
        start = self.clock()
        self.log(f"waiting up to {self.minutes} min: {description}")
        while not check():
            if self.clock() - start >= self.minutes * 60:
                raise Failure(f"timed out: {description}")
            self.sleep(self.poll)
        self.log(f"passed after {int(self.clock() - start)}s: {description}")

    # The Engineer's view ---------------------------------------------------------------------------------------

    def rows(self, sql, *args):
        with closing(sqlite3.connect(self.database.as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql, args).fetchall()

    def last_pass(self):
        row = self.rows("SELECT value FROM status WHERE key='lastPass'")
        return json.loads(row[0][0]) if row else {}

    def fleet_probes(self):
        return self.probes.Probes(self.run, self.run)  # as root, the Engineer's root commands run directly

    def installed(self):
        return self.probes.fleet_input(Path(self.config["fleetConfig"]).read_text())

    def officer_ok(self):
        """A real officer request when the fleet has one (enrolled, or through the agent URL), else not applicable."""
        probe = self.fleet_probes().officer(self.installed())
        if probe is None:
            if not self.officer_noted:
                self.log("officer request: not applicable (no hosted API enrolment or agent URL)")
                self.officer_noted = True
            return True
        return probe.ok

    def active(self, unit):
        return self.run(self.engineer.SYSTEMCTL, "is-active", "--quiet", "--", unit).returncode == 0

    def gateway_restored(self, t0):
        restored = self.rows("SELECT id FROM runs WHERE target=? AND started>=? AND outcome='restored'",
                             self.gateway, t0)
        return (self.active(self.gateway) and self.fleet_probes().gateway().ok and self.officer_ok()
                and bool(restored) and self.last_pass().get("at", 0) >= t0)

    def engineer_record(self, t0):
        runs = self.rows("SELECT * FROM runs WHERE started>=? ORDER BY id", t0)
        reports = self.rows("SELECT reports.* FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? "
                            "ORDER BY run", t0)
        (self.out / "engineer-runs.json").write_text(json.dumps(runs, indent=1))
        (self.out / "engineer-reports.json").write_text(json.dumps(reports, indent=1))
        (self.out / "engineer-last-pass.json").write_text(json.dumps(self.last_pass(), indent=1))
        self.record("engineer-unit", self.engineer.SYSTEMCTL, "show", "--property=ActiveState,SubState,NRestarts",
                    "--", ENGINEER_UNIT)

    # Scenarios -------------------------------------------------------------------------------------------------

    def break_gateway(self):
        settings = self.paths.etc / "stargate.json"
        before = settings.stat()
        t0 = int(self.clock())
        self.log(f"settings before: mode {before.st_mode & 0o777:o}, owner {before.st_uid}:{before.st_gid}")
        self.record("gateway-before", self.engineer.SYSTEMCTL, "show", "--property=ActiveState,SubState,NRestarts",
                    "--", self.gateway)

        def restore():
            os.chmod(settings, before.st_mode & 0o777)
            os.chown(settings, before.st_uid, before.st_gid)
            self.run(self.engineer.SYSTEMCTL, "start", "--", self.gateway, timeout=90)
            self.log("cleaned up: restored the settings file's mode and owner and started the gateway")
        self.cleanups.append(restore)
        # The JSON stays valid, so Stargate's config check passes, but the gateway can no longer read it.
        os.chmod(settings, 0o600)
        self.record("stop-gateway", self.engineer.SYSTEMCTL, "stop", "--", self.gateway)
        self.log("gateway broken and stopped; no operator action until the Engineer restores it")
        self.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request",
                      lambda: self.gateway_restored(t0) and (settings.stat().st_mode & 0o777,
                                                             settings.stat().st_uid, settings.stat().st_gid)
                      == (before.st_mode & 0o777, before.st_uid, before.st_gid))
        self.cleanups.remove(restore)
        self.record("gateway-after", self.engineer.SYSTEMCTL, "show", "--property=ActiveState,SubState,NRestarts",
                    "--", self.gateway)
        self.engineer_record(t0)

    def journal_first(self, *matches):
        result = self.record("journal", "journalctl", "-b", "-o", "json", "--no-pager", *matches)
        for line in (result.stdout or "").splitlines():
            try:
                return int(json.loads(line)["__MONOTONIC_TIMESTAMP"])
            except (ValueError, KeyError, TypeError):
                continue
        return None

    def after_reboot(self):
        shown = self.engineer.flags(self.record("boot-engineer", self.engineer.SYSTEMCTL, "show",
                                                "--property=ActiveState,UnitFileState", "--", ENGINEER_UNIT).stdout)
        if shown.get("ActiveState") != "active" or shown.get("UnitFileState") != "enabled":
            raise Failure(f"the Engineer is {shown.get('ActiveState')}, {shown.get('UnitFileState')} after boot")
        started = self.journal_first(f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first(f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or login is not None and login <= started:
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway()

    def snapshot(self):
        users = [entry.pw_name for entry in pwd.getpwall()]
        units = self.run(self.engineer.SYSTEMCTL, "list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*",
                         capture=True).stdout.split("\n")
        state = {table: list(self.rows(f"SELECT COUNT(*), MAX({key}) FROM {table}")[0])
                 for table, key in (("runs", "id"), ("reports", "run"))}
        return {"users": sorted(users), "units": sorted(line.split()[0] for line in units if line.strip()),
                "groups": sorted(self.run("getent", "group", capture=True).stdout.splitlines()),
                "sudo": {user: self.run("sudo", "-n", "-l", "-U", user, capture=True).stdout
                         for user in users if user.startswith("ss-")},
                "sudoers": self.sudoers_digest(), "state": state}

    def sudoers_digest(self):
        try:
            return hashlib.sha256(self.paths.sudoers.read_bytes()).hexdigest()
        except OSError as error:
            self.log(f"the Engineer's sudoers drop-in is unreadable: {error.strerror or type(error).__name__}")
            return None

    def reinstall(self):
        before = self.snapshot()
        repair = self.engineer.Fleet(self.config, run=self.run).reapply()  # the installer the Engineer would use
        self.log(f"installer reapply: {repair.status.value}{f' ({repair.reason})' if repair.reason else ''}")
        after = self.snapshot()
        names = {user: f"account-{index}" for index, user in enumerate(before["sudo"], 1)}
        for phase, snap in (("before", before), ("after", after)):
            # Accounts' sudo rights go in numbered keys, so no account name reaches a key or file name.
            (self.out / f"{phase}.json").write_text(json.dumps(
                {**snap, "sudo": {names.get(user, user): rights for user, rights in snap["sudo"].items()}}, indent=1))
        problems = [] if repair.status.value == "applied" else ["the installer did not complete"]
        problems += [f"the sudoers drop-in is missing {phase}" for phase, snap in (("before", before), ("after", after))
                     if snap["sudoers"] is None]
        problems += [f"duplicate {key}" for key in ("users", "units") if len(set(after[key])) != len(after[key])]
        problems += [f"{key} changed" for key in ("users", "units", "groups", "sudo", "sudoers")
                     if before[key] != after[key]]
        problems += [f"{table} went back: {before['state'][table]} -> {after['state'][table]}"
                     for table in before["state"]
                     if any((b or 0) > (a or 0) for b, a in zip(before["state"][table], after["state"][table]))]
        if problems:
            raise Failure("; ".join(problems))
        self.log("reinstall: no duplicates, accounts, groups and sudo unchanged, Engineer state kept")

    def unblock(self):
        result = self.record("nft-delete", "nft", "delete", "table", "inet", NFT_TABLE)
        if result.returncode:
            raise Failure(f"could not remove the nftables table {NFT_TABLE}: remove it by hand")
        self.log("IRC egress unblocked")

    def queued_report(self):
        t0 = int(self.clock())
        port = self.config["irc"]["port"]
        for step in (("add", "table", "inet", NFT_TABLE),
                     ("add", "chain", "inet", NFT_TABLE, "out", "{ type filter hook output priority 0 ; }"),
                     ("add", "rule", "inet", NFT_TABLE, "out", "meta", "skuid", ENGINEER_ACCOUNT, "tcp", "dport",
                      str(port), "reject")):
            if self.record("nft-" + step[1], "nft", *step).returncode:
                raise Failure(f"nft {' '.join(step[:2])} failed")
            if step[1] == "table":
                self.cleanups.append(self.unblock)
        self.log(f"IRC egress blocked for {ENGINEER_ACCOUNT}")
        self.record("stop-gateway", self.engineer.SYSTEMCTL, "stop", "--", self.gateway)
        found = []

        def queued():
            found[:] = self.rows("SELECT reports.run FROM reports JOIN runs ON runs.id=reports.run WHERE "
                                 "runs.target=? AND started>=? AND state='queued' ORDER BY run LIMIT 1",
                                 self.gateway, t0)
            return bool(found)
        self.wait_for("a gateway repair report is queued while IRC is unreachable", queued)
        run, = found[0]
        self.cleanups.remove(self.unblock)
        self.unblock()
        self.wait_for(f"report {run} is sent and the gateway is restored", lambda: self.rows(
            "SELECT state FROM reports WHERE run=?", run) == [("sent",)] and self.gateway_restored(t0))
        if self.rows("SELECT run FROM reports WHERE run>=? AND state='uncertain'", run):
            raise Failure("a report is uncertain: it may have been sent twice")
        self.log(f"report {run} queued, then sent, with no report left uncertain")
        self.engineer_record(t0)

    def inventory(self):
        script = self.paths.app / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.record("inventory", "runuser", "-u", ENGINEER_ACCOUNT, "--", sys.executable, script,
                             "--config", self.paths.etc / "engineer.json", timeout=600)
        (self.out / "inventory.out").rename(self.out / "inventory.json")
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        self.log("inventory saved")

    # Redaction -------------------------------------------------------------------------------------------------

    def terms(self):
        names = {socket.gethostname(), socket.getfqdn(), self.config["irc"]["host"], self.config["irc"]["account"]}
        try:
            fleet = json.loads(Path(self.config["fleetConfig"]).read_text())
        except (OSError, ValueError):
            fleet = {}
        for person in [fleet.get("rearAdmiral") or {}, *(fleet.get("captains") or [])]:
            names |= {person.get(key) for key in ("id", "name", "account")}
            for key in ("crewNames", "crewIds"):
                names |= set((person.get(key) or {}).values())
        names |= set(fleet.get("operatorUsers") or []) | set((fleet.get("irc") or {}).get("allowedAccounts") or [])
        names |= {(fleet.get("irc") or {}).get("host"), urlsplit((fleet.get("api") or {}).get("url") or "").hostname}
        names |= {entry.pw_name for entry in pwd.getpwall() if entry.pw_uid >= 1000 and entry.pw_name != "nobody"
                  or entry.pw_name.startswith("ss-")}
        return {name for name in names if isinstance(name, str) and name and not name.startswith("ss-fleet-")
                and name not in self.keep | {"root", ENGINEER_ACCOUNT}}

    def finish(self, outcome):
        (self.out / "outcome.txt").write_text(outcome + "\n")
        self.log(f"{self.scenario}: {outcome}")
        names = self.terms()
        for path in self.out.rglob("*"):
            if path.is_file():
                path.write_text(redact_text(path.read_text(errors="replace"), names))
        print(f"Evidence: {self.out}")

    def main(self):
        self.log(f"scenario {self.scenario} on a disposable VM; evidence in {self.out}")
        status, outcome = 0, "passed"
        try:
            getattr(self, self.scenario.replace("-", "_"))()
        except Skipped as reason:
            outcome = f"skipped: {reason}"
        except (Failure, OSError, sqlite3.Error) as error:
            status, outcome = 1, f"failed: {error}"
            self.log(outcome)
        while self.cleanups:
            try:
                self.cleanups.pop()()
            except (Failure, OSError) as error:
                status, outcome = 1, f"failed: {error}"
                self.log(f"cleanup failed: {error}")
        self.finish(outcome)
        return status


def main(argv=None, paths=Paths(), require_root=True, **options):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=("break-gateway", "after-reboot", "reinstall", "queued-report",
                                             "inventory"))
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--minutes", type=int, default=20)
    parser.add_argument("--keep", action="append", default=[])
    args = parser.parse_args(argv)
    if require_root and os.geteuid() != 0:
        sys.exit("engineer-acceptance: run as root on the fleet VM")
    if args.scenario != "inventory":
        if not paths.marker.exists():
            sys.exit(f"engineer-acceptance: {paths.marker} is missing: refusing to change a VM not marked disposable")
        if not args.yes:
            sys.exit(f"engineer-acceptance: {args.scenario} changes the VM: pass --yes")
    return Harness(args.scenario, args.minutes, args.keep, paths, **options).main()


if __name__ == "__main__":
    sys.exit(main())
