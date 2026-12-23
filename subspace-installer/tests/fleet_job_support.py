"""What the fleet-job test modules share: two officers' ledgers and a fleet lock in a temporary directory
(Fleet), waiting helpers, and the cleanup that stops a test's own fleet-job processes and checks that none outlives
the suite."""

import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

SCRIPT = Path(__file__).resolve().parents[1] / "lib" / "fleet_job.py"
KEEPER = SCRIPT.with_name("fleet_job_keeper.py")
sys.path.insert(0, str(SCRIPT.parent))
import fleet_job  # noqa: E402,F401 (for the test modules)
OFFICERS = ("alpha", "beta")


def wait_for(condition, timeout=30, message="condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := condition():
            return result
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {message}")


def flock_holder(path):
    """The PID /proc/locks names for an flock on path: here the supervisor, our own process."""
    inode = os.stat(path).st_ino
    for line in Path("/proc/locks").read_text().splitlines():
        fields = line.split()
        if "->" not in line and "FLOCK" in fields and fields[5].endswith(f":{inode}"):
            return int(fields[4])
    return None


def fleet_processes(root=None, scripts_only=None):
    """The PIDs of this suite's fleet-job processes, launchers, supervisors, keepers and their jobs: every process
    whose environment names a test ledger (FLEET_JOB_STATE, under root if given) and that runs this checkout's
    fleet_job.py or fleet_job_keeper.py; under root, every such process whatever it runs, unless scripts_only."""
    scripts_only = root is None if scripts_only is None else scripts_only
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        try:
            environ = (entry / "environ").read_bytes().split(b"\0")
            cmdline = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        state = next((item[len(b"FLEET_JOB_STATE="):] for item in environ if item.startswith(b"FLEET_JOB_STATE=")),
                     None)
        if state is None or (root is not None and state != os.fsencode(str(root))):
            continue
        if not scripts_only or any(os.fsencode(str(script)) in cmdline for script in (SCRIPT, KEEPER)):
            found.append(int(entry.name))
    return found


def stop_fleet_processes(root):
    """tearDown: SIGTERM the supervisors left under root (each stops its job's group), then SIGKILL the rest."""
    for signum, grace in ((signal.SIGTERM, 15), (signal.SIGKILL, 5)):
        for pid in fleet_processes(root):
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + grace
        while fleet_processes(root) and time.monotonic() < deadline:
            time.sleep(0.05)
        if not fleet_processes(root):
            return


def no_leftover_processes(root=None, timeout=15):
    """Each test module's tearDownModule: no fleet_job.py or fleet_job_keeper.py process of the suite (under root,
    if given) outlives it."""
    deadline = time.monotonic() + timeout
    while (left := fleet_processes(root, scripts_only=True)) and time.monotonic() < deadline:
        time.sleep(0.1)
    if left:
        raise AssertionError(f"fleet_job.py or fleet_job_keeper.py processes outlived the tests: {left}")


def marked(marker):
    """The PIDs of every process whose command line carries marker."""
    found = []
    for entry in Path("/proc").iterdir():
        if entry.name.isdigit():
            try:
                if marker.encode() in (entry / "cmdline").read_bytes():
                    found.append(int(entry.name))
            except OSError:
                pass
    return found


def kill_marked(marker):
    """Cleanup: SIGKILL whatever carries marker, then check that nothing does."""
    for pid in marked(marker):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    wait_for(lambda: not marked(marker), timeout=15, message=f"the processes marked {marker} to be gone")


class Fleet:
    """The ledger as the installer makes it (runtime.job_ledger()), whatever the umask: jobs/ 0750 and each
    officer's directory 02750, or 0750 where setting the setgid bit is refused (a sandbox that restricts it)."""

    def __init__(self, base):
        self.base = Path(base)
        self.root = self.base / "jobs"
        self.root.mkdir()
        self.root.chmod(0o750)
        for officer in OFFICERS:
            (self.root / officer).mkdir()
            (self.base / f"home-{officer}").mkdir()
        # The kernel may refuse the setgid bit, or drop it without a word: read back what took.
        self.officer_mode = 0o2750
        try:
            (self.root / OFFICERS[0]).chmod(self.officer_mode)
        except PermissionError:
            pass
        if stat.S_IMODE((self.root / OFFICERS[0]).stat().st_mode) != self.officer_mode:
            self.officer_mode = 0o750
        for officer in OFFICERS:
            (self.root / officer).chmod(self.officer_mode)
            assert stat.S_IMODE((self.root / officer).stat().st_mode) == self.officer_mode, officer
        self.fleet_lock = self.base / "fleet"
        self.fleet_lock.mkdir()
        self.held = None

    def env(self, officer, policy="flock", extra=None):
        """The officer's environment, without the job this suite may itself run in (FLEET_JOB_ID and _EVENTS), so
        it runs nested in fleet-job as it does directly."""
        inherited = {key: value for key, value in os.environ.items() if key not in ("FLEET_JOB_ID", "FLEET_JOB_EVENTS")}
        return {**inherited, "FLEET_JOB_STATE": str(self.root), "FLEET_JOB_OFFICER": officer,
                "FLEET_JOB_FLEET_LOCK": str(self.fleet_lock), "HOME": str(self.base / f"home-{officer}"),
                "FLEET_JOB_POLICY": policy, **(extra or {})}

    def run(self, officer, *args, policy="flock", cwd=None, timeout=60, extra=None):
        return subprocess.run([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy, extra),
                              cwd=cwd or self.base, capture_output=True, text=True, timeout=timeout)

    def start(self, officer, *args, policy="flock", cwd=None, extra=None):
        return subprocess.Popen([sys.executable, str(SCRIPT), *args], env=self.env(officer, policy, extra),
                                cwd=cwd or self.base, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def records(self, officer):
        return [json.loads(path.read_text()) for path in sorted((self.root / officer).glob("*.json"))]

    def record(self, officer, state=None):
        records = [record for record in self.records(officer) if state is None or record["state"] == state]
        return records[-1] if records else None

    def status(self, officer="beta"):
        completed = self.run(officer, "status", "--json")
        assert completed.returncode == 0, completed.stderr
        return json.loads(completed.stdout)

    def hold(self):
        self.held = os.open(self.fleet_lock, os.O_RDONLY)
        fcntl.flock(self.held, fcntl.LOCK_EX)

    def release(self):
        os.close(self.held)
        self.held = None
