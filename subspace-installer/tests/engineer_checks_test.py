"""Offline tests of the transient unit boundary and bounded receipt."""

import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
from select import select
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_checks import (COPY_IN, MANIFEST_BYTES, PRIVATE_COPY, TAIL_BYTES, TOOLS, Check,  # noqa: E402
                            Resolvers, network_resolvers, parse_checks, read_checks, run_check)
from engineer_model import (ENGINEER_CHECK_GROUP, ENGINEER_PATH, STATE, UPDATE, UPDATE_SCRATCH,  # noqa: E402
                            check_group_id)
import network  # noqa: E402
from systemd_fake import Units, unit_command  # noqa: E402
from engineer_repair_paths import included_makefiles, makefile_arguments, protected_paths  # noqa: E402
from engineer_scratch import Probe, bounded_scratch, run_check_group  # noqa: E402


class GuestExportTests(unittest.TestCase):
    """Prove identity, export access and no-swap scratch, not the installed supervisor's full sandbox."""
    @unittest.skipUnless(os.geteuid() == 0 and os.environ.get("ENGINEER_TEST_CHECK_GROUP") == "1",
                         "needs an explicit root run on a disposable systemd guest with the installed check group")
    def test_installed_check_group_dynamic_user_reads_engineer_export(self):
        marker = Path("/etc/subspace-disposable").lstat()
        self.assertTrue(stat.S_ISREG(marker.st_mode) and marker.st_uid == 0 and not marker.st_mode & 0o022)
        group = check_group_id()
        self.assertIsNotNone(group, f"Provision {ENGINEER_CHECK_GROUP} on the disposable guest first")
        unit = subprocess.check_output(("systemctl", "show", "-p", "User", "-p", "SupplementaryGroups",
                                        "-p", "MemorySwapMax", UPDATE),
                                       text=True)
        properties = dict(line.split("=", 1) for line in unit.splitlines())
        owner = pwd.getpwnam(properties["User"]).pw_uid
        self.assertNotEqual(owner, 0)
        self.assertIn(ENGINEER_CHECK_GROUP, properties["SupplementaryGroups"].split())
        self.assertEqual(properties["MemorySwapMax"], "0")
        # Use the installed unit's user and groups without invoking its planner or loading any credentials.
        # The synthetic state probe must be visible to the supervisor, but hidden from the check's namespace.
        with tempfile.TemporaryDirectory(prefix="engineer-export-test-", dir=STATE) as directory:
            state = Path(directory)
            state.chmod(0o755)
            probe = state / "probe"
            probe.write_text("fixture state\n")
            probe.chmod(0o644)
            mountinfo = state / "manager-mountinfo"
            # The root harness snapshots PID 1's view after mounting: an unprivileged user may be denied
            # /proc/1/mountinfo by procfs's ptrace check. The guest receipt does not prove that host read.
            mountinfo.write_bytes(Path("/proc/1/mountinfo").read_bytes())
            mountinfo.chmod(0o644)
            program = ("import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
                       "from engineer_checks_test import guest_export; "
                       "guest_export(int(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4]), Path(sys.argv[5]))")
            supervisor = f"subspace-export-fixture-{uuid4().hex}.service"
            argv = ("/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect", f"--unit={supervisor}",
                                     f"--property=User={properties['User']}",
                                     f"--property=SupplementaryGroups={properties['SupplementaryGroups']}",
                                     f"--property=MemorySwapMax={properties['MemorySwapMax']}",
                                     "--property=UMask=0077", f"--property=RequiresMountsFor={UPDATE_SCRATCH}",
                                     "--property=RuntimeMaxSec=90s", "--",
                                     "/usr/bin/python3", "-I", "-B", "-c", program, str(Path(__file__).resolve().parent),
                                     str(owner), str(group), str(probe), str(mountinfo))
            # The root test starts exactly one fixed DynamicUser check. The unprivileged exporter supplies a
            # validated path, never a command. No sudo access or credentials are granted to the fixture user.
            with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True) as child:
                try:
                    self.assertTrue(select([child.stdout], [], [], 30)[0], "the unprivileged export did not arrive")
                    path = Path(child.stdout.readline(4096).strip())
                    self.assertTrue(path.is_relative_to(UPDATE_SCRATCH) and path == path.resolve(strict=True))
                    relative = path.relative_to(UPDATE_SCRATCH).as_posix()
                    self.assertRegex(relative, r"^engineer-checks-[A-Za-z0-9_]+/checkout$")
                    for directory in (path.parent, path):
                        self.assertEqual(directory.stat().st_uid, owner)
                    receipt = run_check(export_check(owner, group, probe), path, private_copy=True)
                    self.assertEqual((receipt.outcome, receipt.exit_code), ("exited", 0), receipt.tail)
                    _, errors = child.communicate("done\n", timeout=10)
                    self.assertEqual(child.returncode, 0, errors)
                finally:
                    if child.poll() is None:
                        subprocess.run(("/usr/bin/systemctl", "stop", "--", supervisor), timeout=15, check=True)
                        child.kill()


