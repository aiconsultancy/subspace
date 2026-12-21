"""Offline tests of the transient unit boundary and bounded receipt."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_checks import COPY_IN, PRIVATE_COPY, Check, LIMIT, read_checks, run_check  # noqa: E402


class FleetVM:
    def __init__(self, chunks=(), exit_code=0):
        self.chunks, self.exit_code = chunks, exit_code
        self.launches = []

    def spawn(self, argv, **kwargs):
        if argv[0] != "/usr/bin/systemd-run":
            raise AssertionError(argv)
        self.launches.append((argv, kwargs))
        # A real pipe exercises streaming, not the host service manager or the requested command.
        emit = f"import os; [os.write(1, chunk) for chunk in {self.chunks!r}]; raise SystemExit({self.exit_code})"
        return subprocess.Popen((sys.executable, "-B", "-c", emit), **kwargs)


class ManifestTests(unittest.TestCase):
    def test_absence_bounded_json_and_duplicate_fields(self):
        with tempfile.TemporaryDirectory() as worktree:
            root = Path(worktree)
            self.assertEqual(read_checks(root), ())
            manifest = root / ".subspace" / "engineer-checks.json"
            manifest.parent.mkdir()
            manifest.write_text(json.dumps({"checks": [{"name": "fixture", "run": ["test", "-f", "example"],
                                                         "timeoutSeconds": 12}]}))
            self.assertEqual(read_checks(root), (Check("fixture", ("test", "-f", "example"), 12),))
            for content in ('{"checks": [], "checks": []}', ' ' * (LIMIT + 1), '{"checks": "shell"}'):
                with self.subTest(length=len(content)), self.assertRaises(ValueError):
                    manifest.write_text(content)
                    read_checks(root)

    def test_repository_symlinks_and_special_files_are_refused(self):
        with tempfile.TemporaryDirectory() as worktree:
            root = Path(worktree)
            outside = root / "elsewhere"
            outside.mkdir()
            parent = root / ".subspace"
            parent.symlink_to(outside, target_is_directory=True)
            with self.assertRaises(ValueError):
                read_checks(root)
            parent.unlink()
            parent.mkdir()
            manifest = parent / "engineer-checks.json"
            manifest.symlink_to(outside / "missing")
            with self.assertRaises(ValueError):
                read_checks(root)
            manifest.unlink()
            os.mkfifo(manifest)
            with self.assertRaises(ValueError):
                read_checks(root)

    def test_rejects_shell_shapes_invalid_limits_and_network_values(self):
        for args in (("test\n", ("true",), 3, False), ("test", ("",), 3, False),
                     ("test", ("KEY=value",), 3, False), ("test", ("true",), True, False),
                     ("test", ("true",), 3601, False), ("test", ("true",), 3, "false")):
            with self.subTest(args=args), self.assertRaises(ValueError):
                Check(*args)


class RunnerTests(unittest.TestCase):
    def test_invocation_does_not_inherit_credentials_or_expand_arguments(self):
        vm = FleetVM()
        worktree = Path("/srv")  # The fake never runs there.
        check = Check("fixture", ("python3", "tests/example.py", "$PASSWORD", "a b"), 12)
        with patch.dict(os.environ, {"PASSWORD": "fictional-secret"}):
            receipt = run_check(check, worktree, spawn=vm.spawn)
        self.assertEqual(receipt.exit_code, 0)
        self.assertEqual(receipt.outcome, "exited")
        [(argv, options)] = vm.launches
        self.assertNotIn("PASSWORD", options["env"])
        self.assertNotIn("sudo", argv)
        for arg in ("--property=DynamicUser=yes", "--property=NoNewPrivileges=yes",
                    "--property=ProtectSystem=strict", "--property=PrivateTmp=yes", "--property=PrivateNetwork=yes",
                    "--property=RuntimeMaxSec=12s", "--property=ReadWritePaths=/srv", "--property=WorkingDirectory=/srv"):
            self.assertIn(arg, argv)
        self.assertNotIn("LoadCredential", " ".join(argv))
        self.assertEqual(argv[-len(check.run):], ("python3", "tests/example.py", "$$PASSWORD", "a b"))

    def test_a_private_copy_runs_in_the_unit_s_own_tmpfs_and_leaves_the_tree_read_only(self):
        vm = FleetVM()
        check = Check("build", ("sh", "-c", "mkdir build"), 12, memory_mib=512)
        run_check(check, Path("/srv"), private_copy=True, spawn=vm.spawn)
        [(argv, _)] = vm.launches
        self.assertIn("--property=TemporaryFileSystem=/run:ro /dev/shm:mode=1777,size=256M "
                      f"{PRIVATE_COPY}:mode=1777,size=512M", argv)
        self.assertFalse(any(arg.startswith(("--property=ReadWritePaths", "--property=WorkingDirectory"))
                             for arg in argv), "the tree is never writable by the check")
        command = argv[argv.index("--") + 1:]
        self.assertEqual(command[command.index("/bin/sh"):],
                         ("/bin/sh", "-c", COPY_IN.replace("$", "$$"), "/srv", "sh", "-c", "mkdir build"))

    def test_a_private_copy_under_systemd_is_reachable_only_by_the_check(self):
        # Needs a real system manager: run as root on a guest (see the deployment-repository follow-up PR).
        if os.geteuid() != 0 or not Path("/run/systemd/system").is_dir():
            self.skipTest("needs root and systemd to run a transient check unit")
        with tempfile.TemporaryDirectory(dir="/var") as parent:
            tree = Path(parent) / "tree"
            tree.mkdir(mode=0o755)
            Path(parent).chmod(0o755)
            (tree / "input").write_text("read only\n")
            (tree / "input").chmod(0o644)
            probe = (f"id -u; pwd; echo out > input.copy && mkdir build && test ! -w {tree / 'input'} "
                     "&& echo export-read-only")
            receipt = run_check(Check("private", ("sh", "-c", probe), 30), tree, private_copy=True)
            self.assertEqual(receipt.exit_code, 0, receipt.tail)
            uid, cwd, *rest = receipt.tail.split()
            self.assertNotEqual(uid, "0")
            self.assertEqual(cwd, PRIVATE_COPY)
            self.assertIn("export-read-only", rest)
            self.assertEqual(sorted(path.name for path in tree.iterdir()), ["input"], "the tree is unchanged")
            self.assertFalse(Path(PRIVATE_COPY).exists(), "the copy exists only in the unit's mount namespace")

    def test_literal_dollars_use_execstart_escaping_supported_by_systemd_252(self):
        vm = FleetVM()
        check = Check("literal", ("echo", "$NAME", "before${NAME}after", "$$", "", "two words"), 10)
        run_check(check, Path("/srv"), spawn=vm.spawn)
        [(argv, _)] = vm.launches
        self.assertFalse(any(arg.startswith("--expand-environment") for arg in argv))
        self.assertEqual(argv[-len(check.run):], ("echo", "$$NAME", "before$${NAME}after", "$$$$", "", "two words"))

    def test_network_opt_in_still_needs_authority_from_the_caller(self):
        vm = FleetVM()
        check = Check("fixture", ("true",), 10, True)
        with self.assertRaises(ValueError):
            run_check(check, Path("/srv"), spawn=vm.spawn)
        self.assertEqual(vm.launches, [])
        run_check(check, Path("/srv"), allow_network=True, spawn=vm.spawn)
        self.assertIn("--property=PrivateNetwork=no", vm.launches[0][0])

    def test_network_enabled_checks_still_deny_loopback_and_private_ranges(self):
        vm = FleetVM()
        run_check(Check("network", ("true",), 10, True), Path("/srv"), allow_network=True, spawn=vm.spawn)
        [(argv, _)] = vm.launches
        prefix = "--property=IPAddressDeny="
        denied = {network for arg in argv if arg.startswith(prefix) for network in arg.removeprefix(prefix).split()}
        self.assertEqual(denied, {"127.0.0.0/8", "::1/128", "10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12",
                                  "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"})

    def test_resource_default_and_memory_ceiling(self):
        vm = FleetVM()
        run_check(Check("default", ("true",), 10), Path("/srv"), spawn=vm.spawn)
        argv = vm.launches[0][0]
        self.assertIn("--property=MemoryMax=1024M", argv)
        self.assertIn("--property=MemorySwapMax=0", argv)
        self.assertIn("--property=ReadOnlyPaths=/tmp /var/tmp", argv)
        self.assertIn("--property=TemporaryFileSystem=/run:ro /dev/shm:mode=1777,size=256M", argv)
        self.assertIn("TMPDIR=/dev/shm", argv)
        with tempfile.TemporaryDirectory() as worktree:
            path = Path(worktree) / ".subspace" / "engineer-checks.json"
            path.parent.mkdir()
            path.write_text('{"checks":[{"name":"fixture","run":["true"],"timeoutSeconds":10,"memoryMiB":4096}]}')
            (limit,) = read_checks(Path(worktree))
        run_check(limit, Path("/srv"), spawn=vm.spawn)
        self.assertIn("--property=MemoryMax=4096M", vm.launches[1][0])
        for invalid in (4097, 0, True):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                Check("invalid", ("true",), 10, memory_mib=invalid)

    def test_hash_covers_combined_output_while_tail_is_bounded(self):
        prefix = b"<<<<<<< fixture\n"
        chunks = (prefix,) + (b"\xff" * 1024,) * 70
        # Do not put an oversized payload in an executable's argv.
        def spawn(argv, **kwargs):
            self.assertEqual(argv[0], "/usr/bin/systemd-run")
            source = f"import os; os.write(2, {prefix!r}); os.write(1, b'\\xff' * {70 * 1024}); raise SystemExit(1)"
            return subprocess.Popen((sys.executable, "-B", "-c", source), **kwargs)

        result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=spawn)
        self.assertEqual(result.sha256, hashlib.sha256(b"".join(chunks)).hexdigest())
        self.assertLessEqual(len(result.tail.encode()), LIMIT)
        self.assertEqual((result.outcome, result.exit_code), ("exited", 1))

    def test_exit_codes_and_diagnostics_are_recorded_without_classification(self):
        for code, output in ((124, b"timeout"), (125, b""), (127, b""), (1, b"connection refused"),
                             (1, b"no such file or directory"), (1, b"<<<<<<< fixture\n")):
            with self.subTest(code=code, output=output):
                vm = FleetVM((output,), code)
                result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=vm.spawn)
                self.assertEqual((result.outcome, result.exit_code), ("exited", code))
                self.assertEqual(result.tail, output.decode())
                self.assertNotIn("failure", result.wire())

    def test_launcher_oserror_has_no_exit_code(self):
        def missing(*args, **kwargs):
            raise FileNotFoundError("fixture launcher unavailable")

        result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=missing)
        self.assertEqual((result.outcome, result.exit_code), ("launchFailed", None))

    def test_client_timeout_requests_cleanup_of_the_same_named_unit(self):
        stops = []
        def run(*argv, timeout):
            stops.append((argv, timeout))

        vm = FleetVM()
        with patch("engineer_systemd._read_output", side_effect=subprocess.TimeoutExpired([], 1)):
            result = run_check(Check("fixture", ("true",), 1), Path("/srv"), spawn=vm.spawn, run=run)
        [(args, _)] = vm.launches
        unit = next(arg.removeprefix("--unit=") for arg in args if arg.startswith("--unit="))
        self.assertEqual(stops, [(("/usr/bin/systemctl", "stop", "--", unit), 10)])
        self.assertEqual((result.outcome, result.exit_code), ("timedOut", None))


if __name__ == "__main__":
    unittest.main()
