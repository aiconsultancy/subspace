#!/usr/bin/env python3
"""Chief Engineer acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").

Run as root on the VM. It uses the Engineer's own installed modules and opens its journal read-only.
Shareable evidence goes to /root/engineer-acceptance/. Raw diagnostics are kept separately.

  engineer_acceptance.py break-gateway --yes [--minutes N]
  engineer_acceptance.py after-reboot  --yes [--minutes N]  (after the operator reboots)
  engineer_acceptance.py reinstall     --yes
  engineer_acceptance.py queued-report --yes [--minutes N]
  engineer_acceptance.py inventory

Every scenario but inventory changes the VM: it needs --yes and the marker file /etc/subspace-disposable.
"""

import argparse
from collections.abc import Callable
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import asdict, dataclass
from functools import partial
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import signal
import stat
import subprocess
import sys
import time

try:
    lib = Path(__file__).resolve().parents[1] / "lib"
    if __name__ == "__main__":
        # Use the source model only to locate the installation, never as a fallback for installed modules.
        lib = runpy.run_path(str(lib / "engineer_model.py"))["APP"] / "lib"
    sys.path.insert(0, str(lib))
    import engineer_model as model
    # Installed libraries older than this harness lack these, and the harness asks for a reinstall instead.
    from engineer_model import OfficerRoute, ReportState
    import engineer
    from engineer_install import SUDOERS_D, SUDOERS_FILE, USER as ENGINEER_ACCOUNT
    from engineer_journal import InvalidLastPass, Journal
    import engineer_probes as probes
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from engineer_evidence import Evidence, Failure, PassObservation, Skipped, defer_interrupts, enum_text, known, run_evidence
except (ImportError, AttributeError, KeyError):
    if __name__ != "__main__":
        raise
    sys.exit("engineer-acceptance: missing or outdated Engineer libraries; reinstall the fleet before retrying")


NFT_TABLE = "engineer_acceptance"
ENGINEER_UNIT = model.ENGINEER_SERVICE
INSTALLER_BUSY = "the installer is busy; retry after it exits"
# journald's message IDs for a unit that finished starting and for a new login session.
UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf"
SESSION_STARTED = "8d45620c1a4348dbb17410da57c60c66"
PUBLIC_SOURCES = {"subspace": model.SUBSPACE_REPO, "stargate": model.STARGATE_REPO, "irc": model.SUBSPACE_REPO}


@dataclass(frozen=True)
class Paths:
    out: Path = Path("/root/engineer-acceptance")
    marker: Path = Path("/etc/subspace-disposable")
    sudoers: Path = SUDOERS_D / SUDOERS_FILE
    lock: Path = Path("/run/subspace-engineer-acceptance.lock")


