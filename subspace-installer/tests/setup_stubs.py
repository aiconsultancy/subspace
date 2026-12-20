"""Offline stand-ins for subspace-setup's network lookups and its host lock, for test modules that run setup.

Each module installs them from setUpModule; unittest removes them when the module's tests end, so under
'unittest discover' no stand-in outlives its module."""

from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

def privacy_audit(host, _warning, _say):
    """The privacy audit as the run a test patches sees it (audit.sh); PrivacyAuditTests checks the real one."""
    fleet_setup = sys.modules["fleet_setup"]
    code = fleet_setup.run(fleet_setup.HERE / "audit.sh", check=False)
    host.add("audit.txt", "PASS fixture audit\n")
    host.add("audit.exit", f"{code if isinstance(code, int) else 0}\n")


STUBS = {
    # Setup's outbound check; OutboundTests checks the real one.
    "check_outbound": lambda answers: None,
    # A fleet's tracker, read as its rear admiral; TrackerOwnershipTests checks the real reader.
    "agent_reader": lambda answers, members, config: (None, "the tests reach no Subspace API"),
    # Stargate's newest release: a run without --stargate-ref installs this one.
    "latest_stargate": lambda: ("v0.0.0", "d" * 40),
    # The explicit Stargate source checks; their own tests use the real ones.
    "check_usage_guard_source": lambda *_args: None,
    "check_officer_tool_source": lambda *_args: None,
    # A pinned commit's files: none has a Fleet API unless a test says so.
    "stargate_files": lambda repo, ref: frozenset(),
    "privacy_audit": privacy_audit,
}


def install(fleet_setup, *names):
    """Replace the named fleet_setup functions (STUBS) and its setup lock, a file of this module's own, until the
    module's tests end."""
    folder = tempfile.TemporaryDirectory(prefix="subspace-setup-test-")
    unittest.addModuleCleanup(folder.cleanup)
    for attribute, value in (*((name, STUBS[name]) for name in names),
                             ("SETUP_LOCK", Path(folder.name) / "setup.lock"),
                             ("INSTALLER_LOCK", Path(folder.name) / "installer.lock")):
        targets = ((fleet_setup.host_upload.HostResults, fleet_setup.host_upload.SetupResults)
                   if attribute == "privacy_audit" else (fleet_setup,))
        for target in targets:
            patcher = patch.object(target, attribute, value)
            patcher.start()
            unittest.addModuleCleanup(patcher.stop)
    patcher = patch.object(fleet_setup.runtime.engineer_install, "SUDOERS_D", Path(folder.name) / "sudoers.d")
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)
