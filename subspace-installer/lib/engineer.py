#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing, contextmanager, nullcontext
from dataclasses import dataclass, replace
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
from types import SimpleNamespace
import uuid

import engineer_jobs as jobs
import engineer_requests as requests
from engineer_journal import LOCAL_INTAKE, Journal, connect
from engineer_launcher import check_model_settings
from engineer_model import (API_CHECK, APP, BAD_INPUT, BOOTSTRAP_CHECKOUT, CONFIG, DEPENDENT_CHECKS, ETC, GATEWAY,
                            INSTALLER, INSTALLER_CHECK, IRC_ACCOUNT, IRC_CHECK, LADDER, OBSERVED, PROXY, REAPPLY,
                            REPORTED_CHECKS, SELF, SUDO, SYSTEMCTL_VERBS, Action, Fault, LockState, Outcome, Repair,
                            RepairStatus, ScanResult)
from engineer_probes import INVALID_LOAD, SKIP, Probes, classify, fleet_input, irc_reachable, live_units
from engineer_report import report
from engineer_systemd import ACTIVE_UNIT_STATES, SYSTEMCTL, command, flags, show, transient, unit_state
from fleet_validate import COMMIT_SHA, UNIT, Invalid, absolute, checked_name, mapping, require
from irc_client import IrcError, IrcSettings, connection


# Take a lock without waiting. 75 (EX_TEMPFAIL) is also what install.sh --no-wait exits with when its lock is held.
TRY_LOCK = ("/usr/bin/flock", "-n", "-E", "75")
INSTALLER_BUSY = 75
SETUP_LOCK = "/run/subspace-setup.lock"  # subspace-setup's (vm/fleet_setup.py SETUP_LOCK)
# install.sh's own (acquire_install_lock), which runtime.py maintain() also holds for the maintenance timers' work, so
# it can stay held across several passes.
INSTALL_LOCK = "/run/lock/subspace-fleet.lock"
INSTALLER_LOCKS = (*TRY_LOCK, SETUP_LOCK, *TRY_LOCK, INSTALL_LOCK)
# A unit repair under the installer locks: $1 is the unit whose failed state to reset first, or empty for none, and
# the rest is the systemctl command. Use positional arguments throughout and leave 75 exclusively to flock, even if
# systemctl itself returns it.
LOCKED_REPAIR = ('reset=$1; shift; if [ -n "$reset" ]; then "$1" reset-failed -- "$reset"; fi; '
                 '"$@"; code=$?; if [ "$code" -eq 75 ]; then exit 1; fi; exit "$code"')
PROPERTIES = ("LoadState,ActiveState,SubState,Type,NRestarts,StateChangeTimestampMonotonic,"
              "NeedDaemonReload,UnitFileState,TimeoutStartUSec")
# How long a repaired unit must keep its restart count and state-change time before it counts as restored.
SETTLE_SECONDS = 10
# After this long with an installer's lock held across passes, the Engineer reports it once.
HELD_LIMIT = 30 * 60


@dataclass(frozen=True)
class EngineerConfig:
    """The settings the Engineer uses, from engineer.json, which the installer writes for it."""
    state_dir: Path
    fleet_config: str
    interval: int
    irc: IrcSettings
    checkout: Path | None  # components.subspace.checkout, for a reapply.
    units: tuple
    skipped_units: tuple
    pins: dict[str, str | None]
    # Who may make local requests, as the installer decides: root among them.
    request_operator_uids: frozenset


