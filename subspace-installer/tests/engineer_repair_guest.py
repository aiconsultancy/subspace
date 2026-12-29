"""Run the Chief Engineer's model repair through real systemd on a marked disposable VM (SUB-174 item 90).

Run as root from a trusted, root-owned clean source archive, on a VM marked disposable (/etc/subspace-disposable),
never on a fleet:

  /usr/bin/python3 -I -B ARCHIVE/subspace-installer/tests/engineer_repair_guest.py --yes [--cases conflict,...]
      [--evidence DIR] [--ballast MIB] [--keep]

It copies the archive's lib/ to /opt/subspace-fleet, the installed app root, so every repair runs the installed
command itself (InstalledRunner: /usr/bin/python3 -I -B /opt/subspace-fleet/lib/engineer_repair.py), with
the real installer lease through sudo and its broker. Its bin/opencode is the ScriptedModel, as a root-owned link
into each case's model directory (production's is a root-owned binary).

The planner passes run from a copy of the archive's subspace-installer and deployment-repo under
/var/lib/subspace-repair-guest/src, whose subspace-installer/lib is a link to /opt/subspace-fleet/lib.

Each planner run is one start of a real update unit: the shipped update_unit(), rendered for the fixture's paths
with only its ExecStart replaced by one planner pass of this script (--child), keeps its User=ss-fleet-engineer,
slice and ExecStopPost teardown. Its scratch is the shipped pair_mount(), StopWhenUnneeded=yes included, so it
really empties between runs. Repairs run as real transient units through engineer_repair.ModelRepair and
IntegrationWorker, as ss-fleet-engineer with sudo. Inputs are synthetic: the update fixture's fictional
repositories and the ScriptedModel; no network, credential or real model.

Before the cases, one start-up check runs the installed command with nothing scripted: it must exit 75 because the
model's provider is unavailable, after the lease was granted, not because the lease was refused.

The cases are SCHEDULES below, each one's planner runs, and expect() gives what each must show. Evidence (each
case's results, each repair unit's command, user, result and timing, the journals, and peak scratch use) goes to
--evidence, by default /root/engineer-acceptance/, before anything is removed. Everything the driver created is
removed afterwards, on success, failure or Ctrl-C, unless --keep is given.
"""

import argparse
from contextlib import nullcontext
from functools import cache
import json
import os
from pathlib import Path
import pickle
import pwd
import shutil
import signal
import sqlite3
import subprocess
import sys
import time

APP = Path("/opt/subspace-fleet")
FLEET_ETC = Path("/etc/subspace-fleet")
LOCKS = (Path("/run/subspace-setup.lock"), Path("/run/lock/subspace-fleet.lock"))
UNIT = "subspace-fleet-engineer-repair-guest.service"
PREFLIGHT = "subspace-fleet-engineer-repair-guest-preflight.service"
SUDOERS = Path("/etc/sudoers.d/subspace-repair-guest")
SYSTEMCTL = "/usr/bin/systemctl"
LANE = "subspace-fleet-engineer-integration-"
ROOT = Path("/var/lib/subspace-repair-guest")
SRC = ROOT / "src"  # The planner passes' tree: the archive's, with its lib/ the app root's.
SHORT = "short"  # A planner run with too little time left for a launch: it may only replay or recover.
# Each planner run: (where its pass pauses, how the root side then ends it: SIGKILL or systemctl stop).
SCHEDULES = {
    "conflict": [(None, None)] * 4,  # The model unavailable for three runs, then repairing.
    "check": [("late-staging", None), (None, None)],  # Too little time once staged, then repairing.
    "killed-mid": [("mid", "kill"), (None, None), (None, None)],
    "killed-after-import": [("after-import", "kill"), (None, None), (None, None)],
    "killed-after-seal": [("after-seal", "kill"), (SHORT, None)],  # The short run must use the sealed result.
    "deployment-killed-mid": [("mid", "stop"), (None, None), (None, None)],
    "deployment-killed-after-import": [("after-import", "kill"), (None, None), (None, None)],
    "deployment-killed-after-seal": [("after-seal", "kill"), (SHORT, None)],
}
CASES = tuple(SCHEDULES)
SCRIPT_AT = {"conflict": 3}  # The planner run whose repair the model answers; 0 otherwise.
DIFFERENCES = (
    "bin/opencode is a root-owned link into the case's model directory, which ss-fleet-engineer can write; "
    "production's is a root-owned binary",
    "the Engineer's settings are the driver's own engineer.json, not /etc/subspace-fleet/engineer.json",
    "each planner unit's ExecStart is one pass of this driver, and its ExecCondition is dropped",
    "the fixture writes its own sudoers drop-in granting ss-fleet-engineer full passwordless sudo, as production's "
    "rule does",
    "the model is the ScriptedModel, swapped in for the real one",
)


# The planner pass, run as ss-fleet-engineer inside the planner unit (--child).

def add_ballast(fixture, mib, work):
    """One incompressible file of mib MiB on the fixture fork's branch, which becomes the fork's pinned head: every
    checkout of it, the repair's included, then holds as much as a real fork's tree might."""
    from engineer_inventory_fixture import git
    clone = work / "ballast-clone"
    git("clone", "--quiet", "--branch", "main", str(fixture.fork), str(clone))
    with (clone / "ballast.bin").open("wb") as ballast:
        for _ in range(mib):
            ballast.write(os.urandom(1 << 20))
    git("add", "ballast.bin", cwd=clone)
    git("-c", "user.name=Example Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m",
        "chore: add scratch ballast", cwd=clone)
    git("push", "--quiet", str(fixture.fork), "HEAD:main", cwd=clone)
    fixture.private = git("rev-parse", "HEAD", cwd=clone)
    shutil.rmtree(clone)


