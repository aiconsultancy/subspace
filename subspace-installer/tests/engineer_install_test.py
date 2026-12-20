#!/usr/bin/env python3
"""The installer's side of the Chief Engineer (lib/engineer_install.py and its runtime.py callers): its settings,
IRC credential, units and sudoers rule, against temporary paths. sessions_test.py renders a whole fleet with it."""

import contextlib
import fcntl
import io
import json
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
import engineer  # noqa: E402
import engineer_install  # noqa: E402
from engineer_source_test import as_root, copy_payload  # noqa: E402
from payload import snapshot  # noqa: E402
from policy_test import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid, validate  # noqa: E402

RULE = "ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL\n"
HAS_VISUDO = os.access(engineer_install.VISUDO, os.X_OK)
POLICY_CHECKS = engineer_install.POLICY_CHECKS  # As installed, before any test patches it.
require_bootstrap = runtime.require_bootstrap


def enabled(irc=None, **settings):
    config = example_config()
    config["engineer"] = {"enabled": True, "account": "example-engineer", **settings}
    secrets = officer_secrets()
    if irc:
        config["irc"] = irc
        secrets["ircOperatorPassword"] = "fixture-operator-password"
    return validate(config, secrets, check_files=False)


LOCAL_IRC = {"mode": "local", "allowedAccounts": ["operator"], "auth": "password",
             "compose": {"operator": "ircop", "ref": "1" * 40}}


class ConfigTests(unittest.TestCase):
    def test_off_by_default_and_validated_when_on(self):
        self.assertIsNone(validate(example_config(), officer_secrets(), check_files=False)["engineer"])
        self.assertEqual(enabled()["engineer"], {
            "account": "example-engineer", "channel": "#example-fleet-starbase", "checkIntervalSeconds": 300,
            "model": engineer_install.DEFAULT_MODEL, "deploymentRepository": None})
        self.assertEqual(engineer_install.DEFAULT_MODEL, "claude-proxy/claude-opus-5-5")
        self.assertEqual(enabled(checkIntervalSeconds=60, model="openai-proxy/gpt-6.2-sol#high",
                                 channel="#example-fleet-ouzel")["engineer"]["checkIntervalSeconds"], 60)
        for settings, message in (
                ({"account": "example-ouzel"}, "dedicated engineer IRC account"),
                ({"account": "operator"}, "dedicated engineer IRC account"),
                ({"account": "example-medical"}, "dedicated engineer IRC account"),
                ({"account": "bad account"}, "engineer IRC account"),
                ({"account": "example_engineer"}, "engineer IRC account"),
                ({"checkIntervalSeconds": 59}, "between 60 and 86400"),
                ({"checkIntervalSeconds": 86401}, "between 60 and 86400"),
                ({"checkIntervalSeconds": "300"}, "between 60 and 86400"),
                ({"model": "bad model"}, "engineer model"),
                ({"channel": "starbase"}, r"^engineer\.channel must be a channel\.$"),
                ({"deploymentRepository": "git@example.com:example/deployment.git"}, "deploymentRepository Git URL"),
                ({"deploymentRepository": "https://user@example.com/example/deployment.git"},
                 "deploymentRepository Git URL"),
                ({"sudo": "limited"}, "unknown field: sudo")):
            with self.subTest(settings=settings), self.assertRaisesRegex(Invalid, message):
                config = example_config()
                config["medical"]["enabled"] = True
                config["engineer"] = {"enabled": True, "account": "example-engineer", **settings}
                validate(config, officer_secrets(), check_files=False)
        config = example_config()
        config["engineer"] = {"enabled": True}
        with self.assertRaisesRegex(Invalid, "engineer.account is required"):
            validate(config, officer_secrets(), check_files=False)

    def test_existing_officer_id_engineer_does_not_collide_with_service_credentials(self):
        for member in ("rearAdmiral", "captains"):
            config = example_config()
            person = config[member] if member == "rearAdmiral" else config[member][0]
            person["id"] = "engineer"
            installed = config.copy()
            for on in (False, True):
                with self.subTest(member=member, enabled=on):
                    if on:
                        config["engineer"] = {"enabled": True, "account": "example-engineer"}
                    cfg = validate(config, officer_secrets(), check_files=False, installed=installed)
                    self.assertIn("engineer", [officer["id"] for officer in cfg["members"]])
                    self.assertEqual(bool(cfg["engineer"]), on)


class CredentialTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.secrets = Path(temporary.name) / "fleet.secrets"
        self.remote = enabled()
        self.local = enabled(LOCAL_IRC)

    def supply(self, password):
        (self.secrets / "fleet-engineer").mkdir(mode=0o700, parents=True, exist_ok=True)
        path = self.secrets / "fleet-engineer" / "irc-password"
        path.write_text(password + "\n")
        path.chmod(0o600)

    def snapshot(self, cfg, previous, prune=False, directory=None):
        return runtime.extra_snapshot(cfg, directory, {"engineer": previous} if previous is not None else {},
                                      prune)["engineer"]

    def test_a_password_that_is_not_text_is_refused_by_its_file_name(self):
        self.supply("x")
        (self.secrets / "fleet-engineer/irc-password").write_bytes(b"\xff\n")
        with self.assertRaisesRegex(Invalid, r"^fleet-engineer/irc-password is not UTF-8 text\.$"):
            self.snapshot(self.remote, None, directory=self.secrets)

    def test_a_local_password_is_generated_and_kept_and_a_remote_one_is_supplied(self):
        with self.assertRaisesRegex(Invalid, "Supply irc-password in the fleet-engineer secrets directory"):
            self.snapshot(self.remote, None)
        first = self.snapshot(self.local, None)
        self.assertTrue(first["local"]["generated"])
        self.assertEqual(self.snapshot(self.local, first, prune=True), first)
        self.assertEqual(self.snapshot({**self.local, "engineer": None}, first, prune=True), first)
        # The local slot is not a remote credential.
        with self.assertRaisesRegex(Invalid, "Supply irc-password in the fleet-engineer secrets directory"):
            self.snapshot(self.remote, first)

    def test_a_supplied_password_is_read_here_kept_and_dropped_by_a_prune(self):
        self.supply("fixture-supplied-password")
        supplied = self.snapshot(self.remote, {}, directory=self.secrets)
        self.assertEqual(supplied["remote"]["irc-password"], "fixture-supplied-password")
        self.assertFalse(supplied["remote"]["generated"])
        self.assertEqual(self.snapshot(self.remote, supplied), supplied)
        self.assertTrue(self.snapshot(self.local, supplied)["local"]["generated"])
        # A prune keeps only a generated password: a supplied one must be supplied again.
        with self.assertRaisesRegex(Invalid, "Supply irc-password"):
            self.snapshot(self.remote, supplied, prune=True)
        self.assertTrue(self.snapshot(self.local, supplied, prune=True)["local"]["generated"])
        self.assertEqual(self.snapshot(self.remote, supplied, prune=True, directory=self.secrets), supplied)
        # The server's own rules still apply to it.
        self.supply("x" * 300)
        with self.assertRaisesRegex(Invalid, "engineer IRC password"):
            self.snapshot(self.remote, {}, directory=self.secrets)

    def test_a_prune_never_rotates_a_seeded_local_password(self):
        self.supply("fixture-local-password")
        seeded = self.snapshot(self.local, {}, directory=self.secrets)
        self.assertFalse(seeded["local"]["generated"])
        # Ergo keeps the password it seeded the account with: a prune without the file must not replace it.
        with self.assertRaisesRegex(Invalid, "local IRC account was already seeded; keep fleet-engineer/irc-password"):
            self.snapshot(self.local, seeded, prune=True)
        self.assertEqual(self.snapshot(self.local, seeded, prune=True, directory=self.secrets), seeded)
        # A new local account has nothing seeded yet, so it gets a generated password.
        renamed = {**self.local, "engineer": {**self.local["engineer"], "account": "renamed-engineer"}}
        self.assertTrue(self.snapshot(renamed, seeded, prune=True)["local"]["generated"])

    def test_seeded_local_password_survives_port_and_tls_changes(self):
        self.supply("fixture-local-password")
        supplied = self.snapshot(self.local, {}, directory=self.secrets)
        generated = self.snapshot(self.local, {})
        for field, value in (("port", 6700), ("tls", True)):
            with self.subTest(field=field):
                changed = {**self.local, "irc": {**self.local["irc"], field: value}}
                for prior, prune in ((supplied, False), (generated, True)):
                    kept = self.snapshot(changed, prior, prune=prune)
                    self.assertEqual(kept["local"]["identity"][field], value)
                    self.assertEqual(engineer_install.cached_password(changed, kept), prior["local"]["irc-password"])
                with self.assertRaisesRegex(Invalid, "already seeded"):
                    self.snapshot(changed, supplied, prune=True)

    def test_disable_with_prune_keeps_a_generated_local_credential_for_reenable(self):
        seeded = self.snapshot(self.local, {})
        pruned = self.snapshot({**self.local, "engineer": None}, seeded, prune=True)
        self.assertEqual(pruned, seeded)
        self.assertEqual(self.snapshot(self.local, pruned), seeded)

    def test_identity_bound_single_slot_is_migrated_with_its_seed_history(self):
        current = self.snapshot(self.local, {})
        old = {**current["local"], "seededLocalAccounts": ["another-engineer", "example-engineer"]}
        new = self.snapshot(self.local, old, prune=True)
        self.assertEqual(new["local"], current["local"])
        self.assertEqual(new["localPasswordHashes"], current["localPasswordHashes"])
        self.assertEqual(new["seededLocalAccounts"], {**current["seededLocalAccounts"], "another-engineer": None})

    def test_local_to_remote_to_local_refuses_the_leftover_remote_password_then_restores_local(self):
        self.supply("fixture-local-password")
        local = self.snapshot(self.local, {}, directory=self.secrets)
        self.supply("fixture-remote-password")
        remote = self.snapshot(self.remote, local, directory=self.secrets)
        self.assertEqual(remote["local"], local["local"])
        self.assertEqual(engineer_install.cached_password(self.remote, remote), "fixture-remote-password")
        with patch.object(engineer_install, "local_password_works") as login, \
             self.assertRaisesRegex(Invalid, "belongs to remote IRC"):
            self.snapshot(self.local, remote, directory=self.secrets)
        login.assert_not_called()
        (self.secrets / "fleet-engineer/irc-password").unlink()
        restored = self.snapshot(self.local, remote, directory=self.secrets)
        self.assertEqual(restored["remote"], remote["remote"])
        self.assertEqual(engineer_install.cached_password(self.local, restored), "fixture-local-password")
        pruned = self.snapshot({**self.local, "engineer": None}, restored, prune=True)
        self.assertEqual(set(pruned), {"localPasswordHashes", "seededLocalAccounts", "lastRemotePasswordHash"})
        self.supply("fixture-remote-password")
        with self.assertRaisesRegex(Invalid, "belongs to remote IRC"):
            self.snapshot(self.local, pruned, directory=self.secrets)

    def test_password_probe_uses_the_installed_loopback_endpoint_and_does_not_join(self):
        with tempfile.TemporaryDirectory() as folder:
            etc = Path(folder)
            live = etc / "fleet.json"
            live.write_text(json.dumps({"irc": {"mode": "local", "port": 6700}}))
            with patch.object(engineer_install, "ETC", etc), \
                    patch.object(engineer_install, "run", return_value=subprocess.CompletedProcess([], 0)), \
                    patch.object(engineer_install, "server_socket") as transport, patch.object(engineer_install, "IRC") as client:
                self.assertTrue(engineer_install.local_password_works(self.local, "fixture-rotated"))
                settings = transport.call_args.args[0]
                self.assertEqual((settings.host, settings.port, settings.tls), ("127.0.0.1", 6700, False))
                self.assertEqual(client.return_value.authenticate.call_args.args[:2], ("example-engineer", "fixture-rotated"))
                client.return_value.register.assert_not_called()
                client.return_value.send.assert_not_called()
                live.write_text(json.dumps({"irc": {"mode": "remote", "host": "irc.example.com"}}))
                self.assertFalse(engineer_install.local_password_works(self.local, "fixture-rotated"))
                transport.assert_called_once()

    def test_password_is_bound_to_host_port_and_sasl_account(self):
        self.supply("fixture-old-password")
        local = self.snapshot(self.local, None, directory=self.secrets)
        with self.assertRaisesRegex(Invalid, "Supply irc-password"):
            self.snapshot(self.remote, local, directory=self.secrets)
        self.supply("fixture-remote-password")
        saved = self.snapshot(self.remote, local, directory=self.secrets)
        same = {**self.remote, "irc": {**self.remote["irc"], "host": self.remote["irc"]["host"].upper() + "."}}
        self.assertEqual(self.snapshot(same, saved), saved)
        variants = ({**self.remote, "irc": {**self.remote["irc"], "host": "other.example.com"}},
                    {**self.remote, "irc": {**self.remote["irc"], "port": 6700}},
                    {**self.remote, "engineer": {**self.remote["engineer"], "account": "other-engineer"}})
        for variant in variants:
            with self.subTest(identity=variant["engineer"]["account"]), \
                 self.assertRaisesRegex(Invalid, "matches the credential saved for the previous endpoint; "
                                        "supply this server's password"):
                self.snapshot(variant, saved, directory=self.secrets)
            with self.assertRaisesRegex(Invalid, "does not match"):
                engineer_install.cached_password(variant, saved)
        self.supply("fixture-new-password")
        self.assertEqual(self.snapshot(variants[-1], saved, directory=self.secrets)["remote"]["identity"]["account"], "other-engineer")


    def test_local_supplied_password_stays_stable_across_rename_and_never_crosses_to_remote(self):
        self.supply("fixture-first-local-password")
        first = self.snapshot(self.local, None, directory=self.secrets)
        renamed = {**self.local, "engineer": {**self.local["engineer"], "account": "renamed-engineer"}}
        second = self.snapshot(renamed, first, directory=self.secrets)
        self.assertEqual(second["local"]["irc-password"], first["local"]["irc-password"])
        self.assertFalse(second["local"]["generated"])
        self.assertEqual(self.snapshot(renamed, second, directory=self.secrets), second)
        self.supply("fixture-second-local-password")
        with patch.object(engineer_install, "local_password_works", return_value=False), \
                self.assertRaisesRegex(Invalid, "Change the password in Ergo.*choose a new engineer.account"):
            self.snapshot(renamed, second, directory=self.secrets)
        with patch.object(engineer_install, "local_password_works", return_value=True) as login:
            changed = self.snapshot(renamed, second, directory=self.secrets)
        login.assert_called_once_with(renamed, "fixture-second-local-password")
        self.assertEqual(changed["local"]["irc-password"], "fixture-second-local-password")
        self.assertEqual(len(changed["localPasswordHashes"]), 2)
        # Pruning a disabled Engineer clears the credential, not the record of local use.
        pruned = self.snapshot({**renamed, "engineer": None}, changed, prune=True)
        for password in (first["local"]["irc-password"], changed["local"]["irc-password"]):
            with self.subTest(password=password):
                self.supply(password)
                with self.assertRaisesRegex(Invalid, "used on local IRC.*remote server's credential"):
                    self.snapshot(self.remote, pruned, directory=self.secrets)
        self.supply("fixture-valid-remote-password")
        self.assertEqual(self.snapshot(self.remote, pruned, directory=self.secrets)["remote"]["irc-password"],
                         "fixture-valid-remote-password")