class Fleet:
    """The Engineer's view of the VM: systemd, installed inputs and endpoints in, repairs out."""

    def __init__(self, config, run=command, irc_probe=irc_reachable, clock=time.monotonic, sleep=time.sleep):
        self.config = config
        self.run = run
        self.irc_probe = irc_probe
        self.clock = clock
        self.sleep = sleep

    def root(self, *args, **kwargs):
        return self.run(*SUDO, *map(str, args), **kwargs)

    def unit_properties(self, name):
        result = show(name, PROPERTIES, self.run)
        props = flags(result.stdout)
        return props if result.returncode == 0 or props.get("LoadState") in INVALID_LOAD else {}

    def recent_error_ids(self, unit):
        if not unit or not UNIT.fullmatch(unit):
            return []
        result = self.root("/usr/bin/journalctl", "--namespace=subspace-fleet", "-u", unit, "-n", "8",
                           "--since=-15min", "-p", "err", "--output=json", "--output-fields=MESSAGE_ID", capture=True)
        ids = []
        if result.returncode == 0:
            for line in (result.stdout or "").splitlines():
                try:
                    value = json.loads(line).get("MESSAGE_ID", "")
                    if re.fullmatch(r"[a-f0-9]{32}", value):
                        ids.append(value)
                except (AttributeError, TypeError, ValueError):
                    pass
        return ids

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

    def repair(self, fault):
        if fault.action is Action.REAPPLY:
            return self.reapply()
        if fault.action not in SYSTEMCTL_VERBS:
            raise ValueError(f"No repair carries out {fault.action.value}: it only records and reports.")
        # A daemon-reload takes no unit; every other repair acts on its unit and resets its failed state first.
        verb = SYSTEMCTL_VERBS[fault.action]
        if fault.action is Action.RELOAD:
            reset, args = "", (SYSTEMCTL, verb)
        else:
            reset, args = fault.key, (SYSTEMCTL, verb, "--", fault.key)
        code = self.root(*INSTALLER_LOCKS, "/bin/sh", "-c", LOCKED_REPAIR, "engineer-unit-repair", reset, *args,
                         timeout=65).returncode
        if code == INSTALLER_BUSY:
            return Repair(RepairStatus.BUSY, "installer busy")
        return Repair(RepairStatus.APPLIED if code == 0 else RepairStatus.FAILED)

    def reapply_busy(self):
        return unit_state(REAPPLY, self.run) in ACTIVE_UNIT_STATES

    def installer_lock(self):
        code = self.root(*INSTALLER_LOCKS, "/usr/bin/true").returncode
        return {0: LockState.FREE, INSTALLER_BUSY: LockState.HELD}.get(code, LockState.UNKNOWN)

    def verify(self, fault, repair):
        """The pass after a repair that was carried out. Units can start before their sockets open, so an applied
        repair gets a short grace period first. A repaired unit that is up must also stay up for a while: if it does
        not, the pass says so, so the verdict, status and report all see the same failure."""
        applied = repair.status is RepairStatus.APPLIED
        if applied:
            self.sleep(2)
        scan = self.scan()
        target = fault.key
        if applied and target in scan.units and (scan.units[target] or target in DEPENDENT_CHECKS):
            if self.stays_up(target):
                if target in DEPENDENT_CHECKS:
                    return self.scan()  # Its socket may have opened during the settle window.
            elif scan.units[target]:
                return scan.with_fault(Fault(target, "restarted again", "unit did not stay up after the repair", fault.action))
        return scan

    def stays_up(self, unit):
        """Whether a just-repaired unit keeps running: its restart count and state-change time hold still."""
        keys = ("ActiveState", "NRestarts", "StateChangeTimestampMonotonic")
        before = self.unit_properties(unit)
        if before.get("ActiveState") != "active":
            return False
        self.sleep(SETTLE_SECONDS)
        after = self.unit_properties(unit)
        return after.get("ActiveState") == "active" and all(before.get(key) == after.get(key) for key in keys)

    def root_owned_tree(self, path):
        """Whether root alone can change path: it and every directory above it are root's and writable by nobody
        else, and nothing under it is another account's, writable by others or special. A writable ancestor could
        replace the tree."""
        paths = (*reversed(path.parents), path)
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
        # One source of truth: the configured installer tree, or the setup payload, must be root's alone and match
        # the installed payload's manifest file for file. Never fall back to another tree on a mismatch.
        tree = self.config.checkout or BOOTSTRAP_CHECKOUT
        if not self.root_owned_tree(tree):
            return Repair(RepairStatus.FAILED, "installer checkout is not a protected root-owned tree")
        installer = tree / "subspace-installer"
        if self.root("/usr/bin/env", "-C", installer, "/usr/bin/sha256sum", "--check", "--status",
                     APP / "lib/installer-payload.sha256", timeout=30).returncode:
            return Repair(RepairStatus.FAILED, "installer checkout does not match the installed payload")
        # Do not run guided setup (it can resolve newer releases). Use installed inputs, without pruning.
        # A transient service survives a restart of the calling Engineer during activation. Its output goes to the
        # fleet's root-only journal namespace, never to a report.
        result = transient(self.root, REAPPLY, (*TRY_LOCK, SETUP_LOCK, installer / "install.sh",
                                               "upgrade", "--no-wait", "--config", self.config.fleet_config),
                           "StandardOutput=journal")
        if result.returncode == INSTALLER_BUSY:
            return Repair(RepairStatus.BUSY, "installer busy")
        if result.returncode:
            return Repair(RepairStatus.FAILED, "installer reapply did not complete")
        return Repair(RepairStatus.APPLIED)