def budget(pause):
    """The planner run's seconds: its unit's start timeout, or for a short run less than a launch needs."""
    from engineer_model import UPDATE_START_TIMEOUT
    from engineer_repair import MINIMUM, RESERVE
    return RESERVE + MINIMUM - 1 if pause == SHORT else UPDATE_START_TIMEOUT


def repair_runner(guest):
    """The installed command, with the run's own settings: the runner every guest case repairs with."""
    from engineer_repair import InstalledRunner
    return InstalledRunner(Path(os.environ["GUEST_SETTINGS"]))


@cache
def guest_model():
    from engineer_update_fixture import ScriptedModel

    class GuestModel(ScriptedModel):
        """The ScriptedModel, which waits 15 minutes in the run it finds a "slow" file for, writing "waiting" as it
        starts to: the root side then ends its planner mid-attempt, with the model really running."""

        def __init__(self, directory):
            super().__init__(directory)
            text = self.path.read_text()
            slow = text.replace('if "run" in args:\n', 'if "run" in args:\n    if (here / "slow").exists():\n'
                                '        (here / "slow").unlink()\n        (here / "waiting").write_text("")\n'
                                '        __import__("time").sleep(900)\n', 1)
            if slow == text:
                raise ValueError("The ScriptedModel changed; update GuestModel")
            self.path.write_text(slow)

    return GuestModel


@cache
def guest_classes():
    import engineer_repair_test as tests
    from engineer_integration import IntegrationWorker
    from engineer_plans import PlanStore
    from engineer_source_cache import SourceCache
    from engineer_git import run
    from engineer_systemd import command
    from engineer_update_fixture import LocalForge, UpdateFixture
    from engineer_update_runner import privileged

    class Guest:
        """One planner pass of a case, its state restored from work: the real worker, systemd and sudo."""

        def restore(self, work, scratch):
            self.work, self.scratch = work, scratch
            saved = work / "case.pickle"
            first = not saved.exists()
            self.saved = {} if first else pickle.loads(saved.read_bytes())
            return first

        def keep(self, **values):
            self.saved.update(values)
            (self.work / "case.pickle").write_bytes(pickle.dumps(self.saved))

        def models(self):
            self.model = guest_model()(self.work / "model")
            if os.environ.get("GUEST_PAUSE") == "mid" and not self.saved.get("slowed"):
                (self.model.directory / "slow").touch()
                self.keep(slowed=True)

        def make_worker(self, launch, wait, area, plans=None):
            def counted(attempt, state_dir, argv, root, *, run):
                return count_launch(self.work, attempt, launch, state_dir, argv, root, run)

            def logged(*args, **kwargs):
                if args and args[0] == "/usr/bin/systemd-run":  # The repair unit exactly as it is started.
                    with (self.work / "units.jsonl").open("a") as log:
                        log.write(json.dumps({
                            "unit": next(arg[7:] for arg in args if arg.startswith("--unit=")),
                            "properties": [arg[11:] for arg in args if arg.startswith("--property=")],
                            "argv": list(args[args.index("--") + 1:])}) + "\n")
                return privileged(*args, **kwargs)

            return IntegrationWorker(plans or self.repair_plans, self.state_dir, logged, run=command,
                                     launch=counted, wait=wait, area=area)

        def launches(self):
            log = self.work / "launches.jsonl"
            return len(log.read_text().splitlines()) if log.exists() else 0

    class GuestFork(Guest, tests.ForkRepairTests):
        def setUp(self):
            first = self.restore(Path(os.environ["GUEST_WORK"]), Path(os.environ["GUEST_SCRATCH"]))
            self.root = self.work
            for name in ("cache", "state", "model"):
                (self.work / name).mkdir(mode=0o700, exist_ok=True)
            self.fixture = UpdateFixture(self.work / "fixture") if first else self.saved["fixture"]
            if first and int(os.environ.get("GUEST_BALLAST", "0")):
                add_ballast(self.fixture, int(os.environ["GUEST_BALLAST"]), self.work)
            self.cache = SourceCache(self.work / "cache", run, schemes=("file",))
            self.state = self.work / "state"
            self.plans = PlanStore(sqlite3.connect(self.work / "plans.sqlite3"))
            self.plans.clock = lambda: time.time() + self.saved.get("runs", 0) * 10**6  # Past each run's backoff.
            self.models()
            self.repaired = []
            self.forge = LocalForge(self.work / "forge", {self.fixture.fork.as_uri(): self.fixture.fork})
            self.setup_repairs(self.plans, self.state, self.scratch, self.model)
            self.runner = repair_runner(self)
            self.deadline = time.monotonic() + int(os.environ["GUEST_BUDGET"])
            self.now = None
            self.current = self.plans.get(self.saved["plan"]) if "plan" in self.saved else None
            if first:
                self.keep(fixture=self.fixture)

        def model_repair(self):
            from engineer_repair import ModelRepair
            return ModelRepair(self.make_worker, self.runner, self.sealed, self.area, deadline=self.deadline)

        def pass_(self, case):
            candidate = self.saved.get("candidate")
            if candidate is None:
                candidate = self.conflict() if case != "check" else self.fixture.breaking_release()
                self.keep(candidate=candidate, fixture=self.fixture)
            if self.current is None:  # Kept before the first pass runs, so a killed one leaves its plan.
                self.current = self.plan(self.fork(candidate))
                self.keep(plan=self.current.id)
            else:
                self.plans.recover_running(self.current.id)  # As each planner run does under updates.lock.
            runs = self.saved.get("runs", 0)
            files = (tests.PORT if case == "check" else tests.RESOLUTION) if runs == SCRIPT_AT.get(case, 0) else None
            result = self.run_fork(candidate, files)
            self.keep(plan=self.current.id, runs=runs + 1)
            attempt = self.attempt()
            return {"result": result, "launches": self.launches(), "pulls": len(self.forge.pulls()),
                    "stepState": self.plans.step(self.current.id, tests.STEP).state.value,
                    "attempt": attempt and {"state": attempt.state.value, "attempts": attempt.attempts,
                                            "failures": attempt.failures}}

    class GuestDeployment(Guest, tests.DeploymentRepairTests):
        def setUp(self):
            from engineer_update_acceptance_test import Clock, url
            from engineer_updates import done
            first = self.restore(Path(os.environ["GUEST_WORK"]), Path(os.environ["GUEST_SCRATCH"]))
            # As PlannerTestCase.setUp and DeployStepTestCase.setUp, restored from work after the first pass.
            self.root = self.work
            for name in ("cache", "state", "model"):
                (self.work / name).mkdir(mode=0o700, exist_ok=True)
            self.fx = UpdateFixture(self.work / "repos") if first else self.saved["fx"]
            self.cache = SourceCache(self.work / "cache", run, schemes=("file",))
            self.state = self.work / "state"
            self.db = sqlite3.connect(self.state / "engineer.sqlite3")
            self.clock = self.saved.get("clock") or Clock()
            self.base = self.saved.get("base") or {
                "components": {"subspace": {"repository": url(self.fx.subspace_oss), "commit": self.fx.base},
                               "stargate": {"repository": url(self.fx.stargate_oss), "commit": self.fx.st1}}}
            self.calls, self.pair = [], done({"receipts": [{"name": "installer-plan", "exitCode": 0}]})
            self.forge = tests.deploy_tests.LocalForge(self.work / "forge", {})
            self.github = tests.deploy_tests.LocalGitHub(self.forge)
            self.checks_run, self.shared, self.projected = [], set(), []
            self.push_count, self.push_error, self.repair = 0, None, None
            self.lose_push = self.drop_push = self.die_after_push = False
            self.scratch = Path(os.environ["GUEST_SCRATCH"])
            self.models()
            self.setup_repairs(None, self.state, self.scratch, self.model)
            self.runner = repair_runner(self)
            self.deadline = time.monotonic() + int(os.environ["GUEST_BUDGET"])
            if first:
                self.keep(fx=self.fx)
            else:
                self.forge.add(tests.deploy_tests.REPO, self.saved["remote"])

        def run_plan(self):
            with tests.patch.object(tests.runner, "IntegrationWorker", lambda plans, state, root, launch, wait, area:
                                    self.make_worker(launch, wait, area, plans)):
                return self.plan_with(self.production(self.deployment_forge))

        def pass_(self, case):
            if "remote" not in self.saved:
                self.failing_remote()
                remote = self.forge.repositories[tests.deploy_tests.REPO]
                self.model.script((tests.KIT_FIX, "Listed the synced helper."))
                self.keep(remote=remote, fx=self.fx, base=self.base)
            result = self.run_plan()
            self.clock.now += 10**6  # Past the step's backoff for the next run.
            self.keep(base=self.base, clock=self.clock)
            return {"result": result, "repairs": self.repairs(result), "launches": self.launches(),
                    "pulls": len(self.forge.pulls(tests.deploy_tests.REPO))}

    return GuestFork, GuestDeployment


