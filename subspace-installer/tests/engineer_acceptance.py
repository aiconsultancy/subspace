#!/usr/bin/env python3
"""Chief Engineer acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").

Run as root on the VM. It uses the Engineer's own installed modules and opens its journal read-only.
Evidence goes to /root/engineer-acceptance/<timestamp>-<scenario>.<suffix>/, redacted,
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
from collections.abc import Callable
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

try:
    lib = Path(__file__).resolve().parents[1] / "lib"
    if __name__ == "__main__":
        # Use the source model only to locate the installation, never as a fallback for installed modules.
        lib = runpy.run_path(str(lib / "engineer_model.py"))["APP"] / "lib"
    sys.path.insert(0, str(lib))
    import engineer_model as model
    # Installed libraries older than this harness lack these, and the harness asks for a reinstall instead.
    from engineer_model import LastPass, OfficerRoute, ReportState
    import engineer
    from engineer_install import SUDOERS_D, USER as ENGINEER_ACCOUNT
    from engineer_journal import Journal
    import engineer_probes as probes
except ImportError:
    if __name__ != "__main__":
        raise
    sys.exit("engineer-acceptance: missing or outdated Engineer libraries; reinstall the fleet before retrying")


NFT_TABLE = "engineer_acceptance"
ENGINEER_UNIT = model.ENGINEER_SERVICE
INSTALLER_BUSY = "the installer is busy; retry after it exits"
# journald's message IDs for a unit that finished starting and for a new login session.
UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf"
SESSION_STARTED = "8d45620c1a4348dbb17410da57c60c66"
# Only exact installer identifiers may bypass name redaction, never a name sharing their prefix.
FIXED_NAMES = {"root", ENGINEER_ACCOUNT, "ss-fleet-repos", "ss-fleet-gateway", "ss-fleet-proxy",
               model.GATEWAY, model.PROXY, model.REAPPLY, ENGINEER_UNIT, model.DAILY_CHECK, model.DAILY_TIMER,
               "subspace-fleet-dashboard.service"}
FIXED = re.compile(r"(?<![\w@.-])(?:" + "|".join(map(re.escape, sorted(FIXED_NAMES))) + r")(?![\w@.-])")
EVIDENCE_CHECKS = FIXED_NAMES | {model.CONFIG, model.INSTALLER, model.INSTALLER_CHECK, model.GATEWAY_CHECK,
                                model.PROXY_CHECK, model.API_CHECK, model.OFFICER_CHECK, model.IRC_CHECK}
PUBLIC_SOURCES = {"subspace": "aiconsultancy/subspace", "stargate": "aiconsultancy/stargate", "irc": "aiconsultancy/subspace"}
SECRET_WORDS = {"password", "passwd", "token", "secret", "key", "apikey", "credential", "credentials", "bearer"}
ASSIGNMENT = re.compile(r'''\b(?P<key>[A-Za-z][A-Za-z0-9_-]*)["']?\s*[:=]\s*''')
VALUE = re.compile(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'}]+''')
IP_TEXT = re.compile(r"(?<![\w.:])(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7})(?![\w.:])")


class Failure(Exception):
    """A scenario's check did not pass."""


class Skipped(Exception):
    """A scenario that has nothing to do here."""


@dataclass(frozen=True)
class Paths:
    out: Path = Path("/root/engineer-acceptance")
    marker: Path = Path("/etc/subspace-disposable")
    sudoers: Path = SUDOERS_D / ENGINEER_ACCOUNT


def mode_owner(path):
    info = path.stat()
    return stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid


@contextmanager
def defer_interrupts():
    """Defer handled signals while arming cleanup; SIGKILL cannot be deferred."""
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