class SettingsTests(unittest.TestCase):
    def test_units_run_unsandboxed_and_independent_with_a_daily_check(self):
        home = Path("/var/lib/subspace-fleet/engineer")
        files = engineer_install.unit_files(home, Path("/etc/subspace-fleet/engineer.json"), Path("/opt/subspace-fleet"))
        service, daily, timer = (files[name] for name in ("subspace-fleet-engineer.service",
                                                           "subspace-fleet-engineer-daily.service",
                                                           "subspace-fleet-engineer-daily.timer"))
        self.assertIn("ExecStart=/usr/bin/python3 /opt/subspace-fleet/lib/engineer.py run "
                      "--config /etc/subspace-fleet/engineer.json", service.splitlines())
        for line in ("User=ss-fleet-engineer", "Restart=always", "WantedBy=multi-user.target",
                     "StartLimitIntervalSec=0", f"WorkingDirectory={home}"):
            self.assertIn(line, service.splitlines())
        for unit in (service, daily):
            # Nothing that waits for or stops with another fleet service, nor a sandbox that would stop sudo.
            self.assertNotRegex(unit, r"(?m)^(After|Requires|BindsTo|PartOf|Requisite|Wants)=")
            self.assertNotRegex(unit, r"NoNewPrivileges|CapabilityBoundingSet|RestrictSUIDSGID|ProtectSystem|"
                                      r"PrivateDevices|SystemCallFilter|LogNamespace")
        self.assertIn("engineer.py check --config", daily)
        self.assertTrue({"OnCalendar=daily", "Persistent=true", "WantedBy=timers.target"} <= set(timer.splitlines()))

    def test_settings_name_each_components_source_and_the_service_accepts_them(self):
        url = "https://git.example.com/example/deployment.git"
        cfg = enabled(LOCAL_IRC, deploymentRepository=url)
        home = Path("/var/lib/subspace-fleet/engineer")
        irc = runtime.service_irc(cfg, "example-engineer", "#example-fleet-starbase", "fixture-engineer-password")
        with tempfile.TemporaryDirectory() as folder:
            payload = {"repo": "https://git.example.com/example/subspace.git", "commit": "2" * 40}
            (Path(folder) / "source.json").write_text(json.dumps(payload))
            settings = engineer_install.settings(cfg, home=home, irc=irc, units=["subspace-fleet-gateway.service"],
                                                 etc=runtime.ETC, app=runtime.APP, bootstrap=Path(folder),
                                                 stargate_checkout=Path("/opt/subspace-fleet/src/stargate-x"))
            self.assertEqual(settings["components"]["subspace"],
                             {"checkout": folder, "repo": payload["repo"], "ref": payload["commit"]})
            # The record is descriptive: what is not valid is unknown, with one warning, and the install goes on.
            for record, origin, warned in (
                    ({"repo": None, "commit": None}, {"repo": None, "ref": None}, False),
                    ({"repo": "git@git.example.com:example/subspace.git", "commit": "2" * 40},
                     {"repo": None, "ref": "2" * 40}, True),
                    (["not", "an", "object"], {"repo": None, "ref": None}, True),
                    ("{not json", {"repo": None, "ref": None}, True)):
                with self.subTest(record=record):
                    (Path(folder) / "source.json").write_text(record if isinstance(record, str) else json.dumps(record))
                    with contextlib.redirect_stderr(io.StringIO()) as errors:
                        self.assertEqual(engineer_install.payload_source(Path(folder)), origin)
                    self.assertEqual(len(errors.getvalue().splitlines()), int(warned))
        self.assertEqual(settings["components"]["irc"], {
            "checkout": f"{runtime.APP}/src/irc-{'1' * 40}", "repo": runtime.SUBSPACE_REPO, "ref": "1" * 40})
        self.assertEqual((settings["deploymentRepository"], settings["deploymentRepositoryUrl"]),
                         (str(home / "deployment"), url))
        self.assertEqual((settings["checkIntervalSeconds"], settings["model"], settings["units"]),
                         (300, engineer_install.DEFAULT_MODEL, ["subspace-fleet-gateway.service"]))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps(settings))
            loaded = engineer.load_config(path)
        self.assertEqual((loaded.interval, loaded.irc.account, loaded.checkout),
                         (300, "example-engineer", Path(settings["components"]["subspace"]["checkout"])))
        # The Engineer watches its daily timer, but never repairs its own service or the check the timer starts.
        own = engineer_install.unit_files(home, Path("/etc/subspace-fleet/engineer.json"), runtime.APP)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps({**settings, "units": ["subspace-fleet-gateway.service", *own]}))
            loaded = engineer.load_config(path)
        self.assertEqual(loaded.units, ("subspace-fleet-gateway.service", "subspace-fleet-engineer-daily.timer"))
        self.assertIn("subspace-fleet-engineer-daily.service", own)

    def test_the_installer_does_not_load_the_engineer_service(self):
        lib = Path(__file__).resolve().parents[1] / "lib"
        subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, '.'); import engineer_install; "
                        "sys.exit('engineer' in sys.modules)"], cwd=lib, check=True)

    def test_retiring_the_engineers_units_marks_the_install_for_a_systemd_reload(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            kept = ["subspace-fleet-gateway.service"]
            units = ["subspace-fleet-engineer.service", "subspace-fleet-engineer-daily.timer"]
            with patch.object(runtime, "ETC", root), patch.object(runtime, "STATE", root), \
                    patch.object(runtime.os, "fchown", lambda *_args: None), \
                    patch.object(runtime.grp, "getgrnam", lambda _name: SimpleNamespace(gr_gid=os.getgid())):
                runtime.retire_units([*kept, *units], root / "units", [], [])
                (root / "pending").unlink()
                runtime.retire_units(kept, root / "units", [*kept, *units], [])
            self.assertEqual((root / "retired-units").read_text().split(), sorted(units))
            self.assertTrue((root / "pending").exists())

    def test_local_irc_seeds_the_engineers_account_and_channel(self):
        config = example_config()
        config["engineer"] = {"enabled": True, "account": "example-engineer", "channel": "#example-fleet-repairs"}
        config["irc"] = {**LOCAL_IRC, "compose": {"operator": "ircop", "ref": "0" * 40}}
        cfg = validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"},
                       check_files=False)
        written = {}
        with patch.object(runtime, "write", lambda path, content, *_a, **_k: written.__setitem__(path.name, content)), \
                patch.object(runtime, "directory", lambda *_args: None):
            saved = engineer_install.credentials(cfg, b"fixture-engineer-password", {}, False)
            runtime.render_irc(cfg, {"engineer": saved})
        self.assertIn({"name": "example-engineer", "password": "fixture-engineer-password"},
                      json.loads(written["accounts.json"]))
        self.assertIn({"name": "#example-fleet-repairs"}, json.loads(written["channels.json"]))
        cfg["medical"] = {"account": "example-medical", "channel": cfg["engineer"]["channel"]}
        with patch.object(runtime, "write", lambda path, text, *_a, **_k: written.__setitem__(path.name, text)), \
             patch.object(runtime, "directory"):
            runtime.render_irc(cfg, {"engineer": saved,
                                     "medical": {"irc-password": "fixture-medical-password"}})
        names = [entry["name"] for entry in json.loads(written["channels.json"])]
        self.assertEqual(len(names), len(set(names)))
        config["engineer"]["channel"] = cfg["irc"]["auditChannel"]
        with self.assertRaisesRegex(Invalid, "cannot be the private Fleet Audit channel"):
            validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"}, check_files=False)


