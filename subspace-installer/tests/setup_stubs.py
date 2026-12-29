"""Offline stand-ins for subspace-setup's network lookups and its host lock, for test modules that run setup.

Each module installs them from setUpModule; unittest removes them when the module's tests end, so under
'unittest discover' no stand-in outlives its module."""

from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import runtime
import screenshots
from stargate_source import PreparedStargate, StagedStargate, checkout_path, release_row, selected_checkout

BUN_ASSET = release_row("bun").checksum  # The pinned Bun release publication checks a prepared one against.

real_features = runtime.stargate_features
real_check_prepared = runtime.check_prepared


def tree_features(path):
    """Feature evidence from a plain fixture tree: every file counts as tracked."""
    files = {file.relative_to(path): file for file in path.rglob("*") if file.is_file() and not file.is_symlink()}
    contents = {}
    for relative, file in files.items():
        try:
            contents[relative] = file.read_text()
        except UnicodeError:
            pass
    return real_features(path, files=lambda _: files, read=lambda _, needed: {
        relative: contents[relative] for relative in needed if relative in contents})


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
    installed = Path("/opt/subspace-fleet")
    if runtime.APP.is_relative_to(installed) or runtime.APP.resolve().is_relative_to(installed.resolve()):
        raise AssertionError("A staged checkout needs a fixture application directory")
    source = cfg["stargate"]
    repo, ref = source["repo"], source["ref"]
    base = checkout_path(runtime.APP, repo, ref)
    checkout = base.with_name(base.name + "-fixture")
    checkout.mkdir(parents=True, exist_ok=True)
    link = base.with_suffix(".current")
    if not link.is_symlink():
        link.symlink_to(checkout.name)
    return StagedStargate(repo, ref, selected_checkout(runtime.APP, repo, ref))


def prepared_stage(config, private, extra, directory):
    """A published prepared install of config, private and extra for the fixture generation of config's pin, as
    render takes one."""
    pin = config.get("stargate", {})
    source = installed_source({"stargate": {"repo": pin.get("repo", runtime.STARGATE_REPO),
                                            "ref": pin.get("ref", pin.get("resolvedRef", runtime.STARGATE_REF))}})
    directory.mkdir(mode=0o700, exist_ok=True)
    prepared = PreparedStargate(source.repo, source.ref, source.path, "", bun_digest="a" * 64, lock_digest="b" * 64,
                                bun_asset=BUN_ASSET)
    runtime.PreparedInstall(directory, prepared, runtime.PlanResult(None, (), False, False, False), (), (), {}, {},
                            generation=source.path).record()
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
                                          "ref": pin.get("ref", pin.get("resolvedRef", runtime.STARGATE_REF))}}).path


def write_empty_plan(*_, result=None, **_options):
    if result is not None:
        result.write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))


def engineer_grant_under(work):
    """The Engineer admission grant under work/etc, owned by the test's user: a run never reads or locks the host's
    grant, which a fleet VM with the Engineer installed has, and the lock beside it."""
    return patch.multiple(runtime.engineer_grant, OWNER=os.getuid(),
                          PATH=work / "etc" / runtime.engineer_grant.FILENAME)


# A directory no runner has: a copied installer's application destination (hostless_installer), whose protection
# check then passes the same way everywhere.
ABSENT = Path("/nonexistent/subspace-fleet-fixture")


