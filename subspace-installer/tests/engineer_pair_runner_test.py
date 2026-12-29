"""Test pair orchestration with local Git and sandbox/check-runner fakes."""

from contextlib import contextmanager
from dataclasses import replace
from functools import partial
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_pair as pair  # noqa: E402
import engineer_pair_stage as stage  # noqa: E402
import engineer_scratch as scratch_module  # noqa: E402
from engineer_checks import TOOLS, Check, CheckReceipt  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
import engineer_update_runner as runner  # noqa: E402
from systemd_fake import Units, client, unit_command  # noqa: E402
from engineer_source_test import copy_payload  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
import host_capabilities  # noqa: E402
from payload import manifest_text, read_payload  # noqa: E402
import runtime  # noqa: E402
import stargate_source  # noqa: E402


REPO = "https://example.test/fixture/stargate.git"
SUBSPACE = "a" * 40
STARGATE = "b" * 40
BWRAP = host_capabilities.BWRAP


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
        self.tools = []
        self.wrote = []
        self.units = Units(active="active", result="success")  # a unit not recorded below is still running
        self.children = []
        self.check_launches = []
        self.runtime_text = None  # the staged runtime.py, which says what the installer accepts
        self.plan_refuses = None  # the installer's own refusal, from the installed fleet the plan is given

    def stop(self, *argv, timeout=8, capture=False):
        """systemctl (systemd_fake.Units): each launched unit's verdict, and the stops and resets."""
        return self.units(*argv, timeout=timeout, capture=capture)

    def launch(self, argv, **kwargs):
        self.launches.append((argv, kwargs))
        if argv[0] != "/usr/bin/systemd-run" or unit_command(argv)[0] != str(BWRAP):
            raise AssertionError(argv)
        app_at = argv.index("--bind")
        app = Path(argv[app_at + 1])
        if not app.is_relative_to(self.base) or argv[app_at + 2] != str(pair.APP):
            raise AssertionError(argv)
        inner = unit_command(argv)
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
                if self.runtime_text is not None:
                    runtime = app / "subspace/subspace-installer/lib/runtime.py"
                    runtime.parent.mkdir(parents=True)
                    runtime.write_text(self.runtime_text)
        elif exec_argv[3:4] == ("plan",):
            phase = "installer-plan"
            self.plan_argv = exec_argv
            installed = app / "inputs/installed.json"
            self.plan_installed = (json.loads(installed.read_text())
                                   if "--installed" in exec_argv and installed.exists() else None)
            if self.plan_refuses is not None and self.plan_refuses(self.plan_installed):
                self.results[phase] = 1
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
            # A check in its projection (engineer_pair.projection_check): its PATH and read-only binds as given.
            phase = exec_argv[0]
            binds = {inner[i + 2]: Path(inner[i + 1]) for i, flag in enumerate(inner) if flag == "--ro-bind"}
            path = next(inner[i + 2] for i, flag in enumerate(inner) if flag == "--setenv" and inner[i + 1] == "PATH")
            assert ("/etc" in binds) == (tuple(exec_argv) != ("test", "-f", "fixture"))
            if "/etc" in binds:
                assert not (binds["/etc"] / "sudoers").exists()
                assert len((binds["/etc"] / "passwd").read_text().splitlines()) == 1
                assert (binds["/etc"] / "ssl/certs/ca-certificates.crt").stat().st_size
                assert exec_argv != ("test", "-f", "fixture")
            tools = binds.get(TOOLS)
            self.check_launches.append((app, tuple(exec_argv), path,
                                        tools and stargate_source.file_digest(tools / "bun")))
        self.wrote.append(app)
        child = MagicMock(spec=subprocess.Popen)
        # The client's output: the unit's start line (engineer_systemd.REACHED), then the end of the stream.
        read, write = os.pipe()
        os.write(write, f"{argv[argv.index('-c', argv.index('--')) + 2]}\n".encode())
        os.close(write)
        child.stdout = open(read, "rb")
        value = self.results.get(phase, 0)
        if isinstance(value, Exception):
            # A client still running at its deadline, which ends once killed; its unit is still running.
            child.wait.side_effect = [value, -9]
            child.poll.return_value = None
        else:
            child.wait.return_value = child.poll.return_value = value
            self.units.ended(next(arg.removeprefix("--unit=") for arg in argv if arg.startswith("--unit=")), value)
        self.children.append(child)
        return child

    @contextmanager
    def projection(self, source, scratch):
        path = scratch / source.name
        shutil.copytree(source, path)
        yield path

    def check(self, check, worktree, tools=None, etc=None):
        self.checked.append((check, worktree))
        # The tools a check is given, as they are while it runs: the scratch goes with the pair.
        self.tools.append(None if tools is None else (tools, stargate_source.file_digest(tools / "bun")))
        return CheckReceipt.of(check.name, Outcome("exited", self.results.get(check.name, 0), 0), sha256="fixture")


class PairTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.directory).resolve()
        self.vm = FleetVM(self.root)
        self.state_dir = self.root / "state"
        self.state_dir.mkdir()
        self.devices = {Path("/"): 1, self.state_dir: 2, self.root: 3}
        self.filesystem = SimpleNamespace(f_blocks=scratch_module.MAX_SCRATCH_BYTES // 4096, f_frsize=4096, f_files=1024)
        self.fstype = "tmpfs"
        self.mount_id = 22
        self.mount_root = "/"
        self.mount_options = "rw,noswap"
        self.switched_prefix = None
        profile = patch.object(pair, "PAIR_PROFILE", self.root / "missing")
        profile.start()
        self.addCleanup(profile.stop)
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
        return (f"21 20 0:1 / / rw - ext4 /dev/fixture rw\n"
                f"22 21 {os.major(device)}:{os.minor(device)} {self.mount_root} {path} rw "
                f"- {self.fstype} fixture {self.mount_options}\n").encode()

    def host_mountinfo(self):
        return self.mountinfo().replace(b"\n22 21 ", b"\n32 31 ")

    @property
    def probe(self):
        return scratch_module.Probe(self.mountinfo, lambda fd: self.mount_id, self.stat, lambda _: self.filesystem,
                                    self.host_mountinfo, lambda: "max")

    def run_pair(self, **overrides):
        return pair.run_pair(overrides.pop("sources", self.sources), self.inputs, self.root,
                             state_dir=self.state_dir,
                             check_workspace=overrides.pop("check_workspace", self.vm.projection),
                             spawn=self.vm.launch, check_runner=self.vm.check, run=self.vm.stop,
                             probe=overrides.pop("probe", self.probe), **overrides)

    def test_pair_normalises_the_private_host_but_keeps_the_fork_path(self):
        pin = replace(self.sources.stargate, repo="HTTPS://EXAMPLE.TEST/Site/Private")
        self.run_pair(sources=replace(self.sources, stargate=pin))
        self.assertEqual(self.vm.config["stargate"]["repo"], "https://example.test/Site/Private")
        self.assertIn("https://example.test/Site/Private", self.vm.launches[0][0])

    def test_staged_receipt_and_plan_use_the_same_canonical_stargate_source(self):
        pin = replace(self.sources.stargate, repo=REPO.removesuffix(".git"))
        with patch("fleet_sections.STARGATE_REPO", REPO):
            self.run_pair(sources=replace(self.sources, stargate=pin))
        stage = self.vm.launches[0][0]
        self.assertEqual(list(stage[-3:]), [REPO, pin.ref, pin.release])
        self.assertEqual(self.vm.config["stargate"]["repo"], REPO)
        self.assertEqual(self.vm.config["stargate"]["ref"], pin.ref)

    def test_refuses_shared_or_oversized_scratch_before_launching(self):
        for device, extra_blocks in ((1, 0), (2, 0), (3, 1)):
            with self.subTest(device=device, extra_blocks=extra_blocks):
                self.devices[self.root] = device
                self.filesystem.f_blocks = scratch_module.MAX_SCRATCH_BYTES // 4096 + extra_blocks
                with self.assertRaisesRegex(ValueError, "dedicated tmpfs of at most 8 GiB"):
                    self.run_pair()
        self.assertEqual(self.vm.launches, [])
        self.assertEqual(self.vm.checked, [])

    def test_accepts_a_separate_filesystem_at_the_size_limit(self):
        scratch = scratch_module.bounded_scratch(self.root, self.state_dir, self.probe)
        self.assertEqual((scratch.path, scratch.device), (self.root, 3))
        self.vm.results["stage-pins"] = 1
        [result] = self.run_pair()
        self.assertEqual((result.name, result.exit_code), ("stage-pins", 1))
        self.assertEqual(len(self.vm.launches), 1)

    def test_refuses_unbounded_inodes(self):
        for count in (0, scratch_module.MAX_SCRATCH_INODES + 1):
            self.filesystem.f_files = count
            with self.assertRaisesRegex(ValueError, "bounded inode quota"):
                self.run_pair()

    def test_export_modes_keep_the_other_class_out_and_ignore_symlinks(self):
        export = self.root / "export"
        export.mkdir(mode=0o700)
        child = export / "content"
        child.write_text("fixture export\n")
        child.chmod(0o600)
        outside = self.root / "private"
        outside.touch(mode=0o600)
        (export / "link").symlink_to(outside)
        scratch_module.share_check_export(export, gid=os.getegid())
        self.assertEqual(export.stat().st_mode & 0o777, 0o750)
        self.assertEqual(child.stat().st_mode & 0o777, 0o640)
        self.assertEqual(outside.stat().st_mode & 0o777, 0o600)

    def test_refuses_every_filesystem_but_tmpfs_even_on_a_distinct_device(self):
        # A small ext4 or xfs can be a loop image stored on /, and xfs quotas can be soft.
        for fstype in ("ext4", "xfs", "btrfs", "zfs", "overlay", "bcachefs", "unexpected"):
            self.fstype = fstype
            with self.subTest(fstype=fstype), self.assertRaisesRegex(ValueError, "size-capped tmpfs"):
                self.run_pair()
        self.assertEqual(self.vm.launches, [])

    def test_refuses_private_or_bind_subtree_mounts(self):
        for data in (b"", self.host_mountinfo().replace(b"0:3 /", b"0:42 /"),
                     self.host_mountinfo().replace(b"0:3 / ", b"0:3 /subtree ")):
            with self.subTest(data=data), self.assertRaisesRegex(ValueError, "same dedicated scratch mount"):
                scratch_module.bounded_scratch(self.root, self.state_dir, replace(self.probe, host_mountinfo=lambda: data))
        self.mount_root = "/subtree"
        with self.assertRaisesRegex(ValueError, "dedicated mount point"):
            self.run_pair()
        self.mount_root = "/"
        with self.assertRaisesRegex(ValueError, "manager's namespace"):
            with patch.object(self, "host_mountinfo", side_effect=PermissionError):
                self.run_pair()
        self.assertEqual(self.vm.launches, [])

    def test_older_tmpfs_needs_a_supervisor_cgroup_that_cannot_swap(self):
        self.mount_options = "rw"
        with self.assertRaisesRegex(ValueError, "memory.swap.max=0"):
            self.run_pair()
        scratch = scratch_module.bounded_scratch(self.root, self.state_dir, replace(self.probe, swap_max=lambda: "0"))
        self.assertEqual(scratch.path, self.root)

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
        self.assertEqual(scratch_module._mount(contents, 2), scratch_module.Mount(
            "0:3", "tmpfs", Path(os.fsdecode(b"/mnt/sample space\nline\xff"))))
        self.assertEqual(scratch_module._mount(contents, 3).target, Path("/mnt/Office\u2028Backup"), "U+2028 is no separator")
        for broken, message in ((b"2 1 0:3 / /x rw tmpfs\n", "malformed"), (contents + contents, "more than once"),
                                (b"x 1 0:3 / /x rw - tmpfs t rw\n", "malformed")):
            with self.subTest(broken=broken), self.assertRaisesRegex(ValueError, message):
                scratch_module._mount(broken, 2)

    @unittest.skipUnless(Path("/proc/self/mountinfo").is_file(), "needs Linux procfs")
    def test_the_mount_id_comes_from_the_open_directory(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        mount = scratch_module._mount(scratch_module._read_mountinfo(), scratch_module._mount_id(fd))
        self.assertTrue(self.root.is_relative_to(mount.target))

    def test_refuses_replaced_root_and_check_scope_devices(self):
        self.switched_prefix = "engineer-pair-"
        with self.assertRaisesRegex(ValueError, "moved off"):
            self.run_pair()
        self.assertEqual(self.vm.launches, [])
        self.switched_prefix = "engineer-checks-"
        with self.assertRaisesRegex(ValueError, "moved off"):
            self.run_pair()
        self.assertEqual(len(self.vm.launches), 3)
        self.assertEqual(self.vm.checked, [])

    def test_site_profile_applies_to_every_pair_phase_when_installed(self):
        profile = self.root / "subspace-engineer-pair"
        profile.touch()
        with patch.object(pair, "PAIR_PROFILE", profile):
            self.run_pair()
        self.assertEqual(len(self.vm.launches), 3)
        for argv, _ in self.vm.launches:
            self.assertIn("--property=AppArmorProfile=subspace-engineer-pair", argv)
            self.assertIn("--disable-userns", argv)

    def test_explicit_pair_pin_has_only_legacy_stargate_fields(self):
        inputs = engineer_fixture()
        inputs.config["stargate"] = {"resolvedRef": "a" * 40, "api": {"port": 8484}}
        selected = pair.pair_inputs(inputs, stargate_source.StargatePin(REPO, STARGATE))
        self.assertEqual(selected.config["stargate"], {"repo": REPO, "ref": STARGATE, "api": {"port": 8484}})
        self.assertIn("resolvedRef", inputs.config["stargate"])

    def test_pins_plan_isolation_check_order_and_disposal(self):
        with patch.object(pair.shutil, "which", return_value="/usr/bin/shellcheck"):
            results = self.run_pair()
        for argv, _ in self.vm.launches:
            self.assertFalse(any(arg.startswith("--property=AppArmorProfile=") for arg in argv))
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
            # Read for the start line, and the rest dropped: no phase's output is kept.
            self.assertEqual((options["stdout"], options["stderr"]), (subprocess.PIPE, subprocess.PIPE))  # The client's apart.
        with patch.object(scratch_module.shutil, "which", return_value="/usr/bin/shellcheck"):
            expected = (*scratch_module.installer_checks(),
                        Check("fixture", ("test", "-f", "fixture"), 12),
                        Check("fixture", ("test", "-f", "fixture"), 12))
        self.assertEqual(tuple(check for check, _ in self.vm.checked), expected)
        self.assertEqual([r.name for r in results[-2:]], ["repository:fixture", "stargate:fixture"])
        # Bun is verified as a copy in the pair's scratch, and only that copy is installed with or checked against.
        bun = Path(deps[deps.index(str(pair.BUN_INPUT)) - 1])
        self.assertTrue(bun.is_relative_to(self.root) and bun != self.sources.bun, bun)
        *others, (tools, digest) = self.vm.tools
        self.assertEqual(others, [None] * len(others))
        self.assertEqual((tools, digest), (bun.parent, self.sources.bun_digest))
        self.assertFalse(any((path / TOOLS.lstrip("/")).exists() or (path / "stargate/.subspace-engineer-tools")
                             .exists() for path in self.vm.wrote), "nothing is added to a checked tree")
        self.assertFalse(any(path.exists() for path in self.vm.wrote))
        self.assertTrue((self.sources.bun_cache / "fixture").exists())

    def test_production_pair_runs_stargate_checks_in_its_sandbox_with_the_verified_bun_first_on_path(self):
        # Production.pair as the update service runs it: the real run_pair and projection_check, with only the sudo
        # launchers (supervisor, privileged) standing in for systemd.
        stores = {"https://example.test/fixture/subspace.git": self.sources.subspace_mirror,
                  REPO: self.sources.stargate_mirror}

        @contextmanager
        def work_store(repo, pins):
            yield SimpleNamespace(path=stores[repo])

        production = SimpleNamespace(
            cache=SimpleNamespace(work_store=work_store), scratch=SimpleNamespace(path=self.root), state=self.state_dir,
            inputs=SimpleNamespace(bun=self.sources.bun, bun_digest=self.sources.bun_digest,
                                   bun_cache=self.sources.bun_cache, fleet=self.inputs.config,
                                   fixture_secrets=self.inputs.fixture_secrets),
            pair_runner=partial(pair.run_pair, probe=self.probe))
        selected = {"components": {
            "subspace": {"repository": "https://example.test/fixture/subspace.git", "commit": SUBSPACE},
            "stargate": {"repository": REPO, "commit": STARGATE, "release": "v1.2.3"}}}
        with patch.object(runner, "supervisor", self.vm.launch), patch.object(runner, "privileged", self.vm.stop), \
                patch.object(pair.shutil, "which", return_value=None):
            outcome = runner.Production.pair(production, selected)
        self.assertIs(outcome.state, runner.StepState.DONE, outcome)
        gateway = [(path, digest) for app, argv, path, digest in self.vm.check_launches
                   if argv == ("test", "-f", "fixture") and app.name == "checkout" and digest is not None]
        self.assertEqual(gateway, [(f"{TOOLS}:{pair.ENGINEER_PATH}", self.sources.bun_digest)])
        self.assertTrue(all(path == pair.ENGINEER_PATH for app, argv, path, digest in self.vm.check_launches
                            if digest is None), "only Stargate's checks get the tools")
        self.assertEqual(len([launch for launch in self.vm.check_launches if launch[1] == ("test", "-f", "fixture")]),
                         2, "the repository's check and Stargate's")

    def effective(self, runtime_text, installed):
        """effective_settings with a fake system manager: the staged runtime.py holds runtime_text, and the verb
        prints a report after the unit's start line. The verb's command line and its report."""
        commands, units = [], Units()

        def spawn(argv, **options):
            unit = next(arg.removeprefix("--unit=") for arg in argv if arg.startswith("--unit="))
            units.ended(unit, 0)
            command = argv[argv.index("--") + 1:]
            app = Path(argv[argv.index("--bind") + 1])
            if "stage-subspace" in command:
                runtime = app / pair.SUBSPACE_TREE / "subspace-installer/lib/runtime.py"
                runtime.parent.mkdir(parents=True)
                runtime.write_text(runtime_text)
                return client(argv, **options)
            commands.append(command[command.index("--", command.index(str(BWRAP))) + 1:])
            marker = command[command.index("-c") + 2]
            report = json.dumps({"settings": {"irc": {}}, "secretLengths": [],
                                 "inputPaths": {"protectedBranches": {"input": ["githubPolicy", "protectedBranches"],
                                                                      "sameShape": True}}})
            return subprocess.Popen((sys.executable, "-c", f"print({marker!r}); print({report!r})"), **options)

        scratch = scratch_module.bounded_scratch(self.root, self.state_dir, self.probe)
        mirror = self.root / "subspace.git"
        inputs = pair.PlanInputs({"irc": {}}, {"proxyKey": "fixture-plan-only"}, installed=installed)
        effective = pair.effective_settings(mirror, SUBSPACE, inputs, scratch, spawn=spawn, run=units)
        return commands, effective

    def test_effective_settings_pass_the_installed_fleet_only_to_a_runtime_that_declares_it(self):
        # Position 20 through the production adapter: the upgrade's installed fleet.json reaches --installed, and
        # the report says it was evaluated as an upgrade.
        installed = {"irc": {"mode": "local", "fleetAudit": False}}
        declared = 'ENGINEER_INTERFACE = ("effective-config --installed", "plan --offline")\n'
        [argv], effective = self.effective(declared, installed)
        self.assertEqual(argv[argv.index("--installed") + 1], str(pair.APP / "inputs/installed.json"))
        self.assertEqual(effective, pair.Effective({"irc": {}}, {"protectedBranches": pair.InputPath(
            ("githubPolicy", "protectedBranches"), True)}, upgrade=True))
        [argv], effective = self.effective(declared, None)
        self.assertNotIn("--installed", argv, "a fresh install has no installed fleet")
        self.assertFalse(effective.upgrade)
        # A pinned runtime that does not declare it is run as it can be, never given an option it would refuse,
        # whatever text it holds: the option in a message, the attribute set some other way, or no valid Python.
        for older in ("# an older runtime\n", 'print("--installed")\neffective.add_argument("--installed")\n',
                      'ENGINEER_INTERFACE = tuple(["effective-config --installed"])\n',
                      'ENGINEER_INTERFACE = ("effective-config --installed",\n'):
            with self.subTest(older=older):
                [argv], effective = self.effective(older, installed)
                self.assertNotIn("--installed", argv)
                self.assertFalse(effective.upgrade)

    def test_a_report_with_input_paths_it_cannot_have_is_no_report(self):
        for paths in ([], {"protectedBranches": {"input": [], "sameShape": True}},
                      {"protectedBranches": {"input": ["githubPolicy"], "sameShape": 1}},
                      {"protectedBranches": {"input": ["githubPolicy"]}}):
            with self.subTest(paths=paths):
                self.assertIsNone(pair.Effective.from_report({"settings": {}, "inputPaths": paths}, False))
        self.assertEqual(pair.Effective.from_report({"settings": {}}, False), pair.Effective({}, {}, False))

    def test_fixture_plan_requires_both_declared_options_and_resolves_synthetic_operators(self):
        for options in ((pair.OFFLINE,), (pair.FIXTURE_HOST,), (pair.OFFLINE, pair.FIXTURE_HOST)):
            self.vm.runtime_text = f"ENGINEER_INTERFACE = {options!r}\n"
            self.inputs.config["operatorUsers"] = ["fixture-operator"]
            plan = self.run_pair()[1]
            self.assertEqual("--fixture-host" in self.vm.plan_argv, len(options) == 2)
            self.assertEqual("fixture-operator:x:" in self.vm.passwd, len(options) == 2)
            self.assertEqual("Synthetic host" in (plan.reason or ""), len(options) == 2)

    def test_the_plan_is_offline_only_when_the_staged_installer_declares_it(self):
        for text, offline in (('ENGINEER_INTERFACE = ("plan --offline",)\n', True),
                              ('plan.add_argument("--offline", action="store_true")\n', False), ("# older\n", False)):
            with self.subTest(offline=offline):
                self.vm = FleetVM(self.root)
                self.vm.runtime_text = text
                self.run_pair()
                plan = next(argv for argv, _ in self.vm.launches if "plan" in argv)
                self.assertEqual("--offline" in plan, offline)
        # A plan that exited non-zero from a pin that cannot plan offline says so; nothing else is blamed on it.
        for text, value, reason in (('ENGINEER_INTERFACE = ("plan --offline",)\n', 1, None),
                                    ("# older\n", 1, pair.PLAN_NOT_OFFLINE),
                                    ("# older\n", subprocess.TimeoutExpired([], 1), None)):
            with self.subTest(failed=reason is not None, value=type(value).__name__):
                self.vm = FleetVM(self.root)
                self.vm.runtime_text = text
                self.vm.results["installer-plan"] = value
                plan = next(r for r in self.run_pair() if r.name == "installer-plan")
                self.assertEqual(plan.reason, reason)

    def test_the_plan_is_the_upgrade_from_the_installed_fleet_only_when_asked_and_declared(self):
        # Sol P1: in upgrade mode the plan validates from the synthetic installed fleet (--installed), as the
        # comparison did; a pin that cannot is refused with a reason, never run as a fresh install.
        installed = {"irc": {"mode": "local", "fleetAudit": False}}
        declared = 'ENGINEER_INTERFACE = ("plan --offline", "plan --installed")\n'
        for text, snapshot, expected in ((declared, installed, installed), (declared, None, None),
                                         ('ENGINEER_INTERFACE = ("plan --offline",)\n', installed, "refused")):
            with self.subTest(declared=text == declared, upgrade=snapshot is not None):
                self.vm = FleetVM(self.root)
                self.vm.runtime_text = text
                self.vm.plan_installed = None
                self.inputs = replace(self.inputs, installed=snapshot)
                plan = next(r for r in self.run_pair() if r.name == "installer-plan")
                if expected == "refused":
                    self.assertEqual((plan.outcome, plan.reason), ("notRun", pair.PLAN_NOT_UPGRADE))
                else:
                    self.assertEqual(self.vm.plan_installed, expected)
                    self.assertEqual("--installed" in self.vm.plan_argv, expected is not None)

    def test_production_pair_refuses_a_candidate_the_upgrade_would_refuse(self):
        # Sol P1 through Production.pair: the plan sees the upgrade's installed fleet, Fleet Audit off, and the
        # installer refuses the candidate there (as a Stargate pin without optional-audit replies is), where the
        # same pair as a fresh install passes. The reasons reach the saved receipts.
        self.vm.runtime_text = 'ENGINEER_INTERFACE = ("plan --offline", "plan --installed")\n'
        self.vm.plan_refuses = lambda installed: installed is not None and installed["irc"]["fleetAudit"] is False
        installed = {"irc": {"mode": "local", "fleetAudit": False}}
        outcomes = {upgrade: self.production_pair({**self.selected(), "upgrade": upgrade}, installed)
                    for upgrade in (False, True)}
        self.assertIs(outcomes[False].state, runner.StepState.DONE, outcomes[False])
        self.assertIs(outcomes[True].state, runner.StepState.FAILED)
        plan = next(item for item in outcomes[True].result["receipts"] if item["name"] == "installer-plan")
        self.assertEqual((plan["status"], plan["exitCode"]), ("exited", 1))

    def test_a_reason_reaches_the_saved_receipts(self):
        self.vm.runtime_text = "# older\n"
        self.vm.results["installer-plan"] = 1
        outcome = self.production_pair(self.selected(), None)
        plan = next(item for item in outcome.result["receipts"] if item["name"] == "installer-plan")
        self.assertEqual(plan["reason"], pair.PLAN_NOT_OFFLINE)

    def selected(self):
        return {"components": {
            "subspace": {"repository": "https://example.test/fixture/subspace.git", "commit": SUBSPACE},
            "stargate": {"repository": REPO, "commit": STARGATE, "release": "v1.2.3"}}}

    def production_pair(self, selected, installed):
        """Production.pair as the update service runs it, on the fixture mirrors, with installed as the installed
        fleet an upgrade starts from."""
        stores = {"https://example.test/fixture/subspace.git": self.sources.subspace_mirror,
                  REPO: self.sources.stargate_mirror}

        @contextmanager
        def work_store(repo, pins):
            yield SimpleNamespace(path=stores[repo])

        production = SimpleNamespace(
            cache=SimpleNamespace(work_store=work_store), scratch=SimpleNamespace(path=self.root), state=self.state_dir,
            inputs=SimpleNamespace(bun=self.sources.bun, bun_digest=self.sources.bun_digest,
                                   bun_cache=self.sources.bun_cache, fleet=self.inputs.config,
                                   fixture_secrets=self.inputs.fixture_secrets, installed_fleet=installed),
            pair_runner=partial(pair.run_pair, probe=self.probe))
        with patch.object(runner, "supervisor", self.vm.launch), patch.object(runner, "privileged", self.vm.stop), \
                patch.object(pair.shutil, "which", return_value=None):
            return runner.Production.pair(production, selected)

    def test_interface_reads_the_last_assignment_annotated_or_not_and_only_a_tuple_of_strings(self):
        for text, expected in (('ENGINEER_INTERFACE: tuple = ("plan --offline",)\n', {"plan --offline"}),
                               ('ENGINEER_INTERFACE = ("a",)\nENGINEER_INTERFACE = ("plan --offline",)\n',
                                {"plan --offline"}),
                               ('ENGINEER_INTERFACE = ["plan --offline"]\n', set()),
                               ('ENGINEER_INTERFACE = ("plan --offline", 1)\n', set()),
                               ('ENGINEER_INTERFACE: tuple\n', set())):
            with self.subTest(text=text):
                tree = Path(tempfile.mkdtemp(dir=self.root))
                (tree / pair.RUNTIME).parent.mkdir(parents=True)
                (tree / pair.RUNTIME).write_text(text)
                self.assertEqual(pair.interface(tree), expected)
        # Never through a link anywhere on the path: the sandbox would run another file.
        tree = Path(tempfile.mkdtemp(dir=self.root))
        (tree / "elsewhere/lib").mkdir(parents=True)
        (tree / "elsewhere/lib/runtime.py").write_text('ENGINEER_INTERFACE = ("plan --offline",)\n')
        (tree / "subspace-installer").mkdir()
        (tree / "subspace-installer/lib").symlink_to(tree / "elsewhere/lib")
        self.assertEqual(pair.interface(tree), frozenset())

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
        skipped = [r for r in results if r.name.startswith("stargate:")]
        self.assertEqual([(r.name, r.outcome, r.reason) for r in skipped],
                         [("stargate:fixture", "notRun", "Stargate's dependencies did not install.")])
        self.assertFalse(any(worktree.name == "stargate" for _, worktree in self.vm.checked))

    def test_a_refused_manifest_is_one_receipt_and_the_other_phases_go_on(self):
        launch = self.vm.launch

        def malformed(argv, **kwargs):
            child = launch(argv, **kwargs)
            manifest = self.vm.wrote[-1] / "stargate/.subspace/engineer-checks.json"
            if manifest.exists():
                manifest.write_text('{"checks": "shell"}')
            return child

        self.vm.launch = malformed
        results = self.run_pair()
        names = [r.name for r in results]
        self.assertEqual(names[:3], ["stage-pins", "installer-plan", "stargate-dependencies"])
        self.assertIn("repository:fixture", names)
        refused = next(r for r in results if r.name == "stargate:manifest")
        self.assertEqual((refused.outcome, refused.reason),
                         ("notRun", "Expected an Engineer check list of at most 64 checks."))
        self.assertFalse(any(name.startswith("stargate:") and name != "stargate:manifest" for name in names))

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
        check = Check("external", ("fixture",), 10, True)
        with patch.object(pair, "read_checks", return_value=(check,)):
            results = self.run_pair()
        failures = [r for r in results if r.name.endswith(":external")]
        self.assertEqual([(r.outcome, r.exit_code) for r in failures], [("notRun", None)] * 2)
        self.assertFalse(any(c.network for c, _ in self.vm.checked))

    def test_missing_isolation_launcher_or_timeout_never_falls_back_to_the_host(self):
        pair.PAIR_PROFILE.touch()
        with patch.object(self.vm, "launch", side_effect=FileNotFoundError()) as launch:
            [receipt] = self.run_pair()
            self.assertEqual((receipt.name, receipt.outcome, receipt.exit_code), ("stage-pins", "launchFailed", None))
            launch.assert_called_once()
            self.assertIn("--property=AppArmorProfile=subspace-engineer-pair", launch.call_args.args[0])

        self.vm.results["stage-pins"] = subprocess.TimeoutExpired([], 1)
        [receipt] = self.run_pair()
        self.assertEqual((receipt.name, receipt.outcome, receipt.exit_code), ("stage-pins", "timedOut", None))
        [(argv, _)] = self.vm.launches
        unit = next(arg.removeprefix("--unit=") for arg in argv if arg.startswith("--unit="))
        self.vm.children[0].kill.assert_called_once_with()
        self.assertEqual(self.vm.units.stopped("stop"), [unit])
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

    def test_the_staged_bun_is_copied_without_following_a_link_or_changing_anything_outside(self):
        # Sol P3: a staged Bun replaced by a link after the path checks: the copy refuses it, and the file it points
        # at keeps its mode.
        outside = self.root / "outside"
        outside.write_bytes(b"not bun")
        outside.chmod(0o600)
        staged = self.root / "staged-link"
        staged.symlink_to(outside)
        with self.assertRaises(OSError):
            pair._verified_bun(SimpleNamespace(bun=staged, bun_digest="0" * 64), self.root / "tools-link")
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o600)
        self.assertFalse((self.root / "tools-link/bun").exists())
        bun = pair._verified_bun(self.sources, self.root / "tools")
        self.assertEqual(stat.S_IMODE(bun.stat().st_mode), 0o755)

    def test_dependency_stage_uses_writable_private_cache_and_bundle_output(self):
        app = self.root / "app"
        checkout = app / "stargate"
        checkout.mkdir(parents=True)
        seed = self.sources.bun_cache
        (seed / "fixture").chmod(0o400)
        seed.chmod(0o500)
        try:
            pair.copy_writable_cache(seed, app / stage.BUN_CACHE)
            (app / stage.BUN_CACHE / "fixture").write_text("private cache\n")
            self.assertEqual((seed / "fixture").read_bytes(), b"")
            self.assertEqual(seed.stat().st_mode & 0o777, 0o500)
            self.assertEqual((app / stage.BUN_CACHE).stat().st_mode & 0o777, 0o700)
            with (patch.object(stage, "APP", app), patch.object(stargate_source, "frozen_install") as install,
                  patch.object(stargate_source, "check_bundle") as build,
                  patch.object(stargate_source, "inspect_generation")):
                stage.install_deps()
            install.assert_called_once_with(stage.BUN_INPUT, checkout, app / stage.BUN_CACHE)
            build.assert_called_once_with(stage.BUN_INPUT, checkout, app)
        finally:
            seed.chmod(0o700)

    @unittest.skipUnless(BWRAP.is_file() and os.environ.get("ENGINEER_PAIR_TEST_BUN"),
                         "needs bubblewrap and explicitly staged Bun on a disposable VM")
    def test_guest_pair_build_writes_only_in_private_projection(self):
        bun = Path(os.environ["ENGINEER_PAIR_TEST_BUN"]).resolve(strict=True)
        stargate_source.verify_bun(bun, os.environ["ENGINEER_PAIR_TEST_BUN_SHA256"])
        export = self.root / "private-export"
        export.mkdir(mode=0o750)
        (export / "main.ts").write_text("export const fixture = 42;\n")
        pair.copy_writable_cache(self.sources.bun_cache, export / stage.BUN_CACHE)
        scratch_module.share_check_export(export, gid=os.getegid())
        probe = ("from pathlib import Path; import subprocess; "
                 "Path('bun-cache/fixture').write_text('private write'); "
                 "subprocess.run(['/inputs/bun','--config=/dev/null','--no-env-file','--no-macros','--no-install',"
                 "'build','main.ts','--target=bun','--outdir','dist'],check=True)")
        argv = pair._sandbox(export, ((bun, stage.BUN_INPUT),), ("/usr/bin/python3", "-I", "-B", "-c", probe))
        result = subprocess.run(argv, capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((export / "dist/main.js").is_file())
        self.assertEqual((export / stage.BUN_CACHE / "fixture").read_text(), "private write")
        self.assertEqual((self.sources.bun_cache / "fixture").read_bytes(), b"")

    def test_missing_installer_tools_keep_the_other_receipts(self):
        with patch.object(pair, "_installer_tools", side_effect=FileNotFoundError):
            results = self.run_pair()
        self.assertEqual([r.exit_code for r in results[:3]], [0, 0, 0])
        self.assertEqual(results[3].outcome, "notRun")
        self.assertEqual([r.name for r in results[-2:]], ["repository:fixture", "stargate:fixture"])
        self.assertEqual([r.exit_code for r in results[-2:]], [0, 0])

    def test_installer_tools_use_the_configured_awk_and_public_roots(self):
        usr = self.root / "usr"
        (usr / "bin").mkdir(parents=True)
        for name in ("mawk", "gawk"):
            (usr / "bin" / name).touch(mode=0o755)
        awk = usr / "bin/awk"
        awk.symlink_to("gawk")
        roots = usr / "share/ca-certificates/mozilla"
        roots.mkdir(parents=True)
        (roots / "public.crt").write_bytes(b"fixture")
        (roots / "other.crt").symlink_to(roots / "public.crt")
        etc = self.root / "tools"
        etc.mkdir()
        pair._installer_tools(etc, usr)
        self.assertEqual((etc / "alternatives/awk").readlink(), usr / "bin/gawk")
        self.assertEqual((etc / "ssl/certs/ca-certificates.crt").read_bytes(), b"fixture\n")
        self.assertEqual((etc / "hosts").read_text(), "127.0.0.1 localhost\n")
        self.assertIn("distinguished_name", (etc / "ssl/openssl.cnf").read_text())
        awk.unlink()
        awk.symlink_to("/bin/false")
        other = self.root / "other"
        other.mkdir()
        with self.assertRaises(ValueError):
            pair._installer_tools(other, usr)

    def test_plan_passwd_contains_only_root_and_synthetic_requesters(self):
        etc = self.root / "plan-etc"
        config = {"engineer": {"requestUsers": ["fixture-reader", "root", "fixture-admin", "fixture-reader"]}}
        pair._synthetic_etc(etc, config["engineer"]["requestUsers"])
        pair._no_sudo_grants(etc)
        accounts = [line.split(":") for line in (etc / "passwd").read_text().splitlines()]
        self.assertEqual([(fields[0], fields[2], fields[3]) for fields in accounts],
                         [("root", "0", "0"), ("fixture-admin", "40000", "40000"), ("fixture-reader", "40001", "40001")])
        self.assertTrue(all(fields[-2:] == ["/nonexistent", "/usr/sbin/nologin"] for fields in accounts[1:]))
        self.assertEqual(list((etc / "sudoers.d").iterdir()), [])

    @unittest.skipUnless(BWRAP.is_file(), "needs bubblewrap and user namespaces on a disposable VM")
    def test_real_engineer_enabled_plan_in_namespace(self):
        host_capabilities.require_namespace_loopback(self)
        bootstrap = copy_payload(self.root / "bootstrap")
        app = self.root / "app"
        (app / "plan").mkdir(parents=True, mode=0o700)
        etc = self.root / "etc"
        pair._synthetic_etc(etc, engineer_fixture().config["engineer"]["requestUsers"])
        pair._no_sudo_grants(etc)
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
