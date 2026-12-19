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
from functools import cached_property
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
import engineer_install  # noqa: E402
import engineer_probes as probes  # noqa: E402


NFT_TABLE = "engineer_acceptance"
ENGINEER_ACCOUNT = engineer_install.USER
# The service name rendered by engineer_install.units using runtime.PREFIX.
ENGINEER_UNIT = "subspace-fleet-engineer.service"
# journald's message IDs for a unit that finished starting and for a new login session.
UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf"
SESSION_STARTED = "8d45620c1a4348dbb17410da57c60c66"
# Fixed runtime.py account and unit prefixes/names (including those in engineer_install) stay in the evidence.
FIXED = re.compile(r"ss-fleet-[a-z]+(?:-[a-z]+)*|subspace-fleet-(?:gateway-agent|gateway|dashboard|engine|engineer-daily|"
                   r"engineer-reapply|engineer|proxy|irc|web|firewall|medical|repo-refresh|crew-mapping|view|usage|"
                   r"maintenance)(?=[.@-]|\b)")
SECRET_WORDS = {"password", "passwd", "token", "secret", "key", "apikey", "credential", "credentials", "bearer"}
ASSIGNMENT = re.compile(r"(?P<key>[A-Za-z][A-Za-z0-9_-]*)(?P<sep>[\"']?\s*[:=]\s*[\"']?)(?P<value>[^\s\"',}]+)")
IP_TEXT = re.compile(r"(?<![\w.:])(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7})(?![\w.:])")


class Failure(Exception):
    """A scenario's check did not pass."""


class Skipped(Exception):
    """A scenario that has nothing to do here."""