def mode_owner(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise Failure("gateway settings are not a regular file")
    return stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid


def unit_state(run, unit, properties="ActiveState,SubState,NRestarts"):
    return run(engineer.SYSTEMCTL, "show", f"--property={properties}", "--", unit, capture=True)


def source_evidence(settings, deployment=None):
    """Classify installed source choices without exporting paths, repository names or credentials."""
    components = settings["components"]
    origins, custom = {}, set()
    for name, public in PUBLIC_SOURCES.items():
        if name == "irc" and name not in components:
            continue  # Remote IRC has no installed compose pin.
        component = components.get(name, {})
        ref = component.get("ref")
        repo = component.get("repo")
        canonical = repo.lower().rstrip("/").removesuffix(".git") if isinstance(repo, str) else None
        origin = "unknown" if not canonical else "public" if canonical == public.removesuffix(".git") else "custom"
        if origin == "custom":
            custom.add(name)
        origins[name] = {"origin": origin, "pinStatus": "known" if ref else "unknown", "pin": ref}
    configured = bool(settings.get("deploymentRepositoryUrl"))
    verified = isinstance(deployment, dict) and all(
        isinstance(entry := deployment.get(name), dict) and entry.get("commit") == origins[name]["pin"]
        and isinstance(repo := entry.get("repository"), str)
        and f"https://github.com/{repo.lower()}" == str(components.get(name, {}).get("repo")).lower().removesuffix(".git")
        for name in ("subspace", "stargate"))
    result = {"components": origins, "deploymentPins": "verified" if configured and verified else
              "unverified" if configured else "not configured"}
    if any(item["origin"] == "unknown" or item["pinStatus"] == "unknown" for item in origins.values()) or configured and not verified:
        return {**result, "classification": "unknown"}
    if custom and (configured or custom != {"stargate"}):
        return {**result, "classification": "mixed"}
    return {**result, "classification": "fork" if custom else "private-pin" if configured else "OSS"}


def record_engineer(evidence, config, checkpoint):
    """Capture only recognised check names, enumerated outcomes and journal IDs, not journal messages."""
    def capture_unit(label, unit):
        result = evidence.record(f"{label}.out", unit_state(evidence.run, unit))
        state = engineer.flags(result.stdout).get("ActiveState")
        evidence.write(f"{label}.json", {"activeState": known(state, {"active", "inactive", "failed", "activating", "deactivating"}),
                                          "exitCode": result.returncode})

    def capture_journal(name, project):
        with Journal.read_only(config.database) as journal:
            evidence.write(f"engineer-{name}.json", project(journal))

    for label, unit in (("engineer-unit", ENGINEER_UNIT), ("gateway-after", model.GATEWAY)):
        evidence.guarded(partial(capture_unit, label, unit), "evidence: ")
    evidence.guarded(partial(capture_journal, "runs", lambda journal: [run_evidence(row) for row in journal.runs_after(checkpoint)]),
                     "evidence: ")
    evidence.guarded(partial(capture_journal, "reports", lambda journal: [
        {"run": run, "state": enum_text(ReportState, state)} for run, state in sorted(journal.report_states().items())
        if run > checkpoint]), "evidence: ")
    evidence.guarded(partial(capture_journal, "last-pass", lambda journal:
        asdict(PassObservation.from_pass(last)) if (last := journal.last_pass()) else {}), "evidence: ")


@dataclass(frozen=True)
class SudoPolicy:
    allowed: bool
    listing: str = ""  # Kept in memory; not part of the shared evidence.


@dataclass(frozen=True)
class ReinstallSnapshot:
    users: tuple[str, ...]
    units: dict[str, str]
    groups: tuple[str, ...]
    sudo: dict[str, SudoPolicy]
    sudoers: str | None
    runs: frozenset[int]
    reports: dict[int, ReportState]


def append_only(before, after):
    boundary = max(before, default=0)
    return set(before) <= set(after) and all(key > boundary for key in set(after) - set(before))


REPORT_TRANSITIONS = {
    ReportState.QUEUED: frozenset(ReportState),
    ReportState.SENDING: {ReportState.SENDING, ReportState.SENT, ReportState.UNCERTAIN},
    ReportState.SENT: {ReportState.SENT},
    ReportState.UNCERTAIN: {ReportState.UNCERTAIN},
}
TERMINAL_REPORTS = {ReportState.SENT, ReportState.UNCERTAIN}


def reinstall_problems(before: ReinstallSnapshot, after: ReinstallSnapshot, repair) -> list[str]:
    problems = []
    if repair.status is model.RepairStatus.BUSY:
        problems.append(INSTALLER_BUSY)
    elif repair.status is not model.RepairStatus.APPLIED:
        problems.append("the installer did not complete")
    problems += [f"the sudoers drop-in is missing {phase}" for phase, snap in (("before", before), ("after", after))
                 if snap.sudoers is None]
    if len(set(after.users)) != len(after.users):
        problems.append("duplicate users")
    problems += [f"{key} changed" for key in ("users", "units", "groups", "sudo") if getattr(before, key) != getattr(after, key)]
    if None not in (before.sudoers, after.sudoers) and before.sudoers != after.sudoers:
        problems.append("sudoers changed")
    if not append_only(before.runs, after.runs):
        problems.append("run IDs did not grow append-only")
    if not append_only(before.reports, after.reports):
        problems.append("report IDs did not grow append-only")
    if any(after.reports.get(run) not in REPORT_TRANSITIONS.get(state, ()) for run, state in before.reports.items()
           if run in after.reports):
        problems.append("report state regressed")
    return problems


@dataclass(frozen=True)
class Recovery:
    checkpoint: int
    runID: int
    healthPass: PassObservation
    gateway: bool
    dashboard: bool
    officer: bool | None


def gateway_restored(checkpoint, run_id, last_pass, gateway, dashboard, officer):
    healthy = run_id is not None and last_pass is not None and last_pass.healthy(model.GATEWAY, run_id)
    unmet = [label for label, ok in (("gateway active", gateway), ("dashboard endpoint", dashboard),
                                     ("officer request", officer is not False), ("restored run", run_id is not None),
                                     ("fresh health pass", healthy)) if not ok]
    record = None if unmet else Recovery(checkpoint, run_id, PassObservation.from_pass(last_pass), gateway, dashboard, officer)
    return unmet, record


def queued_restoration(restored, states):
    if restored and states.get(restored[-1]["id"]) == ReportState.QUEUED:
        return [], restored[-1]["id"]
    return ["queued report for a restored gateway run"], None


@contextmanager
def acceptance_lock(path):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Failure("another destructive acceptance scenario is running") from error
        yield


class Harness:
    """A scenario's steps on the VM, recording into an open Evidence."""

    def __init__(self, evidence, config, minutes, paths=Paths(), clock=time.monotonic, sleep=time.sleep, poll=15):
        self.evidence, self.config, self.minutes, self.paths = evidence, config, minutes, paths
        self.clock, self.sleep, self.poll = clock, sleep, poll
        self.run = evidence.run
        self.fleet = engineer.Fleet(config, run=self.run)
        self.probes = probes.Probes(self.run)  # On the VM the harness runs as root.
        self.verify_window = lambda: None

    def deployment_pins(self, settings):
        url, path = settings.get("deploymentRepositoryUrl"), settings.get("deploymentRepository")
        if not (url and path):
            return None
        origin = self.as_engineer("/usr/bin/git", "-C", path, "remote", "get-url", "origin", capture=True, timeout=30)
        if origin.returncode or (origin.stdout or "").strip() != url:
            return None
        result = self.as_engineer("/usr/bin/git", "-C", path, "show", "HEAD:pins.json", capture=True, timeout=30)
        if result.returncode:
            return None
        try:
            return json.loads(result.stdout)
        except (TypeError, ValueError):
            return None

    def wait_for(self, description, check):
        """Poll a check returning (unmet, found); return found once nothing remains unmet."""
        start = self.clock()
        self.evidence.log(f"waiting up to {self.minutes} min: {description}")
        while True:
            self.verify_window()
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
            return lambda: None
        label = "signed enrolment" if route is OfficerRoute.ENROLMENT else "the agent URL"
        self.evidence.log(f"officer request: checking {label}")
        probe = probes.Probes(partial(engineer.as_root, self.as_engineer))
        return lambda: probe.officer(installed).ok

    def as_engineer(self, *args, **kwargs):
        return self.run("/usr/sbin/runuser", "-u", ENGINEER_ACCOUNT, "--", *args, **kwargs)

    def active(self, unit):
        return self.run(engineer.SYSTEMCTL, "is-active", "--quiet", "--", unit).returncode == 0

    def journal(self):
        return Journal.read_only(self.config.database)

    def observe_recovery(self, journal, officer_ok, checkpoint):
        observations = self.active(model.GATEWAY), self.probes.gateway().ok, officer_ok()
        restored = journal.runs_after(checkpoint, target=model.GATEWAY, outcome=model.Outcome.RESTORED)
        try:
            last_pass = journal.last_pass()
        except InvalidLastPass as error:
            raise Failure(str(error)) from error
        return gateway_restored(checkpoint, restored[-1]["id"] if restored else None, last_pass, *observations)

    # Scenarios -------------------------------------------------------------------------------------------------

    def sessions_absent(self):
        result = self.run("/usr/bin/loginctl", "list-sessions", "--no-legend", "--no-pager", timeout=30, capture=True)
        if result.returncode:
            raise Failure("could not verify login-session absence")
        return not (result.stdout or "").strip()  # Any non-empty row means a session or unknown output.

    @contextmanager
    def unattended(self):
        def absent():
            # journald's __MONOTONIC_TIMESTAMP is in microseconds on the same boot clock.
            before = int(self.clock() * 1_000_000)
            return ([], before) if self.sessions_absent() else (["all login sessions closed"], None)

        logout_at = self.wait_for("the operator logs out", absent)
        self.verify_window = partial(self.verify_logged_out, logout_at)
        try:
            self.verify_window()
            yield
            self.verify_window()  # The window includes the successful poll's final probes.
            self.evidence.log("verified: no login sessions during gateway recovery")
        finally:
            self.verify_window = lambda: None

    def verify_logged_out(self, logout_at):
        if not self.sessions_absent() or self.journal_first("journal-recovery-login.out", f"MESSAGE_ID={SESSION_STARTED}",
                                                         earliest=logout_at) is not None:
            raise Failure("a login session appeared during gateway recovery")

    @contextmanager
    def health_gate(self):
        # Open the running Engineer's lock read-only: do not create a root-owned lock in its state directory.
        with self.config.check_lock.open("rb") as lock:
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

    def gateway_settings_read(self, path):
        return self.run("/usr/sbin/runuser", "-u", model.GATEWAY_ACCOUNT, "--", "/usr/bin/test", "-r", path).returncode

    @contextmanager
    def gateway_stopped(self, before_settings=None):
        """Yield the pre-fault run ID and undo the break before any fallback start."""
        with ExitStack() as undo:
            with self.health_gate():
                self.verify_window()
                path = model.ETC / "stargate.json"
                if not self.active(model.GATEWAY) or not self.probes.gateway().ok:
                    raise Failure("the gateway must be running and healthy before injection")
                account = unit_state(self.run, model.GATEWAY, "User")
                if account.returncode or engineer.flags(account.stdout).get("User") != model.GATEWAY_ACCOUNT:
                    raise Failure("could not verify the gateway service identity")
                if self.gateway_settings_read(path):
                    raise Failure("the gateway service cannot read its settings before injection")
                before = mode_owner(path)
                if before_settings is not None:
                    if before != before_settings:
                        raise Failure("settings mode/owner changed before injection")
                    if before[0] == 0o600:
                        raise Failure("settings injection would not change the file mode")
                with self.journal() as journal:
                    broken_at = journal.last_run_id()
                with defer_interrupts():
                    restore = self.make_settings_unreadable(path, before) if before_settings is not None else None
                    undo.callback(self.evidence.guarded, self.start_gateway, "cleanup: ")
                    if restore is not None:
                        undo.callback(self.evidence.guarded, restore, "cleanup: ")
                    self.stop_gateway()
            yield broken_at

    def make_settings_unreadable(self, path, before):
        self.evidence.log(f"settings before: mode {before[0]:o}")

        def restore():
            if mode_owner(path) != before:
                mode, uid, gid = before
                os.chown(path, uid, gid)
                os.chmod(path, mode)
                self.evidence.log("cleaned up: restored the settings file's mode and owner")

        try:
            os.chmod(path, 0o600)
            if mode_owner(path)[0] != 0o600 or self.gateway_settings_read(path) != 1:
                raise Failure("settings injection did not make the file unreadable to the gateway")
        except BaseException:
            self.evidence.guarded(restore, "cleanup: ")
            raise
        return restore

    def break_gateway(self):
        officer_ok = self.officer_check()
        settings = model.ETC / "stargate.json"
        self.evidence.record("gateway-before.out", unit_state(self.run, model.GATEWAY))

        def check(broken_at, before):
            with self.journal() as journal:
                unmet, record = self.observe_recovery(journal, officer_ok, broken_at)
            if mode_owner(settings) != before:
                unmet.append("settings mode/owner")
            return unmet, record

        with self.unattended():
            before = mode_owner(settings)
            with self.gateway_stopped(before) as broken_at:
                self.evidence.log("gateway broken and stopped; no operator action until the Engineer restores it")
                recovery = self.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request",
                                         lambda: check(broken_at, before))
        self.evidence.write("recovery.json", asdict(recovery))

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
            raise Failure("the Engineer is not active and enabled after boot")
        started = self.journal_first("journal-engineer-start.out", f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first("journal-first-login.out", f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or (login is not None and login <= started):
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.evidence.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway()

    def snapshot(self):
        users = tuple(sorted(entry.pw_name for entry in pwd.getpwall()))
        units = self.run(engineer.SYSTEMCTL, "list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*",
                         capture=True)
        if units.returncode:
            raise Failure("systemctl list-unit-files failed")
        groups = self.run("/usr/bin/getent", "group", capture=True)
        if groups.returncode:
            raise Failure("getent group failed")
        sudo = {}
        for index, user in enumerate(users):
            if user.startswith("ss-"):
                result = self.evidence.record(f"sudo-policy-{index}.out", self.run(
                    "/usr/bin/env", "LC_ALL=C", *engineer.SUDO, "-l", "-U", user, timeout=30, capture=True))
                output, error = result.stdout or "", result.stderr or ""
                if result.returncode == 0 and output.strip() and not error.strip():
                    sudo[user] = SudoPolicy(True, output)
                elif result.returncode == 1 and re.fullmatch(
                        rf"User {re.escape(user)} (?:is not allowed to|may not) run sudo on [^\r\n]+\.",
                        (output + error).strip()):
                    sudo[user] = SudoPolicy(False)
                else:
                    raise Failure("could not observe fleet account sudo policy")
        with self.journal() as journal:
            journal.db.execute("BEGIN")
            runs = journal.run_ids()
            try:
                reports = {run: ReportState(state) for run, state in journal.report_states().items()}
            except ValueError as error:
                raise Failure("could not observe report delivery states") from error
        unit_states = dict(line.split()[:2] for line in units.stdout.splitlines() if line.strip())
        return ReinstallSnapshot(users, unit_states, tuple(sorted(groups.stdout.splitlines())), sudo,
                                 self.sudoers_digest(), runs, reports)

    def sudoers_digest(self):
        try:
            return hashlib.sha256(self.paths.sudoers.read_bytes()).hexdigest()
        except OSError:
            self.evidence.log("the Engineer's sudoers drop-in is unreadable")
            return None

    def reinstall(self):
        before = self.snapshot()
        self.evidence.write("reinstall.json", {"beforeCaptured": True, "afterCaptured": False})
        lock = engineer.installer_gate(self.fleet)
        if lock is model.LockState.HELD:
            raise Failure(INSTALLER_BUSY)
        if lock is model.LockState.UNKNOWN:
            raise Failure("could not check the installer locks")
        repair = self.fleet.reapply()
        self.evidence.log(f"installer reapply: {repair.status.value}")
        if repair.reason:
            (self.evidence.private / "reapply-reason.txt").write_text(repair.reason)
        after = self.snapshot()
        problems = reinstall_problems(before, after, repair)
        self.evidence.write("reinstall.json", {"beforeCaptured": True, "afterCaptured": True, "problems": problems})
        if problems:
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

        def queued(checkpoint):
            with self.journal() as journal:
                restored = journal.runs_after(checkpoint, target=model.GATEWAY, outcome=model.Outcome.RESTORED)
                return queued_restoration(restored, journal.report_states())

        def delivered(report_id, checkpoint, scope):
            with self.journal() as journal:
                unmet, recovery = self.observe_recovery(journal, officer_ok, checkpoint)
                states = journal.report_states()
            if any(states.get(run) not in TERMINAL_REPORTS for run in scope):
                return [*unmet, "all reports queued at unblock reach a terminal state"], None
            if any(states[run] == ReportState.UNCERTAIN for run in scope):
                raise Failure("a report is uncertain: IRC delivery could not be confirmed")
            if states.get(report_id) != ReportState.SENT:
                unmet.append(f"report {report_id} sent")
            return unmet, recovery

        with self.unattended(), ExitStack() as gateway:
            with self.journal() as journal:
                uncertain_before = {run for run, state in journal.report_states().items() if state == ReportState.UNCERTAIN}
            with ExitStack() as block:
                block.enter_context(self.irc_blocked())
                broken_at = gateway.enter_context(self.gateway_stopped())
                report_id = self.wait_for("the gateway restoration report is queued while IRC is unreachable",
                                          lambda: queued(broken_at))
                with self.health_gate(), self.journal() as journal:
                    scope = set(journal.report_states()) - uncertain_before
                    # Unblock under the pass lock, but leave gateway recovery armed through the delivery wait.
                    block.close()
            recovery = self.wait_for(f"report {report_id} is sent and the gateway is restored",
                                     lambda: delivered(report_id, broken_at, scope))
        self.evidence.write("recovery.json", asdict(recovery))
        self.evidence.log(f"report {report_id} queued, then sent, with no new uncertain reports")

    def inventory(self):
        script = model.APP / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.evidence.record("inventory.json", self.as_engineer("/usr/bin/python3", script, "--config",
                                      model.ETC / model.ENGINEER_CONFIG, timeout=600, capture=True))
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        # Inventory output is untrusted and may contain structured secrets. Export only the command outcome.
        self.evidence.write("inventory.json", {"captured": True})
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
        settings = json.loads((model.ETC / model.ENGINEER_CONFIG).read_text())
        config = engineer.parse_config(settings)
        lock = acceptance_lock(paths.lock) if SCENARIOS[args.scenario].changes_vm else nullcontext()
        with lock, Evidence(paths.out, args.scenario, run, clock) as evidence:
            evidence.log(f"scenario {args.scenario}")
            harness = Harness(evidence, config, args.minutes, paths, clock=clock, sleep=sleep, poll=poll)
            with harness.journal() as journal:
                harness.checkpoint = journal.last_run_id()
            try:
                evidence.write("source.json", source_evidence(settings, harness.deployment_pins(settings)))
                SCENARIOS[args.scenario].run(harness)
            finally:
                with defer_interrupts():
                    record_engineer(evidence, config, harness.checkpoint)
        return int(bool(evidence.failures))
    except Failure as error:
        print(f"engineer-acceptance: {error}", file=sys.stderr)
        return 1
    except (OSError, TypeError, ValueError, KeyError) as error:
        print(f"engineer-acceptance: could not initialise the acceptance run ({type(error).__name__})",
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