def backoff(fault, outcome, attempts, recovered):
    """Seconds before fault's action may be tried on its target again, after attempts earlier tries. A deferred run
    tried nothing and has no backoff."""
    if recovered:
        return 60
    if fault.action is Action.RELOAD and outcome is Outcome.UNRESOLVED:
        return 0  # Systemd definitions were refreshed; a persistent fault can reapply next pass.
    return min(3600, 60 * 2 ** min(attempts, 6))


def verdict(fault, scan, repair=None):
    """(outcome, what was seen after, verification) for a run on fault, from the pass after it alone."""
    target = fault.key
    remaining = scan.faults.get(target)
    not_checked = not scan.covers(target)
    deferred = repair is not None and repair.status is RepairStatus.BUSY
    # One definition of restored, which the model job policy uses too.
    outcome = (Outcome.DEFERRED if deferred else Outcome.OBSERVED if fault.action in OBSERVED else
               Outcome.RESTORED if scan.restored(target) else Outcome.UNRESOLVED)
    after = remaining.observed if remaining else "not checked" if not_checked else "responding"
    applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
    verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied}
    if repair and repair.reason:
        verification["repairError"] = repair.reason
    return outcome, after, verification


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record and the Fleet does the work."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time):
        self.fleet, self.config = fleet, config
        self.connect, self.clock = connect, clock
        self.journal = Journal(db, clock)


    def reconcile(self, scan):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        for run, fault in self.journal.recover():
            outcome, after, verification = verdict(fault, scan)
            attempts = self.journal.attempts(fault.key, fault.action.value)
            self.journal.settle(run, fault, outcome, verification,
                                report=report(run, fault, outcome, after, scan, self.config.irc.channel),
                                retry_after=backoff(fault, outcome, attempts, recovered=True))

    def next_fault(self, fault):
        """The fault with the first action on its ladder (LADDER) that has not already failed for its target."""
        failed = self.journal.failed_actions(fault.key)
        action, previous = fault.action, None
        while action in LADDER and action.value in failed:
            previous, action = action, LADDER[action]
        if previous is None:
            return fault
        return replace(fault, cause=f"{previous.value} did not restore the unit", action=action)

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        attempts = self.journal.attempts(target, action.value)
        observe = action in OBSERVED
        # One reinstall can cover several broken units, so a reapply is not retried under a new unit name either.
        shared = Action.REAPPLY.value if action is Action.REAPPLY else None
        if self.journal.blocked(target, shared) or observe and attempts:
            return scan, None
        run = (self.journal.begin_escalation if action is Action.ESCALATE else self.journal.begin)(fault)
        # A claim committed before begin wins; later claims see the started repair and wait.
        if not observe and jobs.conflicts(self.journal, self.fleet, fault):
            outcome = Outcome.MODEL_CONFLICT
            _, _, verification = verdict(fault, scan)
            self.journal.settle(run, fault, outcome, verification, retry_after=None)
            return scan, outcome
        repair = None
        if not observe:
            repair = self.fleet.repair(fault)
            if repair.status is not RepairStatus.BUSY:
                scan = self.fleet.verify(fault, repair)
        outcome, after, verification = verdict(fault, scan, repair)
        deferred = outcome is Outcome.DEFERRED
        self.journal.settle(run, fault, outcome, verification,
                            report=None if deferred else report(
                                run, fault, outcome, after, scan, self.config.irc.channel,
                                repair.reason if repair else None),
                            retry_after=None if deferred else backoff(fault, outcome, attempts, recovered=False))
        return scan, outcome

    def record_pass(self, scan, **extra):
        self.journal.set_status("lastPass", {"at": int(self.clock()), "checks": scan.checks(),
                                             "faults": list(scan.faults), **extra})

    def observe_only(self, fault, config_ok=None, **extra):
        """Record fault without changing anything, report it once, and send any queued reports."""
        scan, _ = self.attempt(fault, ScanResult({}, {}, config_ok, {fault.key: fault}))
        self.record_pass(scan, **extra)
        self.flush()

    def flush(self):
        queued = self.journal.pending_reports()
        if not queued:
            return
        config = self.config.irc
        try:
            with self.connect(config, "Subspace Chief Engineer") as irc:
                for run, message in queued:
                    # IRC has no idempotency key. After a send without a confirmed echo, hold the
                    # receipt for inspection instead of duplicating a possibly published report.
                    self.journal.mark_report(run, "sending")
                    irc.announce(config.channel, message)
                    self.journal.mark_report(run, "sent")
        except (OSError, IrcError):
            self.journal.mark_report(None, "uncertain")

    def defer(self, **extra):
        """A pass an installer, maintenance or a reapply holds off. Held across passes past HELD_LIMIT, it is
        reported once; the time it was first seen held stays in status until it is free."""
        now = int(self.clock())
        since = self.journal.status("installerHeldSince") or now
        self.journal.set_status("installerHeldSince", since)
        held = {"deferred": "installer lock held", "heldSince": since, **extra}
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
            self.observe_only(Fault(INSTALLER_CHECK, "failed", "could not check the installer locks"))
            return
        if lock is LockState.HELD or self.fleet.reapply_busy():
            self.defer()
            return
        scan = self.fleet.scan()
        self.reconcile(scan)
        extra, skipped = {}, []
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # Re-scan after each action so one repair cannot cause redundant restarts of other affected units, and
        # attempt each later fault as the latest scan sees it.
        for key in sorted(scan.faults, key=lambda key: self.next_fault(scan.faults[key]).action is not Action.REAPPLY):
            if (current := scan.faults.get(key)) is not None:
                scan, outcome = self.attempt(self.next_fault(current), scan)
                if outcome is Outcome.MODEL_CONFLICT:
                    skipped.append(key)
                    extra["skippedRepairs"] = skipped
                elif outcome is Outcome.DEFERRED:
                    self.defer(**extra)
                    return
        self.journal.set_status("installerHeldSince", None)
        self.journal.expire(scan.faults)
        jobs.retire(self.journal, scan)
        self.record_pass(scan, **extra)
        if scan.endpoints.get(IRC_CHECK):
            self.flush()