@dataclass(frozen=True)
class Paths:
    out: Path = Path("/root/engineer-acceptance")
    marker: Path = Path("/etc/subspace-disposable")
    sudoers: Path = engineer_install.SUDOERS_D / ENGINEER_ACCOUNT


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
        self.config = engineer.load_config(probes.ETC / "engineer.json")
        self.database = self.config.state_dir / "engineer.sqlite3"
        paths.out.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.out = Path(tempfile.mkdtemp(prefix=f"{stamp}-{scenario}.", dir=paths.out))  # mode 0700
        self.run = logged_runner(run, self.out, clock)
        self.probes = probes.Probes(self.run, self.run)  # On the VM the harness runs as root.
        self.failures = []
        self.undo = ExitStack()
        self.delete_attempts = 0

    # Evidence --------------------------------------------------------------------------------------------------

    def log(self, message):
        line = f"{datetime.now(timezone.utc):%H:%M:%SZ} {message}"
        with (self.out / "log.txt").open("a") as log:
            log.write(line + "\n")

    def record(self, filename, result):
        path = self.out / filename
        path.write_text(result.stdout or "")
        path.with_suffix(".err").write_text(result.stderr or "")
        return result

    def wait_for(self, description, check):
        start = self.clock()
        self.log(f"waiting up to {self.minutes} min: {description}")
        while True:
            unmet, result = check()
            if not unmet:
                break
            if self.clock() - start >= self.minutes * 60:
                raise Failure(f"timed out: {description}; still unmet: {', '.join(unmet)}")
            self.sleep(self.poll)
        self.log(f"passed after {int(self.clock() - start)}s: {description}")
        return result

    # The Engineer's view ---------------------------------------------------------------------------------------

    def rows(self, sql, *args):
        with closing(sqlite3.connect(self.database.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            return db.execute(sql, args).fetchall()

    def last_pass(self):
        row = self.rows("SELECT value FROM status WHERE key='lastPass'")
        return json.loads(row[0]["value"]) if row else {}

    def systemctl(self, *args, **kwargs):
        return self.run(engineer.SYSTEMCTL, *args, **kwargs)

    def unit_state(self, unit, properties="ActiveState,SubState,NRestarts"):
        return self.systemctl("show", f"--property={properties}", "--", unit, capture=True)

    @cached_property
    def fleet_text(self):
        return Path(self.config.fleet_config).read_text()

    def terms(self):
        names = {socket.gethostname(), socket.getfqdn(), self.config.irc["host"], self.config.irc["account"]}
        fleet = json.loads(self.fleet_text)  # Fail closed if the source of the redaction names is unreadable.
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

    def officer_check(self):
        """Read the route once, then make the actual officer request on each verification."""
        installed = probes.fleet_input(self.fleet_text)
        if installed.enrolment or installed.agent_url:
            self.log("officer request: checking " + ("signed enrolment" if installed.enrolment else "the agent URL"))
            return lambda: self.probes.officer(installed).ok
        self.log("officer request: not applicable (no hosted API enrolment or agent URL)")
        return lambda: True

    def active(self, unit):
        return self.systemctl("is-active", "--quiet", "--", unit).returncode == 0

    def gateway_restored(self, t0, officer_ok):
        restored = self.rows("SELECT id FROM runs WHERE target=? AND started>=? AND outcome='restored'",
                             probes.GATEWAY, t0)
        return [label for label, ok in (("gateway active", self.active(probes.GATEWAY)),
                                        ("dashboard endpoint", self.probes.gateway().ok),
                                        ("officer request", officer_ok()), ("restored run", restored),
                                        ("fresh health pass", self.last_pass().get("at", 0) >= t0)) if not ok]

    def engineer_record(self):
        runs = self.rows("SELECT * FROM runs WHERE started>=? ORDER BY id", self.t0)
        reports = self.rows("SELECT reports.* FROM reports JOIN runs ON runs.id=reports.run WHERE started>=? "
                            "ORDER BY run", self.t0)
        (self.out / "engineer-runs.json").write_text(json.dumps([dict(row) for row in runs], indent=1))
        (self.out / "engineer-reports.json").write_text(json.dumps([dict(row) for row in reports], indent=1))
        (self.out / "engineer-last-pass.json").write_text(json.dumps(self.last_pass(), indent=1))
        self.record("engineer-unit.out", self.unit_state(ENGINEER_UNIT))

    # Scenarios -------------------------------------------------------------------------------------------------

    def clean_up(self, operation):
        try:
            operation()
        except (Exception, KeyboardInterrupt) as error:
            self.failure(error, prefix="cleanup: ")

    def start_gateway(self):
        if self.active(probes.GATEWAY):
            return
        if self.systemctl("start", "--", probes.GATEWAY, timeout=90).returncode:
            raise Failure("could not start the gateway during cleanup")
        self.log("cleaned up: started the gateway")

    @contextmanager
    def gateway_stopped(self):
        # Leave the restart until scenario cleanup: settings_restricted may still need to restore the file.
        with defer_interrupts():
            self.undo.callback(self.clean_up, self.start_gateway)
            stopped = self.systemctl("stop", "--", probes.GATEWAY, timeout=60, capture=True)
        if self.record("stop-gateway.out", stopped).returncode:
            raise Failure("could not stop the gateway")
        yield

    @contextmanager
    def settings_restricted(self, settings, before):
        mode, uid, gid = before

        def restore():
            if mode_owner(settings) == before:
                return
            os.chown(settings, uid, gid)
            os.chmod(settings, mode)
            self.log("cleaned up: restored the settings file's mode and owner")

        with ExitStack() as undo:
            with defer_interrupts():
                undo.callback(self.clean_up, restore)
                # The JSON stays valid, but the gateway's own account can no longer read it.
                os.chmod(settings, 0o600)
            yield

    def break_gateway(self):
        officer_ok = self.officer_check()
        settings = probes.ETC / "stargate.json"
        before = mode_owner(settings)
        self.log(f"settings before: mode {before[0]:o}, owner {before[1]}:{before[2]}")
        self.record("gateway-before.out", self.unit_state(probes.GATEWAY))

        def check():
            unmet = self.gateway_restored(self.t0, officer_ok)
            if mode_owner(settings) != before:
                unmet.append("settings mode/owner")
            return unmet, None

        with self.settings_restricted(settings, before), self.gateway_stopped():
            self.log("gateway broken and stopped; no operator action until the Engineer restores it")
            self.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request", check)

    def journal_first(self, name, *matches):
        result = self.record(name, self.run("journalctl", "-b", "-o", "json", "--no-pager", *matches, capture=True))
        for line in (result.stdout or "").splitlines():
            try:
                return int(json.loads(line)["__MONOTONIC_TIMESTAMP"])
            except (ValueError, KeyError, TypeError):
                continue
        return None

    def after_reboot(self):
        shown = engineer.flags(self.record("boot-engineer.out", self.unit_state(ENGINEER_UNIT,
                                                                                "ActiveState,UnitFileState")).stdout)
        if shown.get("ActiveState") != "active" or shown.get("UnitFileState") != "enabled":
            raise Failure(f"the Engineer is {shown.get('ActiveState')}, {shown.get('UnitFileState')} after boot")
        started = self.journal_first("journal-engineer-start.out", f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first("journal-first-login.out", f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or (login is not None and login <= started):
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway()

    def snapshot(self):
        users = [entry.pw_name for entry in pwd.getpwall()]
        units = self.systemctl("list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*", capture=True)
        if units.returncode:
            raise Failure("systemctl list-unit-files failed")
        groups = self.run("getent", "group", capture=True)
        if groups.returncode:
            raise Failure("getent group failed")
        sudo = {}
        for user in users:
            if user.startswith("ss-"):
                result = self.run("sudo", "-n", "-l", "-U", user, capture=True)
                sudo[user] = {"exitCode": result.returncode, "stdout": result.stdout}
        state = {table: dict(self.rows(f"SELECT COUNT(*) AS count, COALESCE(MAX({key}), 0) AS lastID FROM {table}")[0])
                 for table, key in (("runs", "id"), ("reports", "run"))}
        return {"users": sorted(users), "units": sorted(line.split()[0] for line in units.stdout.splitlines() if line.strip()),
                "groups": sorted(groups.stdout.splitlines()), "sudo": sudo,
                "sudoers": self.sudoers_digest(), "state": state}

    def sudoers_digest(self):
        try:
            return hashlib.sha256(self.paths.sudoers.read_bytes()).hexdigest()
        except OSError as error:
            self.log(f"the Engineer's sudoers drop-in is unreadable: {error.strerror or type(error).__name__}")
            return None

    def reinstall(self):
        before = self.snapshot()
        repair = engineer.Fleet(self.config, run=self.run).reapply()  # the installer the Engineer would use
        self.log(f"installer reapply: {repair.status.value}{f' ({repair.reason})' if repair.reason else ''}")
        after = self.snapshot()
        # The final redaction handles account names in both keys and values, retaining the Engineer's account.
        (self.out / "reinstall.json").write_text(json.dumps({"before": before, "after": after}, indent=1))
        problems = [] if repair.status is probes.RepairStatus.APPLIED else ["the installer did not complete"]
        problems += [f"the sudoers drop-in is missing {phase}" for phase, snap in (("before", before), ("after", after))
                     if snap["sudoers"] is None]
        problems += [f"duplicate {key}" for key in ("users", "units") if len(set(after[key])) != len(after[key])]
        problems += [f"{key} changed" for key in ("users", "units", "groups", "sudo", "sudoers")
                     if before[key] != after[key]]
        problems += [f"{table} went back: {before['state'][table]} -> {after['state'][table]}"
                     for table in before["state"]
                     if any(value > after["state"][table][key]
                            for key, value in before["state"][table].items())]
        if problems:
            raise Failure("; ".join(problems))
        self.log("reinstall: no duplicates, accounts, groups and sudo unchanged, Engineer state kept")

    def unblock(self):
        self.delete_attempts += 1
        result = self.record(f"nft-delete-{self.delete_attempts}.out",
                             self.run("nft", "delete", "table", "inet", NFT_TABLE, capture=True))
        if result.returncode:
            raise Failure(f"could not remove the nftables table {NFT_TABLE}: remove it by hand")
        self.log("IRC egress unblocked")

    def unblock_if_present(self):
        listed = self.run("nft", "-j", "list", "tables", capture=True)
        if listed.returncode == 0:
            try:
                tables = json.loads(listed.stdout)["nftables"]
                if not any(row.get("table", {}).get("family") == "inet"
                           and row["table"].get("name") == NFT_TABLE for row in tables):
                    return
            except (KeyError, ValueError, TypeError, AttributeError):
                pass  # State is unknown; still attempt to remove the harness's own table.
        self.unblock()

    @contextmanager
    def irc_blocked(self):
        port = self.config.irc["port"]
        rules = (f"create table inet {NFT_TABLE}\n"
                 f"add chain inet {NFT_TABLE} out {{ type filter hook output priority 0; }}\n"
                 f"add rule inet {NFT_TABLE} out meta skuid {ENGINEER_ACCOUNT} tcp dport {port} reject\n")
        with defer_interrupts():
            result = self.run("nft", "-f", "-", input=rules, capture=True)
            if not result.returncode:
                self.undo.callback(self.clean_up, self.unblock_if_present)
        self.record("nft-block.out", result)
        if result.returncode:
            raise Failure("could not install the nftables block")
        self.log(f"IRC egress blocked for {ENGINEER_ACCOUNT}")
        yield
        self.unblock()

    def queued_report(self):
        officer_ok = self.officer_check()

        def queued():
            rows = self.rows("SELECT reports.run FROM reports JOIN runs ON runs.id=reports.run WHERE "
                             "runs.target=? AND runs.started>=? AND reports.state='queued' ORDER BY reports.run LIMIT 1",
                             probes.GATEWAY, self.t0)
            return ([], rows[0]["run"]) if rows else (["queued gateway report"], None)

        with self.irc_blocked(), self.gateway_stopped():
            report_id = self.wait_for("a gateway repair report is queued while IRC is unreachable", queued)

        def delivered():
            unmet = self.gateway_restored(self.t0, officer_ok)
            if not self.rows("SELECT 1 FROM reports WHERE run=? AND state='sent'", report_id):
                unmet.append(f"report {report_id} sent")
            return unmet, None

        self.wait_for(f"report {report_id} is sent and the gateway is restored", delivered)
        if self.rows("SELECT reports.run FROM reports JOIN runs ON runs.id=reports.run "
                     "WHERE runs.started>=? AND reports.state='uncertain'", self.t0):
            raise Failure("a report is uncertain: IRC delivery could not be confirmed")
        self.log(f"report {report_id} queued, then sent, with no report left uncertain")

    def inventory(self):
        script = probes.APP / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.record("inventory.json", self.run("runuser", "-u", ENGINEER_ACCOUNT, "--", sys.executable, script,
                             "--config", probes.ETC / "engineer.json", timeout=600, capture=True))
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        self.log("inventory saved")

    # Redaction -------------------------------------------------------------------------------------------------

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
        self.t0 = int(self.clock())
        outcome = "passed"
        try:
            self.log(f"scenario {self.scenario}")
            SCENARIOS[self.scenario](self)
        except Skipped as reason:
            outcome = f"skipped: {reason}"
        except (Exception, KeyboardInterrupt) as error:
            self.failure(error)
        finally:
            try:
                self.undo.close()
            except (Exception, KeyboardInterrupt) as error:
                self.failure(error, prefix="cleanup: ")
            finally:
                captures = [self.engineer_record]
                if self.scenario in GATEWAY_SCENARIOS:
                    captures.append(lambda: self.record("gateway-after.out", self.unit_state(probes.GATEWAY)))
                for capture in captures:
                    try:
                        capture()
                    except (Exception, KeyboardInterrupt) as error:
                        self.failure(error, prefix="evidence: ")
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


SCENARIOS = {"break-gateway": Harness.break_gateway, "after-reboot": Harness.after_reboot,
             "reinstall": Harness.reinstall, "queued-report": Harness.queued_report, "inventory": Harness.inventory}
READ_ONLY = frozenset({"inventory"})
GATEWAY_SCENARIOS = frozenset({"break-gateway", "after-reboot", "queued-report"})


def main(argv=None, paths=Paths(), require_root=True, **options):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=SCENARIOS)
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--minutes", type=int, default=20)
    parser.add_argument("--keep", action="append", default=[])
    args = parser.parse_args(argv)
    if require_root and os.geteuid() != 0:
        sys.exit("engineer-acceptance: run as root on the fleet VM")
    if args.scenario not in READ_ONLY:
        if not paths.marker.exists():
            sys.exit(f"engineer-acceptance: {paths.marker} is missing: refusing to change a VM not marked disposable")
        if not args.yes:
            sys.exit(f"engineer-acceptance: {args.scenario} changes the VM: pass --yes")
    def interrupt(*_):
        raise KeyboardInterrupt

    previous = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGHUP)}
    try:
        try:
            harness = Harness(args.scenario, args.minutes, args.keep, paths, **options)
        except (OSError, TypeError, ValueError, KeyError) as error:
            print(f"engineer-acceptance: could not read Engineer settings or prepare evidence ({type(error).__name__})",
                  file=sys.stderr)
            return 1
        return harness.main()
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    sys.exit(main())
