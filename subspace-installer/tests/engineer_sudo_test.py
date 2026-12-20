#!/usr/bin/env python3
"""The Engineer's rule and account checks, against temporary sudoers and state."""

import fcntl
import os
from pathlib import Path
import pty
import stat
import subprocess
import sys
import tempfile
import termios
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_install  # noqa: E402
from engineer_source_test import as_root, copy_payload  # noqa: E402
from payload import snapshot  # noqa: E402
from policy_test import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid, validate  # noqa: E402
from engineer_install_test import enabled  # noqa: E402

RULE = "ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL\n"
HAS_VISUDO = os.access(engineer_install.VISUDO, os.X_OK)
POLICY_CHECKS = engineer_install.POLICY_CHECKS  # As installed, before any test patches it.


class SudoTests(unittest.TestCase):
    """The rule, against a temporary sudoers file and drop-in directory."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        # These tests exercise sudo, not the source catalogue or host resolver.
        self.enterContext(patch.object(runtime, "stargate_features"))
        self.enterContext(patch.object(runtime, "require_stargate_capabilities"))
        self.enterContext(patch.object(runtime, "resolve_hosts"))
        self.drop_ins = self.root / "sudoers.d"
        self.drop_ins.mkdir()
        self.enterContext(patch.multiple(engineer_install.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()))
        self.enterContext(patch.object(engineer_install.installer_io, "ROOT_DIRECTORY", self.root))
        (self.root / "sudoers").write_text(f"Defaults env_reset\n@includedir {self.drop_ins}\n")
        # The fixture policy is this test account's, so visudo checks its syntax alone (test_..._owner_and_mode).
        for name, value in (("SUDOERS", self.root / "sudoers"), ("SUDOERS_D", self.drop_ins), ("POLICY_CHECKS", ()),
                            ("SUDO", (sys.executable,)), ("VISUDO", engineer_install.VISUDO if HAS_VISUDO else sys.executable)):
            patcher = patch.object(engineer_install, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.rule = self.drop_ins / "ss-fleet-engineer"

    @unittest.skipUnless(HAS_VISUDO, "needs visudo")
    def test_the_rule_is_checked_by_visudo_installed_alone_and_revoked(self):
        (self.drop_ins / "README").write_text("# The operator's own file.\n")
        engineer_install.check_sudo()
        engineer_install.grant_sudo()
        self.assertEqual(sorted(os.listdir(self.drop_ins)), ["README", "ss-fleet-engineer"])
        self.assertEqual(self.rule.read_text(), RULE)
        self.assertEqual(stat.S_IMODE(self.rule.stat().st_mode), 0o440)
        engineer_install.revoke_sudo()
        self.assertEqual(os.listdir(self.drop_ins), ["README"])
        with patch.object(engineer_install, "VISUDO", "/bin/false"), self.assertRaisesRegex(Invalid, "visudo refused"):
            engineer_install.grant_sudo()
        self.assertEqual(os.listdir(self.drop_ins), ["README"])

    @unittest.skipUnless(HAS_VISUDO, "needs visudo")
    def test_visudo_accepts_a_layered_include_and_refuses_an_unread_drop_in(self):
        site = self.root / "site-policy"
        policy = self.root / "sudoers"
        policy.write_text(f"@include {site}\n")
        site.write_text(f"@includedir {self.drop_ins}/\n")
        with patch.object(engineer_install, "parsed_policy", wraps=engineer_install.parsed_policy) as parsed:
            engineer_install.check_sudo()
        parsed.assert_called_once_with(policy)
        self.assertEqual(list(self.drop_ins.iterdir()), [])
        engineer_install.grant_sudo()
        self.assertIn("is the installer's rule", engineer_install.inspect_sudo(policy, self.drop_ins))
        site.write_text("# no drop-ins\n")
        with self.assertRaisesRegex(Invalid, "needs .* to include"):
            engineer_install.inspect_sudo(policy, self.drop_ins)

    def test_each_missing_prerequisite_stops_before_anything_is_written(self):
        cases = (("SUDO", ("/nonexistent/sudo",), "needs sudo: /nonexistent/sudo is not executable"),
                 ("VISUDO", "/nonexistent/visudo", "needs sudo: /nonexistent/visudo is not executable"),
                 ("SUDOERS_D", self.root / "absent", r"needs the directory \S+/absent"))
        for name, value, message in cases:
            with self.subTest(name=name), patch.object(engineer_install, name, value), \
                    patch.object(engineer_install, "parsed_policy", side_effect=AssertionError("not parsed")), \
                    self.assertRaisesRegex(Invalid, message):
                engineer_install.check_sudo()
        self.assertEqual(os.listdir(self.drop_ins), [])

    def test_a_missing_policy_is_refused_wherever_it_is_checked(self):
        with patch.object(engineer_install, "SUDOERS", self.root / "absent-sudoers"), \
                patch.object(engineer_install, "parsed_policy", side_effect=AssertionError("not parsed")):
            for check in (engineer_install.check_sudo, engineer_install.preflight):
                with self.subTest(check=check), self.assertRaisesRegex(Invalid, "sudo's policy .* which is missing"):
                    check()
        self.assertEqual(os.listdir(self.drop_ins), [])

    @unittest.skipUnless(HAS_VISUDO, "needs visudo")
    def test_the_live_policy_check_covers_owner_and_mode_not_only_syntax(self):
        self.assertEqual(POLICY_CHECKS, ("-O", "-P"))
        policy = self.root / "sudoers"
        # Run as root the fixture is root's, and visudo checks its owner too; otherwise only its mode.
        with patch.object(engineer_install, "POLICY_CHECKS", POLICY_CHECKS if os.geteuid() == 0 else ("-P",)):
            policy.chmod(0o440)
            engineer_install.check_sudoers()
            policy.chmod(0o666)  # Valid syntax, but anyone could change it.
            with self.assertRaisesRegex(Invalid, "visudo -c refused the sudo policy .*: its syntax, owner or mode"):
                engineer_install.check_sudoers()

    def test_the_inclusion_probe_appears_under_an_included_name_only_complete_and_with_its_final_mode(self):
        seen = []

        def included(_sudoers, path):
            info = path.stat()
            seen.append((path.name.startswith("."), path.read_bytes().startswith(b"# "), stat.S_IMODE(info.st_mode),
                         info.st_uid, sorted(os.listdir(self.drop_ins)) == [path.name]))

        with patch.object(engineer_install, "check_drop_ins"), \
                patch.object(engineer_install, "require_included", side_effect=included):
            self.assertIs(engineer_install.check_sudoers(prove=True), True)
        self.assertEqual(seen, [(False, True, 0o440, os.getuid(), True)])
        self.assertEqual(os.listdir(self.drop_ins), [], "the probe is removed")

    def test_a_failed_inclusion_probe_leaves_neither_of_its_names(self):
        # A failure at the rename, or once published, leaves no staged or included probe for sudo to read.
        for step, failure in (("publish", OSError("rename refused")), ("require_included", Invalid("not included"))):
            target = engineer_install.installer_io if step == "publish" else engineer_install
            with self.subTest(step=step), patch.object(engineer_install, "check_drop_ins"), \
                    patch.object(target, step, side_effect=failure), self.assertRaises(type(failure)):
                engineer_install.check_sudoers(prove=True)
            self.assertEqual(os.listdir(self.drop_ins), [])
        self.assertTrue(engineer_install.INCLUSION_PROBE.startswith("subspace-engineer-check"))

    def test_a_directory_in_place_of_the_rule_is_refused(self):
        self.rule.mkdir()
        for step in (engineer_install.check_sudo, engineer_install.grant_sudo,
                     engineer_install.revoke_sudo):
            with self.assertRaisesRegex(Invalid, "is a directory, not the Chief Engineer's rule"):
                step()

    def test_a_re_created_account_loses_the_rule_before_the_render_stops(self):
        self.rule.write_text(RULE)
        identity = self.root / "identity"
        identity.mkdir()
        (identity / "ss-fleet-engineer").write_text("990\n")
        home = str(self.root / "engineer")
        real = self.drop_ins.rename(self.root / "real-sudoers.d")
        self.drop_ins.symlink_to(real, target_is_directory=True)
        cfg = enabled()
        with patch.object(runtime, "STATE", self.root):
            # The registered account passes; the symlinked drop-in directory stops render.
            with patch.object(runtime.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=990, pw_dir=home)), \
                 self.assertRaisesRegex(Invalid, "needs the directory"):
                runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())
            self.rule.write_text(RULE)
            # Deleted and made again by someone else, with another UID: a dry run refuses it and changes nothing; a
            # real run removes the rule first, as it names the account.
            with patch.object(runtime.pwd, "getpwnam", lambda _user: SimpleNamespace(pw_uid=1234, pw_dir=home)):
                with self.assertRaisesRegex(Invalid, r"outside this fleet\. Resolve"):
                    runtime.engineer_install.check_identity(runtime.STATE)
                self.assertTrue(self.rule.exists())
                with self.assertRaisesRegex(Invalid, "outside this fleet"):
                    runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())

    def test_unsafe_registrations_fail_read_only_checks_and_revoke_on_render(self):
        parent = self.root / "identity"
        parent.mkdir()
        record = parent / engineer_install.USER
        target = self.root / "target"
        target.write_text("990\n")
        account = SimpleNamespace(pw_uid=990, pw_dir=str(self.root / "engineer"))
        with patch.object(runtime, "STATE", self.root), patch.object(engineer_install.pwd, "getpwnam", return_value=account):
            for kind in ("symlink", "writable", "fifo", "writable parent", "too long", "wrong owner"):
                with self.subTest(kind=kind):
                    if kind == "symlink":
                        record.symlink_to(target)
                    elif kind == "fifo":
                        os.mkfifo(record)
                    else:
                        record.write_text("9" * 65 if kind == "too long" else "990\n")
                        if kind in ("writable", "writable parent"):
                            (record if kind == "writable" else parent).chmod(0o775)
                    try:
                        self.rule.write_text(RULE)
                        owner = os.getuid() + (kind == "wrong owner")
                        with patch.object(engineer_install.installer_io, "ROOT_UID", owner):
                            for euid in (0, 1000):
                                with patch.object(engineer_install.os, "geteuid", return_value=euid), \
                                     self.assertRaisesRegex(Invalid, "unprotected registration") as problem:
                                    engineer_install.check_identity(self.root)
                                self.assertNotIsInstance(problem.exception, runtime.installer_io.Deferred)
                            self.assertTrue(self.rule.exists(), "a plan or audit changes nothing")
                            with self.assertRaisesRegex(Invalid, "unprotected registration"):
                                runtime.render(enabled(), {})
                        self.assertFalse(self.rule.exists())
                    finally:
                        record.unlink()
                        parent.chmod(0o755)

    def test_only_a_nonroot_permissions_error_defers_identity(self):
        account = SimpleNamespace(pw_uid=990, pw_dir=str(self.root / "engineer"))
        with patch.object(engineer_install.pwd, "getpwnam", return_value=account), \
             patch.object(engineer_install, "read_protected_record", side_effect=PermissionError):
            with patch.object(engineer_install.os, "geteuid", return_value=1000), \
                 self.assertRaises(runtime.installer_io.Deferred):
                engineer_install.check_identity(self.root)
            with patch.object(engineer_install.os, "geteuid", return_value=0), self.assertRaises(Invalid) as problem:
                engineer_install.check_identity(self.root)
            self.assertNotIsInstance(problem.exception, runtime.installer_io.Deferred)

    def test_render_checks_sudoers_once_after_identity(self):
        order = []
        with patch.object(runtime.engineer_install, "check_identity", side_effect=lambda _state: order.append("identity") or True), \
             patch.object(engineer_install, "check_sudoers", side_effect=lambda **_: order.append("sudoers")), \
             patch.object(runtime, "require_bootstrap", side_effect=lambda *_, **__: order.append("bootstrap")), \
             patch.object(runtime, "render_fleet", side_effect=lambda *_, **__: order.append("render")), \
             patch.object(engineer_install, "grant_sudo", side_effect=lambda: order.append("grant")), \
             patch.object(engineer_install, "verify_sudo", side_effect=lambda: order.append("verify")):
            runtime.render(enabled(), {})
        self.assertEqual(order, ["identity", "sudoers", "render", "identity", "bootstrap", "grant", "verify"])

    def test_absent_account_loses_stale_rule_before_provisioning(self):
        self.rule.write_text(RULE)

        def provision(*_, **__):
            self.assertFalse(self.rule.exists())

        with patch.object(runtime.pwd, "getpwnam", side_effect=KeyError), \
             patch.object(runtime, "render_fleet", side_effect=provision) as render, \
             patch.object(engineer_install, "grant_sudo") as grant:
            self.assertFalse(runtime.engineer_install.check_identity(runtime.STATE))
            self.assertTrue(self.rule.exists(), "plan's identity check is read-only")
            with self.assertRaisesRegex(Invalid, "account is missing"):
                runtime.render(enabled(), {})
            render.assert_called_once()
            grant.assert_not_called()

    def test_render_uses_the_installed_manifest_to_gate_the_grant(self):
        bootstrap = copy_payload(self.root / "bootstrap")
        app = self.root / "app"
        (app / "lib").mkdir(parents=True)
        (app / "lib/installer-payload.sha256").write_text(snapshot(tree=self.root / "staged/subspace-installer")[1])
        with patch.object(runtime, "APP", app), patch.object(runtime.installer_io, "BOOTSTRAP_CHECKOUT", bootstrap), \
             patch.object(runtime.installer_io, "run", as_root(self.root)), \
             patch.object(runtime.engineer_install, "check_identity", return_value=True), \
             patch.object(runtime, "render_fleet"), patch.object(engineer_install, "grant_sudo") as grant, \
             patch.object(engineer_install, "verify_sudo"):
            runtime.render(enabled(), {})
            grant.assert_called_once()
            grant.reset_mock()
            (bootstrap / "subspace-installer/lib/web.py").write_text("# stale\n")
            with self.assertRaisesRegex(Invalid, "does not match"):
                runtime.render(enabled(), {})
            grant.assert_not_called()

    def test_uncontrolled_drop_in_directory_cannot_publish_or_keep_a_rule(self):
        for root, mode in ((os.getuid() + 1, 0o755), (os.getuid(), 0o775), (os.getuid(), 0o757)):
            with self.subTest(root=root, mode=oct(mode)), patch.object(engineer_install.installer_io, "ROOT_UID", root):
                self.drop_ins.chmod(mode)
                self.rule.write_text(RULE)
                for step in (engineer_install.check_sudo, engineer_install.grant_sudo):
                    with self.assertRaisesRegex(Invalid, "root-owned and not group- or world-writable"):
                        step()
                with self.assertRaisesRegex(Invalid, "root-owned and not group- or world-writable"):
                    engineer_install.keep_sudo()
                self.assertFalse(self.rule.exists())
                self.rule.write_text(RULE)
                engineer_install.revoke_sudo()
                self.assertFalse(self.rule.exists())

    def test_grant_replaces_non_exact_rule_bytes_but_leaves_the_exact_rule_alone(self):
        for raw in (RULE.replace("\n", "\r\n").encode(), b"\xff\n", RULE.encode()):
            with self.subTest(raw=raw):
                self.rule.unlink(missing_ok=True)
                self.rule.write_bytes(raw)
                self.rule.chmod(0o440)
                with patch.object(engineer_install, "run", return_value=SimpleNamespace(returncode=0)) as check:
                    engineer_install.grant_sudo()
                self.assertEqual(self.rule.read_bytes(), RULE.encode())
                self.assertEqual(check.call_count, int(raw != RULE.encode()))
                if check.called:
                    self.assertTrue(Path(check.call_args.args[-1]).name.startswith(f".{self.rule.name}."))

    def test_guard_and_install_render_both_revoke_unsafe_existing_rules(self):
        cfg = enabled()
        mutations = ((False, lambda: engineer_install.guard_existing(self.root)), (True, lambda: runtime.render(cfg, {})))
        for rendering, mutation in mutations:
            for directory_mode, rule_mode in ((0o775, 0o440), (0o755, 0o644)):
                with (self.subTest(rendering=rendering, directory_mode=directory_mode, rule_mode=rule_mode),
                      patch.object(engineer_install, "check_identity", return_value=True),
                      patch.object(engineer_install, "check_sudo"),
                      patch.object(runtime, "render_fleet", side_effect=Invalid("after keep check"))):
                    self.drop_ins.chmod(directory_mode)
                    self.rule.write_text(RULE)
                    self.rule.chmod(rule_mode)
                    if directory_mode == 0o775 or rendering:
                        with self.assertRaisesRegex(Invalid, "world-writable|after keep check"):
                            mutation()
                    else:
                        mutation()
                    self.assertFalse(self.rule.exists())

    def test_a_policy_that_overrides_the_rule_fails_the_install_and_keeps_the_rule(self):
        """A later rule that wants a password for the Engineer: sudo still lists ours, but the probe fails. Real sudo
        cannot run here, so a fixture runuser stands for it."""
        probe = self.root / "runuser"
        probe.write_text("#!/bin/sh\nexit 1\n")
        probe.chmod(0o755)
        self.rule.write_text(RULE)
        (self.drop_ins / "zz-override").write_text("ss-fleet-engineer ALL=(ALL) PASSWD: ALL\n")
        with patch.object(engineer_install, "RUNUSER", str(probe)), \
             patch.object(engineer_install, "parsed_policy", return_value={str(self.rule)}), \
             self.assertRaisesRegex(Invalid, "cannot run sudo -n /bin/true without a password or a terminal"):
            engineer_install.verify_sudo()
        self.assertEqual(self.rule.read_text(), RULE)
        probe.write_text("#!/bin/sh\n[ \"$*\" = \"-u ss-fleet-engineer -- $SUDO /bin/true\" ]\n")
        with patch.object(engineer_install, "RUNUSER", str(probe)), patch.dict(os.environ, SUDO=sys.executable):
            with patch.object(engineer_install, "parsed_policy", return_value={str(self.rule)}):
                engineer_install.verify_sudo()
            with patch.object(engineer_install, "parsed_policy", return_value=set()), \
                 self.assertRaisesRegex(Invalid, "needs .* to include"):
                engineer_install.verify_sudo()
            with patch.object(engineer_install, "VISUDO", "/bin/false"), \
                 self.assertRaisesRegex(Invalid, "visudo -c refused the sudo policy"):
                engineer_install.verify_sudo()
        self.assertEqual(self.rule.read_text(), RULE)

    def test_requiretty_fails_the_probe_even_when_setup_has_a_terminal(self):
        probe = self.root / "runuser"
        # Stand in for sudo with Defaults requiretty: accepting a command depends on the controlling terminal,
        # not on whether stdin happens to be a terminal.
        probe.write_text("#!/bin/sh\n( : </dev/tty ) 2>/dev/null\n")
        probe.chmod(0o755)
        program = f'''import os
import sys
from pathlib import Path
sys.path.insert(0, {str(Path(engineer_install.__file__).parent)!r})
import engineer_install as engineer
os.close(os.open("/dev/tty", os.O_RDONLY))
engineer.RUNUSER = {str(probe)!r}
engineer.SUDOERS_D = Path({str(self.drop_ins)!r})
engineer.require_included = lambda *_: None
try:
    engineer.verify_sudo()
except engineer.Invalid as error:
    print(error)
else:
    raise AssertionError("the probe unexpectedly satisfied requiretty")
'''
        master, slave = pty.openpty()

        def terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        try:
            result = subprocess.run([sys.executable, "-B", "-c", program], stdin=slave, preexec_fn=terminal,
                                    capture_output=True, text=True, timeout=5)
        finally:
            os.close(slave)
            os.close(master)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("cannot run sudo -n /bin/true", result.stdout)

    def test_noninstall_render_keeps_only_an_identical_rule(self):
        cfg = enabled()
        self.rule.write_text(RULE)
        self.rule.chmod(0o440)
        with patch.object(runtime.engineer_install, "check_identity", return_value=True), patch.object(runtime, "render_fleet"), \
             patch.object(engineer_install, "grant_sudo") as grant:
            inode = self.rule.stat().st_ino
            runtime.render(cfg, {}, install=False)
            self.assertEqual(self.rule.stat().st_ino, inode)
            self.rule.chmod(0o600)
            runtime.render(cfg, {}, install=False)
            self.assertFalse(self.rule.exists())
            grant.assert_not_called()

    def test_with_sudo_present_a_missing_or_unreadable_policy_is_refused_up_front(self):
        sudoers = engineer_install.SUDOERS
        self.enterContext(patch.object(engineer_install, "parsed_policy", return_value=set()))
        self.drop_ins.rmdir()
        with self.assertRaisesRegex(Invalid, "needs the directory"):
            engineer_install.preflight()
        self.drop_ins.mkdir()
        self.assertIs(engineer_install.preflight(), engineer_install.Policy.UNPROVABLE,
                      "a policy without the rule does not prove inclusion")
        self.rule.write_text(RULE)
        with patch.object(engineer_install, "parsed_policy", return_value={str(self.rule)}):
            self.assertIs(engineer_install.preflight(), engineer_install.Policy.PROVED, "the installed rule does")
        self.rule.unlink()
        text = sudoers.read_text()
        sudoers.unlink()
        with self.assertRaisesRegex(Invalid, "needs sudo's policy .*, which is missing"):
            engineer_install.preflight()
        sudoers.write_text(text)
        for unreadable in (sudoers, self.drop_ins):
            with patch.object(engineer_install.os, "access", lambda path, _mode: path != unreadable):
                with self.subTest(unreadable=unreadable.name, root=True), \
                        patch.object(engineer_install.os, "geteuid", return_value=0), \
                        self.assertRaisesRegex(Invalid, "Cannot read") as refused:
                    engineer_install.preflight()
                self.assertNotIsInstance(refused.exception, runtime.installer_io.Deferred, "root refuses it then")
                with self.subTest(unreadable=unreadable.name, root=False), \
                        patch.object(engineer_install.os, "geteuid", return_value=1000), \
                        self.assertRaisesRegex(runtime.installer_io.Deferred, "Cannot read"):
                    engineer_install.preflight()

    def test_only_while_sudo_is_still_to_be_installed_is_its_policy_left_to_install(self):
        engineer_install.SUDOERS.unlink()  # As after the package was purged; a retained conffile is not read yet.
        absent = (("SUDO", (str(self.root / "absent-sudo"),)), ("VISUDO", str(self.root / "absent-visudo")))
        for name, missing in absent:
            with self.subTest(missing=name), patch.object(engineer_install, name, missing), \
                    patch.object(engineer_install, "check_sudoers") as check:
                self.assertTrue(engineer_install.needs_sudo())
                self.assertIs(engineer_install.preflight(), engineer_install.Policy.SUDO_MISSING)
                check.assert_not_called()

    def test_a_render_without_the_engineer_revokes_its_sudo_before_anything_can_fail(self):
        self.rule.write_text(RULE)
        cfg = validate(example_config(), officer_secrets(), check_files=False)
        with patch.object(runtime, "require_stargate_capabilities", side_effect=Invalid("fixture failure")):
            with self.assertRaisesRegex(Invalid, "fixture failure"):
                runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())
            self.rule.mkdir()
            with self.assertRaisesRegex(Invalid, "is a directory, not the Chief Engineer's rule"):
                runtime.render(cfg, {})


if __name__ == "__main__":
    unittest.main()
