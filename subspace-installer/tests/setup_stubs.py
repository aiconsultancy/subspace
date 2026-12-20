"""Offline stand-ins for subspace-setup's network lookups and its host lock, for test modules that run setup.

Each module installs them from setUpModule; unittest removes them when the module's tests end, so under
'unittest discover' no stand-in outlives its module."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def staged_files(runtime, files=()):
    def stage(repo, ref, directory):
        directory.mkdir(parents=True, exist_ok=True)
        for name in files:
            path = directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        return runtime.StagedStargate(repo, ref, directory)
    return stage


def stub_runtime(runtime):
    """Isolate plan/render tests whose assertions do not concern Stargate capabilities."""
    for name, value in (("stage_stargate", staged_files(runtime)), ("require_stargate_capabilities", lambda *_: None)):
        patcher = patch.object(runtime, name, value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)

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
    "stargate_files": None,  # install() supplies the fixture runtime's staged value.
}


def install(fleet_setup, *names):
    """Replace the named fleet_setup functions (STUBS) and its setup lock, a file of this module's own, until the
    module's tests end."""
    folder = tempfile.TemporaryDirectory(prefix="subspace-setup-test-")
    unittest.addModuleCleanup(folder.cleanup)
    for attribute, value in (*((name, staged_files(fleet_setup.runtime) if name == "stargate_files" else STUBS[name])
                               for name in names),
                             ("SETUP_LOCK", Path(folder.name) / "setup.lock"),
                             ("FLEET_ETC", Path(folder.name) / "installed")):
        patcher = patch.object(fleet_setup, attribute, value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)
