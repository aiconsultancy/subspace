#!/usr/bin/env python3
"""Chief Engineer acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").

Run as root on the VM. Installed-fleet scenarios use the Engineer's installed modules and open its journal read-only.
The standalone prepare-update fixture uses a repository checkout and does not touch the installed Engineer.
Shareable evidence goes to /root/engineer-acceptance/. Raw diagnostics are kept separately.

  engineer_acceptance.py break-gateway --yes [--minutes N]
  engineer_acceptance.py boot-baseline
  engineer_acceptance.py after-reboot  --yes [--minutes N]  (after the operator reboots)
  engineer_acceptance.py reinstall     --yes
  engineer_acceptance.py queued-report --yes [--minutes N]
  engineer_acceptance.py inventory
  engineer_acceptance.py prepare-update --yes  (from a checked-out repository on a disposable VM)

Scenarios that change the VM need --yes and the marker file /etc/subspace-disposable.
"""

import argparse
from collections.abc import Callable
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import asdict, dataclass
from enum import Enum
from functools import partial
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
import time
from uuid import uuid4

try:
    lib = Path(__file__).resolve().parents[1] / "lib"
    if __name__ == "__main__" and sys.argv[1:2] != ["prepare-update"]:
        lib = Path("/opt/subspace-fleet/lib")
    sys.path.insert(0, str(lib))
    import engineer_model as model
    # Installed libraries older than this harness lack these, and the harness asks for a reinstall instead.
    from engineer_model import ReportState
    import engineer
    from engineer_source import repair_source_problem
    from engineer_install import SUDOERS_D, USER as ENGINEER_ACCOUNT
    from engineer_journal import InvalidJournal, Journal
    import engineer_probes as probes
    from fleet_validate import (COMMIT_SHA, GATEWAY_ACCOUNT, HTTPS_GIT_URL, STARGATE_REPO, SUBSPACE_REPO, fleet_member_id,
                                same_repository)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from engineer_evidence import Evidence, Failure, PassObservation, Skipped, defer_interrupts, known, run_evidence
    from engineer_acceptance_reapply import OwnedReapply, flags
except (ImportError, AttributeError, KeyError):
    if __name__ != "__main__":
        raise
    sys.exit("engineer-acceptance: missing or outdated Engineer libraries; reinstall the fleet before retrying")


ENGINEER_UNIT = model.ENGINEER_SERVICE
INSTALLER_BUSY = "the installer is busy; retry after it exits"
# journald's message IDs for a unit that finished starting and for a new login session.
UNIT_STARTED = "39f53479d3a045ac8e11786248231fbf"
SESSION_STARTED = "8d45620c1a4348dbb17410da57c60c66"
GATEWAY_SETTINGS = "stargate.json"
BOOT_ID = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
PUBLIC_SOURCES = {"subspace": SUBSPACE_REPO, "stargate": STARGATE_REPO, "irc": SUBSPACE_REPO}


@dataclass(frozen=True)
class Paths:
    out: Path = Path("/root/engineer-acceptance")
    marker: Path = Path("/etc/subspace-disposable")
    sudoers: Path = SUDOERS_D / ENGINEER_ACCOUNT
    lock: Path = Path("/run/subspace-engineer-acceptance.lock")
    boot_id: Path = Path("/proc/sys/kernel/random/boot_id")
    machine_id: Path = Path("/etc/machine-id")
    installer_locks: tuple[Path, ...] = (Path(engineer.SETUP_LOCK), Path(engineer.INSTALL_LOCK))


