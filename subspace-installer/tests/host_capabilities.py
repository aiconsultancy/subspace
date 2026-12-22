"""Probes for permissions some hosts refuse a test's own account, so a test that needs one skips there, with a reason
that starts with SKIP_PREFIX so suite reports can count these skips apart from the others.

Each probe reports a refusal only when the host denies the permission (EPERM). Any other failure reports the
capability as present, so the test runs and fails as it would without the probe. With REQUIRED set in the environment
(to 1), as the hosted workflow that runs these tests sets it, a refusal raises HostCapabilityRefused instead, so the
run fails rather than skips.
"""

import errno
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

BWRAP = Path("/usr/bin/bwrap")
NO_LOOPBACK = "RTM_NEWADDR: Operation not permitted"


def refused(permission):
    """The skip reason for a permission this host refuses."""
    return f"{SKIP_PREFIX}this host refuses {permission}; the test runs only on a host that grants it"


def setgid_directories():
    """Whether this account may set the setgid bit on its own fresh directory (RestrictSUIDSGID refuses it)."""
    with tempfile.TemporaryDirectory() as work:
        probe = Path(work)
        try:
            if probe.stat().st_gid != os.getgid():
                os.chown(probe, -1, os.getgid())
            probe.chmod(0o2750)
        except PermissionError as error:
            return _granted(error.errno != errno.EPERM, "setgid directories")
        return _granted(bool(probe.stat().st_mode & stat.S_ISGID), "setgid directories")


def namespace_loopback():
    """Whether bubblewrap can bring up loopback in a new network namespace. Without bubblewrap the test's own
    skip applies; any failure but the refused loopback address counts as capable."""
    if not BWRAP.is_file():
        return True
    try:
        result = subprocess.run((str(BWRAP), "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "/bin/true"),
                                capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return True
    return _granted(result.returncode == 0 or NO_LOOPBACK not in result.stderr, "loopback in a new network namespace")