def redact_text(text, names, literals=()):
    """text without URL credentials, secret values, IP addresses or the given names; fixed installer names stay."""
    parts, end = [], 0
    for key in ASSIGNMENT.finditer(text):
        if key.start() >= end and secret_key(key["key"]) and (value := VALUE.match(text, key.end())):
            quote = value[0][0] if value[0][0] in "\"'" else ""
            parts.extend((text[end:value.start()], quote + "<redacted>" + quote))
            end = value.end()
    text = "".join((*parts, text[end:]))
    for literal in filter(None, literals):
        text = text.replace(literal, "<redacted>")
    kept = []
    text = FIXED.sub(lambda m: kept.append(m.group(0)) or f"\0{len(kept) - 1}\0", text)
    text = re.sub(r"(?i)([a-z][a-z0-9+.-]*://)[^/@\s]+@", r"\1", text)
    text = re.sub(r"(?i)\b(bearer|basic)\s+[^\s\"']+", r"\1 <redacted>", text)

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


class Evidence:
    """A scenario's evidence folder under root: it records, captures once more with on_close(evidence) at the end,
    redacts everything with terms() and removes the folder if redaction fails. Signals cannot cut that short."""

    def __init__(self, root, scenario, terms, on_close, run, clock):
        self.root, self.scenario, self.terms, self.on_close = root, scenario, terms, on_close
        self.command, self.clock = run, clock
        self.failures = []

    def __enter__(self):
        self.root.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        self.out = Path(tempfile.mkdtemp(prefix=f"{stamp}-{self.scenario}.", dir=self.root))
        self.run = logged_runner(self.command, self.out, self.clock)
        return self

    def __exit__(self, kind, error, _traceback):
        # A second signal must not leave captured evidence unredacted.
        with defer_interrupts():
            outcome = "passed"
            if isinstance(error, Skipped):
                outcome = f"skipped: {error}"
            elif error is not None:
                self.failure(error)
            self.guarded(lambda: self.on_close(self), "evidence: ")
            message = f"failed: {'; '.join(self.failures)}" if self.failures else outcome
            ready = self.guarded(lambda: self.finish(message), "redaction: ")
            if not ready:
                if not self.guarded(lambda: shutil.rmtree(self.out), "redaction cleanup: "):
                    print("Could not remove private acceptance evidence.", file=sys.stderr)
                print("Acceptance evidence withheld: redaction failed.", file=sys.stderr)
        if ready:
            print(f"{self.scenario}: {(self.out / 'outcome.txt').read_text().strip()}")
            print(f"Evidence: {self.out}")
        return isinstance(error, (Exception, KeyboardInterrupt))

    def guarded(self, operation, prefix):
        try:
            operation()
            return True
        except (Exception, KeyboardInterrupt) as error:
            self.failure(error, prefix)
            return False

    def failure(self, error, prefix=""):
        reason = "interrupted" if isinstance(error, KeyboardInterrupt) else (
            str(error) if isinstance(error, Failure) else type(error).__name__)
        self.failures.append(prefix + reason)

    def log(self, message):
        line = f"{datetime.now(timezone.utc):%H:%M:%SZ} {message}"
        with (self.out / "log.txt").open("a") as log:
            log.write(line + "\n")

    def record(self, filename, result):
        path = self.out / filename
        path.write_text(result.stdout or "")
        path.with_suffix(".err").write_text(result.stderr or "")
        return result

    def finish(self, outcome):
        result = self.out / "outcome.txt"
        result.write_text(outcome + "\n")
        self.log(f"{self.scenario}: {outcome}")
        names, literals = self.terms()
        for path in self.out.rglob("*"):
            if path.is_file():
                path.write_text(redact_text(path.read_text(errors="replace"), names, literals))


def unit_state(run, unit, properties="ActiveState,SubState,NRestarts"):
    return run(engineer.SYSTEMCTL, "show", f"--property={properties}", "--", unit, capture=True)


