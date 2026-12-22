"""The Stargate source fixtures: an offline install.sh copy, offline staging from local Git, the fixture
generations and their features, and the case the source, prepared-install and setup cutover tests share."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import runtime  # noqa: E402
import setup_stubs  # noqa: E402
import stargate_source as source_tools  # noqa: E402

REPO = "https://git.example.com/team/stargate.git"
FORK = "https://git.example.com/other/stargate.git"
BUN_BINARY = b"fixture Bun binary\n"
BUN_DIGEST = hashlib.sha256(BUN_BINARY).hexdigest()
BUN_ASSET = source_tools.release_row("bun").checksum  # What publication checks a prepared Bun against.
BUN_VERSION = source_tools.release_row("bun").version
FLEET_BUN = runtime.APP / "bin/bun"
# The real staging, which setup_stubs replaces while setup's tests run.
REAL_STAGE = source_tools.stage_stargate
REAL_PUBLICATION_CHECK = source_tools.check_publication_ready
# Guided setup (vm/fleet_setup.py), loaded by load_setup(): only the tests that drive it import it.
setup = None


def require_pinned_bun(candidate, cwd):
    if not candidate.is_absolute():
        raise ValueError("expected an absolute path")
    try:
        bun = candidate.resolve(strict=True)
    except FileNotFoundError:
        raise ValueError("file not found") from None
    except (OSError, RuntimeError):
        raise ValueError("could not resolve the path") from None
    if bun.name == "mise" or bun.name.startswith(("mise-", "mise.")):
        raise ValueError("resolves to mise, not standalone Bun")
    if not bun.is_file() or not os.access(bun, os.X_OK):
        raise ValueError("not an executable regular file")
    try:
        with bun.open("rb") as stream:
            if stream.read(4) != b"\x7fELF":
                raise ValueError("not a native Linux executable")
        version = subprocess.run([bun, "--version"], cwd=cwd, capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("could not run the version check") from None
    if version.returncode:
        raise ValueError(f"version check exited {version.returncode}")
    actual = version.stdout.strip()
    if actual != BUN_VERSION.encode():
        raise ValueError(f"reports {actual[:80].decode(errors='replace')!r}, expected {BUN_VERSION}")
    return bun


def find_pinned_bun(cwd):
    configured = os.environ.get("STARGATE_TEST_BUN")
    if configured is not None:
        try:
            return require_pinned_bun(Path(configured), cwd), {}
        except ValueError as error:
            raise ValueError(f"Invalid STARGATE_TEST_BUN={configured!r}: {error}") from None

    # Interpret relative and empty PATH entries where the suite was launched, not in the probe's scratch cwd.
    candidates = (Path.cwd() / entry / "bun" for entry in os.get_exec_path())
    rejected = {}
    for candidate in dict.fromkeys((FLEET_BUN, *candidates)):
        try:
            return require_pinned_bun(candidate, cwd), rejected
        except ValueError as error:
            rejected[candidate] = str(error)
    return None, rejected


def load_setup():
    """vm/fleet_setup.py, imported once, for the tests that drive guided setup."""
    global setup
    if setup is None:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
        import fleet_setup
        setup = fleet_setup
    return setup


def install_stubs():
    """The stubs every test of the shared case runs with: no outbound check, a fixed latest release."""
    setup_stubs.install(load_setup(), "check_outbound", "latest_stargate")


def stage_stargate(repo, ref, directory, release=None):
    """Stage repo at ref into directory, as the installer does, looking a pinned commit's release up: offline only
    for the pin the gateway runs (runtime.installed_stargate)."""
    hint, running = runtime.stargate_fetch_hint(repo), runtime.installed_stargate()
    if release is None:
        release = source_tools.lookup_release(runtime.APP, repo, ref, hint, running)
    return REAL_STAGE(runtime.APP, source_tools.StargateSelection(repo, ref, release), directory, hint, running=running)


def installer_copy(root, etc):
    """A copy of this installer whose whole run reads and writes only under root, with etc as its settings: no
    host installation, Engineer grant or Stargate fetch (setup_stubs.hostless_installer)."""
    copied = root / "installer"
    shutil.copytree(Path(__file__).resolve().parents[1], copied, ignore=shutil.ignore_patterns("__pycache__"))
    setup_stubs.hostless_installer(copied, root, etc=etc, wrapped="""runtime.unreadable_repositories = lambda cfg: []
