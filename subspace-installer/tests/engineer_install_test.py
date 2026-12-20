#!/usr/bin/env python3
"""The Engineer's validated configuration, IRC credentials and service settings."""

import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer  # noqa: E402
import engineer_install  # noqa: E402
from policy_test import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid, validate  # noqa: E402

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

    def snapshot(self, cfg, previous, prune=False, directory=None, **options):
        return runtime.extra_snapshot(cfg, directory, {"engineer": previous} if previous is not None else {},
                                      prune, **options)["engineer"]

    def seed(self, saved):
        self.offer(saved)
        self.assertTrue(engineer_install.confirm_seed(saved, lambda *_: engineer_install.LocalSeed.MATCH))
        return saved

    def offer(self, saved):
        slot = engineer_install.Slot.from_json(saved["local"])
        engineer_install.offer_seed(saved, slot.identity["account"], engineer_install.password_hash(slot.password))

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
        seeded = self.seed(self.snapshot(self.local, {}, directory=self.secrets))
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
        supplied = self.seed(self.snapshot(self.local, {}, directory=self.secrets))
        generated = self.seed(self.snapshot(self.local, {}))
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
        seeded = self.seed(self.snapshot(self.local, {}))
        pruned = self.snapshot({**self.local, "engineer": None}, seeded, prune=True)
        self.assertEqual(pruned, seeded)
        self.assertEqual(self.snapshot(self.local, pruned), seeded)

    def test_pruned_remote_password_is_still_bound_to_its_old_endpoint(self):
        self.supply("fixture-remote-a-password")
        saved = self.snapshot(self.remote, {}, directory=self.secrets)
        pruned = self.snapshot({**self.remote, "engineer": None}, saved, prune=True)
        self.assertNotIn("remote", pruned)
        self.assertEqual(pruned["lastRemote"]["identity"], saved["remote"]["identity"])
        remote_b = {**self.remote, "irc": {**self.remote["irc"], "host": "other.example.com"}}
        with self.assertRaisesRegex(Invalid, "saved for the previous endpoint"):
            self.snapshot(remote_b, pruned, directory=self.secrets)
        self.supply("fixture-remote-b-password")
        self.assertEqual(self.snapshot(remote_b, pruned, directory=self.secrets)["remote"]["identity"]["host"],
                         "other.example.com")

    def test_package_failure_before_irc_render_allows_a_corrected_password(self):
        self.supply("fixture-typo-password")
        pending = self.snapshot(self.local, {}, directory=self.secrets)
        self.assertNotIn("seededLocalAccounts", pending)
        self.assertNotIn("offeredLocalAccounts", pending)
        self.supply("fixture-corrected-password")
        reprobe = unittest.mock.Mock(side_effect=AssertionError("no seed was offered"))
        corrected = self.snapshot(self.local, pending, directory=self.secrets, login_works=reprobe)
        self.assertEqual(corrected["local"]["irc-password"], "fixture-corrected-password")
        reprobe.assert_not_called()

    def test_render_without_activation_does_not_record_an_attempt(self):
        self.supply("fixture-typo-password")
        pending = self.snapshot(self.local, {}, directory=self.secrets)
        with patch.object(runtime, "write"), patch.object(runtime, "directory"), patch.object(runtime, "seed_attempt") as attempt:
            runtime.render_irc(self.local, {"engineer": pending})
        attempt.assert_not_called()
        self.assertNotIn("seededLocalAccounts", pending)
        self.assertNotIn("offeredLocalAccounts", pending)
        self.supply("fixture-corrected-password")
        corrected = self.snapshot(self.local, pending, directory=self.secrets)
        self.assertEqual(corrected["local"]["irc-password"], "fixture-corrected-password")
        self.assertNotIn("seededLocalAccounts", corrected)

    def test_compose_records_the_attempt_before_it_starts_ergo(self):
        with tempfile.TemporaryDirectory() as folder:
            etc = Path(folder)
            config = {"engineer": {"enabled": True, "account": "example-engineer"}, "irc": {"mode": "local"}}
            (etc / "fleet.json").write_text(json.dumps(config))
            (etc / "fleet.json").chmod(0o600)
            (etc / "irc").mkdir()
            (etc / "irc/source").write_text(str(etc / "source") + "\n")
            (etc / "irc/accounts.json").write_text(json.dumps([{"name": "example-engineer", "password": "fixture-seed"}]))
            order = []
            with patch.object(runtime, "ETC", etc), patch.object(runtime, "STATE", etc), patch.object(runtime, "directory"), \
                    patch.object(runtime, "write", side_effect=lambda *args, **kw: order.append((args, kw))), \
                    patch.object(runtime.os, "execvpe", side_effect=lambda *_: order.append("start")):
                runtime.compose(["up"])
            self.assertEqual(order, [((etc / "engineer-irc-attempts/example-engineer",
                                       engineer_install.password_hash("fixture-seed")),
                                      {"pending": False, "durable": True}), "start"])

    def test_interrupted_activation_reconciles_before_accepting_a_replacement(self):
        self.supply("fixture-seeded-password")
        pending = self.snapshot(self.local, {}, directory=self.secrets)
        self.offer(pending)
        self.assertNotIn("seededLocalAccounts", pending)
        before = json.dumps(pending)
        with self.assertRaisesRegex(Invalid, "Could not confirm"):
            engineer_install.confirm_seed(pending, lambda *_: engineer_install.LocalSeed.UNVERIFIED)
        self.assertEqual(json.dumps(pending), before)
        self.supply("fixture-replacement-password")
        with self.assertRaisesRegex(Invalid, "Change the password in Ergo.*choose a new engineer.account"):
            self.snapshot(self.local, pending, directory=self.secrets,
                          login_works=lambda *_: engineer_install.LocalSeed.UNVERIFIED)
        absent = self.snapshot(self.local, pending, directory=self.secrets,
                               login_works=lambda *_: engineer_install.LocalSeed.ABSENT)
        self.assertEqual(absent["local"]["irc-password"], "fixture-replacement-password")
        self.assertNotIn("seededLocalAccounts", absent)
        plan = io.StringIO()
        with contextlib.redirect_stdout(plan):
            self.assertEqual(self.snapshot(self.local, pending, directory=self.secrets, planning=True), {})
        self.assertIn("real run reconciles", plan.getvalue())
        corrected = self.snapshot(self.local, pending, directory=self.secrets,
                                  login_works=lambda *_: engineer_install.LocalSeed.MATCH)
        self.assertNotIn("seededLocalAccounts", corrected)
        self.seed(corrected)
        self.assertIn("example-engineer", corrected["seededLocalAccounts"])

    def test_local_to_remote_to_local_refuses_the_leftover_remote_password_then_restores_local(self):
        self.supply("fixture-local-password")
        local = self.seed(self.snapshot(self.local, {}, directory=self.secrets))
        self.supply("fixture-remote-password")
        remote = self.snapshot(self.remote, local, directory=self.secrets)
        self.assertEqual(remote["local"], local["local"])
        self.assertEqual(engineer_install.cached_password(self.remote, remote), "fixture-remote-password")
        login = unittest.mock.Mock()
        with self.assertRaisesRegex(Invalid, "belongs to remote IRC"):
            self.snapshot(self.local, remote, directory=self.secrets, login_works=login)
        login.assert_not_called()
        (self.secrets / "fleet-engineer/irc-password").unlink()
        restored = self.snapshot(self.local, remote, directory=self.secrets)
        self.assertEqual(restored["remote"], remote["remote"])
        self.assertEqual(engineer_install.cached_password(self.local, restored), "fixture-local-password")
        pruned = self.snapshot({**self.local, "engineer": None}, restored, prune=True)
        self.assertEqual(set(pruned), {"localPasswordHashes", "seededLocalAccounts", "offeredLocalAccounts", "lastRemote"})
        self.supply("fixture-remote-password")
        with self.assertRaisesRegex(Invalid, "belongs to remote IRC"):
            self.snapshot(self.local, pruned, directory=self.secrets)

    def test_password_probe_uses_the_installed_loopback_endpoint_and_does_not_join(self):
        live = enabled({**LOCAL_IRC, "port": 6700})
        with patch.object(runtime.installer_io, "run", return_value=subprocess.CompletedProcess([], 0)), \
                patch.object(runtime, "local_ergo_account_absent", return_value=False), \
                patch.object(runtime.irc_client, "server_socket") as transport, patch.object(runtime.irc_client, "IRC") as client:
            probe = runtime.local_seed_probe(live, "#example-fleet-repairs")
            self.assertIs(probe("example-engineer", "fixture-rotated"), engineer_install.LocalSeed.MATCH)
            settings = transport.call_args.args[0]
            self.assertEqual((settings.host, settings.port, settings.tls), ("127.0.0.1", 6700, False))
            self.assertEqual(client.return_value.authenticate.call_args.args[:2], ("example-engineer", "fixture-rotated"))
            client.return_value.register.assert_not_called()
            client.return_value.send.assert_not_called()
            probe = runtime.local_seed_probe(self.remote, "#example-fleet-repairs")
            self.assertIs(probe("example-engineer", "fixture-rotated"), engineer_install.LocalSeed.UNVERIFIED)
            transport.assert_called_once()

    def test_interrupted_irc_checks_even_a_stopped_ergo_volume(self):
        volume = "subspace-fleet-irc_irc-data"
        with tempfile.TemporaryDirectory() as folder:
            record = {"Name": volume, "Driver": "local", "Mountpoint": folder,
                      "Labels": {"com.docker.compose.project": "subspace-fleet-irc", "com.docker.compose.volume": "irc-data"}}
            database = Path(folder) / "ircd.db"

            def absent():
                answers = [subprocess.CompletedProcess([], 0, volume + "\n"),
                           subprocess.CompletedProcess([], 0, json.dumps([record]))]
                with patch.object(runtime.installer_io, "run", side_effect=answers):
                    return runtime.local_ergo_account_absent("example-engineer")

            self.assertTrue(absent(), "the volume has never initialised a database")

            def command(*parts):
                return f"*{len(parts)}\r\n" + "".join(f"${len(part)}\r\n{part}\r\n" for part in parts)

            key = "account.credentials example-engineer"
            seeded = command("set", key, "{}")
            database.write_bytes(seeded.encode())
            self.assertFalse(absent(), "the account was seeded before the service failed")
            database.write_bytes((seeded + command("del", key)).encode())
            self.assertTrue(absent())
            database.write_bytes(seeded.encode()[:-1])
            self.assertFalse(absent(), "a partial write cannot prove absence")

    def test_nonroot_plan_distinguishes_an_unreadable_cache_from_no_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "extra-secrets.json"
            self.assertEqual(runtime.credential_cache(path, planning=True), ({}, False))
            path.write_text("{}")
            with patch.object(runtime.os, "geteuid", return_value=1000), patch.object(runtime.os, "access", return_value=False):
                self.assertEqual(runtime.credential_cache(path, planning=True), ({}, True))
        output = io.StringIO()
        self.supply("fixture-remote-password")
        with contextlib.redirect_stdout(output):
            self.assertEqual(self.snapshot(self.remote, {}, directory=self.secrets, planning=True, cache_deferred=True), {})
        self.assertIn("protected credential cache", output.getvalue())
        self.supply("x" * 300)
        with self.assertRaisesRegex(Invalid, "engineer IRC password"):
            self.snapshot(self.remote, {}, directory=self.secrets, planning=True, cache_deferred=True)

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
        second = self.seed(self.snapshot(renamed, first, directory=self.secrets))
        self.assertEqual(second["local"]["irc-password"], first["local"]["irc-password"])
        self.assertFalse(second["local"]["generated"])
        self.assertEqual(self.snapshot(renamed, second, directory=self.secrets), second)
        self.supply("fixture-second-local-password")
        with self.assertRaisesRegex(Invalid, "Change the password in Ergo.*choose a new engineer.account"):
            self.snapshot(renamed, second, directory=self.secrets,
                          login_works=lambda *_: engineer_install.LocalSeed.UNVERIFIED)
        login = unittest.mock.Mock(return_value=engineer_install.LocalSeed.MATCH)
        changed = self.snapshot(renamed, second, directory=self.secrets, login_works=login)
        login.assert_called_once_with("renamed-engineer", "fixture-second-local-password")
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

if __name__ == "__main__":
    unittest.main()
