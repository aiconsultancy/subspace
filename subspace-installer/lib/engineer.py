#!/usr/bin/python3
"""Diagnose and restore the installed fleet without depending on its services."""

import argparse
from contextlib import closing
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
import uuid

import engineer_jobs as jobs
import engineer_requests as requests
from engineer_journal import Journal, connect
from engineer_lock import pass_lock
from engineer_model import (API_CHECK, APP, CONFIG, ETC, GATEWAY, INSTALLER, IRC_ACCOUNT, IRC_CHECK, MODEL_WORKER,
                            NEXT_STEP, OBSERVED, PROXY, REAPPLY, REPORTED_CHECKS, SELF, SYSTEMCTL_VERBS,
                            Action, Fault, LockState, Outcome, Repair, RepairStatus, ScanResult)
from engineer_probes import (ACTIVE_UNIT_STATES, INVALID_LOAD, SKIP, SYSTEMCTL, Probes, classify, command, fleet_input,
                             irc_reachable, live_units, unit_state)
from engineer_report import report
from fleet_validate import UNIT, Invalid, absolute, channel, checked_name, host, mapping, port, require
from irc_client import IrcError, IrcSettings, connection


# Guided setup's copy of the setup payload: the installer tree a reapply runs when engineer.json names no other
# checkout. Either tree must match the installed payload's manifest before it runs.
BOOTSTRAP_CHECKOUT = Path("/opt/subspace/bootstrap")
SUDO = ("/usr/bin/sudo", "-n")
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
SHA = re.compile(r"[0-9a-f]{40}")  # As runtime.py writes a pin.
# How long a repaired unit must keep its restart count and state-change time before it counts as restored.
SETTLE_SECONDS = 10
# After this long with an installer's lock held across passes, the Engineer reports it once.
HELD_LIMIT = 30 * 60


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


@dataclass(frozen=True)
class EngineerConfig:
    """The settings the Engineer uses, from engineer.json, which the installer writes for it."""
    state_dir: Path
    fleet_config: str
    interval: int
    irc: IrcSettings
    components: dict
    units: tuple
    skipped_units: tuple
    model_settings: Path | None = None
    # Who may make local requests, as the installer decides (root among them), or None: local intake is off.
    request_operator_uids: frozenset | None = None

    @property
    def subspace(self):
        return self.components["subspace"]

    @property
    def checkout(self):
        value = self.subspace.get("checkout")
        return Path(value) if value is not None else None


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
            if unit == MODEL_WORKER:
                fault = None if props.get("ActiveState") == "active" else Fault(
                    unit, "not active", "model worker is not running")
            else:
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

    def stays_up(self, unit, sleep):
        """Whether a just-repaired unit keeps running: its restart count and state-change time hold still."""
        keys = ("ActiveState", "NRestarts", "StateChangeTimestampMonotonic")
        before = self.unit_properties(unit)
        sleep(SETTLE_SECONDS)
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
        result = self.root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + REAPPLY,
                           "--property=LogNamespace=subspace-fleet", "--property=StandardOutput=journal",
                           "--property=StandardError=journal", *TRY_LOCK, SETUP_LOCK,
                           installer / "install.sh", "upgrade", "--no-wait", "--config", self.config.fleet_config,
                           timeout=None)
        if result.returncode == INSTALLER_BUSY:
            return Repair(RepairStatus.BUSY, "installer busy")
        if result.returncode:
            return Repair(RepairStatus.FAILED, "installer reapply did not complete")
        return Repair(RepairStatus.APPLIED)


def backoff(fault, outcome, attempts, recovered):
    """Seconds before fault's action may be tried on its target again, after attempts earlier tries."""
    if outcome is Outcome.DEFERRED:
        return 0  # Nothing was tried; the next pass may try.
    if recovered:
        return 60
    if fault.action is Action.RELOAD and outcome is Outcome.UNRESOLVED:
        return 0  # Systemd definitions were refreshed; a persistent fault can reapply next pass.
    return min(3600, 60 * 2 ** min(attempts, 6))