def count_launch(work, attempt, launch, state_dir, argv, root, run):
    """launch, logged in work/launches.jsonl unless deferred for time (no unit is started then)."""
    from engineer_integration import Launch
    try:
        launched = launch(attempt, state_dir, argv, root, run=run)
    except BaseException:
        launched = None  # Killed while launching: the unit may run.
        raise
    finally:
        if launched is not Launch.DEFERRED:
            with (work / "launches.jsonl").open("a") as log:
                log.write(json.dumps({"unit": attempt.unit, "at": time.time()}) + "\n")
    return launched


def pause():
    """Wait at a kill point for the root side's SIGKILL."""
    time.sleep(3600)


def child(case, work):
    """One planner pass, appended to work/results.jsonl. GUEST_PAUSE names a point to stop at for the root side."""
    import engineer_repair
    app = Path(os.environ.get("GUEST_APP", APP))
    if Path(engineer_repair.__file__).resolve() != app / "lib/engineer_repair.py":
        raise RuntimeError(f"engineer_repair is {engineer_repair.__file__}, not the app root's: the installed "
                           "command and INSTALL_ROOT would not be the real ones")
    fork_class, deployment_class = guest_classes()
    guest = (deployment_class if case.startswith("deployment-") else fork_class)("run")
    guest.setUp()
    read, handoff, prepare = (engineer_repair.ModelRepair.read_patch, engineer_repair.ModelRepair.handoff,
                              engineer_repair.ModelRepair.prepare)

    def imported(self, prompt, metadata):
        patch = read(self, prompt, metadata)
        (work / "paused").write_text(f"after-import {run_number()}")
        pause()  # Killed here by the root side, before its commit: the fork's retest commit, or add_fix's.
        return patch

    def sealed(self, attempt, prompt):
        (work / "paused").write_text(f"after-seal {run_number()}")
        pause()  # Killed here: the unit ended and its command sealed its result, which the planner has not read.
        return handoff(self, attempt, prompt)

    def late(self, attempt, prompt):
        argv = prepare(self, attempt, prompt)
        self.deadline = self.clock() + engineer_repair.RESERVE + engineer_repair.MINIMUM - 1  # Staging used the time.
        return argv

    hooks = {"after-import": ("read_patch", imported), "after-seal": ("handoff", sealed),
             "late-staging": ("prepare", late)}
    hook = hooks.get(os.environ.get("GUEST_PAUSE"))
    with tests_patch().object(engineer_repair.ModelRepair, *hook) if hook else nullcontext():
        outcome = {"run": run_number(), **guest.pass_(case)}
    with (work / "results.jsonl").open("a") as log:
        log.write(json.dumps(outcome, default=str) + "\n")