class SudoTests(unittest.TestCase):
    """The rule, against a temporary sudoers file and drop-in directory."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.drop_ins = self.root / "sudoers.d"
        self.drop_ins.mkdir()
        self.enterContext(patch.object(engineer_install, "ROOT_UID", os.getuid()))
        self.enterContext(patch.object(engineer_install, "IDENTITY_ROOT", self.root))
        self.enterContext(patch.object(engineer_install, "ROOT_GID", os.getgid()))
        (self.root / "sudoers").write_text(f"Defaults env_reset\n@includedir {self.drop_ins}\n")
        # The fixture policy is this test account's, so visudo checks its syntax alone (test_..._owner_and_mode).
        for name, value in (("SUDOERS", self.root / "sudoers"), ("SUDOERS_D", self.drop_ins), ("POLICY_CHECKS", ()),
                            ("SUDO", (sys.executable,)), ("VISUDO", engineer_install.VISUDO if HAS_VISUDO else sys.executable)):
            patcher = patch.object(engineer_install, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.rule = self.drop_ins / "ss-fleet-engineer"

    def write(self, path, content, mode=0o600, group="root", **options):
        with patch.object(runtime.os, "fchown", lambda *_args: None), \
                patch.object(runtime.grp, "getgrnam", lambda _name: SimpleNamespace(gr_gid=os.getgid())):
            runtime.write(path, content, mode, group, **options)

    @unittest.skipUnless(HAS_VISUDO, "needs visudo")
    def test_the_rule_is_checked_by_visudo_installed_alone_and_revoked(self):
        (self.drop_ins / "README").write_text("# The operator's own file.\n")
        engineer_install.check_sudo()
        engineer_install.grant_sudo(self.write)
        self.assertEqual(sorted(os.listdir(self.drop_ins)), ["README", "ss-fleet-engineer"])
        self.assertEqual(self.rule.read_text(), RULE)
        self.assertEqual(stat.S_IMODE(self.rule.stat().st_mode), 0o440)
        engineer_install.revoke_sudo()
        self.assertEqual(os.listdir(self.drop_ins), ["README"])
        with patch.object(engineer_install, "VISUDO", "/bin/false"), self.assertRaisesRegex(Invalid, "visudo refused"):
            engineer_install.grant_sudo(self.write)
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
        engineer_install.grant_sudo(self.write)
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

    def test_a_directory_in_place_of_the_rule_is_refused(self):
        self.rule.mkdir()
        for step in (engineer_install.check_sudo, lambda: engineer_install.grant_sudo(self.write),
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
                        with patch.object(engineer_install, "ROOT_UID", os.getuid() + (kind == "wrong owner")):
                            for euid in (0, 1000):
                                with patch.object(engineer_install.os, "geteuid", return_value=euid), \
                                     self.assertRaisesRegex(Invalid, "unprotected registration") as problem:
                                    engineer_install.check_identity(self.root)
                                self.assertNotIsInstance(problem.exception, engineer_install.Deferred)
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
                 self.assertRaises(engineer_install.Deferred):
                engineer_install.check_identity(self.root)
            with patch.object(engineer_install.os, "geteuid", return_value=0), self.assertRaises(Invalid) as problem:
                engineer_install.check_identity(self.root)
            self.assertNotIsInstance(problem.exception, engineer_install.Deferred)

    def test_render_checks_sudoers_once_after_identity(self):
        order = []
        with patch.object(runtime.engineer_install, "check_identity", side_effect=lambda _state: order.append("identity") or True), \
             patch.object(engineer_install, "check_sudoers", side_effect=lambda **_: order.append("sudoers")), \
             patch.object(runtime, "require_bootstrap", side_effect=lambda *_, **__: order.append("bootstrap")), \
             patch.object(runtime, "render_fleet", side_effect=lambda *_, **__: order.append("render")), \
             patch.object(engineer_install, "grant_sudo", side_effect=lambda _: order.append("grant")), \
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
        (app / "lib/installer-payload.sha256").write_text(snapshot()[1])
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
            with self.subTest(root=root, mode=oct(mode)), patch.object(engineer_install, "ROOT_UID", root):
                self.drop_ins.chmod(mode)
                self.rule.write_text(RULE)
                for step in (engineer_install.check_sudo, lambda: engineer_install.grant_sudo(self.write)):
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
                    engineer_install.grant_sudo(self.write)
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
             self.assertRaisesRegex(Invalid, "cannot run sudo -n /bin/true without a terminal"):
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
        self.assertIs(engineer_install.preflight(), False, "a policy without the rule does not prove inclusion")
        self.rule.write_text(RULE)
        with patch.object(engineer_install, "parsed_policy", return_value={str(self.rule)}):
            self.assertIs(engineer_install.preflight(), True, "the installed rule does")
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
                self.assertNotIsInstance(refused.exception, engineer_install.Deferred, "root refuses it then")
                with self.subTest(unreadable=unreadable.name, root=False), \
                        patch.object(engineer_install.os, "geteuid", return_value=1000), \
                        self.assertRaisesRegex(engineer_install.Deferred, "Cannot read"):
                    engineer_install.preflight()

    def test_only_while_sudo_is_still_to_be_installed_is_its_policy_left_to_install(self):
        engineer_install.SUDOERS.unlink()  # As after the package was purged; a retained conffile is not read yet.
        absent = (("SUDO", (str(self.root / "absent-sudo"),)), ("VISUDO", str(self.root / "absent-visudo")))
        for name, missing in absent:
            with self.subTest(missing=name), patch.object(engineer_install, name, missing), \
                    patch.object(engineer_install, "check_sudoers") as check:
                self.assertTrue(engineer_install.needs_sudo())
                self.assertIs(engineer_install.preflight(), False)
                check.assert_not_called()

    def test_a_render_without_the_engineer_revokes_its_sudo_before_anything_can_fail(self):
        self.rule.write_text(RULE)
        cfg = validate(example_config(), officer_secrets(), check_files=False)
        with patch.object(runtime, "check_crew_ids", side_effect=Invalid("fixture failure")):
            with self.assertRaisesRegex(Invalid, "fixture failure"):
                runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())
            self.rule.mkdir()
            with self.assertRaisesRegex(Invalid, "is a directory, not the Chief Engineer's rule"):
                runtime.render(cfg, {})


class PrepareTests(unittest.TestCase):
    def setUp(self):
        # A matching bootstrap; test_a_stale_bootstrap_is_reported_and_refused_before_anything_changes checks one.
        bootstrap = patch.object(runtime, "require_bootstrap", return_value=None)
        bootstrap.start()
        self.addCleanup(bootstrap.stop)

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
            manifest.write_text(snapshot()[1])
            prepare = ["prepare", "--payload-manifest", str(manifest), *inputs, str(work / "stage"), str(work / "secrets"), "false"]
            plan = ["plan", "--payload-manifest", str(manifest), *inputs, str(work / "secrets"), "false", "no-systemd"]
            preview_tree = copy_payload(work / "root/subspace-setup-dry-run/bootstrap")
            preview = ["plan", "--bootstrap-preview", str(preview_tree), *inputs, "--payload-manifest", str(manifest),
                       str(work / "secrets"), "false", "no-systemd"]
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.object(engineer_install, "IDENTITY_ROOT", work), patch.object(engineer_install, "ROOT_UID", os.getuid()), \
                    patch.object(runtime, "require_bootstrap", side_effect=require_bootstrap), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(runtime.engineer_install, "check_identity", return_value=True), \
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
                self.assertTrue((work / "stage/engineer-sudo").exists())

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
                with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.object(engineer_install, "IDENTITY_ROOT", work), patch.object(engineer_install, "ROOT_UID", os.getuid()), \
                        patch.object(runtime, "readable_without_credentials", return_value=True), \
                        patch.object(runtime, "require_officer_tool_sources"), \
                        patch.object(engineer_install, "SUDOERS", sudoers), \
                        patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                        patch.object(engineer_install, "SUDO", (str(work / "absent-sudo"),)), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    (work / "sudoers.d").mkdir()
                    prepare = ["prepare", *inputs, str(work / "stage"), directory, "false"]
                    plan = ["plan", "--payload-manifest", str(work / "candidate"), *inputs, directory, "false", "no-systemd"]
                    runtime.main(prepare)
                    self.assertEqual("stock %sudo/%admin rules" in output.getvalue(), on)
                    output.truncate(0)
                    output.seek(0)
                    runtime.main(plan)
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
                self.assertEqual((work / "stage" / "engineer-sudo").exists(), on)
                staged = json.loads((work / "stage" / "extra-secrets.json").read_text())["engineer"]
                self.assertEqual(staged.get("remote", {}).get("irc-password"), "fixture-engineer-password" if on else None)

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
                    patch.object(engineer_install, "IDENTITY_ROOT", work), patch.object(engineer_install, "ROOT_UID", os.getuid()), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", work / "sudoers"), \
                    patch.object(engineer_install, "SUDOERS_D", drop_ins), \
                    patch.object(runtime.pwd, "getpwnam", lambda _user: stranger), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(Invalid, r"outside this fleet\. Resolve"):
                    runtime.main(["plan", *inputs, "", "false", "no-systemd"])
                self.assertEqual(rule.read_text(), RULE)
                with self.assertRaisesRegex(Invalid, "outside this fleet"):
                    runtime.main(["prepare", *inputs, str(work / "stage"), "", "false"])
                self.assertTrue(rule.exists(), "prepare relies on the earlier shell guard")
                with self.assertRaisesRegex(Invalid, "outside this fleet"):
                    engineer_install.guard_existing(runtime.STATE)
                self.assertFalse(rule.exists())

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
            plan = ["plan", *inputs, secrets, "false", "no-systemd"]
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
                    patch.object(engineer_install, "IDENTITY_ROOT", work), patch.object(engineer_install, "ROOT_UID", os.getuid()), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", sudoers), \
                    patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                    patch.object(runtime.installer_io, "BOOTSTRAP_CHECKOUT", bootstrap), \
                    patch.object(runtime.pwd, "getpwnam", lambda _user: account), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                # The installed modes, as a user other than root sees them: root's sudoers and identity records.
                sudoers.chmod(0o000)
                identity.chmod(0o000)  # 0700 and root's on a VM: unreadable either way.
                try:
                    runtime.main(plan)
                    self.assertIn("The real run checks ss-fleet-engineer", output.getvalue())
                    self.assertIn("The real run checks sudo configuration", output.getvalue())
                    self.assertIn("The real run checks the bootstrap", output.getvalue())
                    # A readable policy without the rule cannot show that it includes the directory: the plan says so.
                    sudoers.chmod(0o600)
                    runtime.main(plan)
                    self.assertIn(f"The real run proves that sudo's policy includes {work / 'sudoers.d'}, which a "
                                  "read-only plan cannot.", output.getvalue())
                    sudoers.chmod(0o000)
                    with self.assertRaisesRegex(Invalid, "Cannot read the registration"):
                        runtime.main(["prepare", *inputs, str(work / "stage"), secrets, "false"])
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
