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
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import socket
import sqlite3
import stat
import sys
import tempfile
import time
from urllib.parse import urlsplit

LIB = Path("/opt/subspace-fleet/lib") if __name__ == "__main__" else Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
import engineer  # noqa: E402
import engineer_probes as probes  # noqa: E402


SCENARIOS = {  # Method and whether the scenario requires a disposable VM and explicit confirmation.
    "break-gateway": ("break_gateway", True), "after-reboot": ("after_reboot", True),
    "reinstall": ("reinstall", True), "queued-report": ("queued_report", True), "inventory": ("inventory", False),
}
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


def mode_owner(path):
    info = path.stat()
    return stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid


@contextmanager
def defer_interrupts():
    """Let a short mutation and registration of its rollback finish before handling a signal."""
    old = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM, signal.SIGHUP})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)


def logged_runner(run, out, clock):
    def invoke(*args, **kwargs):
        started = clock()
        status = "interrupted"
        try:
            result = run(*args, **kwargs)
            status = f"exit {result.returncode}"
            return result
        finally:
            with (out / "commands.tsv").open("a") as commands:
                commands.write(f"{' '.join(map(str, args))}\t{status}\t{int(clock() - started)}s\n")
    return invoke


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
    def __init__(self, scenario, minutes, keep, paths=Paths(), run=engineer.command, clock=time.time, sleep=time.sleep,
                 poll=15):
        self.scenario, self.minutes, self.keep, self.paths = scenario, minutes, set(keep), paths
        self.clock, self.sleep, self.poll = clock, sleep, poll
        self.config = engineer.load_config(paths.etc / "engineer.json")
        self.database = self.config.state_dir / "engineer.sqlite3"
        self.gateway = probes.GATEWAY
        paths.out.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.out = Path(tempfile.mkdtemp(prefix=f"{stamp}-{scenario}.", dir=paths.out))  # mode 0700
        self.run = logged_runner(run, self.out, clock)
        self.failures, self.officer_noted = [], False

    # Evidence --------------------------------------------------------------------------------------------------

    def log(self, message):
        line = f"{datetime.now(timezone.utc):%H:%M:%SZ} {message}"
        with (self.out / "log.txt").open("a") as log:
            log.write(line + "\n")

    def record(self, name, result):
        (self.out / f"{name}.out").write_text(result.stdout or "")
        (self.out / f"{name}.err").write_text(result.stderr or "")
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
            db.row_factory = sqlite3.Row
            return db.execute(sql, args).fetchall()

    def last_pass(self):
        row = self.rows("SELECT value FROM status WHERE key='lastPass'")
        return json.loads(row[0]["value"]) if row else {}

    def fleet_probes(self):
        return probes.Probes(self.run, self.run)  # as root, the Engineer's root commands run directly

    def installed(self):
        return probes.fleet_input(Path(self.config.fleet_config).read_text())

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
        return self.run(engineer.SYSTEMCTL, "is-active", "--quiet", "--", unit).returncode == 0

    def gateway_restored(self, t0):
        restored = self.rows("SELECT id FROM runs WHERE target=? AND started>=? AND outcome='restored'",
                             self.gateway, t0)
        return (self.active(self.gateway) and self.fleet_probes().gateway().ok and self.officer_ok()
                and bool(restored) and self.last_pass().get("at", 0) >= t0)

    def engineer_record(self, t0):
        runs = self.rows("SELECT * FROM runs WHERE started>=? ORDER BY id", t0)
        reports = self.rows("SELECT reports.* FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? "
                            "ORDER BY run", t0)
        (self.out / "engineer-runs.json").write_text(json.dumps([dict(row) for row in runs], indent=1))
        (self.out / "engineer-reports.json").write_text(json.dumps([dict(row) for row in reports], indent=1))
        (self.out / "engineer-last-pass.json").write_text(json.dumps(self.last_pass(), indent=1))
        self.record("engineer-unit", self.run(engineer.SYSTEMCTL, "show", "--property=ActiveState,SubState,NRestarts",
                                             "--", ENGINEER_UNIT, capture=True))

    # Scenarios -------------------------------------------------------------------------------------------------

    def cleanup(self, stack, callback):
        @stack.callback
        def guarded():
            try:
                callback()
            except (Exception, KeyboardInterrupt) as error:
                self.failure(error, prefix="cleanup: ")

    def start_gateway(self):
        if self.run(engineer.SYSTEMCTL, "start", "--", self.gateway, timeout=90).returncode:
            raise Failure("could not start the gateway during cleanup")
        self.log("cleaned up: started the gateway")

    def gateway_state(self, phase):
        self.record(f"gateway-{phase}", self.run(engineer.SYSTEMCTL, "show", "--property=ActiveState,SubState,NRestarts",
                                                "--", self.gateway, capture=True))

    def stop_gateway(self):
        return self.run(engineer.SYSTEMCTL, "stop", "--", self.gateway, timeout=60, capture=True)

    def break_gateway(self, stack):
        settings = self.paths.etc / "stargate.json"
        mode, uid, gid = before = mode_owner(settings)
        t0 = int(self.clock())
        self.log(f"settings before: mode {mode:o}, owner {uid}:{gid}")
        self.gateway_state("before")
        restored = False

        def restore():
            if not restored:
                os.chown(settings, uid, gid)
                os.chmod(settings, mode)
                self.log("cleaned up: restored the settings file's mode and owner")

        self.cleanup(stack, lambda: None if restored else self.start_gateway())
        self.cleanup(stack, restore)
        # The JSON stays valid, so Stargate's config check passes, but the gateway can no longer read it.
        os.chmod(settings, 0o600)
        if self.record("stop-gateway", self.stop_gateway()).returncode:
            raise Failure("could not stop the gateway")
        self.log("gateway broken and stopped; no operator action until the Engineer restores it")
        self.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request",
                      lambda: self.gateway_restored(t0) and mode_owner(settings) == before)
        restored = True
        self.gateway_state("after")
        self.engineer_record(t0)

    def journal_first(self, name, *matches):
        result = self.record(name, self.run("journalctl", "-b", "-o", "json", "--no-pager", *matches, capture=True))
        for line in (result.stdout or "").splitlines():
            try:
                return int(json.loads(line)["__MONOTONIC_TIMESTAMP"])
            except (ValueError, KeyError, TypeError):
                continue
        return None

    def after_reboot(self, stack):
        shown = engineer.flags(self.record("boot-engineer", self.run(engineer.SYSTEMCTL, "show",
                                            "--property=ActiveState,UnitFileState", "--", ENGINEER_UNIT,
                                            capture=True)).stdout)
        if shown.get("ActiveState") != "active" or shown.get("UnitFileState") != "enabled":
            raise Failure(f"the Engineer is {shown.get('ActiveState')}, {shown.get('UnitFileState')} after boot")
        started = self.journal_first("journal-engineer-start", f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first("journal-first-login", f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or (login is not None and login <= started):
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway(stack)

    def snapshot(self):
        users = [entry.pw_name for entry in pwd.getpwall()]
        units = self.run(engineer.SYSTEMCTL, "list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*",
                         capture=True).stdout.split("\n")
        state = {table: dict(self.rows(f"SELECT COUNT(*) AS count, MAX({key}) AS lastID FROM {table}")[0])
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

    def reinstall(self, _stack):
        before = self.snapshot()
        repair = engineer.Fleet(self.config, run=self.run).reapply()  # the installer the Engineer would use
        self.log(f"installer reapply: {repair.status.value}{f' ({repair.reason})' if repair.reason else ''}")
        after = self.snapshot()
        for phase, snap in (("before", before), ("after", after)):
            # The final redaction handles account names in both keys and values, retaining the Engineer's account.
            (self.out / f"{phase}.json").write_text(json.dumps(snap, indent=1))
        problems = [] if repair.status.value == "applied" else ["the installer did not complete"]
        problems += [f"the sudoers drop-in is missing {phase}" for phase, snap in (("before", before), ("after", after))
                     if snap["sudoers"] is None]
        problems += [f"duplicate {key}" for key in ("users", "units") if len(set(after[key])) != len(after[key])]
        problems += [f"{key} changed" for key in ("users", "units", "groups", "sudo", "sudoers")
                     if before[key] != after[key]]
        problems += [f"{table} went back: {before['state'][table]} -> {after['state'][table]}"
                     for table in before["state"]
                     if any((value or 0) > (after["state"][table][key] or 0)
                            for key, value in before["state"][table].items())]
        if problems:
            raise Failure("; ".join(problems))
        self.log("reinstall: no duplicates, accounts, groups and sudo unchanged, Engineer state kept")

    def unblock(self):
        result = self.record("nft-delete", self.run("nft", "delete", "table", "inet", NFT_TABLE, capture=True))
        if result.returncode:
            raise Failure(f"could not remove the nftables table {NFT_TABLE}: remove it by hand")
        self.log("IRC egress unblocked")

    def queued_report(self, stack):
        t0 = int(self.clock())
        port = self.config.irc["port"]
        rules = (f"create table inet {NFT_TABLE}\n"
                 f"add chain inet {NFT_TABLE} out {{ type filter hook output priority 0; }}\n"
                 f"add rule inet {NFT_TABLE} out meta skuid {ENGINEER_ACCOUNT} tcp dport {port} reject\n")
        blocked = False

        def unblock():
            nonlocal blocked
            if blocked:
                self.unblock()
                blocked = False

        with defer_interrupts():
            result = self.run("nft", "-f", "-", input=rules, capture=True)
            blocked = not result.returncode
            self.cleanup(stack, unblock)
        self.record("nft-block", result)
        if not blocked:
            raise Failure("could not install the nftables block")
        self.log(f"IRC egress blocked for {ENGINEER_ACCOUNT}")
        restored = False
        with defer_interrupts():
            stopped = self.stop_gateway()
            self.cleanup(stack, lambda: None if restored else self.start_gateway())
        if self.record("stop-gateway", stopped).returncode:
            raise Failure("could not stop the gateway")
        found = []

        def queued():
            found[:] = self.rows("SELECT reports.run FROM reports JOIN runs ON runs.id=reports.run WHERE "
                                 "runs.target=? AND started>=? AND state='queued' ORDER BY run LIMIT 1",
                                 self.gateway, t0)
            return bool(found)
        self.wait_for("a gateway repair report is queued while IRC is unreachable", queued)
        run = found[0]["run"]
        unblock()
        self.wait_for(f"report {run} is sent and the gateway is restored", lambda: [row["state"] for row in self.rows(
            "SELECT state FROM reports WHERE run=?", run)] == ["sent"] and self.gateway_restored(t0))
        restored = True
        if self.rows("SELECT run FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? AND state='uncertain'", t0):
            raise Failure("a report is uncertain: IRC delivery could not be confirmed")
        self.log(f"report {run} queued, then sent, with no report left uncertain")
        self.engineer_record(t0)

    def inventory(self, _stack):
        script = self.paths.app / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.record("inventory", self.run("runuser", "-u", ENGINEER_ACCOUNT, "--", sys.executable, script,
                             "--config", self.paths.etc / "engineer.json", timeout=600, capture=True))
        (self.out / "inventory.out").rename(self.out / "inventory.json")
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        self.log("inventory saved")

    # Redaction -------------------------------------------------------------------------------------------------

    def terms(self):
        names = {socket.gethostname(), socket.getfqdn(), self.config.irc["host"], self.config.irc["account"]}
        try:
            fleet = json.loads(Path(self.config.fleet_config).read_text())
        except (OSError, ValueError):
            fleet = {}
        for person in [fleet.get("rearAdmiral") or {}, *(fleet.get("captains") or [])]:
            names |= {person.get(key) for key in ("id", "name", "account")}
            for key in ("crewNames", "crewIds"):
                names |= set((person.get(key) or {}).values())
        names |= set(fleet.get("operatorUsers") or []) | set((fleet.get("irc") or {}).get("allowedAccounts") or [])
        names |= {(fleet.get("irc") or {}).get("host"), urlsplit((fleet.get("api") or {}).get("url") or "").hostname}
        names |= {entry.pw_name for entry in pwd.getpwall() if (entry.pw_uid >= 1000 and entry.pw_name != "nobody")
                  or entry.pw_name.startswith("ss-")}
        return {name for name in names if isinstance(name, str) and name and not name.startswith("ss-fleet-")
                and name not in self.keep | {"root", ENGINEER_ACCOUNT}}

    def finish(self, outcome):
        result = self.out / "outcome.txt"
        result.write_text(outcome + "\n")
        self.log(f"{self.scenario}: {outcome}")
        names = self.terms()
        for path in self.out.rglob("*"):
            if path.is_file():
                path.write_text(redact_text(path.read_text(errors="replace"), names))
        print(f"{self.scenario}: {result.read_text().strip()}")
        print(f"Evidence: {self.out}")

    def failure(self, error, prefix=""):
        reason = "interrupted" if isinstance(error, KeyboardInterrupt) else (
            str(error) if isinstance(error, Failure) else type(error).__name__)
        self.failures.append(prefix + reason)

    def main(self):
        stack = ExitStack()
        outcome = "passed"
        try:
            self.log(f"scenario {self.scenario}")
            method, _ = SCENARIOS[self.scenario]
            getattr(self, method)(stack)
        except Skipped as reason:
            outcome = f"skipped: {reason}"
        except (Exception, KeyboardInterrupt) as error:
            self.failure(error)
        finally:
            try:
                stack.close()
            except (Exception, KeyboardInterrupt) as error:
                self.failure(error, prefix="cleanup: ")
            finally:
                try:
                    self.finish(f"failed: {'; '.join(self.failures)}" if self.failures else outcome)
                except (Exception, KeyboardInterrupt) as error:
                    self.failure(error, prefix="redaction: ")
                    try:
                        shutil.rmtree(self.out)
                    except (OSError, KeyboardInterrupt):
                        print("Could not remove private acceptance evidence.", file=sys.stderr)
                    print("Acceptance evidence withheld: redaction failed.", file=sys.stderr)
        return int(bool(self.failures))


def main(argv=None, paths=Paths(), require_root=True, **options):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=SCENARIOS)
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--minutes", type=int, default=20)
    parser.add_argument("--keep", action="append", default=[])
    args = parser.parse_args(argv)
    if require_root and os.geteuid() != 0:
        sys.exit("engineer-acceptance: run as root on the fleet VM")
    if SCENARIOS[args.scenario][1]:
        if not paths.marker.exists():
            sys.exit(f"engineer-acceptance: {paths.marker} is missing: refusing to change a VM not marked disposable")
        if not args.yes:
            sys.exit(f"engineer-acceptance: {args.scenario} changes the VM: pass --yes")
    def interrupt(*_):
        raise KeyboardInterrupt

    previous = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGHUP)}
    try:
        return Harness(args.scenario, args.minutes, args.keep, paths, **options).main()
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    sys.exit(main())