def hostless_installer(copy, root, wrapped="", etc=None):
    """A copied installer (copy, its install.sh and lib/) whose whole run, child processes included, reads no host
    installation: install.sh's application directory (ABSENT's) and settings directory, and its runtime.py's
    settings, state, registrations and Engineer grant, all under root (absent unless the test makes them), with etc
    (root/etc by default) the settings directory both read, and no screenshot tools installed. runtime.py moves behind a
    wrapper that sets them, listed in the payload as the wrapped module, runtime_impl.py; wrapped is more of its
    Python, run before main."""
    etc = root / "etc" if etc is None else etc
    script = copy / "install.sh"
    text = script.read_text()
    for name, path, moved in (("app", "/opt/subspace-fleet", ABSENT / "app"), ("etc", "/etc/subspace-fleet", etc)):
        line = f"\n{name}={path}\n"
        if text.count(line) != 1:
            raise AssertionError(f"install.sh sets {name} once")
        text = text.replace(line, f"\n{name}={moved}\n")
    script.write_text(text)
    entry = copy / "lib/runtime.py"
    entry.rename(entry.with_name("runtime_impl.py"))
    with (copy / "lib/payload.list").open("a") as stream:
        stream.write("lib/runtime_impl.py lib/runtime_impl.py 0644\n")
    entry.write_text(f"""import os
import sys
from pathlib import Path
import runtime_impl as runtime
runtime.APP = runtime.installer_io.APP = Path({str(ABSENT / "app")!r})
runtime.ETC = Path({str(etc)!r})
runtime.STATE = Path({str(root / "state")!r})
runtime.SESSIONS = runtime.ETC / "sessions"
runtime.IRC_CERTS = runtime.ETC / "irc-certs"
runtime.engineer_grant.PATH = runtime.ETC / runtime.engineer_grant.FILENAME
runtime.engineer_grant.OWNER = os.getuid()
runtime.screenshots.installed_packages = lambda names: set()
runtime.screenshots.state = lambda pinned: dict.fromkeys(runtime.screenshots.TOOLS, False)
{wrapped}
runtime.cli(sys.argv[1:])
""")


@contextmanager
def empty_host(root=None):
    """The host's installed fleet as an empty one under root (a new temporary directory by default): no test reads or
    locks the installed inputs, registrations, Engineer grant or screenshot tools of the machine it runs on, which a
    check user may not be able to read and which would make the result depend on that machine. The one owner of
    this isolation: a test that patches any of these itself, in setUp or later, still wins."""
    with ExitStack() as stack:
        if root is None:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
            (root / "etc").mkdir()
            (root / "state").mkdir()
        etc = root / "etc"
        stack.enter_context(patch.multiple(runtime, APP=root / "app", ETC=etc, STATE=root / "state",
                                           IRC_CERTS=etc / "irc-certs",
                                           SESSIONS=etc / "sessions"))
        stack.enter_context(patch.object(runtime.installer_io, "APP", root / "app"))
        stack.enter_context(engineer_grant_under(root))
        # Nothing installed: the plan never runs the host's Node to check the screenshot tools.
        stack.enter_context(patch.object(screenshots, "installed_packages", lambda names: set()))
        stack.enter_context(patch.object(screenshots, "state", lambda pinned: dict.fromkeys(screenshots.TOOLS, False)))
        yield root


class HostlessTest(unittest.TestCase):
    """A test with the host's installed fleet replaced by an empty one (empty_host) for its whole run."""

    def run(self, result=None):
        with empty_host():
            return super().run(result)


class OfflineStargateTest(HostlessTest):
    """Isolate unrelated plan/render tests from the network (and, as a HostlessTest, from the host); each test can opt
    back into real source checks."""

    def run(self, result=None):
        def stage(_app, selected, directory, _hint, **_):
            return staged_files(runtime)(selected.repo, selected.ref, directory, selected.release)

        with patch.object(runtime.stargate_source_tools, "latest_release",
                          return_value=(runtime.STARGATE_RELEASE, runtime.STARGATE_REF)), \
             patch.object(runtime.stargate_source_tools, "lookup_release", return_value=""), \
             patch.object(runtime.stargate_source_tools, "stage_stargate", stage), \
             patch.object(runtime, "applied_stargate", applied_source), \
             patch.object(runtime, "installed_stargate", lambda: None), \
             patch.object(runtime, "stargate_features", fixture_features), \
             patch.object(runtime, "require_stargate_capabilities", lambda *_: None):
            return super().run(result)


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
    "privacy_audit": privacy_audit,
}


def staged_checkout(files=()):
    def stage(_app, selection, directory, _hint, **_):
        source = staged_files(runtime, files)(selection.repo, selection.ref, directory, selection.release)
        (directory / ".git/subspace-source").write_text(f"{source.repo}\n{source.ref}\n{source.release}\n")
        return source
    return stage


def is_installer(fleet_setup, command):
    return bool(command) and Path(command[0]) == fleet_setup.INSTALLER / "install.sh" and command[1:2] != ("prepare-engineer-sudo",)