def export_check(owner, group, probe):
    script = ("import os, sys; from pathlib import Path; "
              "assert os.geteuid() not in (0, int(sys.argv[1])); "
              "assert int(sys.argv[2]) in os.getgroups(); "
              "assert Path('fixture').read_text() == 'group fixture\\n'; "
              "assert not os.access(sys.argv[3], os.R_OK)")
    return Check("export-group", ("/usr/bin/python3", "-I", "-B", "-c", script, str(owner), str(group), str(probe)), 30)


def guest_export(owner, group, probe, mountinfo):
    from engineer_update_runner import check_workspace

    assert os.geteuid() == owner != 0 and group in os.getgroups()
    assert probe.read_text() == "fixture state\n"
    scratch = bounded_scratch(UPDATE_SCRATCH, STATE, Probe(host_mountinfo=mountinfo.read_bytes))
    check = export_check(owner, group, probe)

    def checked(spec, checkout):
        assert stat.S_IMODE(checkout.parent.stat().st_mode) == 0o700
        for path, mode in ((checkout, 0o750), (checkout / "fixture", 0o640)):
            info = path.stat()
            assert (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (owner, group, mode)
        print(checkout, flush=True)
        assert sys.stdin.readline() == "done\n"
        from engineer_checks import CheckReceipt
        from engineer_systemd import Outcome
        return CheckReceipt.of(spec.name, Outcome("exited", 0, 0))

    with scratch.tempdir("export-source-") as source:
        (source / "fixture").write_text("group fixture\n")
        [receipt] = run_check_group(((check.name, check),), source, scratch, check_workspace, checked)
        assert (receipt.outcome, receipt.exit_code) == ("exited", 0), receipt.tail


def started(argv):
    """The start line a unit writes before its command (engineer_systemd.REACHED)."""
    return f"{argv[argv.index('-c') + 2]}\n".encode()


def ended(code):
    """systemctl for units that ended with exit status code (systemd_fake.Units)."""
    return Units(result="success" if code == 0 else "exit-code", status=code,
                 active="inactive" if code == 0 else "failed")


def command_of(argv):
    """The unit's command after its start line (engineer_systemd.REACHED)."""
    return unit_command(argv)


class FleetVM:
    def __init__(self, chunks=(), exit_code=0):
        self.chunks, self.exit_code = chunks, exit_code
        self.launches = []
        self.units = ended(exit_code)

    def spawn(self, argv, **kwargs):
        if argv[0] != "/usr/bin/systemd-run":
            raise AssertionError(argv)
        self.launches.append((argv, kwargs))
        # A real pipe exercises streaming, not the host service manager or the requested command.
        chunks = (started(argv), *self.chunks)
        emit = f"import os; [os.write(1, chunk) for chunk in {chunks!r}]; raise SystemExit({self.exit_code})"
        return subprocess.Popen((sys.executable, "-B", "-c", emit), **kwargs)

    def run(self, *argv, **options):
        return self.units(*argv, **options)


class ManifestTests(unittest.TestCase):
    def test_check_code_is_protected_without_an_extension_and_unknown_code_needs_review(self):
        shield = protected_paths((Check("verify", ("bash", "tools/verify", "-n"), 30),))
        self.assertTrue(shield("tools/verify"))
        self.assertFalse(protected_paths((Check("syntax", ("bash", "-n", "install.sh"), 30),))("install.sh"))
        for argv in (("bash", "-c", "./tools/verify"), ("python3", "-m", "verify"), ("env", "tools/verify"),
                     ("/usr/bin/env", "bash", "tools/verify"), ("/usr/bin/timeout", "60", "sh", "tools/verify"),
                     ("/usr/bin/python3.12", "tools/check.py")):
            with self.subTest(argv=argv), self.assertRaisesRegex(ValueError, "independent repair review"):
                protected_paths((Check("indirect", argv, 30),))

    def test_make_files_are_relative_to_the_final_effective_directory(self):
        options = ("make", "-f", "Rules", "-C", "build", "-Cdeeper", "--directory=..", "--directory", "nested/.",
                   "--file=../shared/Options")
        check = Check("make", options, 30)
        self.assertEqual(makefile_arguments(check), ("build/nested/Rules", "build/shared/Options"))
        shield = protected_paths((check,))
        self.assertTrue(shield("build/nested/Rules"))
        self.assertTrue(shield("build/shared/Options"))
        self.assertFalse(shield("Rules"))
        with self.assertRaisesRegex(ValueError, "independent repair review"):
            protected_paths((Check("ambiguous-make", ("make", "-sC", "build", "-f", "Rules"), 30),))

    def test_repair_guard_distinguishes_check_programs_from_product_inputs(self):
        checks = (Check("syntax", ("bash", "-n", "install.sh"), 30),
                  Check("syntax-nested", ("bash", "-n", "subspace-installer/install.sh"), 30),
                  Check("verify", ("python3", "-B", "tools/check.py", "src/product.py"), 30),
                  Check("make", ("make", "-f", "build/Rules"), 30))
        files = {"build/Rules": "include support\n", "build/support": "-include nested/*.conf\n",
                 "build/nested/rules.conf": "RULE := test\n"}
        included = included_makefiles(files, files.__getitem__, roots=("build/Rules",))
        protected = protected_paths(checks, included=included)
        for path in (".subspace/engineer-checks.json", "tools/check.py", *files):
            self.assertTrue(protected(path), path)
        for path in ("bash", "python3", "install.sh", "subspace-installer/install.sh", "src/product.py"):
            self.assertFalse(protected(path), path)

    def test_missing_optional_includes_and_sourced_helpers_are_protected(self):
        files = {"Makefile": "-include local.rules extra/*.conf\n", "tools/run": ". ./helpers/a\nexec ./ci/assertions\n", "ci/assertions": "exit 1\n",
                 "helpers/a": 'source "helpers/b"\n', "helpers/b": "true\n"}
        checks = (Check("verify", ("bash", "tools/run"), 30),)
        guard = protected_paths(checks, included=included_makefiles(files, files.__getitem__),
                                sources=[(files, files.__getitem__)])
        for path in ("local.rules", "extra/new.conf", "helpers/a", "helpers/b", "ci/assertions", "tools/sibling.js"):
            self.assertTrue(guard(path), path)
        self.assertFalse(guard("src/main.py"))
        wrap = protected_paths((Check("verify", ("tools/python3", "tools/verify.py"), 30),))
        self.assertTrue(wrap("tools/python3"))
        self.assertTrue(wrap("tools/verify.py"))
        files["helpers/a"] = 'source "$RUNNER"'
        with self.assertRaises(ValueError):
            protected_paths(checks, sources=[(files, files.__getitem__)])
        files["tools/run"] = 'runner=ci/assertions\nexec "$runner"'
        with self.assertRaisesRegex(ValueError, "Dynamic verifier"):
            protected_paths(checks, sources=[(files, files.__getitem__)])
        for flag in ("-C=build", "-f=Rules"):
            with self.assertRaises(ValueError):
                makefile_arguments(Check("verify", ("make", flag), 30))

    def test_node_verifier_follows_extensionless_local_modules(self):
        files = {"verify.js": "require('./assertions')", "assertions.js": "require('./lib/check')",
                 "lib/check/index.js": "throw Error()"}
        guard = protected_paths((Check("verify", ("node", "verify.js"), 30),),
                                sources=[(files, files.__getitem__)])
        for path in (*files, "assertions", "lib/check.js"):
            self.assertTrue(guard(path), path)
        self.assertFalse(guard("product.js"))

    def test_recipe_resolves_from_make_directory_and_normalises_direct_commands(self):
        files = {"build/Makefile": "include ../rules.mk\n", "rules.mk": "verify:\n\tbash verify\n",
                 "build/verify": "exit 1\n"}
        guard = protected_paths((Check("verify", ("make", "-C", "build"), 30),),
                                included=included_makefiles(files, files.__getitem__),
                                sources=[(files, files.__getitem__)])
        self.assertTrue(guard("build/verify"))
        self.assertTrue(protected_paths((Check("direct", ("./tools/verify",), 30),))("tools/verify"))

    def test_inline_make_recipe_protects_the_verifier(self):
        files = {"Makefile": "verify: ; @bash verify\n", "verify": "exit 1\n"}
        guard = protected_paths((Check("verify", ("make", "verify"), 30),),
                                included=included_makefiles(files, files.__getitem__),
                                sources=[(files, files.__getitem__)])
        self.assertTrue(guard("verify"))

    def test_make_recipe_and_its_helper_can_come_from_different_pins(self):
        rules = {"Makefile": "verify: ; @bash " + chr(92) + "\n verify\n"}
        helper = {"verify": "exit 1\n"}
        checks = (Check("verify", ("make", "verify"), 30),)
        sources = [(tree, tree.__getitem__) for tree in (rules, helper)]
        guard = protected_paths(checks, included={"Makefile"}, sources=sources)
        self.assertTrue(guard("verify"))
        for recipe in ("verify: ; cd nested && bash verify", "override .RECIPEPREFIX := >"):
            rules["Makefile"] = recipe
            with self.assertRaises(ValueError):
                protected_paths(checks, included={"Makefile"}, sources=sources)

    def test_shared_wrapper_traces_both_versions_at_every_edge(self):
        fork = {"Makefile": "verify: ; bash wrapper", "wrapper": "true"}
        upstream = {"Makefile": "verify: ; true", "wrapper": "bash validate", "validate": "exit 1"}
        guard = protected_paths((Check("verify", ("make", "verify"), 30),), included={"Makefile"},
                                sources=[(tree, tree.__getitem__) for tree in (fork, upstream)])
        self.assertTrue(guard("validate"))

    def test_custom_makefile_and_shell_comments_do_not_hide_commands(self):
        for name, run, prefix in (("Rules", ("make", "-f", "Rules"), "verify:\n\t"),
                                  ("check", ("bash", "check"), "")):
            files = {name: prefix + "# note " + chr(92) + "\n\tbash validate", "validate": "exit 1"}
            checks = (Check("verify", run, 30),)
            included = {"Rules"} if name == "Rules" else set()
            sources = [(files, files.__getitem__)]
            self.assertTrue(protected_paths(checks, included=included, sources=sources)("validate"))
            if name == "Rules":
                for command in ("@cd sub && bash validate", "env -C sub bash validate"):
                    files[name] = prefix + command
                    with self.assertRaises(ValueError):
                        protected_paths(checks, included=included, sources=sources)

    def test_nested_make_and_split_verifier_names(self):
        files = {"wrapper": "bash vali" + chr(92) + "\ndate", "validate": "exit 1"}
        checks = (Check("verify", ("bash", "wrapper"), 30),)
        sources = [(files, files.__getitem__)]
        self.assertTrue(protected_paths(checks, sources=sources)("validate"))
        for command in ("make verify", "make -C sub -f Rules", "git -C sub run"):
            files["wrapper"] = command
            with self.assertRaises(ValueError):
                protected_paths(checks, sources=sources)

    def test_make_include_chain_can_cross_pins(self):
        first = {"Makefile": "include Rules"}
        second = {"Rules": "include nested", "nested": "verify: ; bash validate", "validate": "false"}
        guard = protected_paths((Check("verify", ("make", "verify"), 30),),
                                sources=[(tree, tree.__getitem__) for tree in (first, second)])
        self.assertTrue(guard("nested"))
        self.assertTrue(guard("validate"))

    def test_make_strips_one_continuation_tab_and_shell_joins_quoted_words(self):
        for prefix in ("verify:\n\t", "verify: ; "):
            files = {"Makefile": prefix + "bash vali" + chr(92) + "\n\tdate", "validate": "false"}
            sources = [(files, files.__getitem__)]
            self.assertTrue(protected_paths((Check("verify", ("make", "verify"), 30),),
                                            sources=sources)("validate"))
        for command in ("m'a'ke verify", 'ma"ke" verify', "ma" + chr(92) + "ke verify"):
            files = {"wrapper": command}
            with self.assertRaisesRegex(ValueError, "Nested make"):
                protected_paths((Check("verify", ("bash", "wrapper"), 30),), sources=[(files, files.__getitem__)])

    def test_escaped_newlines_and_literal_quotes_cannot_hide_a_helper(self):
        for command in ("\f#b; make verify", "\v#b; make verify", "\r#b; make verify", "\u00a0#b; make verify",
                        "echo a" + chr(92) + "\n#b; make verify",
                        "echo ok # note" + chr(92) + "\nmake verify", "echo x" + chr(92) + "\r\nmake verify #",
                        "echo done" + chr(92) * 2 + "\nmake verify", """. "./verify's.sh" """):
            files = {"wrapper": command}
            with self.assertRaises(ValueError):
                protected_paths((Check("verify", ("bash", "wrapper"), 30),), sources=[(files, files.__getitem__)])

    def test_recipe_prefix_flags_can_alternate_with_blanks(self):
        for prefix in ("@ -", "- @", "+\t@ -"):
            files = {"Makefile": "verify:\n\t" + prefix + "make verify"}
            with self.assertRaisesRegex(ValueError, "Nested make"):
                protected_paths((Check("verify", ("make", "verify"), 30),), sources=[(files, files.__getitem__)])

    def test_make_recipe_cannot_replace_its_script_or_imported_assertions(self):
        files = {"Makefile": "verify:\n\t@python3 tools/check.py\n\t./ci/run\n",
                 "tools/check.py": "import assertions\n", "tools/assertions.py": "assert False\n",
                 "ci/run": "exit 1\n"}
        guard = protected_paths((Check("verify", ("make", "verify"), 30),),
                                included=included_makefiles(files, files.__getitem__),
                                sources=[(files, files.__getitem__)])
        for path in files:
            self.assertTrue(guard(path), path)

    def test_python_verifier_helpers_cannot_be_repaired_away(self):
        files = {"tools/check.py": "from helpers import assertions\n",
                 "tools/helpers/assertions.py": "from .more import verify\n",
                 "tools/helpers/more.py": "def verify(): assert False\n"}
        guard = protected_paths((Check("verify", ("python3", "tools/check.py"), 30),),
                                sources=[(files, files.__getitem__)])
        for path in (*files, "tools/helpers/__init__.py"):
            self.assertTrue(guard(path), path)
        self.assertFalse(guard("src/product.py"))

    def test_absence_bounded_json_and_duplicate_fields(self):
        with tempfile.TemporaryDirectory() as worktree:
            root = Path(worktree)
            self.assertEqual(read_checks(root), ())
            manifest = root / ".subspace" / "engineer-checks.json"
            manifest.parent.mkdir()
            manifest.write_text(json.dumps({"checks": [{"name": "fixture", "run": ["test", "-f", "example"],
                                                         "timeoutSeconds": 12}]}))
            self.assertEqual(read_checks(root), (Check("fixture", ("test", "-f", "example"), 12),))
            for content in ('{"checks": [], "checks": []}', ' ' * (MANIFEST_BYTES + 1), '{"checks": "shell"}'):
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

    def test_a_missing_worktree_or_an_unknown_row_field_is_a_validation_error(self):
        with self.assertRaisesRegex(ValueError, "accessible, dedicated worktree"):
            run_check(Check("fixture", ("true",), 3), Path("/nonexistent/fixture-worktree"), spawn=FleetVM().spawn)
        for row in ({"name": "x", "run": ["true"]}, {"name": "x", "run": ["true"], "timeoutSeconds": 3, "shell": 1},
                    {"name": "x", "run": "true", "timeoutSeconds": 3}, ["x"]):
            with self.subTest(row=row), self.assertRaisesRegex(ValueError, "Expected name, run and timeoutSeconds"):
                Check.from_json(row)
        self.assertEqual(Check.from_json({"name": "x", "run": ["true"], "timeoutSeconds": 3}),
                         Check("x", ("true",), 3), "Check's own defaults fill what a row leaves out")

    def test_rejects_shell_shapes_invalid_limits_and_network_values(self):
        for args in (("test\n", ("true",), 3, False), ("test", ("",), 3, False),
                     ("test", ("KEY=value",), 3, False), ("test", ("true",), True, False),
                     ("test", ("true",), 3601, False), ("test", ("true",), 3, "false")):
            with self.subTest(args=args), self.assertRaises(ValueError):
                Check(*args)


    def test_an_argument_that_is_not_strict_utf8_is_refused_when_the_manifest_is_read(self):
        # JSON can escape a lone surrogate, which passes as a str but cannot be encoded for exec.
        lone = '{"checks": [{"name": "fixture", "run": ["echo", "\\ud800"], "timeoutSeconds": 3}]}'
        with self.assertRaisesRegex(ValueError, "bounded argument array"):
            parse_checks(lone)
        with self.assertRaisesRegex(ValueError, "bounded argument array"):
            Check("fixture", ("echo\udcff",), 3)
        paired = '{"checks": [{"name": "fixture", "run": ["echo", "\\ud83d\\ude80"], "timeoutSeconds": 3}]}'
        self.assertEqual(parse_checks(paired)[0].run, ("echo", "\U0001f680"))


class RunnerTests(unittest.TestCase):
    def test_invocation_does_not_inherit_credentials_or_expand_arguments(self):
        vm = FleetVM()
        worktree = Path("/srv")  # The fake never runs there.
        check = Check("fixture", ("python3", "tests/example.py", "$PASSWORD", "a b"), 12)
        with patch.dict(os.environ, {"PASSWORD": "fictional-secret"}):
            receipt = run_check(check, worktree, spawn=vm.spawn, run=vm.run)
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
        run_check(check, Path("/srv"), private_copy=True, spawn=vm.spawn, run=vm.run)
        [(argv, _)] = vm.launches
        self.assertIn("--property=TemporaryFileSystem=/run:mode=0755,size=1M /dev/shm:mode=1777,size=256M "
                      f"{PRIVATE_COPY}:mode=1777,size=512M", argv)
        self.assertFalse(any(arg.startswith(("--property=ReadWritePaths", "--property=WorkingDirectory"))
                             for arg in argv), "the tree is never writable by the check")
        command = command_of(argv)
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

    def test_a_writable_projection_is_the_only_writable_path_and_keeps_output_group_readable(self):
        vm = FleetVM()
        check = Check("script", ("python3", "-B", "deployment/scripts/update-pins.py"), 10)
        run_check(check, Path("/srv"), spawn=vm.spawn, run=vm.run)
        run_check(check, Path("/srv"), writable=Path("/srv/deployment"), spawn=vm.spawn, run=vm.run)
        (plain, _), (projected, _) = vm.launches
        self.assertIn("--property=UMask=0077", plain)
        self.assertIn("--property=ReadWritePaths=/srv", plain)
        self.assertIn("--property=UMask=0007", projected)
        self.assertIn("--property=ReadWritePaths=/srv/deployment", projected)
        self.assertNotIn("--property=ReadWritePaths=/srv", projected)
        self.assertIn("--property=WorkingDirectory=/srv", projected)
        for outside in (Path("/srv"), Path("/srv/../etc"), Path("/etc")):
            with self.subTest(writable=outside), self.assertRaises(ValueError):
                run_check(check, Path("/srv"), writable=outside, spawn=vm.spawn, run=vm.run)
        self.assertEqual(len(vm.launches), 2)

    def test_literal_dollars_use_execstart_escaping_supported_by_systemd_252(self):
        vm = FleetVM()
        check = Check("literal", ("echo", "$NAME", "before${NAME}after", "$$", "", "two words"), 10)
        run_check(check, Path("/srv"), spawn=vm.spawn, run=vm.run)
        [(argv, _)] = vm.launches
        self.assertFalse(any(arg.startswith("--expand-environment") for arg in argv))
        self.assertEqual(argv[-len(check.run):], ("echo", "$$NAME", "before$${NAME}after", "$$$$", "", "two words"))

    def test_network_opt_in_still_needs_authority_from_the_caller(self):
        vm = FleetVM()
        check = Check("fixture", ("true",), 10, True)
        with self.assertRaises(ValueError):
            run_check(check, Path("/srv"), spawn=vm.spawn, run=vm.run)
        self.assertEqual(vm.launches, [])
        run_check(check, Path("/srv"), allow_network=True, spawn=vm.spawn, run=vm.run, resolvers=Resolvers)
        self.assertIn("--property=PrivateNetwork=no", vm.launches[0][0])

    def test_a_network_check_reads_a_private_file_naming_only_the_addresses_it_may_reach(self):
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory()))
        ip = ipaddress.ip_address
        upstream = Resolvers("/run/systemd/resolve/stub-resolv.conf", (ip("192.0.2.53"), ip("2001:db8::53")))
        for online, allowed in ((True, True), (False, False)):
            with self.subTest(online=online):
                vm = FleetVM()
                seen = []
                launch = vm.spawn

                def spawn(argv, **options):
                    binds = [arg.removeprefix("--property=BindReadOnlyPaths=") for arg in argv
                             if arg.startswith("--property=BindReadOnlyPaths=")]
                    for bind in binds:
                        source, _, target = bind.partition(":")
                        seen.append((Path(source), target, Path(source).read_text(),
                                     stat.S_IMODE(Path(source).stat().st_mode)))
                    return launch(argv, **options)

                run_check(Check("fixture", ("true",), 10, online), Path("/srv"), allow_network=online,
                          spawn=spawn, run=vm.run, resolvers=lambda: upstream, runtime=scratch)
                [(argv, _)] = vm.launches
                self.assertFalse(any(arg.startswith("--property=IPAddressAllow=") for arg in argv))
                if allowed:
                    [(source, target, text, mode)] = seen
                    self.assertEqual(source.parent.parent, scratch)
                    self.assertEqual((target, text, mode), ("/run/systemd/resolve/stub-resolv.conf",
                                                            "nameserver 192.0.2.53\nnameserver 2001:db8::53\n", 0o444))
                    self.assertFalse(source.exists(), "the private file goes with the run")
                else:
                    self.assertEqual(seen, [])
        vm = FleetVM()
        run_check(Check("fixture", ("true",), 10, True), Path("/srv"), allow_network=True, spawn=vm.spawn, run=vm.run,
                  resolvers=Resolvers)
        self.assertFalse(any(arg.startswith(("--property=IPAddressAllow=", "--property=BindReadOnlyPaths="))
                             for arg in vm.launches[0][0]))

    def test_a_network_checks_resolvers_come_from_one_read_and_never_include_a_local_or_metadata_one(self):
        # Wherever the host's resolv.conf leads (resolved, resolvconf, NetworkManager, or a regular file), and with
        # no file at all, which is no resolvers here but stays an error for the installer's own policy.
        ip = ipaddress.ip_address
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            upstream, managed, host = root / "upstream.conf", root / "managed.conf", root / "resolv.conf"
            managed.write_text("nameserver 127.0.0.53\nnameserver 192.0.2.1\n")
            host.symlink_to(managed)
            self.assertEqual(network_resolvers(upstream, host), Resolvers(str(managed), (ip("192.0.2.1"),)),
                             "without resolved's upstream list, the host's own file, less the stub, where it leads")
            upstream.write_text("nameserver 169.254.169.254\nnameserver fd00:ec2::254\nnameserver fe80::1%eth0\n"
                                "nameserver ::1\nnameserver 10.0.0.2\n")
            self.assertEqual(network_resolvers(upstream, host), Resolvers(),
                             "never exempt a private resolver from the private network deny list")
            host.unlink()
            host.write_text("nameserver 192.0.2.9\n")
            self.assertEqual(network_resolvers(root / "none", host), Resolvers(str(host), (ip("192.0.2.9"),)))
            self.assertEqual(network_resolvers(root / "none", root / "none"), Resolvers())
            upstream.write_text("nameserver 127.0.0.53\n")
            self.assertEqual(network_resolvers(upstream, root / "none"), Resolvers(), "none left is none")
            with self.assertRaises(FileNotFoundError):
                network.resolvers(root / "none")

    def test_supplied_tools_are_first_on_path_and_bound_read_only_in_the_units_own_run(self):
        # Never in the checked tree: the unit's /run is a root-owned tmpfs the dynamic user cannot write.
        worktree, tools = Path("/srv/fixture-worktree"), Path("/srv/fixture-tools")
        directories = {worktree}
        check = Check("fixture", ("bun", "test"), 10)
        vm = FleetVM()
        with patch.object(Path, "resolve", lambda path, strict=False: path), \
                patch.object(Path, "is_dir", lambda path: path in directories):
            with self.assertRaisesRegex(ValueError, "tools need an existing directory"):
                run_check(check, worktree, spawn=vm.spawn, run=vm.run, tools=tools)
            directories.add(tools)
            run_check(check, worktree, spawn=vm.spawn, run=vm.run, tools=tools)
            run_check(check, worktree, spawn=vm.spawn, run=vm.run)
        with self.assertRaisesRegex(ValueError, "tools need an existing directory"):
            run_check(check, Path("/srv"), spawn=vm.spawn, run=vm.run, tools=Path("/nonexistent/fixture-tools"))
        (argv, _), (plain, _) = vm.launches
        self.assertEqual(TOOLS, "/run/engineer-tools")
        self.assertIn(f"--property=BindReadOnlyPaths={tools}:{TOOLS}", argv)
        self.assertIn(f"PATH={TOOLS}:{ENGINEER_PATH}", argv)
        self.assertIn("--property=TemporaryFileSystem=/run:mode=0755,size=1M /dev/shm:mode=1777,size=256M", argv)
        self.assertFalse(any(arg.startswith("--property=BindReadOnlyPaths=") for arg in plain))
        self.assertIn(f"PATH={ENGINEER_PATH}", plain)

    def test_network_enabled_checks_still_deny_loopback_and_private_ranges(self):
        vm = FleetVM()
        run_check(Check("network", ("true",), 10, True), Path("/srv"), allow_network=True, spawn=vm.spawn, run=vm.run,
                  resolvers=Resolvers)
        [(argv, _)] = vm.launches
        prefix = "--property=IPAddressDeny="
        denied = {network for arg in argv if arg.startswith(prefix) for network in arg.removeprefix(prefix).split()}
        self.assertEqual(denied, {"127.0.0.0/8", "::1/128", "10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12",
                                  "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"})

    def test_resource_default_and_memory_ceiling(self):
        vm = FleetVM()
        run_check(Check("default", ("true",), 10), Path("/srv"), spawn=vm.spawn, run=vm.run)
        argv = vm.launches[0][0]
        self.assertIn("--property=MemoryMax=1024M", argv)
        self.assertIn("--property=MemorySwapMax=0", argv)
        self.assertIn("--property=ReadOnlyPaths=/tmp /var/tmp", argv)
        self.assertIn("--property=TemporaryFileSystem=/run:mode=0755,size=1M /dev/shm:mode=1777,size=256M", argv)
        self.assertIn("TMPDIR=/dev/shm", argv)
        with tempfile.TemporaryDirectory() as worktree:
            path = Path(worktree) / ".subspace" / "engineer-checks.json"
            path.parent.mkdir()
            path.write_text('{"checks":[{"name":"fixture","run":["true"],"timeoutSeconds":10,"memoryMiB":4096}]}')
            (limit,) = read_checks(Path(worktree))
        run_check(limit, Path("/srv"), spawn=vm.spawn, run=vm.run)
        self.assertIn("--property=MemoryMax=4096M", vm.launches[1][0])
        for invalid in (4097, 0, True):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                Check("invalid", ("true",), 10, memory_mib=invalid)

    def test_hash_covers_combined_output_while_tail_is_bounded(self):
        prefix = b"<<<<<<< fixture\n"
        chunks = (prefix,) + (b"\xff" * 1024,) * 70
        # Do not put an oversized payload in an executable's argv. The unit's stderr reaches the client's stdout,
        # as the guard joins it there (engineer_systemd.REACHED).
        def spawn(argv, **kwargs):
            self.assertEqual(argv[0], "/usr/bin/systemd-run")
            source = (f"import os; os.write(1, {started(argv)!r}); os.write(1, {prefix!r}); "
                      f"os.write(1, b'\\xff' * {70 * 1024}); raise SystemExit(1)")
            return subprocess.Popen((sys.executable, "-B", "-c", source), **kwargs)

        result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=spawn, run=ended(1))
        self.assertEqual(result.sha256, hashlib.sha256(b"".join(chunks)).hexdigest())
        self.assertLessEqual(len(result.tail.encode()), TAIL_BYTES)
        self.assertEqual((result.outcome, result.exit_code), ("exited", 1))

    def test_exit_codes_and_diagnostics_are_recorded_without_classification(self):
        for code, output in ((124, b"timeout"), (125, b""), (127, b""), (1, b"connection refused"),
                             (1, b"no such file or directory"), (1, b"<<<<<<< fixture\n")):
            with self.subTest(code=code, output=output):
                vm = FleetVM((output,), code)
                result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=vm.spawn, run=vm.run)
                self.assertEqual((result.outcome, result.exit_code), ("exited", code))
                self.assertEqual(result.wire()["unitResult"], "exit-code", "the unit's own verdict is the evidence")
                self.assertEqual(result.tail, output.decode())
                self.assertNotIn("failure", result.wire())

    def test_launcher_oserror_has_no_exit_code(self):
        def missing(*args, **kwargs):
            raise FileNotFoundError("fixture launcher unavailable")

        result = run_check(Check("fixture", ("true",), 12), Path("/srv"), spawn=missing)
        self.assertEqual((result.outcome, result.exit_code), ("launchFailed", None))

    def test_paired_script_writes_only_its_mounted_projection(self):
        vm = FleetVM()
        target = UPDATE_SCRATCH / "projection"
        with patch.object(Path, "resolve", return_value=target), patch.object(Path, "is_dir", return_value=True):
            run_check(Check("script", ("true",), 12), target, writable=target / "deployment", spawn=vm.spawn,
                      run=vm.run)
        [(argv, _)] = vm.launches
        self.assertIn(f"--property=BindReadOnlyPaths={target}:/mnt/engineer-worktree", argv)
        self.assertIn(f"--property=BindPaths={target}/deployment:/mnt/engineer-worktree/deployment", argv)
        self.assertIn("--property=ReadWritePaths=/mnt/engineer-worktree/deployment", argv)
        self.assertIn("--property=WorkingDirectory=/mnt/engineer-worktree", argv)

    def test_pair_projection_binds_only_the_worktree_and_follows_supervisor_lifetime(self):
        vm = FleetVM()
        target = UPDATE_SCRATCH / "projection"
        with patch.object(Path, "resolve", return_value=target), patch.object(Path, "is_dir", return_value=True):
            run_check(Check("fixture", ("true",), 12), target, spawn=vm.spawn, run=vm.run)
        [(argv, _)] = vm.launches
        self.assertIn(f"--property=BindPaths={target}:/mnt/engineer-worktree", argv)
        self.assertIn("--property=WorkingDirectory=/mnt/engineer-worktree", argv)
        self.assertIn(f"--property=RequiresMountsFor={UPDATE_SCRATCH}", argv)
        self.assertIn(f"--property=PartOf={UPDATE}", argv)
        self.assertTrue(any("-/var/lib/subspace-fleet" in arg for arg in argv if "InaccessiblePaths=" in arg))

    def test_client_timeout_requests_cleanup_of_the_same_named_unit(self):
        vm = FleetVM()
        vm.units = Units(active="active", result="success")
        with patch("engineer_systemd._read_output", return_value=False):
            result = run_check(Check("fixture", ("true",), 1), Path("/srv"), spawn=vm.spawn, run=vm.run)
        [(args, _)] = vm.launches
        unit = next(arg.removeprefix("--unit=") for arg in args if arg.startswith("--unit="))
        # Its verdict, then a stop that replaces any queued start and is confirmed, then its reset.
        self.assertEqual(vm.units.verbs, [("show", unit), ("show", unit), ("stop", unit), ("show", unit),
                                          ("reset-failed", unit)])
        self.assertIn(("/usr/bin/systemctl", "stop", "--job-mode=replace", "--", unit), vm.units.commands)
        self.assertEqual((result.outcome, result.exit_code, result.unit_result), ("timedOut", None, None))


if __name__ == "__main__":
    unittest.main()