runtime.proxy_accounts = lambda: []
def unexpected_fetch(*args):
    raise AssertionError("installer tried to fetch instead of using the handoff")
runtime.stargate_source_tools.stage_stargate = unexpected_fetch""")
    return copied


def stargate_generation(ref, repo):
    import runtime

    base = runtime.stargate_source_tools.checkout_path(runtime.APP, repo, ref)
    return base.with_name(base.name + "-fixture")


def stargate_path(cfg=None):
    import runtime

    pin = (cfg or {}).get("stargate", {})
    return stargate_generation(pin.get("ref", runtime.STARGATE_REF), pin.get("repo", runtime.STARGATE_REPO))


def stargate_features(cfg=None):
    import setup_stubs

    return setup_stubs.tree_features(stargate_path(cfg))


def feature(name, value):
    import runtime

    has = runtime.StargateFeatures.has
    return patch.object(runtime.StargateFeatures, "has", lambda features, key: value if key == name else has(features, key))


def require_feature(cfg, source, *names):
    import runtime
    import setup_stubs

    if isinstance(source, runtime.StargateFeatures):
        features = source
    else:
        features = setup_stubs.fixture_features(source)
    for enabled, feature, message, remedy in runtime.stargate_requirements(cfg):
        if enabled and feature in names:
            runtime.require(features.has(feature), f"{message} {remedy}")


class SourcePreflightCase(unittest.TestCase):
    """A disposable local Stargate repository, its remotes, and guided setup on private inputs."""

    @classmethod
    def setUpClass(cls):
        load_setup()

    def setUp(self):
        scratch = self.enterContext(TemporaryDirectory())
        self.root = Path(scratch).resolve()
        (self.root / "bun").write_bytes(BUN_BINARY)
        (self.root / "bun").chmod(0o755)
        self.inputs = self.root / "inputs"
        self.etc = self.root / "etc"
        self.repo = self.root / "source"
        self.repo.mkdir()
        self.inputs.mkdir()
        self.etc.mkdir()
        self.git = source_tools.git
        self.git(self.repo, "init", "--quiet")
        self.git(self.repo, "config", "user.name", "Fixture")
        self.git(self.repo, "config", "user.email", "fixture@example.com")
        (self.repo / "fixture").write_text("Fixture source\n")
        (self.repo / "src").mkdir()
        (self.repo / "src/main.ts").write_text("export {};\n")
        (self.repo / "bun.lock").write_text("fixture lock\n")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Fixture source")
        self.commit = self.git(self.repo, "rev-parse", "HEAD")
        self.git(self.repo, "tag", "-a", "fixture", "-m", "Fixture tag")
        self.tag = self.git(self.repo, "rev-parse", "fixture")
        self.enterContext(patch.object(runtime, "APP", self.root / "app"))
        # The host's installed fleet, Engineer grant included, as an empty one under root, with self.etc its settings.
        self.enterContext(setup_stubs.empty_host(self.root))
        # The primary gateway as systemd and /proc show it (runtime.installed_stargate, through engineer_observe):
        # once apply() starts it, its InvocationID and the generation its main process runs; samples, in order, what
        # each systemctl show answers differently (a property None is missing), then nothing. Its launch records
        # and receipts are root's alone (here, also this account's).
        self.invocation, self.running, self.samples = None, None, []
        self.enterContext(patch.object(runtime.fleet_sections, "LAUNCH_RECORDS", self.root / "launch"))
        self.enterContext(patch.object(runtime.engineer_observe, "APP", self.root / "app"))
        self.enterContext(patch.object(runtime.engineer_observe.engineer_trust, "INSTALLER_OWNERS",
                                       frozenset({0, os.getuid()})))
        self.enterContext(patch.object(runtime.engineer_observe, "systemctl_show", self.systemctl_show))
        self.enterContext(patch.object(runtime.engineer_observe, "process_command", self.process_command))
        self.enterContext(patch.object(runtime.installer_io, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(setup, "FLEET_ETC", self.etc))
        self.enterContext(patch.object(setup, "INPUTS", self.inputs))
        self.enterContext(patch.object(setup, "SETUP_LOCK", self.root / "setup.lock"))
        self.enterContext(patch.object(setup, "check_outbound"))
        self.enterContext(patch.object(source_tools, "stage_stargate", REAL_STAGE))
        self.enterContext(patch.object(setup, "say"))
        self.enterContext(patch.object(setup.pwd, "getpwnam"))
        self.enterContext(setup_stubs.effective_uid(setup, 0))
        self.install = self.enterContext(setup_stubs.patch_installer(setup))

        def check_fixture_pins(app):
            self.assertEqual(app, self.root / "app")
            REAL_PUBLICATION_CHECK(app)

        # Both APP paths point to this fixture, so restore the publication gate after the shared host stub.
        self.enterContext(patch.object(source_tools, "check_publication_ready", check_fixture_pins))
        self.pending = self.root / "pending"
        (runtime.APP / "src").mkdir(parents=True)
        self.save = self.enterContext(patch.object(setup, "save_answers"))
        self.remotes = {REPO: self.repo, FORK: self.root / "missing"}
        self.fetches = []

        def git(directory, *args, **kwargs):
            if args[0] in {"fetch", "ls-remote"}:
                origin = args[-2]
                if args[0] == "fetch":
                    self.fetches.append(origin)
                if origin in self.remotes:
                    args = (*args[:-2], self.remotes[origin].as_uri(), args[-1])
            return self.git(directory, *args, **kwargs)

        self.enterContext(patch.object(source_tools, "git", side_effect=git))
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--inputs",
                     str(self.inputs), "--rear-admiral", "Atlas", "--captains", "Ouzel", "--crew-claude", "0",
                     "--crew-codex", "0", "--no-api", "--stargate-api", "off"]

    def snapshot(self):
        return {path: path.read_bytes() for root in (self.inputs, self.etc) for path in root.rglob("*") if path.is_file()}

    def pinned_bun(self):
        """Find the native pinned version, without activating a version manager."""
        home, cache = self.root / "bun-home", self.root / "bun-cache"
        home.mkdir()
        env = {key: value for key, value in os.environ.items()
               if not key.upper().startswith(("BUN_", "NPM_CONFIG_"))}
        env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / "config"), XDG_CACHE_HOME=str(home / "cache"),
                   XDG_DATA_HOME=str(home / "data"), BUN_INSTALL_CACHE_DIR=str(cache))
        self.enterContext(patch.dict(os.environ, env, clear=True))
        try:
            bun, rejected = find_pinned_bun(self.root)
        except ValueError as error:
            self.fail(str(error))
        if bun is None:
            details = "; ".join(f"{path}: {reason}" for path, reason in rejected.items())
            self.skipTest(f"No standalone Linux Bun {BUN_VERSION}; tried {details}. "
                          "Set STARGATE_TEST_BUN to the absolute path of the pinned binary.")
        return bun, cache

    def dependencies(self, bun, checkout, cache):
        for name in ("one", "two"):
            path = checkout / "node_modules" / name
            path.mkdir(parents=True)
            (path / "package.json").write_text("{}\n")
            (path / "index.js").write_text("export {};\n")

    def build(self, source, binary=BUN_BINARY):
        with patch.object(source_tools, "install_dependencies", side_effect=self.dependencies), \
             patch.object(source_tools, "check_bundle"):
            bun = self.root / "fixture-build-bun"
            bun.write_bytes(binary)
            bun.chmod(0o755)
            return source_tools.build_candidate(bun, source, self.root / "bun-cache", hashlib.sha256(binary).hexdigest(), BUN_ASSET)

    def acquire_bun(self, row, cache, stage):
        """acquire_bun as the installer's: the fixture Bun, its release checksum BUN_ASSET."""
        self.assertEqual((row.tool, cache), ("bun", runtime.STATE / "release-cache"))
        shutil.copyfile(self.root / "bun", stage / "bun")
        (stage / "bun").chmod(0o755)
        return BUN_ASSET

    def prepare_runtime(self, args):
        with patch.object(source_tools, "install_dependencies", side_effect=self.dependencies), \
             patch.object(source_tools, "check_bundle"), patch.object(source_tools, "acquire_bun", self.acquire_bun):
            runtime.main(["prepare", *args])

    def publish(self, source):
        source_tools.publish(runtime.APP, self.pending, source)
        return source_tools.selected_checkout(runtime.APP, source.repo, source.ref)

    def render(self, generation):
        """Render the gateway's settings on generation, which its next start runs (runtime.applied_stargate)."""
        (self.etc / "gateway.json").write_text(json.dumps({"entrypoint": str(generation / source_tools.ENTRYPOINT)}))

    def apply(self, generation):
        """Render and start the gateway on generation: its main process runs it, and its launch record of the current
        start says so, as ExecStartPre writes it (runtime.installed_stargate)."""
        self.render(generation)
        self.invocation, self.running = self.invocation or "1" * 32, generation
        record = runtime.fleet_sections.launch_record(runtime.PRIMARY_GATEWAY)
        record.parent.mkdir(exist_ok=True)
        bun = runtime.fleet_sections.identity(os.stat(generation / source_tools.BUN))
        head = source_tools.read_checkout(generation, source_tools.engineer_trust.trusted_uids()).ref
        record.write_text(runtime.fleet_sections.encode_launch(runtime.fleet_sections.Launch(
            self.invocation, str(generation), head, True, bun)))

    def systemctl_show(self, _runner, unit, *properties):
        """engineer_observe.systemctl_show of the fixture's primary gateway: active once started."""
        if unit != runtime.PRIMARY_GATEWAY:
            return None, "exit 1"
        shown = {"ActiveState": "active" if self.running else "inactive", "MainPID": "4242" if self.running else "0",
                 "InvocationID": self.invocation if self.running else "", "Job": "",
                 **(self.samples.pop(0) if self.samples else {})}
        return {name: shown[name] for name in properties if shown.get(name) is not None}, None

    def process_command(self, pid):
        """The started gateway's main Process: the generation's Bun on its entrypoint, start --config <settings>."""
        if pid != "4242" or not self.running:
            return None
        bun = self.running / source_tools.BUN
        argv = [str(bun), str(self.running / source_tools.ENTRYPOINT), "start", "--config", str(self.etc / "x.json")]
        return runtime.engineer_observe.Process(str(bun), argv, runtime.fleet_sections.identity(os.stat(bun)))

    def stage_handoff(self, stage, source=None, required_late=()):
        source = source or source_tools.PreparedStargate(REPO, self.commit, stage / "stargate", bun_digest=BUN_DIGEST,
                                                         lock_digest="b" * 64, bun_asset=BUN_ASSET)
        handoff = runtime.PreparedInstall(stage, source, runtime.PlanResult(None, (), False, False, False),
                                          required_late=required_late, checkout_rows=(),
                                          baseline=runtime.installed_inputs(), repositories={}, generation=None)
        handoff.record()
        bun = source.path / source_tools.BUN
        shutil.copy2(bun if bun.exists() else self.root / "bun", stage / "bun")
        for path, value in (("fleet.json", {"irc": {"mode": "remote"}}), ("secrets.json", {}), ("extra-secrets.json", {})):
            if not (stage / path).exists():
                runtime.write_private(stage / path, json.dumps(value).encode())
        return handoff

    def installed_fleet(self, ref, *options):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", ref, *options])
        answers = setup.gather(args, {"slug": "example-fleet", "officerNames": "prefixed"})
        members = setup.roster(answers, "atlas", ["ouzel"])
        config = setup.fleet_config(answers, members, "a" * 40, source_tools.StagedStargate(
            **answers["stargate"], path=self.root / "unused").pin(), hook={})
        tls = self.inputs / "irc-tls"
        tls.mkdir(exist_ok=True)
        for name in ("cert.pem", "key.pem"):
            (tls / name).touch()
        (self.inputs / "answers.json").write_text(json.dumps({key: value for key, value in answers.items()
                                                              if key != "stargateRequest"}))
        for root in (self.inputs, self.etc):
            (root / "fleet.json").write_text(json.dumps(config))
            (root / "fleet.json").chmod(0o600)