def effective_uid(fleet_setup, uid):
    """Simulate a setup caller without changing the owner checks in the actual stage decoder."""
    host = fleet_setup.os

    class SetupOS:
        def geteuid(self):
            return uid

        def __getattr__(self, name):
            return getattr(host, name)

    return patch.object(fleet_setup, "os", SetupOS())


def fake_install(fleet_setup, args, capture, inspect):
    """The install.sh boundary, with real protocol files but no host changes."""
    def option(name):
        return Path(args[args.index(name) + 1]) if name in args else None

    action = args[0]
    if action == "apply-prepared":
        stage = Path(args[1])
        late = runtime.read_json(Path(args[2]), private=True) if len(args) == 3 else None
        try:
            runtime.finalise_prepared(stage, Path(args[2]) if late is not None else None)
        except runtime.Invalid as error:
            raise fleet_setup.SetupError(str(error)) from None
        handoff = runtime.PreparedInstall.parse(stage)
        runtime.write_private(stage / "fleet.secrets.json", (stage / "secrets.json").read_bytes())
        secrets_dir = fleet_setup.INPUTS / fleet_setup.SECRETS_DIR
        inspect(stage / "fleet.json", stargate=handoff.source, dry_run=False, late=late,
                secrets_dir=secrets_dir if secrets_dir.is_dir() else None)
        return ""

    checkout = Path(args[1]) if action == "prepare-stargate" else option("--stargate-checkout")
    stage = Path(args[2]) if action == "prepare-stargate" else None
    baseline = None
    if stage is not None:  # As prepare does, before it reads any input; guided setup always records one.
        assert option("--installed-baseline") is not None, "prepare-stargate needs --installed-baseline"
        try:
            baseline = runtime.prepare_baseline(option("--installed-baseline"))
        except runtime.Invalid as error:
            raise fleet_setup.SetupError(str(error)) from None
    path, secrets, secrets_dir = option("--config"), option("--secrets"), option("--secrets-dir")
    config = runtime.read_json(path)
    private = runtime.read_json(secrets, private=True)
    pin = runtime.stargate_config(config["stargate"], "source")
    repo, ref = pin["repo"], pin["ref"]
    source = StagedStargate(repo, ref, checkout)
    result = option("--plan-result") if stage is None else stage / "plan.json"
    if stage is not None:
        stage.mkdir(mode=0o700, exist_ok=True)
    audit = args[args.index("--audit-identity") + 1] if "--audit-identity" in args else None
    inspect(path, stargate=source, dry_run=stage is None, secrets_dir=secrets_dir, quiet=capture,
            prepare=stage, result=result, audit=audit,
            **({"bootstrap_preview": option("--bootstrap-preview")} if "--bootstrap-preview" in args else {}))
    if stage is not None:
        try:
            runtime.snapshot_file_inputs(stage, config)
            rows = runtime.checkout_registry(allow_unreadable=True)
            cfg = runtime.validate(config, private, check_files=False, checkout_rows=rows)
        except runtime.Invalid as error:
            raise fleet_setup.SetupError(str(error)) from None
        plan = runtime.PlanResult.parse(json.loads(result.read_text())) if result.exists() else runtime.plan_result(cfg)
        bundles = ({path.parent.name: path.read_text() for path in secrets_dir.glob(f"*/{runtime.IRC_CLIENT_PEM}")}
                   if secrets_dir is not None else {})
        tokens = {}
        if secrets_dir is not None and (token := secrets_dir / runtime.ENROLMENT_TOKEN).is_file():
            tokens[runtime.ENROLMENT_TOKEN] = token.read_text().strip()
        extra = {"tokens": tokens}
        runtime.write_prepare_stage(stage, cfg, config, private, runtime.InstallInputs({}, extra, bundles, {}))
        # The handoff describes a candidate inside its own stage, just as prepare does.
        candidate = stage / "stargate"
        shutil.copytree(checkout, candidate, symlinks=True)
        prepared = PreparedStargate(repo, ref, candidate, "", bun_digest="a" * 64, lock_digest="b" * 64,
                                    bun_asset=BUN_ASSET)
        late = runtime.stood_in(config, private, extra)
        runtime.PreparedInstall(stage, prepared, plan, required_late=late, repositories=cfg["repositories"],
                                checkout_rows=tuple(rows), baseline=baseline, generation=None).record()
    elif not result.exists():
        cfg = runtime.validate(config, private, check_files=False)
        result.write_text(json.dumps(runtime.plan_result(cfg).wire()))
    return ""


