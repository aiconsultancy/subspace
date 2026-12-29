#!/usr/bin/env python3
"""The install plan and preparation for the Engineer, against temporary fleet inputs."""

import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_install  # noqa: E402
from engineer_install_test import LOCAL_IRC  # noqa: E402
from engineer_source_test import as_root, copy_payload  # noqa: E402
from payload import snapshot  # noqa: E402
from policy_test import example_config, officer_secrets  # noqa: E402
import setup_stubs  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid  # noqa: E402
from engineer_sudo_test import RULE  # noqa: E402

require_bootstrap = runtime.require_bootstrap


def without_engineer_account(lookup):
    """lookup (pwd.getpwnam or grp.getgrnam), with no Engineer account: a fleet VM with the Engineer installed has
    one, which these fixtures do not register."""
    def look(name):
        if name == engineer_install.USER:
            raise KeyError(name)
        return lookup(name)
    return look


def command(verb, work, inputs, directory="", prune="false", *flags):
    stage = work / ("stage" if verb == "prepare" else "plan")
    stage.mkdir(mode=0o700, exist_ok=True)
    opts = ["--secrets-dir", str(directory)] if directory else []
    return [verb, "--stage", str(stage), *opts, *flags, *inputs, prune]


class PrepareTests(unittest.TestCase):
    def setUp(self):
        # A matching bootstrap; test_a_stale_bootstrap_is_reported_and_refused_before_anything_changes checks one.
        bootstrap = patch.object(runtime, "require_bootstrap", return_value=None)
        bootstrap.start()
        self.addCleanup(bootstrap.stop)
        self.enterContext(patch.object(runtime.stargate_source_tools, "latest_release",
                                       return_value=(runtime.STARGATE_RELEASE, runtime.STARGATE_REF)))
        self.stage_pin = self.enterContext(patch.object(runtime.stargate_source_tools, "stage_pin"))
        self.enterContext(patch.object(runtime, "installed_stargate", return_value=None))
        self.enterContext(patch.object(runtime.engineer_observe, "systemctl_show",
                                       side_effect=AssertionError("installer preparation observed live systemd")))
        self.enterContext(patch.object(runtime, "stargate_features"))
        self.enterContext(patch.object(runtime, "require_stargate_capabilities"))
        self.enterContext(patch.object(runtime.stargate_source_tools, "acquire_bun"))
        self.enterContext(patch.object(runtime, "prepare_stargate_install"))
        self.enterContext(patch.object(runtime, "unserved_models", return_value=[]))
        # The host's Engineer, if installed, is not this test's: its account, its admission grant and lock, and the
        # host's installed fleet (setup_stubs.empty_host).
        root = self.enterContext(setup_stubs.empty_host())
        self.app, self.bootstrap = root / "app", root / "bootstrap"
        self.bootstrap.mkdir()
        self.enterContext(patch.object(runtime, "APP", self.app))
        self.enterContext(patch.multiple(runtime.installer_io, APP=self.app, BOOTSTRAP_CHECKOUT=self.bootstrap))
        for module, name in ((engineer_install.pwd, "getpwnam"), (engineer_install.grp, "getgrnam")):
            self.enterContext(patch.object(module, name, without_engineer_account(getattr(module, name))))

    def test_plan_and_prepare_refuse_reusing_a_retired_engineer_account(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            etc, stage, supplied = (work / name for name in ("etc", "stage", "supplied"))
            for path in (etc, stage, supplied):
                path.mkdir(mode=0o700)
            config = example_config()
            config["irc"] = {**LOCAL_IRC, "allowedAccounts": ["retired-engineer"]}
            private = {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"}
            paths = [work / "fleet.json", work / "fleet.secrets.json"]
            for path, contents in zip(paths, (config, private)):
                path.write_text(json.dumps(contents))
                path.chmod(0o600)
            record = runtime.engineer_credentials.EngineerCredentials()
            record.choose_local("retired-engineer")
            cache = etc / "extra-secrets.json"
            cache.write_text(json.dumps({"engineer": record.dump()}))
            cache.chmod(0o600)
            inputs = list(map(str, paths))
            with patch.object(runtime, "ETC", etc), patch.object(runtime, "STATE", work / "state"), \
                    patch.object(runtime.installer_io, "ROOT_UID", os.getuid()), \
                    patch.object(runtime, "require_officer_tool_sources"):
                for verb in ("plan", "prepare"):
                    argv = command(verb, work, inputs, supplied, "true")
                    with self.subTest(verb=argv[0]), self.assertRaisesRegex(
                            Invalid, "reserved for the Chief Engineer.*retired-engineer"):
                        runtime.main(argv)
            self.assertEqual(list(stage.iterdir()), [])

    def test_a_stale_bootstrap_is_reported_and_refused_before_anything_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            config = example_config()
            config["engineer"] = {"enabled": True, "account": "example-engineer"}
            (work / "fleet.json").write_text(json.dumps(config))
            (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
            (work / "fleet.secrets.json").chmod(0o600)
            (work / "stage").mkdir()
            bootstrap = copy_payload(work / "bootstrap")
            (work / "secrets/fleet-engineer").mkdir(mode=0o700, parents=True)
            (work / "secrets/fleet-engineer/irc-password").write_text("fixture-engineer-password\n")
            (work / "secrets/fleet-engineer/irc-password").chmod(0o600)
            inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
            manifest = work / "stage/installer-payload.sha256"
            manifest.write_text(snapshot(tree=work / "snapshot/subspace-installer")[1])
            prepare = command("prepare", work, inputs, work / "secrets", "false", "--payload-manifest", str(manifest))
            plan = command("plan", work, inputs, work / "secrets", "false", "--payload-manifest", str(manifest), "--no-systemd")
            preview_tree = copy_payload(work / "root/subspace-setup-dry-run/bootstrap")
            preview = command("plan", work, inputs, work / "secrets", "false", "--bootstrap-preview", str(preview_tree),
                              "--payload-manifest", str(manifest), "--no-systemd")
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.multiple(engineer_install.installer_io, ROOT_DIRECTORY=work, ROOT_UID=os.getuid()), \
                    patch.object(runtime, "require_bootstrap", side_effect=require_bootstrap), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(runtime.engineer_install, "check_account", return_value=990), \
                    patch.object(engineer_install, "preflight"), \
                    patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                    patch.object(runtime.installer_io, "BOOTSTRAP_CHECKOUT", bootstrap), \
                    patch.object(runtime.installer_io, "run", as_root(work)), \
                    contextlib.redirect_stdout(io.StringIO()):
                for change, message in ((lambda: (bootstrap / "subspace-installer/lib/web.py").write_text("# old\n"),
                                         "does not match the incoming installer payload: lib/web.py differs"),
                                        (lambda: (bootstrap / "subspace-installer/install.sh").chmod(0o644),
                                         "install.sh is not executable")):
                    with self.subTest(message=message):
                        copy_payload(bootstrap)
                        (bootstrap / "subspace-installer/install.sh").chmod(0o755)
                        change()
                        for argv in (plan, prepare):
                            with self.assertRaisesRegex(Invalid, f"Chief Engineer cannot reapply: .*{message}"):
                                runtime.main(argv)
                        self.assertEqual(list((work / "stage").iterdir()), [manifest], "refused before fleet files are staged")
                        runtime.main(preview)
                copy_payload(bootstrap)
                (bootstrap / "subspace-installer/install.sh").chmod(0o755)
                runtime.main(plan)
                runtime.main(prepare)
                self.assertTrue((work / "stage/engineer-enabled").exists())

    def test_prepare_asks_install_sh_for_sudo_only_when_the_engineer_is_on(self):
        for on in (True, False):
            with self.subTest(on=on), tempfile.TemporaryDirectory() as folder:
                work = Path(folder)
                config = example_config()
                if on:
                    config["engineer"] = {"enabled": True, "account": "example-engineer"}
                    (work / "secrets/fleet-engineer").mkdir(mode=0o700, parents=True)
                    (work / "secrets/fleet-engineer/irc-password").write_text("fixture-engineer-password\n")
                    (work / "secrets/fleet-engineer/irc-password").chmod(0o600)
                (work / "fleet.json").write_text(json.dumps(config))
                (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
                (work / "fleet.secrets.json").chmod(0o600)
                (work / "stage").mkdir()
                inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
                directory = str(work / "secrets") if on else ""
                sudoers = work / "sudoers"
                self.stage_pin.reset_mock()
                with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.multiple(engineer_install.installer_io, ROOT_DIRECTORY=work, ROOT_UID=os.getuid()), \
                        patch.object(runtime, "readable_without_credentials", return_value=True), \
                        patch.object(runtime, "require_officer_tool_sources"), \
                        patch.object(engineer_install, "SUDOERS", sudoers), \
                        patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                        patch.object(engineer_install, "SUDO", (str(work / "absent-sudo"),)), \
                        patch.object(runtime, "bootstrap_readable", wraps=runtime.bootstrap_readable) as bootstrap, \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    (work / "sudoers.d").mkdir()
                    prepare = command("prepare", work, inputs, directory)
                    plan = command("plan", work, inputs, directory, "false", "--payload-manifest", str(work / "candidate"), "--no-systemd")
                    runtime.main(prepare)
                    self.assertEqual("stock %sudo/%admin rules" in output.getvalue(), on)
                    output.truncate(0)
                    output.seek(0)
                    runtime.main(plan)
                    # The installed-gateway argument is evaluated before stage_pin.
                    self.assertGreaterEqual(self.stage_pin.call_count, 2)
                    for call in self.stage_pin.call_args_list:
                        self.assertEqual(call.args[0], self.app)
                        self.assertIsNone(call.args[-1])
                    if on:
                        bootstrap.assert_called_once_with(self.bootstrap)
                    self.assertIn(f"Chief Engineer: {'on' if on else 'off'}", output.getvalue())
                    self.assertEqual("stock %sudo/%admin rules" in output.getvalue(), on)
                    if on:
                        self.assertLess(output.getvalue().index("Chief Engineer: on"),
                                        output.getvalue().index("stock %sudo/%admin rules"))
                        sudoers.touch()
                        for argv in (prepare, plan):
                            # sudo and visudo are present, so the policy is checked before anything changes.
                            with patch.object(runtime.pwd, "getpwnam", side_effect=KeyError("ss-fleet-engineer")), \
                                    patch.object(engineer_install, "SUDO", (sys.executable,)), \
                                    patch.object(engineer_install, "VISUDO", sys.executable), \
                                    patch.object(engineer_install, "check_sudoers", side_effect=Invalid("fixture sudoers")), \
                                    self.assertRaisesRegex(Invalid, "fixture sudoers"):
                                runtime.main(argv)
                        # The retained conffile is not parsed until visudo has been restored.
                        output.truncate(0)
                        output.seek(0)
                        with patch.object(engineer_install, "VISUDO", str(work / "missing-visudo")), \
                             patch.object(engineer_install, "SUDO", (sys.executable,)), \
                             patch.object(engineer_install, "check_sudoers") as check:
                            runtime.main(prepare)
                            runtime.main(plan)
                        check.assert_not_called()
                        self.assertIn("The real run installs sudo and checks its policy", output.getvalue())
                self.assertEqual((work / "stage" / "engineer-enabled").exists(), on)
                staged = json.loads((work / "stage" / "extra-secrets.json").read_text())["engineer"]
                self.assertEqual(staged.get("lastRemote", {}).get("password"), "fixture-engineer-password" if on else None)

    def test_prepare_does_not_repeat_the_early_guard_and_plan_changes_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            config = example_config()
            config["engineer"] = {"enabled": True, "account": "example-engineer"}
            (work / "fleet.json").write_text(json.dumps(config))
            (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
            (work / "fleet.secrets.json").chmod(0o600)
            (work / "stage").mkdir()
            (work / "state/identity").mkdir(parents=True)
            (work / "state/identity/ss-fleet-engineer").write_text("990\n")
            drop_ins = work / "sudoers.d"
            drop_ins.mkdir()
            rule = drop_ins / "ss-fleet-engineer"
            rule.write_text(RULE)
            (work / "sudoers").write_text(f"@includedir {drop_ins}\n")
            inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
            # Deleted and made again by someone else: same name and home, another UID.
            stranger = SimpleNamespace(pw_uid=1234, pw_dir=str(work / "state/engineer"))
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.multiple(engineer_install.installer_io, ROOT_DIRECTORY=work, ROOT_UID=os.getuid()), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", work / "sudoers"), \
                    patch.object(engineer_install, "SUDOERS_D", drop_ins), \
                    patch.object(runtime.pwd, "getpwnam", lambda _user: stranger), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(Invalid, r"outside this fleet\. Resolve"):
                    runtime.main(command("plan", work, inputs, "", "false", "--no-systemd"))
                self.assertEqual(rule.read_text(), RULE)
                with self.assertRaisesRegex(Invalid, "outside this fleet"):
                    runtime.main(command("prepare", work, inputs))
                self.assertTrue(rule.exists(), "prepare relies on the earlier shell guard")
                with self.assertRaisesRegex(Invalid, "outside this fleet"):
                    engineer_install.guard_existing(runtime.STATE)
                self.assertFalse(rule.exists())

    def test_plan_and_prepare_refuse_a_group_left_without_its_user(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            config = example_config()
            config["engineer"] = {"enabled": True, "account": "example-engineer"}
            (work / "fleet.json").write_text(json.dumps(config))
            (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
            (work / "fleet.secrets.json").chmod(0o600)
            (work / "stage").mkdir()
            inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
            group = SimpleNamespace(gr_name=engineer_install.USER, gr_gid=4321)
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(runtime.pwd, "getpwnam", side_effect=KeyError(engineer_install.USER)), \
                    patch.object(engineer_install.grp, "getgrnam", lambda name: group), \
                    patch.object(engineer_install, "preflight", side_effect=AssertionError("checked after the account")), \
                    contextlib.redirect_stdout(io.StringIO()):
                for verb in ("plan", "prepare"):
                    argv = command(verb, work, inputs)
                    with self.subTest(verb=argv[0]), self.assertRaises(Invalid) as raised:
                        runtime.main(argv)
                    self.assertEqual(str(raised.exception), engineer_install.GROUP_COLLISION)
            self.assertEqual(list((work / "stage").iterdir()), [])
        self.assertIn("does not adopt it", engineer_install.GROUP_COLLISION)

    def test_plan_and_prepare_refuse_changed_primary_gid_with_the_same_uid_and_home(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            config = example_config()
            config["engineer"] = {"enabled": True, "account": "example-engineer"}
            fleet, secrets, stage = (work / name for name in ("fleet.json", "secrets.json", "stage"))
            fleet.write_text(json.dumps(config))
            secrets.write_text(json.dumps(officer_secrets()))
            secrets.chmod(0o600)
            stage.mkdir()
            state = work / "state"
            (state / "identity").mkdir(parents=True)
            (state / "identity" / engineer_install.USER).write_text("990\n")
            current = SimpleNamespace(pw_uid=990, pw_dir=str(state / "engineer"), pw_gid=991)
            group = SimpleNamespace(gr_gid=990)
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", state), \
                    patch.multiple(runtime.installer_io, ROOT_DIRECTORY=work, ROOT_UID=os.getuid()), \
                    patch.object(runtime.pwd, "getpwnam", return_value=current), \
                    patch.object(runtime.grp, "getgrnam", return_value=group), \
                    patch.object(engineer_install, "preflight", side_effect=AssertionError("checked after the account")):
                for verb in ("plan", "prepare"):
                    with self.subTest(verb=verb), self.assertRaisesRegex(Invalid, "must be the primary group"):
                        runtime.main(command(verb, work, [str(fleet), str(secrets)]))
            self.assertEqual(list(stage.iterdir()), [])

    @unittest.skipIf(os.geteuid() == 0, "root reads every file")
    def test_a_dry_run_without_root_leaves_what_it_cannot_read_to_the_real_run(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            config = example_config()
            config["engineer"] = {"enabled": True, "account": "example-engineer"}
            (work / "fleet.json").write_text(json.dumps(config))
            (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
            (work / "fleet.secrets.json").chmod(0o600)
            (work / "stage").mkdir()
            (work / "secrets/fleet-engineer").mkdir(mode=0o700, parents=True)
            (work / "secrets/fleet-engineer/irc-password").write_text("fixture-engineer-password\n")
            (work / "secrets/fleet-engineer/irc-password").chmod(0o600)
            identity = work / "state/identity"
            identity.mkdir(parents=True)
            (identity / "ss-fleet-engineer").write_text("990\n")
            (work / "sudoers.d").mkdir()
            sudoers = work / "sudoers"
            sudoers.write_text(f"@includedir {work / 'sudoers.d'}\n")
            inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
            secrets = str(work / "secrets")
            plan = command("plan", work, inputs, secrets, "false", "--no-systemd")
            account = SimpleNamespace(pw_uid=990, pw_dir=str(work / "state/engineer"))
            bootstrap = work / "bootstrap"
            bootstrap.mkdir(mode=0o000)
            # Executable stand-ins, so the plan takes the path of a VM with sudo installed whatever this host has.
            sudo, visudo = work / "sudo", work / "visudo"
            for program in (sudo, visudo):
                program.write_text("#!/bin/sh\nexit 0\n")
                program.chmod(0o755)
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.multiple(engineer_install, SUDO=(str(sudo),), VISUDO=str(visudo)), \
                    patch.multiple(engineer_install.installer_io, ROOT_DIRECTORY=work, ROOT_UID=os.getuid()), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", sudoers), \
                    patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                    patch.object(runtime.installer_io, "BOOTSTRAP_CHECKOUT", bootstrap), \
                    patch.object(runtime.pwd, "getpwnam", lambda user: SimpleNamespace(pw_uid=0, pw_name="root") if user == "root" else account), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                # The installed modes, as a user other than root sees them: root's sudoers and identity records.
                sudoers.chmod(0o000)
                identity.chmod(0o000)  # 0700 and root's on a VM: unreadable either way.
                try:
                    runtime.main(plan)
                    self.assertIn("The real run checks: Cannot read the registration of Linux user ss-fleet-engineer", output.getvalue())
                    self.assertIn(f"The real run checks: Cannot read {sudoers}", output.getvalue())
                    self.assertIn(f"The real run checks: Cannot read {bootstrap}", output.getvalue())
                    # A readable policy without the rule cannot show that it includes the directory: the plan says so.
                    sudoers.chmod(0o600)
                    runtime.main(plan)
                    self.assertIn(f"The real run proves that sudo's policy includes {work / 'sudoers.d'}, which a "
                                  "read-only plan cannot.", output.getvalue())
                    # Without sudo installed, there is no policy for a real run to prove yet: no such promise.
                    with patch.object(engineer_install, "needs_sudo", return_value=True), \
                            contextlib.redirect_stdout(io.StringIO()) as without_sudo:
                        runtime.main(plan)
                    self.assertNotIn("The real run proves", without_sudo.getvalue())
                    sudoers.chmod(0o000)
                    with self.assertRaisesRegex(Invalid, "Cannot read the registration"):
                        runtime.main(command("prepare", work, inputs, secrets))
                    # What can be read still counts: another account under the Engineer's name is refused.
                    identity.chmod(0o700)
                    account.pw_uid = 1234
                    with self.assertRaisesRegex(Invalid, "outside this fleet"):
                        runtime.main(plan)
                finally:
                    identity.chmod(0o700)
                    sudoers.chmod(0o600)
                    bootstrap.chmod(0o700)

if __name__ == "__main__":
    unittest.main()