def redaction_terms(config, keep):
    """(names, literal secrets) to redact: this VM's and the fleet's names, people's accounts and the Engineer's IRC
    password, read when evidence is redacted, never cached. Fixed installer names and keep stay."""
    names = {socket.gethostname(), socket.getfqdn(), config.irc.host, config.irc.account}
    fleet = json.loads(Path(config.fleet_config).read_text())  # Fail closed if the source is unreadable.
    for person in [fleet.get("rearAdmiral") or {}, *(fleet.get("captains") or [])]:
        names |= {person.get(key) for key in ("id", "name", "account")}
        for key in ("crewNames", "crewIds"):
            names |= set((person.get(key) or {}).values())
    names |= set(fleet.get("operatorUsers") or []) | set((fleet.get("irc") or {}).get("allowedAccounts") or [])
    names |= {(fleet.get("irc") or {}).get("host"), urlsplit((fleet.get("api") or {}).get("url") or "").hostname}
    names |= {entry.pw_name for entry in pwd.getpwall() if (entry.pw_uid >= 1000 and entry.pw_name != "nobody")
              or entry.pw_name.startswith("ss-")}
    names = {name for name in names if isinstance(name, str) and name and name not in set(keep) | FIXED_NAMES}
    return names, (config.irc.password,)


def source_evidence(settings):
    """Classify installed source choices without exporting paths, repository names or credentials."""
    components = settings["components"]
    pins, custom = {}, set()
    unknown = False
    for name, public in PUBLIC_SOURCES.items():
        if name == "irc" and name not in components:
            continue  # Remote IRC has no installed compose pin.
        component = components.get(name, {})
        ref = component.get("ref")
        pins[name] = ref if isinstance(ref, str) and re.fullmatch(r"[0-9a-f]{40}", ref) else None
        repo = component.get("repo")
        if not repo:
            unknown = True
        elif repo.rstrip("/").removesuffix(".git").lower() != f"https://github.com/{public}":
            custom.add(name)
    private_pin = bool(settings.get("deploymentRepositoryUrl"))
    kind = ("mixed" if custom and (private_pin or custom != {"stargate"}) else "fork" if custom else
            "private-pin" if private_pin else "unknown" if unknown else "OSS")
    return {"classification": kind, "pins": pins}


def observed_checks(checks):
    return {key: value for key, value in (checks or {}).items() if key in EVIDENCE_CHECKS and type(value) is bool}


def record_engineer(evidence, config, checkpoint):
    """Capture only recognised check names, enumerated outcomes and journal IDs, not journal messages."""
    for filename, unit in (("engineer-unit.out", ENGINEER_UNIT), ("gateway-after.out", model.GATEWAY)):
        evidence.guarded(lambda: evidence.record(filename, unit_state(evidence.run, unit)), "evidence: ")
    with Journal.read_only(config.database) as journal:
        runs, reports = [], []
        for row in journal.runs_after(checkpoint):
            verification = row["verification"]
            runs.append({"id": row["id"], "started": row["started"] if type(row["started"]) is int else None,
                         "action": model.Action(row["action"]).value, "outcome": model.Outcome(row["outcome"]).value,
                         "target": row["target"] if row["target"] in EVIDENCE_CHECKS else "<other target>",
                         "checks": observed_checks(verification.get("checks") if isinstance(verification, dict) else None)})
            if (state := journal.report_state(row["id"])) is not None:
                reports.append({"run": row["id"], "state": state.value})
        last_pass = LastPass.from_status(journal.status("lastPass"))
        summary = ({"at": last_pass.at, "lastRunID": last_pass.run_id, "deferred": last_pass.deferred is not None,
                    "checks": observed_checks(last_pass.checks)} if last_pass else {})
        for name, value in (("runs", runs), ("reports", reports), ("last-pass", summary)):
            (evidence.out / f"engineer-{name}.json").write_text(json.dumps(value, indent=1))


def reinstall_problems(before, after, repair) -> list[str]:
    problems = []
    if repair.status is model.RepairStatus.BUSY:
        problems.append(INSTALLER_BUSY)
    elif repair.status is not model.RepairStatus.APPLIED:
        problems.append("the installer did not complete")
    problems += [f"the sudoers drop-in is missing {phase}" for phase, snap in (("before", before), ("after", after))
                 if snap["sudoers"] is None]
    if len(set(after["users"])) != len(after["users"]):
        problems.append("duplicate users")
    problems += [f"{key} changed" for key in ("users", "units", "groups", "sudo") if before[key] != after[key]]
    if None not in (before["sudoers"], after["sudoers"]) and before["sudoers"] != after["sudoers"]:
        problems.append("sudoers changed")
    problems += [f"{table} went back: {before['state'][table]} -> {after['state'][table]}"
                 for table in before["state"]
                 if any(value > after["state"][table][key] for key, value in before["state"][table].items())]
    return problems


