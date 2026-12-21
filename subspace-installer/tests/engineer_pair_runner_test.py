"""Test pair orchestration with local Git and sandbox/check-runner fakes."""

from contextlib import contextmanager
from dataclasses import replace
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_pair as pair  # noqa: E402
import engineer_pair_stage as stage  # noqa: E402
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
from engineer_source_test import copy_payload  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
from payload import manifest_text, read_payload  # noqa: E402
import runtime  # noqa: E402
import stargate_source  # noqa: E402


REPO = "https://example.test/fixture/stargate.git"
SUBSPACE = "a" * 40
STARGATE = "b" * 40
BWRAP = Path("/usr/bin/bwrap")


def engineer_fixture():
    config = example_config()
    config.update(engineer={"enabled": True, "account": "fixture-engineer", "requestUsers": ["fixture-requester"]},
                  captainTools="standard",
                  crew={"claude": {"count": 0}, "codex": {"count": 0}}, usageGuard={"enabled": False},
                  irc={"mode": "local", "allowedAccounts": ["example-operator"], "auth": "password",
                       "compose": {"operator": "ircop", "ref": "1" * 40}})
    config["captains"][0].pop("crewNames", None)
    return pair.PlanInputs(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"})


class FleetVM:
    def __init__(self, base):
        self.base = base
        self.launches = []
        self.results = {}
        self.checked = []
        self.wrote = []
        self.stops = []
        self.children = []

    def stop(self, *argv, timeout):
        self.stops.append((argv, timeout))

    def launch(self, argv, **kwargs):
        self.launches.append((argv, kwargs))
        if argv[0] != "/usr/bin/systemd-run" or argv[argv.index("--") + 1] != str(BWRAP):
            raise AssertionError(argv)
        app_at = argv.index("--bind")
        app = Path(argv[app_at + 1])
        if not app.is_relative_to(self.base) or argv[app_at + 2] != str(pair.APP):
            raise AssertionError(argv)
        inner = argv[argv.index("--") + 1:]
        exec_argv = inner[inner.index("--") + 1:]
        if exec_argv[2:5] == ("-B", "/engineer-lib/engineer_pair_stage.py", "stage-pins"):
            phase = "stage-pins"
            if not self.results.get(phase):
                for name in ("subspace", "stargate"):
                    config = app / name / ".subspace"
                    config.mkdir(parents=True)
                    (config / "engineer-checks.json").write_text(json.dumps({"checks": [
                        {"name": "fixture", "run": ["test", "-f", "fixture"], "timeoutSeconds": 12}]}))
                (app / stage.PAYLOAD_MANIFEST).write_text("Fixture manifest")
        elif exec_argv[3:4] == ("plan",):
            phase = "installer-plan"
            self.config = json.loads((app / "inputs/fleet.json").read_text())
            self.secrets_mode = (app / "inputs/secrets.json").stat().st_mode & 0o777
            etc = next(Path(inner[i + 1]) for i, flag in enumerate(inner)
                       if flag == "--ro-bind" and inner[i + 2] == "/etc")
            self.passwd = (etc / "passwd").read_text()
            self.group = (etc / "group").read_text()
            self.sudoers = (etc / "sudoers").read_text()
            self.sudoers_mode = (etc / "sudoers").stat().st_mode & 0o777
        elif exec_argv[2:5] == ("-B", "/engineer-lib/engineer_pair_stage.py", "install-deps"):
            phase = "stargate-dependencies"
            self.cache_available = (app / stage.BUN_CACHE / "fixture").exists()
        else:
            raise AssertionError(exec_argv)
        self.wrote.append(app)
        child = MagicMock(spec=subprocess.Popen)
        value = self.results.get(phase, 0)
        if isinstance(value, Exception):
            child.wait.side_effect = value
        else:
            child.wait.return_value = value
        self.children.append(child)
        return child

    @contextmanager
    def projection(self, source, scratch):
        path = scratch / source.name
        shutil.copytree(source, path)
        yield path

    def check(self, check, worktree):
        self.checked.append((check, worktree))
        return CheckReceipt.of(check.name, Outcome("exited", self.results.get(check.name, 0), 0), sha256="fixture")


class PairTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.directory).resolve()
        self.vm = FleetVM(self.root)
        self.state_dir = self.root / "state"
        self.state_dir.mkdir()
        self.devices = {Path("/"): 1, self.state_dir: 2, self.root: 3}
        self.filesystem = SimpleNamespace(f_blocks=pair.MAX_SCRATCH_BYTES // 4096, f_frsize=4096, f_files=1024)
        self.fstype = "tmpfs"
        self.mount_id = 22
        self.switched_prefix = None
        self.inputs = pair.PlanInputs({"stargate": {"ref": "old"}}, {"proxyKey": "fictional-plan-only"})
        for name in ("subspace.git", "stargate.git", "cache"):
            (self.root / name).mkdir()
        (self.root / "cache/fixture").touch()
        (self.root / "bun").touch()
        (self.root / "bun").chmod(0o755)
        self.sources = pair.PairSources(SUBSPACE, stargate_source.StargateSelection(REPO, STARGATE, "v1.2.3"),
                                       self.root / "subspace.git", self.root / "stargate.git",
                                       self.root / "bun", stargate_source.file_digest(self.root / "bun"), self.root / "cache")

    def stat(self, path):
        path = self.root if isinstance(path, int) else Path(path)
        if self.switched_prefix and path.parent == self.root and path.name.startswith(self.switched_prefix):
            return SimpleNamespace(st_dev=7)
        return SimpleNamespace(st_dev=self.devices.get(path, self.devices[self.root]))

    def mountinfo(self):
        device = self.devices[self.root]
        path = str(self.root).replace(" ", r"\040")
        return (f"21 20 0:1 / / rw - ext4 /dev/fixture rw\n22 21 {os.major(device)}:{os.minor(device)} / {path} rw "
                f"- {self.fstype} fixture rw\n").encode()

    @property
    def probe(self):
        return pair.Probe(self.mountinfo, lambda fd: self.mount_id, self.stat, lambda _: self.filesystem)

    def run_pair(self, **overrides):
        return pair.run_pair(overrides.pop("sources", self.sources), self.inputs, self.root,
                             state_dir=self.state_dir,
                             check_workspace=overrides.pop("check_workspace", self.vm.projection),
                             spawn=self.vm.launch, check_runner=self.vm.check, run=self.vm.stop,
                             probe=overrides.pop("probe", self.probe), **overrides)

    def test_refuses_shared_or_oversized_scratch_before_launching(self):
        for device, extra_blocks in ((1, 0), (2, 0), (3, 1)):
            with self.subTest(device=device, extra_blocks=extra_blocks):
                self.devices[self.root] = device
                self.filesystem.f_blocks = pair.MAX_SCRATCH_BYTES // 4096 + extra_blocks
                with self.assertRaisesRegex(ValueError, "dedicated tmpfs of at most 8 GiB"):
                    self.run_pair()
        self.assertEqual(self.vm.launches, [])
        self.assertEqual(self.vm.checked, [])

    def test_accepts_a_separate_filesystem_at_the_size_limit(self):
        scratch = pair.bounded_scratch(self.root, self.state_dir, self.probe)
        self.assertEqual((scratch.path, scratch.device), (self.root, 3))
        self.vm.results["stage-pins"] = 1
        [result] = self.run_pair()
        self.assertEqual((result.name, result.exit_code), ("stage-pins", 1))
        self.assertEqual(len(self.vm.launches), 1)

    def test_refuses_unbounded_inodes_or_a_non_mount_directory(self):
        for count in (0, pair.MAX_SCRATCH_INODES + 1):
            self.filesystem.f_files = count
            with self.assertRaisesRegex(ValueError, "bounded inode quota"):
                self.run_pair()
        probe = replace(self.probe, mountinfo=lambda: self.mountinfo().replace(str(self.root).encode(), b"/mnt/other"))
        self.filesystem.f_files = 1024
        with self.assertRaisesRegex(ValueError, "mounted at the scratch root"):
            self.run_pair(probe=probe)

    def test_refuses_every_filesystem_but_tmpfs_even_on_a_distinct_device(self):
        # A small ext4 or xfs can be a loop image stored on /, and xfs quotas can be soft.
        for fstype in ("ext4", "xfs", "btrfs", "zfs", "overlay", "bcachefs", "unexpected"):
            self.fstype = fstype
            with self.subTest(fstype=fstype), self.assertRaisesRegex(ValueError, "size-capped tmpfs"):
                self.run_pair()
        self.assertEqual(self.vm.launches, [])

    def test_the_mount_is_the_opened_directory_s_not_the_deepest_path(self):
        # A hidden submount at the same path, or a deeper mount listed later, does not stand in for the scratch's.
        self.mount_id = 21
        with self.assertRaisesRegex(ValueError, "names another device"):
            self.run_pair()
        self.mount_id = 99
        with self.assertRaisesRegex(ValueError, "not in the mount information"):
            self.run_pair()
        self.assertEqual(self.vm.launches, [])

    def test_mountinfo_is_read_as_kernel_bytes(self):
        contents = (b"1 0 0:1 / / rw - ext4 fixture rw\n"
                    + "3 1 0:4 / /mnt/Office\u2028Backup rw - ext4 fixture rw\n".encode()
                    + b"2 1 0:3 / /mnt/sample\\040space\\012line\xff rw shared:1 - tmpfs tmpfs rw,size=8g\n")
        self.assertEqual(pair._mount(contents, 2), pair.Mount("0:3", "tmpfs",
                                                              Path(os.fsdecode(b"/mnt/sample space\nline\xff")), Path("/")))
        self.assertEqual(pair._mount(contents, 3).target, Path("/mnt/Office\u2028Backup"), "U+2028 is no separator")
        for broken, message in ((b"2 1 0:3 / /x rw tmpfs\n", "malformed"), (contents + contents, "more than once"),
                                (b"x 1 0:3 / /x rw - tmpfs t rw\n", "malformed")):
            with self.subTest(broken=broken), self.assertRaisesRegex(ValueError, message):
                pair._mount(broken, 2)

    @unittest.skipUnless(Path("/proc/self/mountinfo").is_file(), "needs Linux procfs")
    def test_the_mount_id_comes_from_the_open_directory(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        mount = pair._mount(pair._read_mountinfo(), pair._mount_id(fd))
        self.assertTrue(self.root.is_relative_to(mount.target))

    def test_refuses_replaced_root_and_check_scope_devices(self):
        self.switched_prefix = "engineer-pair-"
        with self.assertRaisesRegex(ValueError, "moved off"):
            self.run_pair()
        self.assertEqual(self.vm.launches, [])
        self.switched_prefix = "engineer-pair-checks-"
        with self.assertRaisesRegex(ValueError, "moved off"):
            self.run_pair()
        self.assertEqual(len(self.vm.launches), 3)
        self.assertEqual(self.vm.checked, [])

    def test_pins_plan_isolation_check_order_and_disposal(self):
        with patch.object(pair.shutil, "which", return_value="/usr/bin/shellcheck"):
            results = self.run_pair()
        self.assertEqual([r.name for r in results[:3]], ["stage-pins", "installer-plan", "stargate-dependencies"])
        [stage, plan, deps] = [launch[0] for launch in self.vm.launches]
        self.assertEqual(stage[-4:], (SUBSPACE, REPO, STARGATE, "v1.2.3"))
        self.assertEqual(self.vm.config["stargate"], {"repo": REPO, "ref": STARGATE})
        self.assertEqual(self.inputs.config["stargate"], {"ref": "old"})
        self.assertEqual(self.vm.secrets_mode, 0o600)
        self.assertTrue(self.vm.cache_available)
        self.assertEqual(plan[plan.index("--stargate-checkout") + 1], "/inputs/stargate")
        self.assertNotIn(str(self.sources.bun), plan)
        self.assertNotIn(str(self.sources.subspace_mirror), plan)
        self.assertNotIn("/inputs/fleet.json", deps)
        self.assertNotEqual(self.vm.wrote[0], self.vm.wrote[1])
        for (argv, options), child, seconds in zip(self.vm.launches, self.vm.children, (300, 180, 300), strict=True):
            self.assertIn("--unshare-all", argv)
            self.assertIn("--clearenv", argv)
            for setting in ("MemoryMax=2G", "MemorySwapMax=0", "TasksMax=256", f"RuntimeMaxSec={seconds}s",
                            "KillMode=control-group"):
                self.assertIn(f"--property={setting}", argv)
            for location, size in (("/tmp", 256 << 20), ("/dev/shm", 64 << 20)):
                index = argv.index(location)
                self.assertEqual(argv[index - 3:index], ("--size", str(size), "--tmpfs"))
            deadline = child.wait.call_args.kwargs["timeout"]
            self.assertGreater(deadline, seconds)
            self.assertLessEqual(deadline, seconds + 15)
            self.assertNotIn("/etc/subspace-fleet", argv)
            self.assertNotIn("/var/lib/subspace-fleet", [argv[index + 1] for index, value in enumerate(argv)
                                                       if value in {"--bind", "--ro-bind"}])
            self.assertEqual(options["stdout"], subprocess.DEVNULL)
            self.assertEqual(options["stderr"], subprocess.DEVNULL)
        expected = (*pair.default_checks(shellcheck=True),
                    pair.Check("fixture", ("test", "-f", "fixture"), 12),
                    pair.Check("fixture", ("test", "-f", "fixture"), 12))
        self.assertEqual(tuple(check for check, _ in self.vm.checked), expected)
        self.assertEqual([r.name for r in results[-2:]], ["repository:fixture", "stargate:fixture"])
        self.assertFalse(any(path.exists() for path in self.vm.wrote))
        self.assertTrue((self.sources.bun_cache / "fixture").exists())

    def test_engineer_enabled_plan_receives_only_synthetic_system_files(self):
        self.inputs = engineer_fixture()
        self.run_pair()
        effective = runtime.validate(self.vm.config, self.inputs.fixture_secrets, check_files=False, checkout_rows=[])
        self.assertEqual(effective["engineer"]["account"], "fixture-engineer")
        self.assertEqual(self.vm.passwd.split(":")[:4], ["root", "x", "0", "0"])
        self.assertEqual(effective["engineer"]["requestUsers"], frozenset({"fixture-requester"}))
        self.assertEqual(self.vm.group, "root:x:0:\nfixture-requester:x:40000:\n")
        self.assertEqual(self.vm.sudoers_mode, 0o440)
        self.assertEqual([line for line in self.vm.sudoers.splitlines() if not line.startswith("#")],
                         ["@includedir /etc/sudoers.d"])

    def test_failed_stage_stops_and_failed_plan_keeps_other_results(self):
        self.vm.results["stage-pins"] = 1
        self.assertEqual([r.name for r in self.run_pair()], ["stage-pins"])
        self.assertEqual(self.vm.checked, [])
        self.vm.results = {"installer-plan": 1, "stargate-dependencies": 1, "policy": 1}
        results = self.run_pair()
        self.assertEqual([r.exit_code for r in results[:3]], [0, 1, 1])
        self.assertEqual(next(r for r in results if r.name == "installer:policy").exit_code, 1)
        self.assertFalse(any(r.name.startswith("stargate:") for r in results))

    def test_rejects_bad_pin_live_mirror_or_projection_into_private_app(self):
        for bad in (replace(self.sources, subspace="main"), replace(self.sources, bun=Path("/etc"))):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.run_pair(sources=bad)
        self.assertEqual(self.vm.launches, [])
        with self.assertRaisesRegex(ValueError, "Bun has changed"):
            self.run_pair(sources=replace(self.sources, bun_digest="a" * 64))

        @contextmanager
        def direct_projection(source, scratch):
            yield source

        with self.assertRaisesRegex(ValueError, "separate"):
            self.run_pair(check_workspace=direct_projection)
        self.assertEqual(self.vm.checked, [])

    def test_network_checks_are_recorded_as_blocked_without_launching(self):
        check = pair.Check("external", ("fixture",), 10, True)
        with patch.object(pair, "read_checks", return_value=(check,)):
            results = self.run_pair()
        failures = [r for r in results if r.name.endswith(":external")]
        self.assertEqual([(r.outcome, r.exit_code) for r in failures], [("notRun", None)] * 2)
        self.assertFalse(any(c.network for c, _ in self.vm.checked))

    def test_missing_isolation_launcher_or_timeout_never_falls_back_to_the_host(self):
        with patch.object(self.vm, "launch", side_effect=FileNotFoundError()) as launch:
            [receipt] = self.run_pair()
            self.assertEqual((receipt.name, receipt.outcome, receipt.exit_code), ("stage-pins", "launchFailed", None))
            launch.assert_called_once()

        self.vm.results["stage-pins"] = subprocess.TimeoutExpired([], 1)
        [receipt] = self.run_pair()
        self.assertEqual((receipt.name, receipt.outcome, receipt.exit_code), ("stage-pins", "timedOut", None))
        [(argv, _)] = self.vm.launches
        unit = next(arg.removeprefix("--unit=") for arg in argv if arg.startswith("--unit="))
        self.vm.children[0].kill.assert_called_once_with()
        self.assertEqual(self.vm.stops, [(("/usr/bin/systemctl", "stop", "--", unit), 10)])
        self.assertEqual(self.vm.checked, [])

    def test_real_local_mirror_staging_keeps_exact_commits_and_tag(self):
        def commit(repo, files):
            def git(*args):
                return stargate_source.git(repo, *args)

            git("init", "--quiet")
            for name, content in files.items():
                target = repo / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
            git("add", ".")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture")
            return git("rev-parse", "HEAD")

        subspace = commit(self.sources.subspace_mirror, {"subspace-installer/lib/payload.list":
                                                                       "lib/payload.list - -\n"})
        stargate = commit(self.sources.stargate_mirror, {"src/main.ts": "export {};\n", "bun.lock": "{}\n"})
        stargate_source.git(self.sources.stargate_mirror, "tag", "v1.2.3", stargate)
        app = self.root / "app"
        app.mkdir(mode=0o700)
        with (patch.object(stage, "APP", app), patch.object(stage, "SUBSPACE_MIRROR", self.sources.subspace_mirror),
              patch.object(stage, "STARGATE_MIRROR", self.sources.stargate_mirror),
              patch.object(stargate_source, "require_remote_trust", side_effect=AssertionError("must stay offline"))):
            stage.stage_pins(subspace, REPO, stargate, "v1.2.3")
        self.assertEqual(stargate_source.git(app / "subspace", "rev-parse", "HEAD"), subspace)
        self.assertEqual(stargate_source.verify_staged(REPO, stargate, app / "stargate").release, "v1.2.3")
        self.assertTrue((app / "payload.sha256").is_file())

    def test_namespace_dependency_install_refuses_a_changed_lockfile(self):
        app = self.root / "app"
        checkout = app / "stargate"
        checkout.mkdir(parents=True)
        lock = checkout / "bun.lock"
        lock.write_text("original")
        with (patch.object(stage, "APP", app), patch.object(stage, "BUN_INPUT", self.sources.bun),
              patch.object(stargate_source, "install_dependencies", side_effect=lambda *_: lock.write_text("changed")),
              self.assertRaisesRegex(stargate_source.Invalid, "lockfile changed")):
            stage.install_deps()

    def test_plan_passwd_contains_only_root_and_synthetic_requesters(self):
        etc = self.root / "plan-etc"
        config = {"engineer": {"requestUsers": ["fixture-reader", "root", "fixture-admin", "fixture-reader"]}}
        pair._plan_etc(etc, config)
        accounts = [line.split(":") for line in (etc / "passwd").read_text().splitlines()]
        self.assertEqual([(fields[0], fields[2], fields[3]) for fields in accounts],
                         [("root", "0", "0"), ("fixture-admin", "40000", "40000"), ("fixture-reader", "40001", "40001")])
        self.assertTrue(all(fields[-2:] == ["/nonexistent", "/usr/sbin/nologin"] for fields in accounts[1:]))
        self.assertEqual(list((etc / "sudoers.d").iterdir()), [])

    @unittest.skipUnless(BWRAP.is_file(), "needs bubblewrap and user namespaces on a disposable VM")
    def test_real_engineer_enabled_plan_in_namespace(self):
        bootstrap = copy_payload(self.root / "bootstrap")
        app = self.root / "app"
        (app / "plan").mkdir(parents=True, mode=0o700)
        etc = self.root / "etc"
        pair._plan_etc(etc, engineer_fixture().config)
        stargate = self.root / "stargate"
        mirror = self.sources.stargate_mirror
        stargate_source.git(mirror, "init", "--quiet")
        (mirror / "src").mkdir()
        (mirror / "src/main.ts").write_text("export {};\n")
        stargate_source.git(mirror, "add", ".")
        stargate_source.git(mirror, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
                            "commit", "-qm", "fixture")
        pin = stargate_source.StargateSelection(REPO, stargate_source.git(mirror, "rev-parse", "HEAD"), "")
        stargate_source.fetch_selection(pin, stargate, origin=mirror.as_uri(), tag_origin=mirror.as_uri(), hint="fixture")
        pair._write_inputs(app, pair.pair_inputs(engineer_fixture(), pin))
        (app / "payload.sha256").write_text(manifest_text(read_payload(bootstrap / "subspace-installer", optional=True)))
        mounts = ((bootstrap, stage.BOOTSTRAP), (stargate, stage.STARGATE_INPUT), (etc, "/etc"))
        argv = pair._sandbox(app, mounts, pair._plan_command())
        result = subprocess.run(argv, capture_output=True, text=True, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("Chief Engineer: on", result.stdout)


if __name__ == "__main__":
    unittest.main()
