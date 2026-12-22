"""Probes for permissions some hosts refuse a test's own account, so a test that needs one skips there, with a reason
that starts with SKIP_PREFIX ("host capability: ").

Nothing in this repository counts that prefix. It is for whoever reads a suite's output, a reviewer or a fleet's
full-suite summary, to tell these skips, which a host that grants the permission runs, from the others. The hosted
workflow (.github/workflows/installer-host-capabilities.yml) relies on REQUIRED and on running its tests by ID, not
on the prefix.

Each probe reports a refusal only when the host denies the permission (EPERM). Any other failure reports the
capability as present, so the test runs and fails as it would without the probe. With REQUIRED set in the environment
(to 1), as the hosted workflow that runs these tests sets it, a refusal raises HostCapabilityRefused instead, so the
run fails rather than skips, and so does any inconclusive failure (a failed chown or a chmod error other than EPERM).
"""

import errno
from functools import cache
import os
from pathlib import Path
import stat
import subprocess
import tempfile

SKIP_PREFIX = "host capability: "
REQUIRED = "SUBSPACE_HOST_CAPABILITIES_REQUIRED"


class HostCapabilityRefused(RuntimeError):
    """A probed permission this host refuses, where the environment requires it."""


def _granted(granted, permission):
    if not granted and os.environ.get(REQUIRED) == "1":
        raise HostCapabilityRefused(f"{SKIP_PREFIX}this host refuses {permission}, which {REQUIRED}=1 requires")
    return granted

BWRAP = Path("/usr/bin/bwrap")  # engineer_pair._sandbox starts this path; the pair runner tests use this one
NO_LOOPBACK = "RTM_NEWADDR: Operation not permitted"


def refused(permission):
    """The skip reason for a permission this host refuses."""
    return f"{SKIP_PREFIX}this host refuses {permission}; the test runs only on a host that grants it"


def require_setgid_directories(test):
    """Skip test (a unittest.TestCase) where this host refuses setgid directories: call it in the test, after its
    platform guards, so importing the module probes nothing."""
    if not _once("setgid_directories"):
        test.skipTest(refused("setgid directories"))


def require_namespace_loopback(test):
    """Skip test where bubblewrap cannot bring up loopback in a new network namespace; called as above."""
    if not _once("namespace_loopback"):
        test.skipTest(refused("loopback in a new network namespace"))


@cache
def _once(probe):
    """The named probe's result, probed at most once per process however many tests need it."""
    return globals()[probe]()


def setgid_directories():
    """Whether this account may set the setgid bit on its own fresh directory (RestrictSUIDSGID refuses it)."""
    required = os.environ.get(REQUIRED) == "1"
    try:
        return _setgid_probe(required)
    except OSError as error:
        # Anything else (no temporary directory, a failed stat or a chmod error other than EPERM) is not the
        # refusal probed for: the test runs and shows it, rather than erroring in the probe.
        return _granted(not required, f"setgid directories (the probe failed: {type(error).__name__} "
                                      f"{errno.errorcode.get(error.errno, error.errno)})")


def _setgid_probe(required):
    with tempfile.TemporaryDirectory() as work:
        probe = Path(work)
        try:
            if probe.stat().st_gid != os.getgid():
                os.chown(probe, -1, os.getgid())
        except OSError as error:
            # Not the refusal probed for: the test runs and shows the failure itself.
            return _granted(not required, f"setgid directories (the probe directory could not take this account's "
                                          f"group: {errno.errorcode.get(error.errno, error.errno)})")
        try:
            probe.chmod(0o2750)
        except PermissionError as error:
            if error.errno != errno.EPERM:
                raise  # Not the refusal probed for: inconclusive (below), so under REQUIRED it raises.
            return _granted(False, "setgid directories")
        # A host can also accept the chmod and clear the bit (a filesystem mounted nosuid, or one that ignores it):
        # the directory is no setgid directory either way, so this is the same refusal.
        return _granted(bool(probe.stat().st_mode & stat.S_ISGID),
                        "setgid directories (the chmod succeeded but the setgid bit was cleared)")


def namespace_loopback():
    """Whether bubblewrap can bring up loopback in a new network namespace. Without bubblewrap the test's own
    skip applies; any failure but the refused loopback address counts as capable. With REQUIRED set, the probe must
    run and succeed: a missing bubblewrap, one that cannot start or finish, or any failed run raises."""
    permission = "loopback in a new network namespace"
    required = os.environ.get(REQUIRED) == "1"
    if not BWRAP.is_file():
        return _granted(not required, f"{permission} ({BWRAP} is missing)")
    try:
        # The C locale keeps bubblewrap's message (strerror) in English for NO_LOOPBACK; undecodable bytes are
        # replaced, never an error.
        result = subprocess.run((str(BWRAP), "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "/bin/true"),
                                capture_output=True, encoding="utf-8", errors="replace", timeout=30,
                                stdin=subprocess.DEVNULL, env={**os.environ, "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired) as error:
        return _granted(not required, f"{permission} (bubblewrap did not run: {type(error).__name__})")
    if required and result.returncode != 0:
        return _granted(False, f"{permission} (bubblewrap exited {result.returncode}: {result.stderr.strip()[-200:]})")
    return _granted(result.returncode == 0 or NO_LOOPBACK not in result.stderr, permission)