class Harness:
    """A scenario's steps on the VM, recording into an open Evidence."""

    def __init__(self, evidence, config, minutes, paths=Paths(), clock=time.time, sleep=time.sleep, poll=15):
        self.evidence, self.config, self.minutes, self.paths = evidence, config, minutes, paths
        self.clock, self.sleep, self.poll = clock, sleep, poll
        self.run = evidence.run
        self.fleet = engineer.Fleet(config, run=self.run)
        self.probes = probes.Probes(self.run)  # On the VM the harness runs as root.
        self.logout_at = None

    def wait_for(self, description, check):
        """Poll a check returning (unmet, found); return found once nothing remains unmet."""
        start = self.clock()
        self.evidence.log(f"waiting up to {self.minutes} min: {description}")
        while True:
            unmet, found = check()
            if not unmet:
                self.evidence.log(f"passed after {int(self.clock() - start)}s: {description}")
                return found
            if self.clock() - start >= self.minutes * 60:
                raise Failure(f"timed out: {description}; still unmet: {', '.join(unmet)}")
            self.sleep(self.poll)

    # The Engineer's view ---------------------------------------------------------------------------------------

    def officer_check(self):
        """Read the route once, then make the actual officer request on each verification."""
        installed = probes.fleet_input(Path(self.config.fleet_config).read_text())
        route: OfficerRoute | None = probes.officer_route(installed)
        if route is None:
            self.evidence.log("officer request: not applicable")
            return lambda: True
        label = "signed enrolment" if route is OfficerRoute.ENROLMENT else "the agent URL"
        self.evidence.log(f"officer request: checking {label}")
        probe = probes.Probes(engineer.Fleet(self.config, run=self.as_engineer).root)
        return lambda: probe.officer(installed).ok

    def as_engineer(self, *args, **kwargs):
        return self.run("/usr/sbin/runuser", "-u", ENGINEER_ACCOUNT, "--", *args, **kwargs)

    def active(self, unit):
        return self.run(engineer.SYSTEMCTL, "is-active", "--quiet", "--", unit).returncode == 0

    def journal(self):
        return Journal.read_only(self.config.database)

    def gateway_restored(self, journal, officer_ok, checkpoint):
        self.verify_logged_out()
        active, dashboard, officer = self.active(model.GATEWAY), self.probes.gateway().ok, officer_ok()
        restored = journal.runs_after(checkpoint, target=model.GATEWAY, outcome=model.Outcome.RESTORED)
        try:
            last_pass = LastPass.from_status(journal.status("lastPass"))
        except ValueError as error:
            raise Failure("the Engineer's lastPass is malformed") from error
        healthy = bool(restored and last_pass is not None and last_pass.healthy(model.GATEWAY, restored[-1]["id"]))
        return [label for label, ok in (("gateway active", active), ("dashboard endpoint", dashboard),
                                        ("officer request", officer), ("restored run", restored),
                                        ("fresh health pass", healthy)) if not ok]

    # Scenarios -------------------------------------------------------------------------------------------------

    def sessions_absent(self):
        result = self.run("/usr/bin/loginctl", "list-sessions", "--no-legend", "--no-pager", timeout=30, capture=True)
        if result.returncode:
            raise Failure("could not verify login-session absence")
        return not (result.stdout or "").strip()  # Any non-empty row means a session or unknown output.

    def wait_logged_out(self):
        def absent():
            before = time.monotonic_ns() // 1000
            return ([], before) if self.sessions_absent() else (["all login sessions closed"], None)

        self.logout_at = self.wait_for("the operator logs out", absent)
        self.verify_logged_out()

    def verify_logged_out(self):
        if self.logout_at is None:
            return
        if not self.sessions_absent() or self.journal_first("journal-recovery-login.out", f"MESSAGE_ID={SESSION_STARTED}",
                                                         earliest=self.logout_at) is not None:
            raise Failure("a login session appeared during gateway recovery")
        self.evidence.log("verified: no login sessions during gateway recovery")

    @contextmanager
    def health_gate(self):
        # Open the running Engineer's lock read-only: do not create a root-owned lock in its state directory.
        with (self.config.state_dir / "check.lock").open("rb") as lock:
            def available():
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return ["Engineer health pass finished"], None
                return [], None

            self.wait_for("the current Engineer pass finishes", available)
            yield

    def start_gateway(self):
        if self.active(model.GATEWAY):
            return
        if self.run(engineer.SYSTEMCTL, "start", "--", model.GATEWAY, timeout=90).returncode:
            raise Failure("could not start the gateway during cleanup")
        self.evidence.log("cleaned up: started the gateway")

    def stop_gateway(self):
        stopped = self.run(engineer.SYSTEMCTL, "stop", "--", model.GATEWAY, timeout=60, capture=True)
        if self.evidence.record("stop-gateway.out", stopped).returncode:
            raise Failure("could not stop the gateway")

    @contextmanager
    def gateway_stopped(self, break_=nullcontext()):
        """Yield the pre-fault run ID and undo the break before any fallback start."""
        if self.logout_at is None:
            self.wait_logged_out()
        with ExitStack() as undo:
            with self.health_gate():
                self.verify_logged_out()
                with self.journal() as journal:
                    broken_at = journal.last_run_id()
                with defer_interrupts():
                    undo.callback(self.evidence.guarded, self.start_gateway, "cleanup: ")
                    undo.enter_context(break_)
                    self.stop_gateway()
            yield broken_at

    @contextmanager
    def settings_unreadable(self, path, before):
        self.evidence.log(f"settings before: mode {before[0]:o}, owner {before[1]}:{before[2]}")

        def restore():
            if mode_owner(path) != before:
                mode, uid, gid = before
                os.chown(path, uid, gid)
                os.chmod(path, mode)
                self.evidence.log("cleaned up: restored the settings file's mode and owner")

        try:
            os.chmod(path, 0o600)
            yield before
        finally:
            self.evidence.guarded(restore, "cleanup: ")

    def break_gateway(self):
        officer_ok = self.officer_check()
        settings = model.ETC / "stargate.json"
        self.evidence.record("gateway-before.out", unit_state(self.run, model.GATEWAY))

        def check(broken_at, before):
            with self.journal() as journal:
                unmet = self.gateway_restored(journal, officer_ok, broken_at)
            if mode_owner(settings) != before:
                unmet.append("settings mode/owner")
            return unmet, None

        before = mode_owner(settings)
        with self.gateway_stopped(self.settings_unreadable(settings, before)) as broken_at:
            self.evidence.log("gateway broken and stopped; no operator action until the Engineer restores it")
            self.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request",
                          lambda: check(broken_at, before))

    def journal_first(self, name, *matches, earliest=0):
        try:
            result = self.run("/usr/bin/journalctl", "-b", "-o", "json", "--no-pager", "--output-fields=__MONOTONIC_TIMESTAMP",
                              *matches, timeout=30, capture=True)
        except subprocess.TimeoutExpired as error:
            raise Failure("journal query timed out") from error
        if result.returncode:
            raise Failure(f"journal query failed (exit {result.returncode})")
        try:
            times = [int(json.loads(line)["__MONOTONIC_TIMESTAMP"]) for line in (result.stdout or "").splitlines()]
        except (ValueError, KeyError, TypeError) as error:
            raise Failure("journal query returned an invalid timestamp") from error
        first = min((value for value in times if value >= earliest), default=None)
        (self.evidence.out / name).write_text(f"{first if first is not None else 'none'}\n")
        return first

    def after_reboot(self):
        result = unit_state(self.run, ENGINEER_UNIT, "ActiveState,UnitFileState")
        shown = engineer.flags(self.evidence.record("boot-engineer.out", result).stdout)
        if shown.get("ActiveState") != "active" or shown.get("UnitFileState") != "enabled":
            raise Failure(f"the Engineer is {shown.get('ActiveState')}, {shown.get('UnitFileState')} after boot")
        started = self.journal_first("journal-engineer-start.out", f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first("journal-first-login.out", f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or (login is not None and login <= started):
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.evidence.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway()

    def snapshot(self):
        users = [entry.pw_name for entry in pwd.getpwall()]
        units = self.run(engineer.SYSTEMCTL, "list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*",
                         capture=True)
        if units.returncode:
            raise Failure("systemctl list-unit-files failed")
        groups = self.run("/usr/bin/getent", "group", capture=True)
        if groups.returncode:
            raise Failure("getent group failed")
        sudo = {}
        for user in users:
            if user.startswith("ss-"):
                result = self.run(*engineer.SUDO, "-l", "-U", user, capture=True)
                sudo[user] = {"exitCode": result.returncode, "stdout": result.stdout}
        with self.journal() as journal:
            state = journal.totals()
        unit_states = dict(line.split()[:2] for line in units.stdout.splitlines() if line.strip())
        return {"users": sorted(users), "units": unit_states,
                "groups": sorted(groups.stdout.splitlines()), "sudo": sudo,
                "sudoers": self.sudoers_digest(), "state": state}

    def sudoers_digest(self):
        try:
            return hashlib.sha256(self.paths.sudoers.read_bytes()).hexdigest()
        except OSError as error:
            self.evidence.log(f"the Engineer's sudoers drop-in is unreadable: {error.strerror or type(error).__name__}")
            return None

    def reinstall(self):
        before = self.snapshot()
        # The final redaction handles account names in both keys and values, retaining the Engineer's account.
        evidence = self.evidence.out / "reinstall.json"
        evidence.write_text(json.dumps({"before": before}, indent=1))
        lock = engineer.installer_gate(self.fleet)
        if lock is model.LockState.HELD:
            raise Failure(INSTALLER_BUSY)
        if lock is model.LockState.UNKNOWN:
            raise Failure("could not check the installer locks")
        repair = self.fleet.reapply()
        self.evidence.log(f"installer reapply: {repair.status.value}{f' ({repair.reason})' if repair.reason else ''}")
        after = self.snapshot()
        evidence.write_text(json.dumps({"before": before, "after": after}, indent=1))
        if problems := reinstall_problems(before, after, repair):
            raise Failure("; ".join(problems))
        self.evidence.log("reinstall: no duplicate users, accounts, groups and sudo unchanged, Engineer state kept")

    def unblock(self):
        result = self.run("/usr/sbin/nft", "delete", "table", "inet", NFT_TABLE, capture=True)
        if self.evidence.record("nft-delete.out", result).returncode:
            raise Failure(f"could not remove the nftables table {NFT_TABLE}: remove it by hand")
        self.evidence.log("IRC egress unblocked")

    @contextmanager
    def irc_blocked(self):
        port = self.config.irc.port
        rules = (f"create table inet {NFT_TABLE}\n"
                 f"add chain inet {NFT_TABLE} out {{ type filter hook output priority 0; }}\n"
                 f"add rule inet {NFT_TABLE} out meta skuid {ENGINEER_ACCOUNT} tcp dport {port} reject\n")
        with ExitStack() as undo:
            with defer_interrupts():
                result = self.run("/usr/sbin/nft", "-f", "-", input=rules, capture=True)
                if not result.returncode:
                    undo.callback(self.evidence.guarded, self.unblock, "cleanup: ")
            self.evidence.record("nft-block.out", result)
            if result.returncode:
                raise Failure("could not install the nftables block")
            self.evidence.log(f"IRC egress blocked for {ENGINEER_ACCOUNT}")
            yield

    def queued_report(self):
        officer_ok = self.officer_check()

        def queued(broken_at):
            self.verify_logged_out()
            with self.journal() as journal:
                restored = journal.runs_after(broken_at, target=model.GATEWAY, outcome=model.Outcome.RESTORED)
                if restored and journal.report_state(restored[-1]["id"]) is ReportState.QUEUED:
                    return [], restored[-1]["id"]
            return ["queued report for a restored gateway run"], None

        def delivered(report_id, broken_at):
            with self.journal() as journal:
                unmet = self.gateway_restored(journal, officer_ok, broken_at)
                state = journal.report_state(report_id)
            if state is ReportState.UNCERTAIN:
                raise Failure("a report is uncertain: IRC delivery could not be confirmed")
            if state is not ReportState.SENT:
                unmet.append(f"report {report_id} sent")
            return unmet, None

        def uncertain_ids():
            with self.journal() as journal:
                return journal.report_ids(state=ReportState.UNCERTAIN)

        with ExitStack() as gateway:
            self.wait_logged_out()
            uncertain_before = uncertain_ids()
            with self.irc_blocked():
                broken_at = gateway.enter_context(self.gateway_stopped())
                report_id = self.wait_for("the gateway restoration report is queued while IRC is unreachable",
                                          lambda: queued(broken_at))

            self.wait_for(f"report {report_id} is sent and the gateway is restored", lambda: delivered(report_id, broken_at))
            if uncertain_ids() - uncertain_before:
                raise Failure("a report is uncertain: IRC delivery could not be confirmed")
        self.evidence.log(f"report {report_id} queued, then sent, with no new uncertain reports")

    def inventory(self):
        script = model.APP / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.evidence.record("inventory.json", self.as_engineer("/usr/bin/python3", script, "--config",
                                      model.ETC / model.ENGINEER_CONFIG, timeout=600, capture=True))
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        self.evidence.log("inventory saved")


@dataclass(frozen=True)
class Scenario:
    run: Callable[[Harness], None]
    changes_vm: bool = True


SCENARIOS = {"break-gateway": Scenario(Harness.break_gateway), "after-reboot": Scenario(Harness.after_reboot),
             "reinstall": Scenario(Harness.reinstall), "queued-report": Scenario(Harness.queued_report),
             "inventory": Scenario(Harness.inventory, changes_vm=False)}


def main(argv=None, paths=Paths(), require_root=True, run=engineer.command, clock=time.monotonic, sleep=time.sleep, poll=15):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=SCENARIOS)
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--minutes", type=int, default=20)
    parser.add_argument("--keep", action="append", default=[])
    args = parser.parse_args(argv)
    if args.minutes <= 0:
        parser.error("--minutes must be a positive integer")
    if require_root and os.geteuid() != 0:
        sys.exit("engineer-acceptance: run as root on the fleet VM")
    if SCENARIOS[args.scenario].changes_vm:
        if not paths.marker.exists():
            sys.exit(f"engineer-acceptance: {paths.marker} is missing: refusing to change a VM not marked disposable")
        if not args.yes:
            sys.exit(f"engineer-acceptance: {args.scenario} changes the VM: pass --yes")

    def interrupt(*_):
        raise KeyboardInterrupt

    previous = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGHUP)}
    try:
        settings = model.ETC / model.ENGINEER_CONFIG
        config = engineer.load_config(settings)
        checkpoint = 0
        evidence = Evidence(paths.out, args.scenario, terms=lambda: redaction_terms(config, args.keep),
                            on_close=lambda done: record_engineer(done, config, checkpoint), run=run, clock=clock)
        with evidence:
            evidence.log(f"scenario {args.scenario}")
            harness = Harness(evidence, config, args.minutes, paths, clock=clock, sleep=sleep, poll=poll)
            with harness.journal() as journal:
                checkpoint = journal.last_run_id()
            (evidence.out / "source.json").write_text(json.dumps(source_evidence(json.loads(settings.read_text())), indent=1))
            SCENARIOS[args.scenario].run(harness)
        return int(bool(evidence.failures))
    except (OSError, TypeError, ValueError, KeyError) as error:
        print(f"engineer-acceptance: could not read Engineer settings or prepare evidence ({type(error).__name__})",
              file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("engineer-acceptance: interrupted", file=sys.stderr)
        return 1
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    sys.exit(main())
