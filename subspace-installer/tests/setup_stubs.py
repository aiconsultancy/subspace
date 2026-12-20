"""Offline stand-ins for subspace-setup's network lookups and its host lock, for test modules that run setup.

Each module installs them from setUpModule; unittest removes them when the module's tests end, so under
'unittest discover' no stand-in outlives its module."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import runtime
from stargate_source import PreparedStargate, StagedStargate, checkout_path, selected_checkout


def staged_files(runtime, files=()):
    def stage(repo, ref, directory, release=None):
        directory.mkdir(parents=True, exist_ok=True)
        for name in files:
            path = directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        return StagedStargate(repo, ref, directory, release or "")
    return stage


def installed_source(cfg, **_):
    source = cfg["stargate"]
    repo, ref = source["repo"], source["ref"]
    base = checkout_path(runtime.APP, repo, ref)
    checkout = base.with_name(base.name + "-fixture")
    checkout.mkdir(parents=True, exist_ok=True)
    link = base.with_suffix(".current")
    if not link.is_symlink():
        link.symlink_to(checkout.name)
    return StagedStargate(repo, ref, selected_checkout(runtime.APP, repo, ref))


def applied_source():
    return Path(runtime.read_json(runtime.ETC / "gateway.json")["entrypoint"]).parent.parent


def write_empty_plan(*_, result=None, **_options):
    if result is not None:
        result.write_text(json.dumps(runtime.PlanResult(None, (), (), False, False).wire()))


class OfflineStargateTest(unittest.TestCase):
    """Isolate unrelated plan/render tests; each test can opt back into real source checks."""

    def run(self, result=None):
        with patch.object(runtime, "stage_stargate", staged_files(runtime)), \
             patch.object(runtime, "selected_stargate", installed_source), \
             patch.object(runtime, "applied_stargate", applied_source), \
             patch.object(runtime, "require_stargate_capabilities", lambda *_: None):
            return super().run(result)

STUBS = {
    # Setup's outbound check; OutboundTests checks the real one.
    "check_outbound": lambda answers: None,
    # A fleet's tracker, read as its rear admiral; TrackerOwnershipTests checks the real reader.
    "agent_reader": lambda answers, members, config: (None, "the tests reach no Subspace API"),
    # Stargate's newest release: a run without --stargate-ref installs this one.
    "latest_stargate": lambda: ("v0.0.0", "d" * 40),
    # A pinned commit's files: none has a Fleet API unless a test says so.
    "stage_source": staged_files(runtime),
    "read_prepared": lambda path, source: PreparedStargate(**source.pin(), path=source.path, release=source.release,
                                                           bun_asset="a" * 64, lock_digest="b" * 64),
}


def install(fleet_setup, *names):
    """Replace the named fleet_setup functions (STUBS) and its setup lock, a file of this module's own, until the
    module's tests end."""
    folder = tempfile.TemporaryDirectory(prefix="subspace-setup-test-")
    unittest.addModuleCleanup(folder.cleanup)
    for attribute, value in (*((name, STUBS[name]) for name in names),
                             ("SETUP_LOCK", Path(folder.name) / "setup.lock"),
                             ("FLEET_ETC", Path(folder.name) / "installed")):
        patcher = patch.object(fleet_setup, attribute, value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)