def load_config(path):
    """The Engineer's health settings. Model settings are checked only by the worker."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    state_dir, fleet_config = (absolute(data.get(key), key) for key in ("stateDir", "fleetConfig"))
    components = mapping(data.get("components"), "components")
    require("subspace" in components, "components must include subspace")
    checkout, pins = None, {}
    for name, component in components.items():
        component = mapping(component, f"components.{name}")
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and COMMIT_SHA.fullmatch(ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        pins[name] = ref
        if component.get("checkout") is not None:
            component_checkout = Path(absolute(component["checkout"], f"components.{name}.checkout"))
            if name == "subspace":
                require(component_checkout != component_checkout.parent and ".." not in component_checkout.parts,
                        "components.subspace.checkout must name a non-root directory without '..'")
                checkout = component_checkout
    irc_settings = IrcSettings.from_mapping(data.get("irc"))
    checked_name(irc_settings.account, IRC_ACCOUNT, "irc.account")
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    operators = data.get("requestOperatorUids")
    require(isinstance(operators, list) and all(type(uid) is int and 0 <= uid < 2**32 - 1 for uid in operators),
            "requestOperatorUids must be a list of Linux user IDs")
    return EngineerConfig(Path(state_dir), fleet_config, interval, irc_settings, checkout,
                          tuple(unit for unit in supported if unit not in SELF), skipped, pins, frozenset(operators))


def run_passes(engineer, lock, once=False, sleep=time.sleep):
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if once:
                print("Engineer pass already running.")
                return
            sleep(1)
            continue
        else:
            try:
                engineer.check()
            except BAD_INPUT:
                # Never expose malformed input or let it end supervision. As any other fault, it is reported once
                # and then backs off until a pass succeeds.
                engineer.observe_only(Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"),
                                      config_ok=False)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if once:
                return
        sleep(engineer.config.interval)


@contextmanager
def opened(args, lock=True):
    """What run, check and model-worker share: the configuration and its path, the journal and the pass lock."""
    os.umask(0o077)
    settings = args.config.resolve()
    config = load_config(settings)
    database = config.state_dir / "engineer.sqlite3"
    config.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(connect(database)) as db, \
            ((config.state_dir / "check.lock").open("a") if lock else nullcontext()) as pass_file:
        yield SimpleNamespace(config=config, settings=settings, db=db, lock=pass_file, database=database)


def status(args):
    """Print the last pass, run, reports, model jobs and local intake, reading the journal without creating it."""
    config = load_config(args.config.resolve())
    summary = Journal.summary_at(config.state_dir / "engineer.sqlite3")
    summary[LOCAL_INTAKE] = requests.intake_state(summary[LOCAL_INTAKE], requests.SOCKET)
    print(json.dumps({"skippedUnits": list(config.skipped_units), **summary}))


def run(args):
    """The long-running service: local request intake beside the repair passes. Only it takes requests."""
    with opened(args) as state:
        requests.start(state.database, state.config.request_operator_uids)
        run_passes(Engineer(state.db, Fleet(state.config), state.config), state.lock)


def check(args):
    """One repair pass, as the daily check runs it; it takes no requests."""
    with opened(args) as state:
        run_passes(Engineer(state.db, Fleet(state.config), state.config), state.lock, once=True)


def model_worker(args):
    check_model_settings(args.config.resolve())  # Only the worker needs the model settings.
    with opened(args, lock=False) as state:
        jobs.ModelWorker(Journal(state.db), Fleet(state.config), state.config, state.settings).loop()


def parser():
    top = argparse.ArgumentParser(description=__doc__)
    verbs = top.add_subparsers(dest="verb", required=True)
    for name, handler in (("run", run), ("check", check), ("status", status), ("model-worker", model_worker)):
        verb = verbs.add_parser(name)
        verb.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
        verb.set_defaults(handler=handler)
    # The request verbs read no configuration: an operator cannot read engineer.json, only reach the socket.
    request = verbs.add_parser("request", help="ask the Engineer to do something; put -- before text starting -")
    request.add_argument("text", type=requests.request_text)
    request.add_argument("--request-id", type=uuid.UUID, help="the UUID printed when admission was not confirmed")
    request.set_defaults(handler=lambda args: requests.submit(args.text, args.request_id))
    lookup = verbs.add_parser("request-status", help="show one of your requests")
    lookup.add_argument("number", type=requests.request_number)
    lookup.set_defaults(handler=lambda args: requests.lookup(args.number))
    return top


def main(argv=None):
    args = parser().parse_args(argv)
    args.handler(args)


if __name__ == "__main__":
    try:
        main()
    except Invalid as error:
        sys.exit(f"Engineer configuration: {str(error).rstrip('.')}.")
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        sys.exit("Engineer could not load its configuration or local state.")