class Engineer:
    """The repair policy: which action each fault gets, when a repair counts as done, and what is reported. The
    journal (engineer_journal.py) keeps the record and the Fleet does the work."""

    def __init__(self, db, fleet, config, connect=connection, clock=time.time, sleep=time.sleep):
        self.fleet, self.config = fleet, config
        self.connect, self.clock, self.sleep = connect, clock, sleep
        self.journal = Journal(db, clock)
        self.skipped = []

    def verdict(self, fault, scan, repair=None):
        """(outcome, what was seen after, verification) for a run on fault, from the pass after it alone."""
        target = fault.key
        remaining = scan.faults.get(target)
        not_checked = not scan.covers(target)
        deferred = repair is not None and repair.status is RepairStatus.BUSY
        outcome = (Outcome.DEFERRED if deferred else Outcome.OBSERVED if fault.action in OBSERVED else
                   Outcome.RESTORED if scan.restored(target) else Outcome.UNRESOLVED)
        after = remaining.observed if remaining else "not checked" if not_checked else "responding"
        applied = None if repair is None or deferred else repair.status is RepairStatus.APPLIED
        verification = {"checks": scan.checks(), "after": after, "actionSucceeded": applied}
        if repair and repair.reason:
            verification["repairError"] = repair.reason
        return outcome, after, verification

    def report(self, run, fault, outcome, after, scan, repair=None):
        return report(run, fault, outcome, after, scan, self.config.irc.channel, repair.reason if repair else None)

    def reconcile(self, scan):
        # No action is replayed on startup. Observe system state and finish the interrupted run.
        for run, fault in self.journal.recover():
            outcome, after, verification = self.verdict(fault, scan)
            attempts = self.journal.attempts(fault.key, fault.action.value)
            self.journal.settle(run, fault, outcome, verification, report=self.report(run, fault, outcome, after, scan),
                                retry_after=backoff(fault, outcome, attempts, recovered=True))

    def novel_fault(self, fault):
        """Notification after the escalation and its model job are committed together."""

    def next_fault(self, fault):
        """The fault with the first action on its ladder (NEXT_STEP) that has not already failed for its target."""
        failed = self.journal.failed_actions(fault.key)
        action, previous = fault.action, None
        while action in NEXT_STEP and action.value in failed:
            previous, action = action, NEXT_STEP[action]
        if previous is None:
            return fault
        return replace(fault, cause=f"{previous.value} did not restore the unit", action=action)

    def attempt(self, fault, scan):
        target, action = fault.key, fault.action
        attempts = self.journal.attempts(target, action.value)
        observe = action in OBSERVED
        if not observe and jobs.conflicts(self.journal, self.fleet, fault):
            self.skipped.append(target)
            return scan, False
        # One reinstall can cover several broken units, so a reapply is not retried under a new unit name either.
        shared = Action.REAPPLY.value if action is Action.REAPPLY else None
        if self.journal.blocked(target, shared) or observe and attempts:
            return scan, False
        run = self.journal.begin(fault, enqueue=action is Action.ESCALATE)
        repair = None
        model_blocked = not observe and jobs.conflicts(self.journal, self.fleet, fault)
        if action is Action.ESCALATE:
            self.novel_fault(fault)
        elif model_blocked:
            # The worker may have claimed a job before this run was durably marked started.
            self.skipped.append(target)
            repair = Repair(RepairStatus.BUSY, "model attempt overlaps this repair")
        elif not observe:
            repair = self.fleet.repair(fault)
            # Units can start before their sockets open. Verify the actual service after a short grace period.
            if repair.status is RepairStatus.APPLIED:
                self.sleep(2)
            if repair.status is not RepairStatus.BUSY:
                scan = self.fleet.scan()
                # A unit that is up now may still crash moments later: it must also hold still for a while. If it
                # does not, the pass says so, so the verdict, status and report all see the same failure.
                if (repair.status is RepairStatus.APPLIED and scan.units.get(target) and target not in scan.faults
                        and not self.fleet.stays_up(target, self.sleep)):
                    scan = replace(scan, units={**scan.units, target: False}, faults={**scan.faults, target: Fault(
                        target, "restarted again", "unit did not stay up after the repair", action)})
        outcome, after, verification = self.verdict(fault, scan, repair)
        deferred = outcome is Outcome.DEFERRED
        self.journal.settle(run, fault, outcome, verification,
                            report=None if deferred else self.report(run, fault, outcome, after, scan, repair),
                            retry_after=backoff(fault, outcome, attempts, recovered=False))
        return scan, deferred and not model_blocked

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

    def defer(self):
        """A pass an installer, maintenance or a reapply holds off. Held across passes past HELD_LIMIT, it is
        reported once; the time it was first seen held stays in status until it is free."""
        now = int(self.clock())
        since = self.journal.status("installerHeldSince") or now
        self.journal.set_status("installerHeldSince", since)
        held = {"deferred": "installer lock held", "heldSince": since}
        if now - since >= HELD_LIMIT:
            minutes = (now - since) // 60
            fault = Fault(INSTALLER, f"held for {minutes} min", "an installer or maintenance has held its lock "
                          "across passes")
            self.observe_only(fault, **held)
        else:
            self.journal.set_status("lastPass", {"at": now, **held})

    def check(self):
        self.skipped.clear()
        lock = self.fleet.installer_lock()
        if lock is LockState.UNKNOWN:
            # Without knowing whether an installer runs, change nothing, but say so rather than skip silently.
            self.observe_only(Fault(INSTALLER, "check failed", "could not check the installer locks"))
            return
        if lock is LockState.HELD or self.fleet.reapply_busy():
            self.defer()
            return
        scan = self.fleet.scan()
        self.reconcile(scan)
        # Plan from the journal first, then apply configuration before restarting services that might depend on it.
        # Re-scan after each action so one repair cannot cause redundant restarts of other affected units, and
        # attempt each later fault as the latest scan sees it.
        for key in sorted(scan.faults, key=lambda key: self.next_fault(scan.faults[key]).action is not Action.REAPPLY):
            if (current := scan.faults.get(key)) is not None:
                scan, busy = self.attempt(self.next_fault(current), scan)
                if busy:
                    self.defer()
                    return
        self.journal.set_status("installerHeldSince", None)
        self.journal.expire(scan.faults)
        self.journal.retire_jobs(scan)
        self.record_pass(scan, **({"skippedRepairs": self.skipped} if self.skipped else {}))
        if scan.endpoints.get(IRC_CHECK):
            self.flush()


