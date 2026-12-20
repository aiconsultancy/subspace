"""Offline stand-ins for subspace-setup's network lookups and its host lock, for test modules that run setup.

Each module installs them from setUpModule; unittest removes them when the module's tests end, so under
'unittest discover' no stand-in outlives its module."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import runtime
from stargate_source import PreparedStargate, StagedStargate, checkout_path, selected_checkout

real_features = runtime.stargate_features


def tree_features(path):
    """Feature evidence from a plain fixture tree: every file counts as tracked."""
    files = {file.relative_to(path): file for file in path.rglob("*") if file.is_file() and not file.is_symlink()}
    contents = {}
    for relative, file in files.items():
        try:
            contents[relative] = file.read_text()
        except UnicodeError:
            pass
    named, _ = runtime.feature_files(frozenset(files))
    return runtime.scan_stargate_features(path, frozenset(files), named, contents)


def fixture_features(path):
    if (path / ".git/HEAD").is_file():
        return real_features(path)
    return tree_features(path)


def staged_files(runtime, files=()):
    def stage(repo, ref, directory, release=None):
        directory.mkdir(parents=True, exist_ok=True)
        (directory / ".git").mkdir(exist_ok=True)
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


# Each stand-in prepare's PreparedInstall, by its stage, for the stand-in apply.
HANDOFFS = {}


def prepared_stage(config, private, extra, directory):
    """A published prepared install of config, private and extra for the fixture generation of config's pin, as
    render takes one."""
    pin = config.get("stargate", {})
    source = installed_source({"stargate": {"repo": pin.get("repo", runtime.STARGATE_REPO),
                                            "ref": pin.get("ref", runtime.STARGATE_REF)}})
    directory.mkdir(mode=0o700, exist_ok=True)
    prepared = PreparedStargate(source.repo, source.ref, source.path, "", bun_asset="a" * 64, lock_digest="b" * 64)
    runtime.PreparedInstall(directory, prepared, runtime.PlanResult(None, (), False, False, False), "bun",
                            source.path).record()
    for name, value in (("fleet.json", config), ("secrets.json", private), ("extra-secrets.json", extra)):
        runtime.write_private(directory / name, runtime.json_text(value).encode())
    return directory


def applied_source():
    """The rendered gateway's checkout, or before a render the fixture generation of the installed pin."""
    settings = runtime.ETC / "gateway.json"
    if settings.exists():
        return Path(runtime.read_json(settings)["entrypoint"]).parent.parent
    pin = runtime.read_json(runtime.ETC / "fleet.json", private=True).get("stargate", {})
    return installed_source({"stargate": {"repo": pin.get("repo", runtime.STARGATE_REPO),
                                          "ref": pin.get("ref", runtime.STARGATE_REF)}}).path


def write_empty_plan(*_, result=None, **_options):
    if result is not None:
        result.write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))


class OfflineStargateTest(unittest.TestCase):
    """Isolate unrelated plan/render tests; each test can opt back into real source checks."""

    def run(self, result=None):
        def stage(_app, selected, directory, _hint):
            return staged_files(runtime)(selected.repo, selected.ref, directory, selected.release)

        with patch.object(runtime.stargate_source_tools, "stage_stargate", stage), \
             patch.object(runtime, "applied_stargate", applied_source), \
             patch.object(runtime, "stargate_features", fixture_features), \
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
}


def install(fleet_setup, *names):
    """Replace the named fleet_setup functions (STUBS) and its setup lock, a file of this module's own, until the
    module's tests end."""
    folder = tempfile.TemporaryDirectory(prefix="subspace-setup-test-")
    unittest.addModuleCleanup(folder.cleanup)
    def select(request, *, dispatch, directory):
        pin = fleet_setup.resolve_stargate(request, dispatch=dispatch)
        return fleet_setup.stage_source(pin.repo, pin.ref, directory, release=pin.release)

    def plan(config, secrets, staged, *, secrets_dir=None, audit=None, quiet=False):
        with tempfile.TemporaryDirectory() as temporary:
            result = Path(temporary) / "plan.json"
            fleet_setup.installer(config, stargate=staged, dry_run=True, secrets_dir=secrets_dir, quiet=quiet,
                                  result=result, audit=audit)
            return fleet_setup.DryRun(runtime.PlanResult.parse(json.loads(result.read_text())))

    handoffs = HANDOFFS

    def prepare(config, secrets, staged, output, *, secrets_dir=None, audit=None, quiet=False):
        output.mkdir(exist_ok=True)
        result = output / "plan.json"
        fleet_setup.installer(config, stargate=staged, dry_run=False, secrets_dir=secrets_dir,
                              quiet=quiet, prepare=output, result=result, audit=audit)
        prepared = PreparedStargate(**staged.pin(), path=staged.path, release=staged.release,
                                    bun_asset="a" * 64, lock_digest="b" * 64)
        handoff = handoffs[output] = runtime.PreparedInstall(
            output, prepared, runtime.PlanResult.parse(json.loads(result.read_text())), "bun")
        for source, name in ((config, "fleet.json"), (secrets, "secrets.json")):
            runtime.write_private(output / name, source.read_bytes())
        runtime.write_private(output / "extra-secrets.json", b'{"tokens": {}}')
        raw = json.loads(config.read_text())
        irc_files = {key: block[key] for key, block in runtime.irc_tls_paths(raw).items()}
        return handoff, raw, json.loads(secrets.read_text()), irc_files

    def apply(*, directory, late):
        """The prepared inputs with the late values, as a stand-in installer's fleet.json and fleet.secrets.json."""
        if late:
            runtime.write_private(directory / "late.json", json.dumps(late).encode())
            runtime.finalise_prepared(directory, directory / "late.json")
        runtime.write_private(directory / "fleet.secrets.json", (directory / "secrets.json").read_bytes())
        secrets_dir = fleet_setup.INPUTS / fleet_setup.SECRETS_DIR
        fleet_setup.installer(directory / "fleet.json", stargate=handoffs[directory].source, dry_run=False, late=late,
                              secrets_dir=secrets_dir if secrets_dir.is_dir() else None)

    for module, attribute, value in ((fleet_setup, "stage_source", staged_files(runtime)),
                                     (fleet_setup, "stage_selected", select),
                                     (fleet_setup, "installer", Mock(side_effect=write_empty_plan)),
                                     (fleet_setup, "installer_plan", plan), (fleet_setup, "installer_prepare", prepare),
                                     (fleet_setup, "installer_apply", apply),
                                     (fleet_setup, "irc_source", lambda: "a" * 40),
                                     (runtime, "stargate_features", fixture_features)):
        patcher = patch.object(module, attribute, value, create=True)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)
    for attribute, value in (*((name, STUBS[name]) for name in names),
                             ("SETUP_LOCK", Path(folder.name) / "setup.lock"),
                             ("FLEET_ETC", Path(folder.name) / "installed")):
        patcher = patch.object(fleet_setup, attribute, value, create=True)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)