@contextmanager
def patch_installer(fleet_setup, observer=None, *, side_effect=None):
    """Inspect or fail an install.sh invocation without replacing setup's handoff functions."""
    original = fleet_setup.run
    inspect = observer if observer is not None else Mock(side_effect=side_effect)

    def run(*command, **kwargs):
        if is_installer(fleet_setup, command):
            return fake_install(fleet_setup, command[1:], kwargs.get("capture", False), inspect)
        return original(*command, **kwargs)

    ready = runtime.stargate_source_tools.check_publication_ready

    def fixture_ready(app):  # The gate locks a fixture's installed sources for real, never this host's.
        return None if app == runtime.installer_io.APP else ready(app)

    with patch.object(fleet_setup, "run", side_effect=run), \
            patch.object(runtime, "check_prepared", side_effect=lambda handoff, **_: real_check_prepared(handoff)), \
            patch.object(runtime.stargate_source_tools, "check_publication_ready", side_effect=fixture_ready):
        yield inspect


@contextmanager
def host_commands(fleet_setup, *, side_effect=None, return_value=""):
    """Stub the other host commands without intercepting the install.sh boundary. Without a side_effect, the
    lockdown reports an applied change (applied-id) as host_upload.HostResults.apply_lockdown needs one."""
    original = fleet_setup.run
    if side_effect is None:
        def side_effect(*command, **_options):
            return "0123456789abcdef" if command[1:2] == ("applied-id",) else return_value
    host = Mock(side_effect=side_effect)

    def run(*command, **kwargs):
        if is_installer(fleet_setup, command):
            return original(*command, **kwargs)
        return host(*command, **kwargs)

    with patch.object(fleet_setup, "run", side_effect=run):
        yield host


# The real functions install() replaces, for the tests of each.
REAL = {}


def install(fleet_setup, *names):
    """Install the offline source, installer and setup lock boundaries for one test module."""
    REAL.setdefault("run_to_completion", fleet_setup.run_to_completion)
    folder = tempfile.TemporaryDirectory(prefix="subspace-setup-test-")
    unittest.addModuleCleanup(folder.cleanup)
    boundary = patch_installer(fleet_setup)
    boundary.__enter__()
    unittest.addModuleCleanup(boundary.__exit__, None, None, None)
    for module, attribute, value in ((fleet_setup.stargate_source, "stage_stargate", staged_checkout()),
                                     (fleet_setup, "irc_source", lambda _work: "a" * 40),
                                     # The apply's run to completion goes through whatever run a test has in place.
                                     (fleet_setup, "run_to_completion",
                                      lambda *command, **kwargs: fleet_setup.run(*command, check=False, **kwargs)),
                                     (runtime, "stargate_features", fixture_features),
                                     *((target, name, STUBS[name]) for name in names
                                       for target in ((fleet_setup.host_upload.HostResults,
                                                       fleet_setup.host_upload.SetupResults)
                                                      if name == "privacy_audit" else (fleet_setup,))),
                                     (fleet_setup, "SETUP_LOCK", Path(folder.name) / "setup.lock"),
                                     (fleet_setup, "INSTALLER_LOCK", Path(folder.name) / "installer.lock"),
                                     (runtime, "INSTALL_LOCK", Path(folder.name) / "installer.lock"),
                                     (runtime, "INSTALL_LOCK_OWNER", os.getuid()),  # root's when installed
                                     (runtime, "APP", Path(folder.name) / "app"),
                                     (runtime.installer_io, "APP", Path(folder.name) / "app"),
                                     (runtime, "ETC", Path(folder.name) / "installed"),
                                     (runtime, "STATE", Path(folder.name) / "state"),
                                     (runtime, "SESSIONS", Path(folder.name) / "installed" / "sessions"),
                                     (runtime, "IRC_CERTS", Path(folder.name) / "installed" / "irc-certs"),
                                     (fleet_setup, "FLEET_ETC", Path(folder.name) / "installed")):
        patcher = patch.object(module, attribute, value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)
    patcher = patch.object(fleet_setup.runtime.engineer_install, "SUDOERS_D", Path(folder.name) / "sudoers.d")
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)