def load_config(path):
    """The Engineer's settings. engineer.json's other keys, such as its model and deployment repository, are not
    the repair service's and are left to whatever reads them. Every component's ref is checked: engineer.json gives
    each as a full commit SHA or null."""
    data = mapping(json.loads(path.read_text()), "Engineer configuration")
    interval = data.get("checkIntervalSeconds")
    require(type(interval) is int and interval >= 1, "checkIntervalSeconds must be a positive whole number")
    state_dir, fleet_config = (absolute(data.get(key), key) for key in ("stateDir", "fleetConfig"))
    components = mapping(data.get("components"), "components")
    require("subspace" in components, "components must include subspace")
    for name, component in components.items():
        component = mapping(component, f"components.{name}")
        ref = component.get("ref", "")
        require(ref is None or isinstance(ref, str) and SHA.fullmatch(ref),
                f"components.{name}.ref must be a full lowercase commit SHA or null")
        if component.get("checkout") is not None:
            path = Path(absolute(component["checkout"], f"components.{name}.checkout"))
            if name == "subspace":
                require(path != path.parent and ".." not in path.parts,
                        "components.subspace.checkout must name a non-root directory without '..'")
    irc = mapping(data.get("irc"), "irc")
    name = checked_name(irc.get("account"), IRC_ACCOUNT, "irc.account")
    password, tls = irc.get("password"), irc.get("tls")
    require(isinstance(password, str) and password, "irc.password must be set")
    require(type(tls) is bool, "irc.tls must be true or false")
    irc_settings = IrcSettings(host(irc.get("host"), "irc.host"), port(irc.get("port"), "irc.port"), tls, name, password,
                               channel(irc.get("channel"), "irc.channel"),
                               absolute(irc["caFile"], "irc.caFile") if "caFile" in irc else None)
    units = data.get("units")
    require(isinstance(units, list), "units must be a list")
    supported = [unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)]
    skipped = tuple(unit if isinstance(unit, str) else "<invalid unit name>" for unit in units if unit not in supported)
    model_settings = None
    if any(key in data for key in ("opencodeConfig", "proxyKey", "proxyKeyEnv", "sessionModel")):
        absolute(data.get("opencodeConfig"), "opencodeConfig")
        require(isinstance(data.get("proxyKey"), str) and data["proxyKey"], "proxyKey must be set")
        require(data.get("proxyKeyEnv") == "CLIPROXYAPI_API_KEY", "proxyKeyEnv must name the proxy key variable")
        session = mapping(data.get("sessionModel"), "sessionModel")
        require(all(isinstance(session.get(key), str) and session[key] for key in ("providerID", "id")),
                "sessionModel must identify a provider and model")
        model_settings = path.resolve()
    operators = data.get("requestOperatorUids")
    require(operators is None or isinstance(operators, list)
            and all(type(uid) is int and 0 <= uid < 2**32 - 1 for uid in operators),
            "requestOperatorUids must be a list of Linux user IDs")
    return EngineerConfig(Path(state_dir), fleet_config, interval, irc_settings, components,
                          tuple(unit for unit in supported if unit not in SELF), skipped, model_settings,
                          None if operators is None else frozenset(operators))