def tests_patch():
    from unittest.mock import patch
    return patch


# The root side.

def run(*argv, timeout=60, capture=True):
    return subprocess.run(argv, timeout=timeout, capture_output=capture, text=True, check=False)


def checked(label, *argv, timeout=60):
    result = run(*argv, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{label} failed (exit {result.returncode}): {result.stderr.strip()[-300:]}")
    return result


def shown(unit, *properties):
    listing = run(SYSTEMCTL, "show", f"--property={','.join(properties)}", "--", unit).stdout
    return dict(line.split("=", 1) for line in listing.splitlines() if "=" in line)


def journal(unit, lines=80, namespace=None):
    return run("/usr/bin/journalctl", *([f"--namespace={namespace}"] if namespace else []), "-u", unit, "-n",
               str(lines), "-o", "short-iso", "--no-pager").stdout


def repair_units():
    listed = run(SYSTEMCTL, "list-units", "--all", "--plain", "--no-legend", f"{LANE}*")
    return [line.split()[0] for line in listed.stdout.splitlines() if line.strip()]


def memory_mib():
    """This VM's memory, which sizes the scratch as the installer sizes it."""
    return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") >> 20


def scratch_used(scratch):
    stat = os.statvfs(scratch) if os.path.ismount(scratch) else None
    return 0 if stat is None else (stat.f_blocks - stat.f_bfree) * stat.f_frsize


def build_layout(archive, app, src):
    """app (lib/ from the archive, and bin/) and src (the archive's subspace-installer, with its lib/ a link to app's,
    and its deployment-repo): root-owned copies, readable by every account, as require_archive checked the
    archive's."""
    app.mkdir(mode=0o755)
    shutil.copytree(archive / "subspace-installer/lib", app / "lib", symlinks=False)
    (app / "bin").mkdir(mode=0o755)
    src.mkdir(mode=0o755)
    shutil.copytree(archive / "subspace-installer", src / "subspace-installer", symlinks=False,
                    ignore=lambda directory, names: ["lib"] if Path(directory) == archive / "subspace-installer" else [])
    (src / "subspace-installer/lib").symlink_to(app / "lib")
    shutil.copytree(archive / "deployment-repo", src / "deployment-repo", symlinks=False)


def settled(state, live, mounted):
    """Whether the planner unit has ended with no job queued (systemd prints Job= or Job=0 for none, as for a unit
    it no longer knows), no repair unit runs and the scratch is unmounted."""
    from systemd_show import queued_job
    return state.get("ActiveState") in {"inactive", "failed"} and queued_job(state) is None and not live and not mounted


def unit_state():
    return shown(UNIT, "LoadState", "ActiveState", "SubState", "Result", "ExecMainStatus", "Job", "InvocationID")


def run_number():
    return int(os.environ.get("GUEST_RUN", "0"))


def paused(work, number):
    """Whether planner run number reached its pause (child writes "<pause> <run>")."""
    try:
        return (work / "paused").read_text().split()[-1] == str(number)
    except (FileNotFoundError, IndexError):
        return False


def recorded(work, number):
    """Whether planner run number appended its own result."""
    try:
        lines = (work / "results.jsonl").read_text().splitlines()
    except FileNotFoundError:
        return False
    return bool(lines) and json.loads(lines[-1]).get("run") == number


def remove(path):
    """Remove what the driver created at path, never through a link: a link is reported and left alone."""
    if os.path.islink(path):
        raise RuntimeError(f"{path} became a symbolic link; left in place")
    if path.is_dir():
        shutil.rmtree(path)
    elif path.exists():
        path.unlink()


class Fixture:
    """The disposable host's fixture: the Engineer account, the app root, the rendered units, and per-case work
    directories. created lists what it made, which teardown alone removes."""

    def __init__(self, archive, root=ROOT):
        self.archive, self.root = archive, root
        self.installer = archive / "subspace-installer"
        self.scratch = root / "pairs"
        self.settings = root / "engineer.json"
        self.mount = checked("mount unit name", "/usr/bin/systemd-escape", "--path", "--suffix=mount",
                             str(self.scratch)).stdout.strip()
        self.units = [Path("/run/systemd/system") / self.mount, Path("/run/systemd/system") / UNIT]
        self.peak, self.teardowns, self.ballast, self.seen, self.created, self.notes = 0, [], 0, {}, [], []
        self.created_user = self.created_group = False
        self.last = {"results": [], "commands": [], "units": {}, "journal": ""}

    def refuse_existing(self):
        """A marked VM might still have a fleet on it: refuse anything a fleet or an earlier run would leave."""
        found = [str(path) for path in (APP, FLEET_ETC, self.root, SUDOERS) if os.path.lexists(path)]
        locks = [str(path) for path in LOCKS if os.path.lexists(path)]
        units = sorted({line.split()[0] for kind in ("list-units", "list-unit-files")
                        for line in run(SYSTEMCTL, kind, "--all", "--plain", "--no-legend",
                                        "subspace-fleet*").stdout.splitlines() if line.strip()})
        try:
            managed = any(Path("/etc/opencode").iterdir())
        except FileNotFoundError:
            managed = False
        problems = [*([f"{', '.join(found)} already exist"] if found else []),
                    *([f"subspace-fleet units exist: {', '.join(units)}"] if units else []),
                    *(["/etc/opencode holds managed OpenCode configuration, which the Engineer's model refuses"]
                      if managed else [])]
        if locks:
            problems.append(f"{', '.join(locks)} exist: a fleet's installer locks, or ones an interrupted run of "
                            "this driver left. If this VM has no fleet, clear them with: rm -f -- "
                            + " ".join(str(path) for path in LOCKS))
        if problems:
            raise RuntimeError("Refusing to run: " + "; ".join(problems) + ".")

    def setup(self):
        from engineer_install import pair_mount
        from engineer_model import ENGINEER_CHECK_GROUP, ENGINEER_USER
        self.created.extend(LOCKS)  # The lease broker creates them; none existed (refuse_existing).
        try:
            pwd.getpwnam(ENGINEER_USER)
        except KeyError:
            checked("Engineer account", "/usr/sbin/useradd", "--system", "--user-group", "--home-dir", str(self.root),
                    "--no-create-home", "--shell", "/usr/sbin/nologin", "--", ENGINEER_USER)
            self.created_user = True
        if run("/usr/bin/getent", "group", ENGINEER_CHECK_GROUP).returncode:
            checked("check group", "/usr/sbin/groupadd", "--system", "--", ENGINEER_CHECK_GROUP)
            self.created_group = True
        self.created.append(SUDOERS)
        SUDOERS.write_text(f"{ENGINEER_USER} ALL=(ALL:ALL) NOPASSWD: ALL\n")
        SUDOERS.chmod(0o440)
        account = pwd.getpwnam(ENGINEER_USER)
        self.owner = account.pw_uid, account.pw_gid
        self.created.append(self.root)
        self.root.mkdir(mode=0o755)
        self.scratch.mkdir(mode=0o750)
        self.created.append(APP)
        build_layout(self.archive, APP, SRC)
        profile = self.root / "engineer-opencode.json"
        profile.write_text("{}\n")
        profile.chmod(0o644)
        self.settings.write_text(json.dumps({"sessionModel": {"providerID": "fixture", "id": "scripted-model"},
                                             "opencodeConfig": str(profile), "proxyKey": "example-fixture-key"}))
        self.settings.chmod(0o640)
        os.chown(self.settings, 0, self.owner[1])
        self.created.extend(self.units)
        self.units[0].write_text(pair_mount(self.owner, memory_mib(), os.uname().release, scratch=self.scratch))
        checked("daemon reload", SYSTEMCTL, "daemon-reload")

    def point_model(self, directory):
        """bin/opencode: a root-owned link to directory's ScriptedModel (production's is a root-owned binary)."""
        link = APP / "bin/opencode"
        if os.path.lexists(link):
            link.unlink()
        link.symlink_to(directory / "opencode")

    def engineer_directory(self, path):
        from engineer_model import ENGINEER_USER
        path.mkdir(mode=0o700)
        shutil.chown(path, ENGINEER_USER, ENGINEER_USER)
        return path

    def preflight(self):
        """The installed command once, with nothing scripted: exit 75 because the provider is unavailable, after the
        lease was granted and the model started, never because the lease was refused (also 75)."""
        import engineer_integration as integration
        from engineer_model import ENGINEER_USER
        from engineer_repair import CONTEXT
        check = self.engineer_directory(self.root / "preflight")
        workspace = check / "workspace"
        for path in (workspace, workspace / "checkout", workspace / "home"):
            self.engineer_directory(path)
        (workspace / CONTEXT).write_text(json.dumps({"checkout": str(workspace / "checkout")}))
        integration.AttemptRecord("preflight", "0" * 64).save(check / integration.RECEIPT)
        model = guest_model()(check / "model")
        subprocess.run(("/usr/bin/chown", "-R", f"{ENGINEER_USER}:{ENGINEER_USER}", "--", str(check)), check=True)
        self.point_model(model.directory)
        ran = run("/usr/bin/systemd-run", "--wait", "--collect", "--quiet", f"--unit={PREFLIGHT}",
                  f"--property=User={ENGINEER_USER}", "--property=UMask=0077",
                  f"--property=WorkingDirectory={workspace / 'home'}",
                  f"--property=Environment={integration.STARTED_ENV}={check / integration.STARTED}", "--",
                  "/usr/bin/python3", "-I", "-B", str(APP / "lib/engineer_repair.py"), str(workspace),
                  str(self.settings), timeout=300)
        calls = [call for call in model.calls() if "run" in call["args"]]
        started = (check / integration.STARTED).exists()
        result = {"exit": ran.returncode, "leaseGranted": started, "modelRuns": len(calls)}
        if ran.returncode == 75 and not started:
            raise RuntimeError("Start-up check: the installed command exited 75 without starting the model: the "
                               "installer lease was not granted (UNKNOWN or HELD). Check that `sudo -n` works for "
                               f"ss-fleet-engineer and that {APP}/lib/engineer_reapply_unit.py --lease runs as root.\n"
                               + journal(PREFLIGHT))
        if (ran.returncode, len(calls)) != (75, 1):
            raise RuntimeError(f"Start-up check: expected exit 75 after one model run (provider unavailable), got "
                               f"{result}.\n" + journal(PREFLIGHT))
        shutil.rmtree(check)
        return result

    def planner_unit(self, case, work, number=1, pause=None):
        from engineer_install import update_unit
        from engineer_model import ENGINEER_USER
        text = update_unit(APP, self.root / "unused.json", enabled=True, user=ENGINEER_USER, home=work,
                           scratch=self.scratch, memory_mib=memory_mib(), credentials=())
        child = (f"ExecStart=/usr/bin/python3 -I -B {SRC}/subspace-installer/tests/engineer_repair_guest.py --child "
                 f"--case {case} --work {work}")
        environment = [f"Environment=GUEST_WORK={work}", f"Environment=GUEST_SCRATCH={self.scratch}",
                       f"Environment=GUEST_SETTINGS={self.settings}", f"Environment=GUEST_BUDGET={budget(pause)}",
                       f"Environment=GUEST_BALLAST={self.ballast}", f"Environment=GUEST_RUN={number}",
                       *([f"Environment=GUEST_PAUSE={pause}"] if pause else [])]
        lines = [child if line.startswith("ExecStart=") else line
                 for line in text.split("\n") if not line.startswith("ExecCondition=")]
        index = lines.index(child)
        self.units[1].write_text("\n".join([*lines[:index], *environment, *lines[index:]]))
        checked("daemon reload", SYSTEMCTL, "daemon-reload")

    def planner_run(self, case, work, number, pause=None, how=None):
        """Planner run number of case. pause: where its pass stops (SCHEDULES); how: then SIGKILL ("kill") or
        systemctl stop ("stop") at that point: "mid" while its repair's model runs (marked started), "after-seal"
        once the unit has ended and sealed but before the planner reads it, "after-import" once the patch was read,
        before its commit (the fork's retest commit, or the deployment's add_fix). Every run must leave its own
        record, its result or its pause, and the planner and its scratch must have settled before the next."""
        self.planner_unit(case, work, number, pause)
        # A blocking start; but its exit status is not the verdict: the unit's end and the run's own record are.
        start = subprocess.Popen((SYSTEMCTL, "start", "--", UNIT), stdout=subprocess.DEVNULL,
                                 stderr=subprocess.PIPE, text=True)
        deadline = time.monotonic() + (600 if how else 1500)
        while time.monotonic() < deadline:
            self.sample()
            if how is None and start.poll() is not None:
                break
            running = any(shown(unit, "ActiveState").get("ActiveState") == "active" for unit in repair_units())
            if how and ((pause == "mid" and running and (work / "model" / "waiting").exists())
                        or (pause != "mid" and paused(work, number))):
                break
            time.sleep(0.2)
        else:
            start.kill()
            raise RuntimeError(f"{case} run {number}: never {'finished' if how is None else f'reached {pause}'} "
                               f"({unit_state()}):\n{journal(UNIT)}")
        if how == "stop":
            checked("planner stop", SYSTEMCTL, "stop", "--", UNIT, timeout=120)
        elif how:
            checked("planner kill", SYSTEMCTL, "kill", "--signal=SIGKILL", "--", UNIT)
        _, stderr = start.communicate(timeout=120)  # A kill or stop makes its start fail.
        self.settle(case, number, how)  # Whatever systemctl returned: the unit has ended, and its scratch is gone.
        if how:
            run(SYSTEMCTL, "reset-failed", "--", UNIT)
            (work / "paused").unlink(missing_ok=True)
            return
        state = unit_state()
        if state.get("ActiveState") == "failed" or not recorded(work, number):
            raise RuntimeError(f"{case} run {number}: {'the planner unit failed' if state.get('ActiveState') == 'failed' else 'no result of its own'} "
                               f"(systemctl start exited {start.returncode}: {stderr.strip()!r}; {state}):\n{journal(UNIT)}")
        if start.returncode:  # The unit ended well and the run recorded itself: noted, not a failure.
            self.notes.append({"case": case, "run": number, "systemctlStart": start.returncode,
                               "stderr": stderr.strip()[-500:]})

    def quiesce(self, case):
        """Stop anything a run left unfinished, then wait for it to settle: before a case changes the model link or
        the unit file, and after one fails."""
        run(SYSTEMCTL, "stop", "--", UNIT, timeout=120)
        for unit in repair_units():
            run(SYSTEMCTL, "stop", "--", unit, timeout=120)
            run(SYSTEMCTL, "reset-failed", "--", unit)
        run(SYSTEMCTL, "reset-failed", "--", UNIT)
        self.settle(case, 0, "quiesce")

    def settle(self, case, number, how, limit=60):
        """Wait until the planner unit is inactive or failed, no repair unit runs and the scratch is unmounted, as
        its ExecStopPost and the mount's StopWhenUnneeded leave them; then the next run may be rendered and start."""
        ended, live, state = time.monotonic(), [], {}
        while time.monotonic() < ended + limit:
            state = shown(UNIT, "LoadState", "ActiveState", "SubState", "Job")
            live = [unit for unit in repair_units()
                    if shown(unit, "ActiveState").get("ActiveState") in {"active", "activating", "deactivating"}]
            if settled(state, live, os.path.ismount(self.scratch)):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError(f"{case} run {number}: {limit} s after its {how or 'end'}, the planner is {state}, "
                               f"repair units {live} run, scratch mounted {os.path.ismount(self.scratch)}")
        self.teardowns.append({"case": case, "run": number, "how": how,
                               "seconds": round(time.monotonic() - ended, 1)})

    def sample(self):
        self.peak = max(self.peak, scratch_used(self.scratch))
        for unit in repair_units():
            state = shown(unit, "ExecStart", "User", "ActiveState", "Result", "ExecMainStatus", "RuntimeMaxUSec",
                          "ActiveEnterTimestampMonotonic", "ActiveExitTimestampMonotonic")
            self.seen.setdefault(unit, {}).update({key: value for key, value in state.items() if value})

    def case(self, name):
        # Nothing of an earlier case's may be filed under this one, or still run once its link and unit change.
        self.last = {"results": [], "commands": [], "units": {}, "journal": ""}
        self.quiesce(name)
        work = self.engineer_directory(self.root / f"work-{name}")
        self.point_model(work / "model")
        self.seen, started = {}, time.monotonic()
        try:
            for number, (pause, how) in enumerate(SCHEDULES[name], 1):
                self.planner_run(name, work, number, pause, how)
        except BaseException:
            try:
                self.quiesce(name)
            except Exception as error:  # noqa: BLE001 - the error that ended the case is the one to report.
                self.notes.append({"case": name, "quiesceFailed": str(error)[:500]})
                print(f"{name}: stopping what was left also failed: {error}", file=sys.stderr)
            raise
        finally:
            log, units = work / "results.jsonl", work / "units.jsonl"
            results = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            commands = [json.loads(line) for line in units.read_text().splitlines()] if units.exists() else []
            self.last = {"results": results, "commands": commands, "units": self.seen,
                         "seconds": round(time.monotonic() - started, 1), "work": str(work),
                         "journal": "\n".join([journal(UNIT, 200), *(journal(command["unit"], 50, "subspace-fleet")
                                                                     for command in commands)])}
        return self.last

    def teardown(self, keep=False):
        """Stop what runs; unless keep, remove only what this run created, never through a link. What is left."""
        from engineer_model import ENGINEER_CHECK_GROUP, ENGINEER_USER
        run(SYSTEMCTL, "stop", "--", UNIT)
        for unit in repair_units():
            run(SYSTEMCTL, "stop", "--", unit)
            run(SYSTEMCTL, "reset-failed", "--", unit)
        run(SYSTEMCTL, "stop", "--", self.mount)
        if keep:
            return [str(path) for path in self.created if os.path.lexists(path)]
        left = []
        for path in reversed(self.created):
            if path == self.root and os.path.ismount(self.scratch):
                left.append(f"{self.root}: its scratch is still mounted")
                continue
            try:
                remove(path)
            except (OSError, RuntimeError) as error:
                left.append(f"{path}: {error}")
        run(SYSTEMCTL, "daemon-reload")
        if self.created_user:
            run("/usr/sbin/userdel", "--", ENGINEER_USER)
        if self.created_group:
            run("/usr/sbin/groupdel", "--", ENGINEER_CHECK_GROUP)
        return left


def repaired(result, files, launches):
    """The model's edits reached the sealed patch and the tested head: one repair, exactly its files."""
    prepared = result["result"] or {}
    return (prepared.get("repairs") == 1 and bool(prepared.get("testedHead"))
            and prepared.get("repairPaths") == sorted(files) and result["launches"] == launches)


def expect(name, results):
    """The case's pass condition, from its planner passes' results (a killed pass writes none); a failure message,
    or None."""
    from engineer_update_fixture import PORT, RESOLUTION
    expected = [number for number, (_, how) in enumerate(SCHEDULES[name], 1) if how is None]
    if [result.get("run") for result in results] != expected:  # None, missing or extra: each normal run, once.
        return f"{name}: planner runs {expected} should each have one record, got {results}"
    last = results[-1]
    if name == "conflict":
        waits = results[:3]
        ok = (len(results) == 4 and all(
            result["stepState"] == "waiting" and "waits for a later run" in result["result"].get("reason", "")
            and result["result"].get("deferrals") == number and ("action" in result["result"]) == (number == 3)
            for number, result in enumerate(waits, 1))
            and "unavailable for 3 runs" in waits[2]["result"]["action"] and repaired(last, RESOLUTION, 4)
            and last["attempt"] == {"state": "done", "attempts": 4, "failures": 0})
    elif name == "check":
        first = results[0]
        ok = (len(results) == 2 and "too little time" in first["result"].get("reason", "")
              and first["launches"] == 0 and first["stepState"] == "waiting"
              and first["attempt"] == {"state": "pending", "attempts": 1, "failures": 0}
              and repaired(last, PORT, 1) and last["attempt"] == {"state": "done", "attempts": 2, "failures": 0})
    elif name == "killed-mid":
        ok = (len(results) == 2 and last["launches"] == 1
              and last["attempt"] == {"state": "failed", "attempts": 1, "failures": 1})
    elif name in ("killed-after-import", "killed-after-seal"):
        ok = (len(results) == (2 if name == "killed-after-import" else 1) and repaired(results[0], RESOLUTION, 1)
              and results[0]["attempt"]["failures"] == 0 and "deferrals" not in results[0]["result"])
    elif name == "deployment-killed-mid":
        ok = (len(results) == 2 and all(result["repairs"] == 1 for result in results) and last["launches"] == 1
              and last["pulls"] == 0 and last["result"]["state"] == "failed")
    elif name == "deployment-killed-after-import":  # Replayed with no second launch, branch or pull request.
        ok = len(results) == 2 and all(result["repairs"] == 1 and result["launches"] == 1 and result["pulls"] == 1
                                       and result["result"]["state"] == "waiting" for result in results)
    else:
        ok = (len(results) == 1 and last["repairs"] == 1 and last["launches"] == 1 and last["pulls"] == 1
              and last["result"]["state"] == "waiting")
    return None if ok else f"{name}: unexpected results {results}"


def expect_commands(name, commands, launches):
    """Every repair unit ran the installed command, as ss-fleet-engineer."""
    from engineer_model import ENGINEER_USER
    installed = ["/usr/bin/python3", "-I", "-B", str(APP / "lib/engineer_repair.py")]
    ok = len(commands) == launches and all(
        command["argv"][:4] == installed and f"User={ENGINEER_USER}" in command["properties"] for command in commands)
    return None if ok else f"{name}: expected {launches} installed commands as {ENGINEER_USER}, got {commands}"


def require_sudo():
    """The worker's root launcher is /usr/bin/sudo, and the run's rule is a drop-in in /etc/sudoers.d."""
    if not os.access("/usr/bin/sudo", os.X_OK):
        raise RuntimeError("Install sudo (/usr/bin/sudo): the Engineer's root launcher needs it.")
    try:
        sudoers = Path("/etc/sudoers").read_text()
    except OSError:
        raise RuntimeError("/etc/sudoers is unreadable; install sudo.") from None
    if not any(line.split()[:2] in (["@includedir", "/etc/sudoers.d"], ["#includedir", "/etc/sudoers.d"])
               for line in sudoers.splitlines() if line.strip()):
        raise RuntimeError("/etc/sudoers does not include /etc/sudoers.d; add @includedir /etc/sudoers.d.")


def scratch_note(ballast):
    return (f"From the fixture's small fork, plus {ballast} MiB of ballast: no measure of a full Subspace checkout's "
            "scratch need" if ballast else
            "From the fixture's small fork: no measure of a full Subspace checkout's scratch need (use --ballast)")


def case_failure(name, outcome):
    """The case's failure message, or None: expect() for every case, one with no results too, then its commands."""
    results = outcome["results"]
    return expect(name, results) or (expect_commands(name, outcome["commands"], results[-1]["launches"])
                                     if results else None)


def finish(fixture, report, evidence, keep):
    """Save the evidence, then tear down however the save went; a failed save stays the error reported, and a
    teardown failing after it is only printed. What teardown left."""
    try:
        evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
        (evidence / "item90-repair-guest.json").write_text(json.dumps(report, indent=2, default=str))
    except BaseException:
        try:
            fixture.teardown(keep)
        except Exception as error:  # noqa: BLE001 - the save's error is the one to report.
            print(f"Teardown also failed: {error}", file=sys.stderr)
        raise
    return fixture.teardown(keep)


def exercise(archive, cases, evidence, ballast=0, keep=False):
    from engineer_acceptance_update import require_disposable
    require_disposable(Path("/etc/subspace-disposable"))  # First, before anything is created.
    require_sudo()
    fixture = Fixture(archive)
    fixture.refuse_existing()
    fixture.ballast = ballast
    head = archive / "SOURCE_COMMIT"
    report = {"head": head.read_text().strip() if head.is_file() else None, "cases": {},
              "differencesFromProduction": list(DIFFERENCES)}
    failures, logs, stopped = [], evidence / "item90-repair-guest-logs", None
    try:
        fixture.setup()
        report["startupCheck"] = fixture.preflight()
        for name in cases:
            try:
                fixture.case(name)
            except Exception as error:  # noqa: BLE001 - recorded with its evidence; the next case still runs.
                failures.append(f"{name}: {error}")
            outcome = fixture.last
            report["cases"][name] = {key: value for key, value in outcome.items() if key != "journal"}
            logs.mkdir(mode=0o700, parents=True, exist_ok=True)
            (logs / f"{name}.log").write_text(outcome["journal"])
            if failure := case_failure(name, outcome):
                failures.append(failure)
            report["cases"][name]["passed"] = not any(failure.startswith(f"{name}:") for failure in failures)
    except BaseException as error:
        failures.append(f"stopped: {type(error).__name__}: {error}")
        stopped = error
        raise
    finally:
        report.update(peakScratchBytes=fixture.peak, peakScratchNote=scratch_note(ballast),
                      secondsToSettle=fixture.teardowns, systemctlNotes=fixture.notes, failures=failures)
        try:
            left = finish(fixture, report, evidence, keep)
        except Exception as error:
            if stopped is None:
                raise
            print(f"Saving the evidence also failed: {error}", file=sys.stderr)  # The first error is the one raised.
            left = []
        if keep or failures:
            print(f"Evidence: {evidence / 'item90-repair-guest.json'} and {logs}/", file=sys.stderr)
        if keep:
            print(f"Kept (--keep): {', '.join(left)}; each case's work is in {fixture.root}/work-*. The account and "
                  "group stay too, if this run created them.", file=sys.stderr)
        elif left:
            print("Not removed: " + "; ".join(left), file=sys.stderr)
    if failures:
        raise RuntimeError("; ".join(failures))
    print(f"{len(cases)} cases passed; evidence in {evidence / 'item90-repair-guest.json'}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--yes", action="store_true", help="allow setup on a marked disposable guest")
    parser.add_argument("--cases", default=",".join(CASES))
    parser.add_argument("--evidence", type=Path, default=Path("/root/engineer-acceptance"))
    parser.add_argument("--ballast", type=int, default=0, metavar="MIB",
                        help="add one incompressible file of MIB MiB to the fixture fork, to show the scratch a real "
                             "fork's checkout needs")
    parser.add_argument("--keep", action="store_true", help="leave everything in place afterwards, and say where")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--case", help=argparse.SUPPRESS)
    parser.add_argument("--work", type=Path, help=argparse.SUPPRESS)
    options = parser.parse_args(argv)
    here = Path(__file__).absolute().parent  # -I leaves the script's own directory off the path.
    sys.path[:0] = [str(here.parent / "lib"), str(here)]
    if options.child:
        return child(options.case, options.work)
    if not options.yes:
        sys.exit("engineer-repair-guest: refusing to run without --yes on a marked disposable VM")
    cases = options.cases.split(",")
    if unknown := set(cases) - set(CASES):
        sys.exit(f"engineer-repair-guest: unknown cases {sorted(unknown)}")
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    from engineer_check_group_guest import protected, require_archive
    archive = Path(__file__).absolute().parents[2]
    try:
        protected(Path("/etc/subspace-disposable"), directory=False, readable=False)
        if os.geteuid() != 0:
            raise RuntimeError("Run the guest repair as root on the marked guest.")
        require_archive(archive)
        exercise(archive, cases, options.evidence, options.ballast, options.keep)
    except (Exception, KeyboardInterrupt) as error:
        sys.exit(f"engineer-repair-guest: {error}")


if __name__ == "__main__":
    main()