def mode_owner(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise Failure("gateway settings are not a regular file")
    return stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid


def unit_state(run, unit, properties="ActiveState,SubState,NRestarts"):
    return run(engineer.SYSTEMCTL, "show", f"--property={properties}", "--", unit, capture=True)


class Origin(str, Enum):
    UNKNOWN = "unknown"
    PUBLIC = "public"
    CUSTOM = "custom"


def classify_source(origins, *, configured, verified, clean, private_fixture):
    if not clean or any(origin is Origin.UNKNOWN or pin is None for origin, pin in origins.values()):
        return "unknown"
    if configured and not verified:
        return "unknown"
    custom = {name for name, (origin, _) in origins.items() if origin is Origin.CUSTOM}
    if private_fixture and (custom or not configured):
        return "unknown"
    if configured:
        return "mixed" if custom else "private-pin" if private_fixture else "unknown"
    return "OSS" if not custom else "fork" if custom == {"stargate"} else "mixed"


def current_payload(tree, run):
    path = tree / "source.json"
    before = path.stat()
    record = json.loads(path.read_text())
    manifest = model.APP / "lib/installer-payload.sha256"
    if repair_source_problem(tree, manifest, run) is not None:
        return None
    after = path.stat()
    if not os.path.samestat(before, after) or before.st_ctime_ns != after.st_ctime_ns:
        return None
    return record


def derived_irc_matches(inventory, pin, payload):
    # This is the survey's attestation, not just its declared pin. Bind it to the payload and pin read here.
    try:
        reports = inventory["components"]
        irc = reports["irc"]
        subspace = reports["subspace"]["deployedSource"]
        return (pin is not None and irc["status"] == "match" and irc["sourceModel"] == "payload-derived"
                and irc["desiredPin"]["commit"] == irc["runningRevision"]["commit"] == pin
                and subspace["commit"] == payload["commit"] and subspace["localChanges"] is False
                and same_repository(subspace["repo"], payload["repo"]))
    except (KeyError, TypeError):
        return False


def survey_inventory(run, settings, wall=time.time):
    """The credentialed survey's own inventory for this run, or None: start the systemd survey, which alone holds the
    source credential (a private Subspace behind an archive bootstrap is proved only with it), wait for it to stop,
    and use its stored result only if it was written after this start, so on this boot, by this run."""
    started = int(wall())
    try:
        if run(engineer.SYSTEMCTL, "start", "--wait", "--", model.SURVEY, timeout=900).returncode:
            return None
        result = json.loads((Path(settings["stateDir"]) / "inventory.json").read_text())
        return result if type(result.get("at")) is int and result["at"] >= started else None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        return None


def source_evidence(settings, deployment=None, *, payload=None, private_fixture=False, inventory=None):
    """Classify installed source choices without exporting paths, repository names or credentials."""
    components = settings["components"]
    origins = {}
    for name, public in PUBLIC_SOURCES.items():
        if name == "irc" and name not in components:
            continue  # Remote IRC has no installed compose pin.
        component = components.get(name, {})
        ref = component.get("ref")
        repo = component.get("repo")
        valid = isinstance(repo, str) and HTTPS_GIT_URL.fullmatch("https://" + repo[8:]) and repo[:8].lower() == "https://"
        origin = Origin.PUBLIC if same_repository(repo, public) else Origin.CUSTOM if valid else Origin.UNKNOWN
        origins[name] = origin, ref if isinstance(ref, str) and COMMIT_SHA.fullmatch(ref) else None
    configured = bool(settings.get("deploymentRepositoryUrl"))
    verified = isinstance(deployment, dict) and all(
        isinstance(entry := deployment.get(name), dict) and entry.get("commit") == origins[name][1]
        and isinstance(repo := entry.get("repository"), str)
        and same_repository(f"https://github.com/{repo}", components.get(name, {}).get("repo"))
        for name in ("subspace", "stargate"))
    clean = (isinstance(payload, dict) and payload.get("localChanges") is False
             and origins["subspace"][1] is not None and payload.get("commit") == origins["subspace"][1]
             and same_repository(payload.get("repo"), components.get("subspace", {}).get("repo")))
    irc = components.get("irc", {})
    if irc.get("derivedFrom") == "subspace":
        pin = origins["irc"][1]
        verified_irc = irc.get("repo") is None and clean and derived_irc_matches(inventory, pin, payload)
        origins["irc"] = (origins["subspace"][0] if verified_irc else Origin.UNKNOWN), pin
    classification = classify_source(origins, configured=configured, verified=verified, clean=clean,
                                     private_fixture=private_fixture)
    return {"components": {name: {"origin": origin, "pinStatus": "known" if pin else "unknown", "pin": pin}
                           for name, (origin, pin) in origins.items()},
            "deploymentPins": "verified" if configured and verified else "unverified" if configured else "not configured",
            "commitPinned": classification != "unknown", "classification": classification}


def record_engineer(evidence, config, checkpoint):
    """Capture only recognised check names, enumerated outcomes and journal IDs, not journal messages."""
    def capture_unit(label, unit):
        result = evidence.record(f"{label}.out", unit_state(evidence.run, unit))
        state = flags(result.stdout).get("ActiveState")
        states = {"active", "inactive", "failed", "activating", "deactivating"}
        evidence.write(f"{label}.json", {"activeState": known(state, states),
                                          "exitCode": result.returncode})

    def capture_journal():
        with Journal.read_only(config.database) as journal:
            snapshot = journal.snapshot(checkpoint)
        evidence.write("engineer-runs.json", [run_evidence(row) for row in snapshot.runs])
        evidence.write("engineer-reports.json", [{"run": run, "state": state.value}
                      for run, state in sorted(snapshot.reports.items()) if run > checkpoint])
        evidence.write("engineer-last-pass.json", asdict(PassObservation.from_pass(snapshot.last_pass))
                       if snapshot.last_pass else {})

    for label, unit in (("engineer-unit", ENGINEER_UNIT), ("gateway-after", model.GATEWAY)):
        evidence.guarded(partial(capture_unit, label, unit), "evidence: ")
    evidence.guarded(capture_journal, "evidence: ")


@dataclass(frozen=True)
class SudoPolicy:
    allowed: bool
    listing: str = ""  # Kept in memory; not part of the shared evidence.


@dataclass(frozen=True)
class Account:
    uid: int
    gid: int
    home: str
    shell: str


@dataclass(frozen=True)
class ReinstallSnapshot:
    users: dict[str, Account]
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
    problems += [f"{label} changed" for label, same in (("users", before.users == after.users),
                 ("units", before.units == after.units), ("groups", before.groups == after.groups),
                 ("sudo", before.sudo == after.sudo)) if not same]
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
    healthy = (run_id is not None and isinstance(last_pass, model.CompletedPass)
               and last_pass.healthy(model.GATEWAY, run_id)
               and last_pass.healthy(model.GATEWAY_CHECK, run_id))
    unmet = [label for label, ok in (("gateway active", gateway), ("dashboard endpoint", dashboard),
                                     ("officer request", officer is not False), ("restored run", run_id is not None),
                                     ("fresh health pass", healthy)) if not ok]
    record = None if unmet else Recovery(checkpoint, run_id, PassObservation.from_pass(last_pass),
                                         gateway, dashboard, officer)
    return unmet, record


def restored_gateway(row):
    if row["outcome"] != model.Outcome.RESTORED.value:
        return False
    if row["target"] == model.GATEWAY:
        return True
    verification = row.get("verification") or {}
    return (row["target"] == model.FLEET and row["action"] == model.Action.REAPPLY.value
            and verification.get("units", {}).get(model.GATEWAY) == model.Outcome.RESTORED.value)


@dataclass(frozen=True)
class DeliveryVerdict:
    recovery: Recovery
    run: dict
    reports: dict[int, ReportState]


@dataclass(frozen=True)
class Window:
    check: Callable[[], None]
    poll: Callable

    def wait_for(self, description, condition):
        return self.poll(description, condition, verify=self.check)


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
        # The dashboard socket lives in the gateway account's private directory.
        self.probes = probes.Probes(self.run, self.run)
        self.settings_path = model.ETC / GATEWAY_SETTINGS
        with self.journal() as journal:
            self.checkpoint = journal.last_run_id()

    def deployment_pins(self, settings):
        """Read the Engineer cache's published pins. The configured URL is in settings, not recorded as cache
        provenance; source_evidence verifies the pins against the installed components, not their transport."""
        url, path = settings.get("deploymentRepositoryUrl"), settings.get("deploymentRepository")
        if not (url and path):
            return None
        # HEAD is published last; refs/engineer/pin is intermediate and can change on an unsuccessful refresh.
        result = self.as_engineer("/usr/bin/git", "--no-replace-objects", "--git-dir", path, "show", "HEAD:pins.json",
                                  capture=True, timeout=30)
        if result.returncode:
            return None
        try:
            return json.loads(result.stdout)
        except (TypeError, ValueError):
            return None

    def wait_for(self, description, check, *, verify=lambda: None):
        """Poll a check returning (unmet, found); return found once nothing remains unmet."""
        start = self.clock()
        self.evidence.log(f"waiting up to {self.minutes} min: {description}")
        while True:
            verify()
            unmet, found = check()
            if not unmet:
                verify()
                self.evidence.log(f"passed after {int(self.clock() - start)}s: {description}")
                return found
            if self.clock() - start >= self.minutes * 60:
                raise Failure(f"timed out: {description}; still unmet: {', '.join(unmet)}")
            self.sleep(self.poll)

    # The Engineer's view ---------------------------------------------------------------------------------------

    def officer_check(self):
        """Read the route once, then make the actual officer request on each verification."""
        installed = probes.fleet_input(Path(self.config.fleet_config).read_text())
        probe = probes.Probes(self.as_engineer, lambda *args, **kwargs: self.as_engineer(*engineer.SUDO, *args, **kwargs))
        if not probes.officer_applies(installed):
            self.evidence.log("officer request: not applicable")
            return lambda: None
        label = "signed enrolment" if installed.enrolment else "the agent URL"
        self.evidence.log(f"officer request: checking {label}")
        return lambda: probe.officer(installed).ok

    def as_engineer(self, *args, **kwargs):
        return self.run("/usr/sbin/runuser", "-u", ENGINEER_ACCOUNT, "--", *args, **kwargs)

    def active(self, unit):
        return self.run(engineer.SYSTEMCTL, "is-active", "--quiet", "--", unit).returncode == 0

    def journal(self):
        return Journal.read_only(self.config.database)

    def observe_recovery(self, snapshot, officer_ok, checkpoint, report_id=None):
        observations = self.active(model.GATEWAY), self.probes.gateway().ok, officer_ok()
        restored = [row for row in snapshot.runs if restored_gateway(row)
                    and (report_id is None or row["id"] == report_id)]
        return gateway_restored(checkpoint, restored[-1]["id"] if restored else None,
                                snapshot.last_pass, *observations)

    def journal_snapshot(self, checkpoint):
        try:
            with self.journal() as journal:
                return journal.snapshot(checkpoint)
        except InvalidJournal as error:
            raise Failure(str(error)) from error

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
        window = Window(partial(self.verify_logged_out, logout_at), self.wait_for)
        window.check()
        yield window
        window.check()
        self.evidence.log("verified: no login sessions during gateway recovery")

    def verify_logged_out(self, logout_at):
        if not self.sessions_absent() or self.journal_first("journal-recovery-login.out", f"MESSAGE_ID={SESSION_STARTED}",
                                                         earliest=logout_at) is not None:
            raise Failure("a login session appeared during gateway recovery")

    @contextmanager
    def health_gate(self, window=None):
        # Open the running Engineer's lock read-only: do not create a root-owned lock in its state directory.
        with self.config.check_lock.open("rb") as lock:
            def available():
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return ["Engineer health pass finished"], None
                return [], None

            (window.wait_for if window else self.wait_for)("the current Engineer pass finishes", available)
            yield

    def reapply_busy(self):
        result = self.run(engineer.SYSTEMCTL, "list-units", "--no-legend", "--no-pager",
                          "--state=activating,running,deactivating", "--", model.REAPPLY + "-*.service", capture=True)
        return bool(result.returncode or result.stdout.strip())

    def require_idle_installer(self):
        state = self.fleet.installer_lock()
        if state is model.LockState.HELD or self.reapply_busy():
            raise Failure(INSTALLER_BUSY)
        if state is not model.LockState.FREE:
            raise Failure("could not check the installer locks")

    @contextmanager
    def installer_idle_window(self):
        self.require_idle_installer()
        with ExitStack() as locks:
            for path in self.paths.installer_locks:
                lock = locks.enter_context(os.fdopen(os.open(path, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW, 0o644), "r"))
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as error:
                    raise Failure(INSTALLER_BUSY) from error
            if self.reapply_busy():
                raise Failure(INSTALLER_BUSY)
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
        return self.run("/usr/sbin/runuser", "-u", GATEWAY_ACCOUNT, "--", "/usr/bin/test", "-r", path).returncode

    @contextmanager
    def gateway_stopped(self, window, fault=nullcontext):
        """Yield the pre-fault run ID and undo the break before any fallback start."""
        with ExitStack() as undo:
            with self.health_gate(window), self.installer_idle_window():
                window.check()
                if not self.active(model.GATEWAY) or not self.probes.gateway().ok:
                    raise Failure("the gateway must be running and healthy before injection")
                account = unit_state(self.run, model.GATEWAY, "User")
                if account.returncode or flags(account.stdout).get("User") != GATEWAY_ACCOUNT:
                    raise Failure("could not verify the gateway service identity")
                if self.gateway_settings_read(self.settings_path):
                    raise Failure("the gateway service cannot read its settings before injection")
                with self.journal() as journal:
                    broken_at = journal.last_run_id()
                undo.callback(self.evidence.guarded, self.start_gateway, "cleanup: ")
                undo.enter_context(fault())
                window.check()
                with defer_interrupts():
                    self.stop_gateway()
            yield broken_at

    @contextmanager
    def settings_unreadable(self, path, expected):
        before = mode_owner(path)
        if before != expected:
            raise Failure("settings mode/owner changed before injection")
        if before[0] == 0o600:
            raise Failure("settings injection would not change the file mode")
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
            yield
        finally:
            self.evidence.guarded(restore, "cleanup: ")

    def break_gateway(self):
        officer_ok = self.officer_check()
        settings = self.settings_path
        self.evidence.record("gateway-before.out", unit_state(self.run, model.GATEWAY))

        def check(broken_at, before):
            unmet, record = self.observe_recovery(self.journal_snapshot(broken_at), officer_ok, broken_at)
            if mode_owner(settings) != before:
                unmet.append("settings mode/owner")
            return unmet, record

        with self.unattended() as window:
            before = mode_owner(settings)
            with self.gateway_stopped(window, partial(self.settings_unreadable, settings, before)) as broken_at:
                self.evidence.log("gateway broken and stopped; no operator action until the Engineer restores it")
                recovery = window.wait_for("the Engineer restores the gateway, its dashboard socket and an officer request",
                                           lambda: check(broken_at, before))
        self.evidence.write("recovery.json", asdict(recovery))

    def journal_first(self, name, *matches, earliest=0):
        try:
            result = self.run("/usr/bin/journalctl", "-b", "-o", "json", "--no-pager",
                              "--output-fields=__MONOTONIC_TIMESTAMP", *matches, timeout=30, capture=True)
        except subprocess.TimeoutExpired as error:
            raise Failure("journal query timed out") from error
        if result.returncode:
            raise Failure(f"journal query failed (exit {result.returncode})")
        try:
            times = [int(json.loads(line)["__MONOTONIC_TIMESTAMP"]) for line in (result.stdout or "").splitlines()]
        except (ValueError, KeyError, TypeError) as error:
            raise Failure("journal query returned an invalid timestamp") from error
        first = min((value for value in times if value >= earliest), default=None)
        self.evidence.write(name, first)
        return first

    def after_reboot(self):
        fixture, boot = self.boot_identity()
        try:
            baseline = self.evidence.read_baseline()
        except (OSError, ValueError) as error:
            raise Failure("run boot-baseline on this fixture before rebooting") from error
        if (not isinstance(baseline, dict) or baseline.get("fixture") != fixture
                or not isinstance(previous := baseline.get("boot"), str) or not re.fullmatch(BOOT_ID, previous)):
            raise Failure("no valid prior boot baseline for this fixture")
        if previous == boot:
            raise Failure("the fixture has not rebooted since its baseline")
        result = unit_state(self.run, ENGINEER_UNIT, "ActiveState,UnitFileState")
        shown = flags(self.evidence.record("boot-engineer.out", result).stdout)
        if shown.get("ActiveState") != "active" or shown.get("UnitFileState") != "enabled":
            raise Failure("the Engineer is not active and enabled after boot")
        started = self.journal_first("journal-engineer-start.out", f"UNIT={ENGINEER_UNIT}", f"MESSAGE_ID={UNIT_STARTED}")
        login = self.journal_first("journal-first-login.out", f"MESSAGE_ID={SESSION_STARTED}")
        if started is None or (login is not None and login <= started):
            raise Failure(f"the Engineer did not start before the first login (started {started}, login {login})")
        self.evidence.log(f"the Engineer started at boot ({started}us), before any login ({login or 'none'})")
        self.break_gateway()

    def boot_identity(self):
        try:
            machine = self.paths.machine_id.read_text().strip()
            boot = self.paths.boot_id.read_text().strip()
        except OSError as error:
            raise Failure("could not read the fixture boot identity") from error
        if not re.fullmatch(r"[0-9a-f]{32}", machine) or not re.fullmatch(BOOT_ID, boot):
            raise Failure("invalid fixture boot identity")
        marker = self.paths.marker.stat()
        fixture = hashlib.sha256(f"{machine}:{marker.st_ino}:{self.config.state_dir}".encode()).hexdigest()
        return fixture, boot

    def boot_baseline(self):
        fixture, boot = self.boot_identity()
        self.evidence.write_baseline({"fixture": fixture, "boot": boot})
        self.evidence.log("recorded the current boot as the baseline for this fixture")

    def accounts(self):
        cfg = json.loads(Path(self.config.fleet_config).read_text())
        expected = {ENGINEER_ACCOUNT, GATEWAY_ACCOUNT} | {
            "ss-" + fleet_member_id(member["id"], "fleet member")
            for member in (cfg["rearAdmiral"], *cfg.get("captains", ()))
        }
        names = [entry.pw_name for entry in pwd.getpwall() if entry.pw_name.startswith("ss-")]
        if len(set(names)) != len(names):
            raise Failure("duplicate fleet users")
        accounts = {}
        for name in sorted(expected | set(names)):
            try:
                entry = pwd.getpwnam(name)
            except KeyError as error:
                raise Failure("could not resolve an expected fleet account") from error
            accounts[name] = Account(entry.pw_uid, entry.pw_gid, entry.pw_dir, entry.pw_shell)
        return accounts

    def snapshot(self, phase):
        sudoers = self.sudoers_digest()
        if phase == "before" and sudoers is None:
            raise Failure("the sudoers drop-in is missing or unreadable before reapply")
        users = self.accounts()
        units = self.run(engineer.SYSTEMCTL, "list-unit-files", "--no-legend", "--no-pager", "subspace-fleet-*",
                         capture=True)
        if units.returncode:
            raise Failure("systemctl list-unit-files failed")
        groups = self.run("/usr/bin/getent", "group", capture=True)
        if groups.returncode:
            raise Failure("getent group failed")
        sudo = {}
        for index, user in enumerate(users):
            result = self.evidence.record(f"{phase}-sudo-policy-{index}.out", self.run(
                "/usr/bin/env", "LC_ALL=C", *engineer.SUDO, "-l", "-U", user, timeout=30, capture=True))
            output, error = result.stdout or "", getattr(result, "stderr", "") or ""
            if result.returncode == 0 and output.strip() and not error.strip():
                sudo[user] = SudoPolicy(True, output)
            elif result.returncode == 1 and re.fullmatch(
                    rf"User {re.escape(user)} (?:is not allowed to|may not) run sudo on [^\r\n]+\.",
                    (output + error).strip()):
                sudo[user] = SudoPolicy(False)
            else:
                raise Failure("could not observe fleet account sudo policy")
        snapshot = self.journal_snapshot(self.checkpoint)
        unit_states = dict(line.split()[:2] for line in units.stdout.splitlines() if line.strip())
        return ReinstallSnapshot(users, unit_states, tuple(sorted(groups.stdout.splitlines())), sudo,
                                 sudoers, snapshot.run_ids, snapshot.reports)

    def sudoers_digest(self):
        try:
            with os.fdopen(os.open(self.paths.sudoers, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as rule:
                if stat.S_ISREG(os.fstat(rule.fileno()).st_mode):
                    return hashlib.sha256(rule.read()).hexdigest()
        except OSError:
            self.evidence.log("the Engineer's sudoers drop-in is unreadable")
        return None

    def reinstall(self):
        before = self.snapshot("before")
        self.evidence.write("reinstall.json", {"beforeCaptured": True, "afterCaptured": False})
        self.require_idle_installer()
        repair = OwnedReapply(self.fleet, self.evidence, self.clock, self.sleep).apply()
        self.evidence.log(f"installer reapply: {repair.status.value}")
        if repair.reason:
            self.evidence.private_text("reapply-reason.txt", repair.reason)
        after = self.snapshot("after")
        problems = reinstall_problems(before, after, repair)
        self.evidence.write("reinstall.json", {"beforeCaptured": True, "afterCaptured": True, "problems": problems})
        if problems:
            raise Failure("; ".join(problems))
        self.evidence.log("reinstall: no duplicate users, accounts, groups and sudo unchanged, Engineer state kept")

    def unblock(self, table):
        result = self.run("/usr/sbin/nft", "delete", "table", "inet", table, capture=True)
        self.evidence.diagnostic("nft-delete.out", result)
        if result.returncode:
            listed = self.run("/usr/sbin/nft", "list", "tables", capture=True)
            tables = [line.split() for line in (listed.stdout or "").splitlines()]
            if listed.returncode or ["table", "inet", table] in tables:
                raise Failure("could not remove the nftables table; see private diagnostics")
        self.evidence.log("IRC egress unblocked")

    @contextmanager
    def irc_blocked(self):
        port = self.config.irc.port
        table = "engineer_acceptance_" + uuid4().hex
        rules = (f"create table inet {table}\n"
                 f"add chain inet {table} out {{ type filter hook output priority 0; }}\n"
                 f"add rule inet {table} out meta skuid {ENGINEER_ACCOUNT} tcp dport {port} reject\n")
        try:
            result = self.run("/usr/sbin/nft", "-f", "-", input=rules, capture=True)
            self.evidence.diagnostic("nft-block.out", result)
            if result.returncode:
                raise Failure("could not install the nftables block")
            self.evidence.log(f"IRC egress blocked for {ENGINEER_ACCOUNT}")
            yield
        finally:
            with defer_interrupts():
                self.evidence.guarded(partial(self.unblock, table), "cleanup: ")

    def queued_report(self):
        officer_ok = self.officer_check()

        def queued(checkpoint):
            snap = self.journal_snapshot(checkpoint)
            self.reject_uncertain(snap.reports)
            for row in reversed(snap.runs):
                if restored_gateway(row) and snap.reports.get(row["id"]) is ReportState.QUEUED:
                    return [], row["id"]
            return ["queued report for a restored gateway run"], None

        def delivered(report_id, checkpoint, scope):
            snap = self.journal_snapshot(checkpoint)
            states = snap.reports
            self.reject_uncertain(states)
            unmet, recovery = self.observe_recovery(snap, officer_ok, checkpoint, report_id)
            if any(states.get(run) not in TERMINAL_REPORTS for run in scope):
                return [*unmet, "all reports queued at unblock reach a terminal state"], None
            if any(states[run] == ReportState.UNCERTAIN for run in scope):
                raise Failure("a report is uncertain: IRC delivery could not be confirmed")
            if states.get(report_id) != ReportState.SENT:
                unmet.append(f"report {report_id} sent")
            if unmet:
                return unmet, None
            row = next(row for row in snap.runs if row["id"] == report_id)
            recorded = {run: state for run, state in states.items() if run in scope or run > self.checkpoint}
            return [], DeliveryVerdict(recovery, run_evidence(row), recorded)

        with self.unattended() as window, ExitStack() as gateway:
            with ExitStack() as block:
                @contextmanager
                def start_block():
                    block.enter_context(self.irc_blocked())
                    yield

                broken_at = gateway.enter_context(self.gateway_stopped(window, start_block))
                report_id = window.wait_for("the gateway restoration report is queued while IRC is unreachable",
                                             lambda: queued(broken_at))
                with self.health_gate(window):
                    states = self.journal_snapshot(broken_at).reports
                    self.reject_uncertain(states)
                    scope = {run for run, state in states.items() if state not in TERMINAL_REPORTS}
                    # Unblock under the pass lock, but leave gateway recovery armed through the delivery wait.
                    block.close()
            verdict = window.wait_for(f"report {report_id} is sent and its gateway restoration is verified",
                                      lambda: delivered(report_id, broken_at, scope))
        self.evidence.write("delivery.json", asdict(verdict))
        self.evidence.write("recovery.json", asdict(verdict.recovery))
        self.evidence.log(f"report {report_id} queued, then sent; no newer report was uncertain at verification")

    def reject_uncertain(self, states):
        if any(run > self.checkpoint and state is ReportState.UNCERTAIN for run, state in states.items()):
            raise Failure("a report is uncertain: IRC delivery could not be confirmed")

    def inventory(self):
        script = model.APP / "lib/engineer_inventory.py"
        if not script.is_file():
            raise Skipped("engineer_inventory.py is not installed")
        result = self.evidence.record("inventory.json", self.as_engineer("/usr/bin/python3", script, "--config",
                                      model.ENGINEER_CONFIG, timeout=600, capture=True))
        if result.returncode:
            raise Failure("engineer_inventory.py failed")
        # Inventory output is untrusted and may contain structured secrets. Export only the command outcome.
        self.evidence.write("inventory.json", {"captured": True})
        self.evidence.log("inventory saved")

@dataclass(frozen=True)
class Scenario:
    run: Callable
    changes_vm: bool = True
    standalone: bool = False


def prepare_update_fixture(evidence, marker, run):
    from engineer_acceptance_update import exercise

    summary = exercise(marker, run)
    evidence.write("update-status.json", summary)
    print(json.dumps(summary, sort_keys=True))


SCENARIOS = {"break-gateway": Scenario(Harness.break_gateway), "after-reboot": Scenario(Harness.after_reboot),
             "boot-baseline": Scenario(Harness.boot_baseline, changes_vm=False),
             "reinstall": Scenario(Harness.reinstall), "queued-report": Scenario(Harness.queued_report),
             "inventory": Scenario(Harness.inventory, changes_vm=False),
             "prepare-update": Scenario(prepare_update_fixture, standalone=True)}


def command(*args, timeout=8, capture=False, input=None, text=True):
    """Keep stderr for private diagnostics, including sudo's negative policy verdict."""
    result = subprocess.run(args, timeout=timeout, input=input, text=text,
                            stdin=subprocess.DEVNULL if input is None else None,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                            stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
                            errors="replace" if text else None)
    result.started = True
    return result


def main(argv=None, paths=Paths(), require_root=True, run=command, clock=time.monotonic, sleep=time.sleep, poll=15):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenario", choices=SCENARIOS)
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--minutes", type=int, default=20)
    parser.add_argument("--fixture-cell", choices=("private-pin",),
                        help="declare this fixture was prepared for the private-pin cell; pins are checked separately")
    args = parser.parse_args(argv)
    if args.minutes <= 0:
        parser.error("--minutes must be a positive integer")
    if require_root and os.geteuid() != 0:
        sys.exit("engineer-acceptance: run as root on the fleet VM")
    if SCENARIOS[args.scenario].changes_vm or args.scenario == "boot-baseline":
        if not paths.marker.exists():
            sys.exit(f"engineer-acceptance: {paths.marker} is missing: VM is not marked disposable")
    if SCENARIOS[args.scenario].changes_vm:
        if not args.yes:
            sys.exit(f"engineer-acceptance: {args.scenario} changes the VM: pass --yes")

    def interrupt(*_):
        raise KeyboardInterrupt

    previous = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGHUP)}
    try:
        if SCENARIOS[args.scenario].standalone:
            from engineer_acceptance_update import require_disposable

            require_disposable(paths.marker)
            with acceptance_lock(paths.lock), Evidence(paths.out, args.scenario, run, clock) as evidence:
                SCENARIOS[args.scenario].run(evidence, paths.marker, run)
            return int(bool(evidence.failures))
        settings = json.loads(model.ENGINEER_CONFIG.read_text())
        config = engineer.load_config(model.ENGINEER_CONFIG)
        locked = SCENARIOS[args.scenario].changes_vm or args.scenario == "boot-baseline"
        lock = acceptance_lock(paths.lock) if locked else nullcontext()
        with lock, Evidence(paths.out, args.scenario, run, clock) as evidence:
            evidence.log(f"scenario {args.scenario}")
            harness = Harness(evidence, config, args.minutes, paths, clock=clock, sleep=sleep, poll=poll)
            try:
                try:
                    tree = model.reapply_paths(settings).checkout or model.BOOTSTRAP_CHECKOUT
                    payload = current_payload(tree, evidence.run)
                except (OSError, ValueError):
                    payload = None
                derived = settings["components"].get("irc", {}).get("derivedFrom") == "subspace"
                source = source_evidence(settings, harness.deployment_pins(settings), payload=payload,
                                         private_fixture=args.fixture_cell == "private-pin",
                                         inventory=survey_inventory(evidence.run, settings)
                                         if derived and payload
                                         else None)
                evidence.write("source.json", source)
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