def run_passes(engineer, lock, once=False, sleep=time.sleep):
    while True:
        with pass_lock(lock) as acquired:
            if acquired:
                try:
                    engineer.check()
                except jobs.BAD_INPUT:
                    engineer.observe_only(Fault(CONFIG, "invalid or unreadable", "installed health input was invalid"),
                                          config_ok=False)
            elif once:
                print("Engineer pass already running.")
        if once:
            return
        sleep(engineer.config.interval if acquired else 1)


def service(args):
    """run, check, status and model-worker: the Engineer's own verbs, on its configuration and journal."""
    os.umask(0o077)
    config = load_config(args.config)
    directory = config.state_dir
    database = directory / "engineer.sqlite3"
    if args.verb == "status":
        print(json.dumps({"skippedUnits": list(config.skipped_units), **Journal.summary_at(database)}))
        return
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    worker = args.verb == "model-worker"
    with (directory / ("model-claims.lock" if worker else "check.lock")).open("a") as lock, \
            closing(connect(database)) as db:
        engineer = Engineer(db, Fleet(config), config)
        if worker:
            jobs.ModelWorker(engineer.journal, engineer.fleet, config, lock).loop()
            return
        if args.verb == "run":  # Only the long-running service takes local requests, never the daily check.
            requests.start(database, config.request_operator_uids)
        run_passes(engineer, lock, once=args.verb == "check")


def parser():
    top = argparse.ArgumentParser(description=__doc__)
    verbs = top.add_subparsers(dest="verb", required=True)
    for name in ("run", "check", "status", "model-worker"):
        verb = verbs.add_parser(name)
        verb.add_argument("--config", type=Path, default=Path("/etc/subspace-fleet/engineer.json"))
        verb.set_defaults(handler=service)
    # The request verbs read no configuration: an operator cannot read engineer.json, only reach the socket.
    request = verbs.add_parser("request", help="ask the Engineer to do something; put -- before text starting -")
    request.add_argument("text", type=requests.request_text)
    request.add_argument("--request-id", type=uuid.UUID, help="the UUID printed when admission was not confirmed")
    request.set_defaults(handler=lambda args: requests.submit(args.text, args.request_id))
    status = verbs.add_parser("request-status", help="show one of your requests")
    status.add_argument("number", type=requests.request_number)
    status.set_defaults(handler=lambda args: requests.lookup(args.number))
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
