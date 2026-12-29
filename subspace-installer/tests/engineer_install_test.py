#!/usr/bin/env python3
"""The Engineer's validated configuration, IRC credentials and service settings."""

import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer  # noqa: E402
import engineer_model  # noqa: E402
from engineer_credentials import EngineerCredentials  # noqa: E402
from engineer_model import ENGINEER_USER, MODEL_AGENT, MODEL_STEPS
from fleet_proxy import PROXY_KEY_ENV
import engineer_install  # noqa: E402
from fleet_validate import ERGO_SERVICE_NAMES  # noqa: E402
from fixture import firewall_names, firewall_users
import host_capabilities  # noqa: E402
import people
from policy_test import example_config, extra_snapshot, officer_secrets  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid, validate  # noqa: E402

UNIT_FIXTURE = {"owner": (990, 990), "memory_mib": 4096, "kernel": "6.1"}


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


def setUpModule():
    for module, attribute in ((people, "REGISTRY_OWNER"), (runtime.engineer_grant, "OWNER")):
        owner = patch.object(module, attribute, os.getuid())
        owner.start()
        unittest.addModuleCleanup(owner.stop)


class ConfigTests(unittest.TestCase):
    def test_off_by_default_and_validated_when_on(self):
        self.assertIsNone(validate(example_config(), officer_secrets(), check_files=False)["engineer"])
        self.assertEqual(enabled()["engineer"], {
            "account": "example-engineer", "channel": "#example-fleet-starbase", "checkIntervalSeconds": 300,
            "model": {"family": "claude", "model": "claude-opus-5-6", "effort": "xhigh"},
            "deploymentRepository": None, "requestAccounts": [], "requestUsers": frozenset()})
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

    def test_local_engineer_cannot_claim_ergo_service_names(self):
        for account in ERGO_SERVICE_NAMES:
            with self.subTest(account=account), self.assertRaisesRegex(Invalid, "reserved Ergo service name"):
                enabled(LOCAL_IRC, account=account)
        self.assertEqual(enabled(account="nickserv")["engineer"]["account"], "nickserv",
                         "the local Ergo denylist does not choose names on remote IRC")

    def test_the_engineers_model_errors_name_the_provider_prefix(self):
        for model, message in (
                ("claude-proxy/gpt-6.2-sol", r"^The engineer model claude-proxy/gpt-6\.2-sol names the wrong provider: "
                                             r".* Use openai-proxy/gpt-6\.2-sol\.$"),
                ("openai-proxy/gpt-6.2-sol#max",
                 r"^Reasoning effort 'max' is not available for the engineer model openai-proxy/gpt-6\.2-sol, which "
                 r"offers low, medium, high, xhigh\.$"),
                ("anthropic/claude-opus-5-6",
                 r"^The engineer model must name the claude-proxy or openai-proxy provider\.$"),
                (5, r"^Give the engineer model as provider/model with an optional #effort\.$")):
            with self.subTest(model=model), self.assertRaisesRegex(Invalid, message):
                enabled(model=model)
        self.assertEqual(enabled(model="openai-proxy/gpt-6.2-sol#high")["engineer"]["model"],
                         {"family": "codex", "model": "gpt-6.2-sol", "effort": "high"})

    def test_the_engineers_model_needs_a_signed_in_account_like_an_officers(self):
        cfg = enabled(model="openai-proxy/gpt-6.2-sol#high")
        self.assertEqual(runtime.unserved_models({**cfg, "engineer": None}, {"claude"}), [])
        self.assertEqual(runtime.unserved_models(cfg, {"claude"}), [("the Chief Engineer", "gpt-6.2-sol", "codex")])
        self.assertEqual(runtime.unserved_models(cfg, {"claude", "codex"}), [])
        self.assertEqual(runtime.unserved_models(cfg, set()), [], "nothing is checked before the first sign-in")
        message = runtime.unserved_message(runtime.unserved_models(cfg, {"claude"}), {"claude"})
        self.assertIn("cannot serve gpt-6.2-sol (codex account), the model of the Chief Engineer", message)
        line = runtime.models_line(cfg)
        self.assertIn("; the Chief Engineer on gpt-6.2-sol at high effort.", line)
        self.assertTrue(line.endswith("The model proxy needs a claude and a codex account for them."), line)
        self.assertNotIn("Chief Engineer", runtime.models_line({**cfg, "engineer": None}))
        # In the default fleet the Engineer shares the captain's model, and the line keeps them apart.
        self.assertEqual(runtime.models_line(enabled()),
                         "Models: atlas on claude-fable-5-2 at high effort; ouzel and the Chief Engineer "
                         "on claude-opus-5-6 at xhigh effort. The model proxy needs a claude account for them.")

    def test_request_accounts_must_be_unique_people_with_fleet_access(self):
        # Kept as given, like irc.allowedAccounts, and compared without case, as IRC compares accounts.
        self.assertEqual(enabled(requestAccounts=["Operator"])["engineer"]["requestAccounts"], ["Operator"])
        for names, message in ((["Operator", "operator"], r"^Engineer request accounts must be unique\.$"),
                               (["bad account"], r"^Invalid engineer request account\.$"),
                               (["operator"] * 51, r"^List up to 50 engineer request accounts\.$"),
                               (["unlisted"], "irc.allowedAccounts"),
                               (["example-ouzel"], "must name people"), (["example-engineer"], "must name people")):
            with self.subTest(names=names), self.assertRaisesRegex(Invalid, message):
                enabled(requestAccounts=names)

        for name in ("ircop", "example-medical"):
            with self.subTest(reserved=name), self.assertRaisesRegex(Invalid, "must name people"):
                config = example_config()
                config["irc"] = LOCAL_IRC
                config["medical"]["enabled"] = True
                config["engineer"] = {"enabled": True, "account": "example-engineer", "requestAccounts": [name]}
                validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"},
                         check_files=False)

        with self.subTest(permissions="subspace"):
            config = example_config()
            config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
            config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
            config["irc"].update(mode="remote", host="irc.example.test", permissionSource="subspace")
            config["irc"].pop("allowedAccounts")
            config["irc"].pop("compose", None)
            config["engineer"] = {"enabled": True, "account": "example-engineer", "requestAccounts": ["unlisted"]}
            cfg = validate(config, officer_secrets(), check_files=False)
            self.assertEqual(cfg["engineer"]["requestAccounts"], ["unlisted"])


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

    def snapshot(self, cfg, previous=None, *, prune=False, supplied=False, installed=None):
        return extra_snapshot(cfg, self.secrets if supplied else None, {"engineer": previous or {}}, prune,
                                      installed)["engineer"]

    def test_local_passwords_survive_prune_disabling_and_switching_accounts(self):
        first = self.snapshot(self.local)
        password = EngineerCredentials.load(first).password(self.local)
        disabled = self.snapshot({**self.local, "engineer": None}, first, prune=True)
        self.assertEqual(disabled, first)
        other = enabled(LOCAL_IRC, account="other-engineer")
        second = self.snapshot(other, disabled, prune=True)
        self.assertNotEqual(EngineerCredentials.load(second).password(other), password)
        restored = self.snapshot(self.local, second, prune=True)
        self.assertEqual(restored, second)
        self.assertEqual(EngineerCredentials.load(restored).password(self.local), password)

    def test_switching_back_from_remote_restores_the_local_password(self):
        local = self.snapshot(self.local)
        self.supply("fixture-remote-password")
        remote = self.snapshot(self.remote, local, supplied=True)
        restored = self.snapshot(self.local, remote)
        self.assertEqual(restored, remote)
        password = EngineerCredentials.load(local).password(self.local)
        self.assertEqual(EngineerCredentials.load(restored).password(self.local), password)
        self.assertEqual(self.snapshot(self.remote, restored), remote)

    def test_local_file_is_refused_even_when_there_is_no_cached_password(self):
        self.supply("fixture-supplied-password")
        for previous in ({}, self.snapshot(self.local)):
            with self.subTest(cached=bool(previous)), self.assertRaisesRegex(
                    Invalid, "installer manages.*Remove fleet-engineer/irc-password.*choose a new engineer.account"):
                self.snapshot(self.local, previous, supplied=True)

    def test_remote_requires_a_supplied_or_identity_matched_password(self):
        with self.assertRaisesRegex(Invalid, "Supply fleet-engineer/irc-password"):
            self.snapshot(self.remote)
        self.supply("fixture-remote-password")
        saved = self.snapshot(self.remote, supplied=True)
        self.assertEqual(self.snapshot(self.remote, saved), saved)
        self.assertEqual(EngineerCredentials.load(saved).password(self.remote), "fixture-remote-password")
        pruned = self.snapshot({**self.remote, "engineer": None}, saved, prune=True)
        self.assertEqual(pruned, {"lastRemote": {**saved["lastRemote"], "password": None}})
        with self.assertRaisesRegex(Invalid, "Supply fleet-engineer/irc-password"):
            self.snapshot(self.remote, pruned)
        self.assertEqual(self.snapshot(self.remote, pruned, supplied=True), saved)
        other = {**self.remote, "irc": {**self.remote["irc"], "host": "other.example.com"}}
        moved = {**self.remote, "irc": {**self.remote["irc"], "port": 6700}}
        renamed = {**self.remote, "engineer": {**self.remote["engineer"], "account": "other-engineer"}}
        for variant in (other, moved, renamed):
            with self.assertRaisesRegex(Invalid, "Supply fleet-engineer/irc-password"):
                self.snapshot(variant, saved)
            with self.assertRaisesRegex(Invalid, "saved for the previous endpoint"):
                self.snapshot(variant, pruned, supplied=True)
        self.supply("fixture-other-password")
        self.assertEqual(EngineerCredentials.load(self.snapshot(other, pruned, supplied=True)).password(other),
                         "fixture-other-password")

    def test_an_old_local_password_is_never_used_for_remote_irc(self):
        local = self.snapshot(self.local)
        other = enabled(LOCAL_IRC, account="other-engineer")
        local = self.snapshot(other, local, prune=True)
        self.supply(EngineerCredentials.load(local).password(self.local))
        with self.assertRaisesRegex(Invalid, "password was used on local IRC"):
            self.snapshot(self.remote, local, prune=True, supplied=True)

    def test_unreadable_cache_is_deferred_but_a_supplied_file_is_still_validated(self):
        path = self.secrets.parent / "extra-secrets.json"
        self.assertEqual(runtime.read_protected_cache(path), {})
        path.write_text("{}")
        path.chmod(0o600)
        with patch.object(runtime.installer_io, "ROOT_UID", os.getuid()), \
                patch.object(runtime.os, "geteuid", return_value=1000), \
                patch.object(runtime.os, "open", side_effect=PermissionError):
            with self.assertRaisesRegex(runtime.installer_io.Deferred, "real run checks: Cannot read the protected"):
                runtime.read_protected_cache(path)
        # main prints the deferral and passes None: nothing cached is resolved, but a supplied file is still checked.
        self.assertEqual(extra_snapshot(self.remote, None, {}, False, deferred=True)["engineer"], {})
        self.supply("x" * 300)
        with self.assertRaisesRegex(Invalid, "engineer IRC password"):
            extra_snapshot(self.remote, self.secrets, {}, False, deferred=True)

    def test_invalid_cached_credentials_raise_invalid(self):
        self.supply("fixture-remote-password")
        saved = self.snapshot(self.remote, supplied=True)
        last = saved["lastRemote"]
        identity = last["identity"]
        for record in ([], {"localPasswords": []}, {"localPasswords": {"example-engineer": "bad"}},
                       {"lastRemote": None}, {"lastRemote": {"identity": identity}},
                       {"lastRemote": {**last, "identity": {**identity, "port": True}}},
                       {"lastRemote": {**last, "digest": "0" * 64}}):
            with self.subTest(fields=type(record)), self.assertRaisesRegex(Invalid, "Invalid Chief Engineer credential cache"):
                extra_snapshot(self.remote, None, {"engineer": record}, False)

    def test_retired_local_names_cannot_be_claimed_even_with_engineer_off_and_pruning(self):
        cached = self.snapshot(self.local)
        account = self.local["engineer"]["account"]
        off = {**self.local, "engineer": None}
        local = off["irc"]
        for role, settings in (
                ("officer", {"members": [{**off["members"][0], "account": account.upper()}, *off["members"][1:]]}),
                ("human", {"irc": {**local, "allowedAccounts": [account]}}),
                ("operator", {"irc": {**local, "compose": {**local["compose"], "operator": account}}}),
                ("medical", {"medical": {"account": account}})):
            with self.subTest(role=role), self.assertRaisesRegex(Invalid, "Local IRC accounts reserved for the Chief Engineer"):
                self.snapshot({**off, **settings}, cached, prune=True)
        remote = {**self.remote, "engineer": None,
                  "irc": {**self.remote["irc"], "allowedAccounts": [account]}}
        self.assertEqual(self.snapshot(remote, cached, prune=True), cached)

    def test_a_first_claim_of_a_name_the_installed_fleet_holds_is_refused(self):
        # The medical ship's account, retired in the same upgrade, still holds its password on the local server.
        installed = {"irc": {**LOCAL_IRC, "compose": {"operator": "ircop", "ref": "0" * 40}}, "officerNames": "plain",
                     "rearAdmiral": {"id": "atlas", "account": "atlas"}, "captains": [{"id": "ouzel"}],
                     "medical": {"enabled": True, "account": "example-medical"}}
        claims = runtime.installed_irc_claims(installed)
        self.assertEqual(claims, {"atlas", "ouzel", "example-medical", "ircop",
                                  *(name.lower() for name in LOCAL_IRC["allowedAccounts"])})
        self.assertEqual(runtime.installed_irc_claims({**installed, "irc": self.remote["irc"]}), set())
        self.assertEqual(runtime.installed_irc_claims(None), set(), "nothing installed")
        # A shape the installer never writes is refused, never read as no claims: a prefixed officer without an
        # account, or an irc section that is not one.
        for broken in ({**installed, "officerNames": "prefixed"}, {"irc": "broken"},
                       {**installed, "irc": {**installed["irc"], "allowedAccounts": "operator"}},
                       {**installed, "irc": {**installed["irc"], "allowedAccounts": ["not a name"]}},
                       {**installed, "irc": {**installed["irc"], "allowedAccounts": []}},
                       {**installed, "irc": {**installed["irc"],
                                             "allowedAccounts": [f"example-human-{n}" for n in range(51)]}},
                       # Plain names, which the installer never writes with an account other than the ID.
                       {**installed, "rearAdmiral": {"id": "atlas", "account": "example-atlas"}},
                       {**installed, "irc": {key: value for key, value in installed["irc"].items()
                                             if key != "allowedAccounts"}},
                       {**installed, "irc": {**installed["irc"], "mode": "unknown"}},
                       {**installed, "medical": {"enabled": "false"}},
                       {**installed, "captains": {}}):
            with self.subTest(broken=broken), self.assertRaisesRegex(Invalid, "does not say which local IRC accounts"):
                runtime.installed_irc_claims(broken)
        medical = enabled(LOCAL_IRC, account="example-medical")
        with self.assertRaisesRegex(Invalid, "already held by another account of this fleet. Choose an unused"):
            self.snapshot(medical, installed=installed)
        # A name the Engineer already holds keeps its password, whatever the installed fleet says.
        held = self.snapshot(medical)
        self.assertEqual(self.snapshot(medical, held, installed=installed), held)
        # Remote IRC has its own accounts.
        self.supply("fixture-remote-password")
        self.snapshot(enabled(account="example-medical"), supplied=True, installed=installed)
        # The claims are read only to decide a first local claim: a malformed installed roster stays fatal there,
        # and never blocks an upgrade with the Engineer off, or one keeping a name the Engineer already holds.
        broken = {**installed, "captains": {}}
        with self.assertRaisesRegex(Invalid, "does not say which local IRC accounts"):
            self.snapshot(medical, installed=broken)
        self.assertEqual(self.snapshot({**medical, "engineer": None}, installed=broken), {})
        self.assertEqual(self.snapshot(medical, held, installed=broken), held)

    def test_installed_config_distinguishes_absence_unreadability_and_json_null(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "fleet.json"
            self.assertIsNone(runtime.installed_fleet_config(path))
            path.write_text("null")
            path.chmod(0o600)
            with self.assertRaisesRegex(Invalid, "installed fleet.json must be an object"):
                runtime.installed_fleet_config(path)
            with patch.object(runtime, "open_json", side_effect=PermissionError):
                for uid, expected in ((0, Invalid), (1000, runtime.installer_io.Deferred)):
                    with patch.object(os, "geteuid", return_value=uid), \
                            self.assertRaisesRegex(expected, "Cannot read the installed fleet.json") as caught:
                        runtime.installed_fleet_config(path)
                    self.assertIs(type(caught.exception), expected)
            path.write_text('{"irc":{"mode":"remote"}}')
            self.assertEqual(runtime.installed_fleet_config(path), {"irc": {"mode": "remote"}})

    def test_a_name_a_render_provisioned_is_never_a_first_claim(self):
        cfg = enabled(LOCAL_IRC, account="example-retired")
        with self.assertRaisesRegex(Invalid, "already held by another account of this fleet"):
            extra_snapshot(cfg, None, {"engineer": {}, "provisionedLocalAccounts": ["example-retired"]},
                                   False)
        held = self.snapshot(cfg)
        kept = extra_snapshot(cfg, None, {"engineer": held, "provisionedLocalAccounts": ["example-retired"]},
                                      True)
        self.assertEqual((kept["engineer"], kept["provisionedLocalAccounts"]), (held, ["example-retired"]),
                         "a name the Engineer holds keeps its password, and pruning keeps the record")
        for bad in ("example", ["Upper"], [7], ["two words"]):
            with self.subTest(bad=bad), self.assertRaisesRegex(Invalid, "Invalid provisioned local IRC accounts"):
                extra_snapshot(cfg, None, {"provisionedLocalAccounts": bad}, False)

    def test_a_persisted_null_engineer_entry_is_refused_not_deferred(self):
        for cfg in (self.local, {**self.local, "engineer": None}):
            with self.subTest(on=bool(cfg["engineer"])), \
                    self.assertRaisesRegex(Invalid, "Invalid Chief Engineer credential cache"):
                extra_snapshot(cfg, None, {"engineer": None}, False)
        self.assertEqual(extra_snapshot(self.local, None, {}, False, deferred=True)["engineer"], {}, "a deferral")

    def test_a_supplied_local_password_is_refused_with_the_engineer_on_or_off(self):
        self.supply("fixture-local-password")
        for cfg in (self.local, {**self.local, "engineer": None}):
            with self.subTest(on=bool(cfg["engineer"])), \
                    self.assertRaisesRegex(Invalid, "The installer manages the local Chief Engineer password"):
                self.snapshot(cfg, supplied=True)
        # Remote IRC reads the file only while the Engineer is on.
        self.assertEqual(self.snapshot({**self.remote, "engineer": None}, supplied=True), {})

    def test_bad_cache_metadata_is_rejected_before_deferral_and_after_open(self):
        path = self.secrets.parent / "extra-secrets.json"
        path.write_text("{}")
        with patch.object(runtime.os, "geteuid", return_value=1000), \
                patch.object(runtime.installer_io, "ROOT_UID", os.getuid()):
            path.chmod(0o644)
            with patch.object(runtime.os, "open") as open_cache, self.assertRaisesRegex(Invalid, "mode 0600 or 0400"):
                runtime.read_protected_cache(path)
            open_cache.assert_not_called()
            path.chmod(0o600)
            info = path.stat()
            raced = SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid + 1)
            with patch.object(runtime.os, "fstat", return_value=raced), \
                    patch.object(runtime.json, "load") as parse, self.assertRaisesRegex(Invalid, "root-owned regular"):
                runtime.read_protected_cache(path)
            parse.assert_not_called()


class SettingsTests(unittest.TestCase):
    def test_units_run_unsandboxed_and_independent_with_a_daily_check(self):
        home = Path("/var/lib/subspace-fleet/engineer")
        files = engineer_install.unit_files(home, Path("/srv/example/etc"), Path("/opt/subspace-fleet"), **UNIT_FIXTURE)
        self.assertIn("engineer_auto.py daily", files[engineer_install.DAILY_CHECK])
        self.assertIn("TimeoutStartSec=10min", files[engineer_install.FOLLOW])
        self.assertIn("engineer_auto.py follow", files[engineer_install.FOLLOW])
        self.assertEqual(set(files), {engineer_install.FOLLOW, engineer_install.FOLLOW_TIMER, "subspace-fleet-engineer.service", "subspace-fleet-engineer-daily.service",
                                      "subspace-fleet-engineer-daily.timer", "subspace-fleet-engineer-model.service",
                                      "subspace-fleet-engineer-survey.service", "subspace-fleet-engineer-update.service"})
        service, daily, timer = (files[name] for name in ("subspace-fleet-engineer.service",
                                                           "subspace-fleet-engineer-daily.service",
                                                           "subspace-fleet-engineer-daily.timer"))
        self.assertIn("ExecStart=/usr/bin/python3 /opt/subspace-fleet/lib/engineer.py run "
                      "--config /srv/example/etc/engineer.json", service.splitlines())
        for line in ("User=ss-fleet-engineer", "Restart=always", "WantedBy=multi-user.target",
                     "StartLimitIntervalSec=0", f"WorkingDirectory={home}"):
            self.assertIn(line, service.splitlines())
        worker = files["subspace-fleet-engineer-model.service"]
        survey = files["subspace-fleet-engineer-survey.service"]
        for unit in (service, daily, worker):
            # Nothing that waits for or stops with another fleet service, nor a sandbox that would stop sudo; the
            # daily check only asks for optional work; it neither waits for it nor requires it.
            self.assertNotRegex(unit.replace("Wants=subspace-fleet-engineer-survey.service\n", "")
                                .replace("Wants=subspace-fleet-engineer-update.service\n", ""),
                                r"(?m)^(After|Requires|BindsTo|PartOf|Requisite|Wants)=")
            self.assertNotRegex(unit, r"NoNewPrivileges|CapabilityBoundingSet|RestrictSUIDSGID|ProtectSystem|"
                                      r"PrivateDevices|SystemCallFilter|LogNamespace")
            self.assertNotIn("LoadCredential", unit)
        self.assertIn("RuntimeDirectory=subspace-fleet-engineer", service.splitlines())
        self.assertNotIn("RuntimeDirectory=", daily)
        self.assertNotIn("RuntimeDirectory=", worker)
        self.assertIn("Restart=always", worker.splitlines())
        self.assertIn("engineer.py model-worker --config /srv/example/etc/engineer.json", worker)
        self.assertIn("engineer.py check --config", daily)
        self.assertIn("Wants=subspace-fleet-engineer-survey.service", daily.splitlines())
        self.assertNotIn("Wants=subspace-fleet-engineer-update.service", daily.splitlines())
        self.assertIn("ExecStart=/usr/bin/python3 -B /opt/subspace-fleet/lib/engineer_survey.py "
                      "/srv/example/etc/engineer.json", survey.splitlines())
        # The optional survey is never enabled, so activation leaves it to install.sh's start after the cutover.
        self.assertTrue({"Type=oneshot", "Wants=network-online.target",
                         "After=network-online.target docker.service"} <= set(survey.splitlines()))
        self.assertIn(f"TimeoutStartSec={engineer_install.SURVEY_START_TIMEOUT}", survey.splitlines())
        self.assertGreater(engineer_install.SURVEY_START_TIMEOUT, 600)
        self.assertNotIn("[Install]", survey)
        self.assertNotIn("Restart=always", survey)
        self.assertNotRegex(survey, r"NoNewPrivileges|ProtectSystem|LoadCredential")
        self.assertTrue({"OnCalendar=daily", "Persistent=true", "WantedBy=timers.target"} <= set(timer.splitlines()))

    def test_update_unit_is_gated_and_does_not_load_unused_credentials(self):
        files = engineer_install.unit_files(Path("/var/lib/example"), Path("/etc/example"), Path("/opt/example"), **UNIT_FIXTURE)
        lines = files["subspace-fleet-engineer-update.service"].splitlines()
        self.assertNotIn("After=subspace-fleet-engineer-survey.service", lines)
        self.assertIn("ExecCondition=/usr/bin/python3 -B /opt/example/lib/engineer_update_entry.py --app /opt/example", lines)
        self.assertIn("TimeoutStartSec=1200", lines)
        self.assertIn("ExecStart=/usr/bin/python3 -B /opt/example/lib/engineer_update_runner.py check --config "
                      "/etc/example/engineer.json", lines)
        for name in ("engineer-forge-token", "engineer-decisions-key"):
            self.assertNotIn(name, files["subspace-fleet-engineer-update.service"])
        self.assertFalse(any("LoadCredential=" in unit for name, unit in files.items() if not name.endswith("update.service")))
        self.assertNotIn("[Install]", lines)

    def test_pair_scratch_is_shared_size_capped_and_only_required_when_enabled(self):
        render = lambda memory, kernel: engineer_install.unit_files(
            Path("/var/lib/example"), Path("/etc/example"), Path("/opt/example"),
            owner=(990, 991), memory_mib=memory, kernel=kernel)
        files = render(4096, "6.1.0-debian")
        self.assertNotIn(engineer_model.ENGINEER_PAIR_MOUNT, files)
        self.assertNotIn("RequiresMountsFor", files[engineer_model.UPDATE])
        with patch.object(engineer_install, "UPDATE_ENABLED", True):
            mount = render(4096, "6.1.0-debian")[engineer_model.ENGINEER_PAIR_MOUNT]
            files = render(65536, "6.8.0-ubuntu")
        self.assertIn(f"Where={engineer_model.UPDATE_SCRATCH}\n", mount)
        self.assertIn("Options=mode=0750,uid=990,gid=991,size=1024M,nr_inodes=262144,nosuid,nodev\n", mount)
        self.assertIn("StopWhenUnneeded=yes\n", mount)
        self.assertNotIn("[Install]", mount)
        mount, unit = (files[name] for name in (engineer_model.ENGINEER_PAIR_MOUNT, engineer_model.UPDATE))
        self.assertIn("Options=mode=0750,uid=990,gid=991,size=8192M,nr_inodes=2097152,nosuid,nodev,noswap\n", mount)
        self.assertIn(f"SupplementaryGroups={engineer_model.ENGINEER_CHECK_GROUP}\n", unit)
        self.assertIn(f"RequiresMountsFor={engineer_model.UPDATE_SCRATCH}\n", unit)
        self.assertIn(f"After={engineer_model.SURVEY}\n", unit)
        self.assertIn("MemoryMax=4096M\nMemorySwapMax=0\n", unit)
        self.assertNotIn("TemporaryFileSystem", unit)

    def test_update_network_and_credentials_require_the_gate_and_explicit_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            etc = Path(directory)
            (etc / "engineer").mkdir(mode=0o700)
            decisions = {"baseUrl": "https://example.test/", "projectId": "00000000-0000-4000-8000-000000000001",
                         "assigneeId": "00000000-0000-4000-8000-000000000002", "agentName": "Fixture", "agentModel": "Fixture"}
            local = {**decisions, "baseUrl": "http://127.0.0.1:3100"}
            self.assertEqual(engineer_install.decisions_options(local), local)
            for host in ("localhost", "example.test"):
                with self.assertRaises(Invalid):
                    engineer_install.decisions_options({**local, "baseUrl": f"http://{host}:3100"})
            cfg = enabled(LOCAL_IRC, decisions=decisions, update={"networkNamespace": "fixture",
                          "dnsResolvers": ["192.0.2.53", "2001:db8::53"], "loadForgeToken": True,
                          "forgeRepositories": ["example-org/fork"], "loadDecisionsKey": True})
            options = cfg["engineer"]["update"]
            self.assertEqual(cfg["engineer"]["decisions"], {**decisions, "baseUrl": "https://example.test"})
            settings = engineer_install.settings(cfg, home=etc, irc={}, units=[], etc=etc, app=Path("/opt/example"),
                                                 bootstrap=etc, stargate_checkout=etc, session_model={})
            self.assertEqual(settings["decisions"], cfg["engineer"]["decisions"])
            self.assertEqual(settings["publication"], {"mode": "token", "repositories": ["example-org/fork"]})
            render = lambda: engineer_install.unit_files(etc, etc, Path("/opt/example"), update=options, **UNIT_FIXTURE)
            dormant = render()[engineer_model.UPDATE]
            self.assertIn("PrivateNetwork=yes", dormant)
            self.assertNotRegex(dormant, "NetworkNamespacePath|LoadCredential")
            with patch.object(engineer_install, "UPDATE_ENABLED", True), \
                    patch.object(engineer_install.installer_io, "ROOT_UID", os.getuid()):
                with self.assertRaisesRegex(Invalid, "missing"):
                    render()
                files = {engineer_model.FORGE_CREDENTIAL: engineer_model.FORGE_CREDENTIAL,
                         engineer_model.DECISIONS_CREDENTIAL: "api-key", engineer_model.DECISIONS_CERTIFICATE: "api-cert.pem"}
                for file in files.values():
                    path = etc / "engineer" / file
                    path.write_text("fixture credential\n")
                    path.chmod(0o400)
                units = render()
                for name, file in files.items():
                    self.assertIn(f"LoadCredential={name}:{etc}/engineer/{file}\n", units[engineer_model.UPDATE])
                    self.assertTrue(all(name not in text for unit, text in units.items() if unit != engineer_model.UPDATE))
                self.assertIn("NetworkNamespacePath=/run/netns/fixture\n", units[engineer_model.UPDATE])
                self.assertIn("IPAddressDeny=any\n", units[engineer_model.UPDATE])
                self.assertIn("IPAddressAllow=192.0.2.53\nIPAddressAllow=2001:db8::53\n", units[engineer_model.UPDATE])
                path.chmod(0o644)
                with self.assertRaisesRegex(Invalid, "mode 0400 or 0600"):
                    render()
        for value in ({"dnsResolvers": ["192.0.2.53"]}, {"networkNamespace": "fixture"},
                      {"networkNamespace": "../host", "dnsResolvers": ["192.0.2.53"]},
                      {"networkNamespace": "fixture", "dnsResolvers": ["192.0.2.0/24"]},
                      {"networkNamespace": "fixture", "dnsResolvers": ["fe80::53%fixture"]}):
            with self.subTest(value=value), self.assertRaises(Invalid):
                enabled(LOCAL_IRC, update=value)

    def test_publication_supports_two_forks_and_a_deployment_repository(self):
        repos = ["example-org/desktop", "example-org/gateway", "example-org/operations"]
        update = {"loadForgeApp": True, "forgeRepositories": repos}
        self.assertEqual(enabled(LOCAL_IRC, update=update)["engineer"]["update"]["forgeRepositories"], repos)
        shared = enabled(LOCAL_IRC, update={**update, "publicationFleet": "example"})["engineer"]["update"]
        self.assertEqual(shared["publicationFleet"], "example")
        for value in (None, True, "", "wrong/path"):
            with self.assertRaises(Invalid):
                enabled(LOCAL_IRC, update={**update, "publicationFleet": value})
        with self.assertRaises(Invalid):
            enabled(LOCAL_IRC, update={**update, "forgeRepositories": [*repos, "example-org/extra"]})

    def test_update_cleanup_never_elevates_the_staged_python(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            program = root / "fixture-systemctl"
            program.touch(mode=0o777)
            program.chmod(0o777)
            render = lambda: engineer_install.update_unit(root, root / "config", enabled=True, user="fixture",
                    home=root, scratch=root / "scratch", memory_mib=1024, credentials=())
            with patch.object(engineer_install, "SYSTEMCTL", str(program)), \
                    self.assertRaisesRegex(Invalid, "protected root-owned systemctl"):
                render()
            if os.geteuid() == 0:
                os.chown(program, 65534, 65534)
            program.chmod(0o755)
            with patch.object(engineer_install, "SYSTEMCTL", str(program)), \
                    self.assertRaisesRegex(Invalid, "protected root-owned systemctl"):
                render()
            lines = render().splitlines()
            privileged = [line for line in lines if line.startswith("ExecStopPost=-+")]
            control = "ExecStopPost=-+/usr/bin/systemctl --system --no-ask-password"
            self.assertEqual(privileged, [f"{control} stop --job-mode=replace -- "
                                          "subspace_engineer_update_writers_${INVOCATION_ID}.slice",
                                          f"{control} reset-failed -- "
                                          "subspace-engineer-update-writer-${INVOCATION_ID}-*.service"])
            self.assertIn(f"ExecStopPost=/usr/bin/python3 -EsB {root}/lib/engineer_systemd.py verify-update-writers-stopped", lines)

    def test_update_namespace_allows_only_declared_dns_and_https_addresses(self):
        decisions = {"baseUrl": "https://decisions.example.test", "projectId": "00000000-0000-4000-8000-000000000001",
                     "assigneeId": "00000000-0000-4000-8000-000000000002", "agentName": "Fixture", "agentModel": "Fixture"}
        update = {"networkNamespace": "fixture", "dnsResolvers": ["192.0.2.53"],
                  "httpsEndpoints": {"api.github.com": ["192.0.2.10"], "github.com": ["192.0.2.11"],
                                     "decisions.example.test": ["2001:db8::12"]}}
        options = enabled(LOCAL_IRC, decisions=decisions, update=update)["engineer"]["update"]
        self.assertEqual(set(engineer_install.update_network(options)), {
            "NetworkNamespacePath=/run/netns/fixture", "BindReadOnlyPaths=/etc/netns/fixture/resolv.conf:/etc/resolv.conf",
            "IPAddressDeny=any", "IPAddressAllow=192.0.2.53", "IPAddressAllow=192.0.2.10",
            "IPAddressAllow=192.0.2.11", "IPAddressAllow=2001:db8::12"})
        with self.assertRaisesRegex(Invalid, "must name GitHub"):
            enabled(LOCAL_IRC, decisions=decisions, update={**update, "httpsEndpoints": {"extra.example.test": ["192.0.2.15"]}})

    def test_scoped_app_files_render_only_in_the_enabled_update_unit(self):
        with tempfile.TemporaryDirectory() as directory:
            etc = Path(directory)
            repos = ["example-org/fork", "example-other/deployment"]
            options = enabled(LOCAL_IRC, deploymentRepository="https://github.com/example-other/deployment.git",
                              update={"loadForgeApp": True, "forgeRepositories": repos})["engineer"]["update"]
            render = lambda: engineer_install.unit_files(etc, etc, Path("/opt/example"), update=options, **UNIT_FIXTURE)
            self.assertNotIn("LoadCredential=engineer-forge", render()[engineer_model.UPDATE])
            for repo in repos:
                owner = repo.split("/")[0]
                root = etc / "engineer/forge-app" / owner
                root.mkdir(parents=True, mode=0o700)
                for name in ("github-app.json", "github-app.pem"):
                    path = root / name
                    path.write_text("synthetic fixture\n")
                    path.chmod(0o400)
            with patch.object(engineer_install, "UPDATE_ENABLED", True), \
                    patch.object(engineer_install.installer_io, "ROOT_UID", os.getuid()):
                units = render()
                root.chmod(0o755)
                with self.assertRaisesRegex(Invalid, "App directory with mode"):
                    render()
            for unit, text in units.items():
                self.assertEqual(text.count("LoadCredential=engineer-forge-"), 4 if unit == engineer_model.UPDATE else 0)
            self.assertNotIn("LoadCredential=engineer-forge-token", units[engineer_model.UPDATE])
            with self.assertRaisesRegex(Invalid, "not both"):
                enabled(LOCAL_IRC, update={"loadForgeApp": True, "loadForgeToken": True, "forgeRepositories": repos})

    def test_check_group_refuses_permanent_members(self):
        group = SimpleNamespace(gr_gid=1234, gr_name=engineer_model.ENGINEER_CHECK_GROUP, gr_mem=[])
        with patch.object(engineer_install.grp, "getgrnam", return_value=group), \
                patch.object(engineer_install.grp, "getgrall", return_value=[group]), \
                patch.object(engineer_install.pwd, "getpwall", return_value=[]):
            self.assertEqual(engineer_install.provision_check_group(), 1234)
            group.gr_mem.append("fixture-unrelated")
            with self.assertRaisesRegex(Invalid, "must be empty"):
                engineer_install.provision_check_group()

    def test_scratch_unit_name_is_escaped_from_its_path(self):
        scratch = Path("/var/lib/subspace-fleet/engineer/example-pairs")
        self.assertEqual(engineer_model.mount_unit_name(scratch), r"var-lib-subspace\x2dfleet-engineer-example\x2dpairs.mount")
        unit = engineer_model.ENGINEER_PAIR_MOUNT
        self.assertEqual(runtime.fleet_sections.decode_unit_list(f"{unit}\nother.mount\n"), ((unit,), 1))

    def test_status_needs_an_enabled_build_and_a_capable_shared_operator_gateway(self):
        host_capabilities.require_setgid_directories(self)
        cfg = {"engineer": {"account": "example"}, "stargate": {"api": {"port": 8000}}}
        gateway = SimpleNamespace(gid=42)
        source = SimpleNamespace(has=lambda name: name == "engineer_status")
        provision = engineer_install.operator_status_group
        import tempfile
        with tempfile.TemporaryDirectory() as temp, patch.object(engineer_install, "UPDATE_ENABLED", True), \
                patch.object(runtime.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=40)), \
                patch("os.chown") as assign, patch("installer_io.check_status_directory") as verify, \
                patch("installer_io.check_status_acl") as acl:
            path = Path(temp) / "status"
            self.assertIsNone(provision(path, cfg, source, None))
            self.assertIsNone(provision(path, cfg, SimpleNamespace(has=lambda _: False), gateway))
            self.assertFalse(path.exists())
            acl.side_effect = ValueError
            with self.assertRaises(ValueError):
                engineer_install.grant_status(path, provision(path, cfg, source, gateway))
            assign.assert_not_called()
            self.assertEqual(path.stat().st_mode & 0o777, 0o700)
            acl.side_effect = None
            self.assertEqual(provision(path, cfg, source, gateway), 42)
            engineer_install.grant_status(path, 42)
            assign.assert_called_once_with(path, 40, 42, follow_symlinks=False)
            verify.assert_called_once_with(path, 40, 42)
            previous = path / "status.json"
            previous.write_text("current")
            info = path.stat()
            actual = SimpleNamespace(gid=info.st_gid)
            if actual.gid > 0:
                with patch.object(runtime.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=info.st_uid)):
                    self.assertEqual(provision(path, cfg, source, actual), actual.gid)
                    self.assertEqual(previous.read_text(), "current")
            with patch.object(engineer_install, "UPDATE_ENABLED", False):
                self.assertIsNone(provision(path, cfg, source, gateway))
            self.assertFalse(previous.exists())
            previous.write_text("stale")
            self.assertEqual(provision(path, cfg, source, gateway), 42)
            self.assertFalse(previous.exists())
            self.assertEqual(path.stat().st_mode & 0o7777, 0o700)


    def test_settings_name_each_components_source_and_the_service_accepts_them(self):
        url = "https://git.example.com/example/deployment.git"
        cfg = enabled(LOCAL_IRC, deploymentRepository=url)
        home = Path("/var/lib/subspace-fleet/engineer")
        irc = runtime.service_irc(cfg, "example-engineer", "#example-fleet-starbase", "fixture-engineer-password")
        with tempfile.TemporaryDirectory() as folder:
            payload = {"repo": "https://git.example.com/example/subspace.git", "commit": "2" * 40}
            (Path(folder) / "source.json").write_text(json.dumps(payload))
            settings = engineer_install.settings(
                cfg, home=home, irc=irc, units=["subspace-fleet-gateway.service"], etc=runtime.ETC, app=runtime.APP, bootstrap=Path(folder),
                stargate_checkout=Path("/opt/subspace-fleet/src/stargate-x"),
                session_model=runtime.session_model(cfg["engineer"]["model"]))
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
            "checkout": f"{runtime.APP}/src/irc-{'1' * 40}", "repo": runtime.fleet_sections.SUBSPACE_REPO,
            "ref": "1" * 40, "containers": ["subspace-fleet-irc-irc-1"]})
        cfg["irc"]["compose"]["payloadDerived"] = True
        with tempfile.TemporaryDirectory() as folder:
            derived = engineer_install.settings(
                cfg, home=home, irc=irc, units=[], etc=runtime.ETC, app=runtime.APP, bootstrap=Path(folder),
                stargate_checkout=Path("/opt/subspace-fleet/src/stargate-x"),
                session_model=runtime.session_model(cfg["engineer"]["model"]))["components"]["irc"]
        self.assertEqual(derived, {key: value for key, value in settings["components"]["irc"].items() if key != "repo"}
                         | {"derivedFrom": "subspace"})
        self.assertEqual((settings["deploymentRepository"], settings["deploymentRepositoryUrl"]),
                         (str(home / "deployment.git"), url))
        self.assertEqual((settings["checkIntervalSeconds"], settings["units"]),
                         (300, ["subspace-fleet-gateway.service"]))
        self.assertFalse({"localRequestUids", "requestOperatorUids"} & settings.keys(), "the grant has its own file")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps(settings))
            loaded = engineer.load_config(path)
        self.assertEqual((loaded.interval, loaded.irc.account, engineer.reapply_paths(settings).checkout),
                         (300, "example-engineer", Path(settings["components"]["subspace"]["checkout"])))
        # The Engineer watches its daily timer, but never repairs its own service or the check the timer starts.
        own = engineer_install.unit_files(home, runtime.ETC, runtime.APP, **UNIT_FIXTURE)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps({**settings, "statusGroup": True}))
            self.assertIsNone(engineer.load_config(path).status_group)
            path.write_text(json.dumps({**settings, "statusGroup": 42, "units": ["subspace-fleet-gateway.service", *own]}))
            loaded = engineer.load_config(path)
        self.assertEqual(loaded.status_group, 42)
        with patch.object(engineer.status_export, "publish") as publish:
            engineer.status_export.after_pass(loaded)
            publish.assert_called_once_with(loaded.database, 42, config={"stateDir": str(loaded.state_dir),
                                                                       "fleet": settings.get("fleet")})
        self.assertEqual(loaded.units, ("subspace-fleet-gateway.service", "subspace-fleet-engineer-model.service",
                                        "subspace-fleet-engineer-daily.timer", engineer_install.FOLLOW_TIMER))
        self.assertIn("subspace-fleet-engineer-daily.service", own)

    def test_the_installer_does_not_load_the_engineer_service(self):
        lib = Path(__file__).resolve().parents[1] / "lib"
        subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, '.'); import engineer_install; "
                        "sys.exit('engineer' in sys.modules)"], cwd=lib, check=True)

    def test_payload_shell_scrubs_the_proxy_key(self):
        lib = Path(__file__).resolve().parents[1] / "lib"
        manifest = (lib / "payload.list").read_text().splitlines()
        self.assertIn("lib/engineer-shell lib/engineer-shell 0755", manifest)
        self.assertIn(f"unset {PROXY_KEY_ENV}", (lib / "engineer-shell").read_text().splitlines())
        subprocess.run(["/bin/sh", lib / "engineer-shell", "-c", f'test -z "${{{PROXY_KEY_ENV}+set}}"'],
                       env={PROXY_KEY_ENV: "fixture-proxy-key"}, check=True)

    def test_settings_carry_the_proxy_key_beside_the_model_profile_and_each_install_rewrites_it(self):
        cfg = enabled(requestAccounts=["operator"])
        with tempfile.TemporaryDirectory() as folder:
            etc = Path(folder)
            written = {}

            def write(path, content, mode, group="root", **kwargs):
                path.write_text(content)
                written[path.name] = mode, group

            with (patch.object(engineer_install, "check_account", return_value=990),
                  patch.object(runtime.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=990)),
                  patch.object(runtime, "ETC", etc), patch.object(runtime, "SYSTEMD", etc),
                  patch.object(runtime, "STATE", etc / "state"), patch.object(runtime, "directory"),
                  patch.object(runtime, "write", write), patch.object(runtime, "account") as account,
                  patch.object(engineer_install, "payload_source", return_value={"repo": None, "ref": None})):
                identity = "ss-fleet-engineer", etc / "state/engineer"
                runtime.provision_accounts({**cfg, "engineer": None})
                self.assertNotIn(identity, [call.args for call in account.call_args_list])
                account.reset_mock()
                runtime.provision_accounts(cfg)
                self.assertEqual([call.args for call in account.call_args_list].count(identity), 1)
                account.reset_mock()
                emitted = runtime.engineer_units(cfg, {"example-engineer": "fixture-password"}, [])
                settings = json.loads((etc / "engineer.json").read_text())
                profile = json.loads((etc / "engineer-opencode.json").read_text())
                choice = cfg["engineer"]["model"]
                self.assertEqual({name: profile[name] for name in ("model", "providers")},
                                 runtime.opencode_models(cfg, choice, {"claude": [choice["model"]]}))
                self.assertEqual(settings["sessionModel"], runtime.session_model(choice))
                self.assertEqual(profile["agents"][MODEL_AGENT]["steps"], MODEL_STEPS)
                self.assertEqual(profile["shell"], str(runtime.APP / "lib/engineer-shell"))
                self.assertEqual((profile["plugins"], profile["mcp"]), ([], {"servers": {}}))
                key = cfg["proxy"]["key"]
                self.assertFalse((etc / "engineer-requests.json").exists(), "units don't publish admissions")
                self.assertEqual((settings["opencodeConfig"], settings["proxyKey"]),
                                 (str(etc / "engineer-opencode.json"), key))
                self.assertNotIn("proxyKeyEnv", settings)
                # The profile reads the key from the environment and never holds it.
                self.assertEqual({provider["settings"]["apiKey"] for provider in profile["providers"].values()},
                                 {f"{{env:{PROXY_KEY_ENV}}}"})
                self.assertNotIn(key, (etc / "engineer-opencode.json").read_text())
                self.assertEqual(written, {"engineer.json": (0o640, 990),
                                           "engineer-opencode.json": (0o640, 990),
                                           **{unit: (0o644, "root") for unit in settings["units"]}})
                self.assertEqual(tuple(emitted), engineer_install.UNITS)
                self.assertEqual(sorted(path.name for path in etc.glob("engineer*")),
                                 ["engineer-opencode.json", "engineer.json"])
                # A rotated key reaches the Engineer at the next install.
                rotated = {**cfg, "proxy": {**cfg["proxy"], "key": "fixture-rotated-proxy-key"}}
                runtime.engineer_units(rotated, {"example-engineer": "fixture-password"}, [])
                self.assertEqual(json.loads((etc / "engineer.json").read_text())["proxyKey"],
                                 "fixture-rotated-proxy-key")
                runtime.engineer_units({**cfg, "engineer": None}, {}, [])
                self.assertEqual(len(list(etc.glob("engineer*.json"))), 2)
                account.assert_not_called()

    def test_operators_are_looked_up_before_anything_is_written(self):
        with patch.object(runtime, "write") as write, \
                patch.object(runtime, "service_irc_passwords", return_value={}), \
                patch.object(runtime, "provision_accounts") as provision, \
                patch.object(people, "registrations", return_value={}), \
                patch.object(people, "operator_uids", side_effect=Invalid("fixture operators")):
            with self.assertRaisesRegex(Invalid, "fixture operators"):
                runtime.resolve_hosts(enabled(), accounts=people.Accounts())
        write.assert_not_called()
        provision.assert_not_called()

    def test_firewall_adds_the_engineer_only_to_the_model_proxy(self):
        cfg = enabled()
        uids = {runtime.VIEW: 701, "ss-atlas": 702, "ss-ouzel": 703, runtime.GATEWAY: 704, ENGINEER_USER: 790}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "identity").mkdir()
            with (patch.object(runtime, "STATE", path), patch.object(runtime, "ETC", path),
                  patch.object(runtime, "SYSTEMD", path), patch.object(runtime.network, "resolvers", return_value=[]),
                  patch.object(runtime, "write", lambda target, text, *_: target.write_text(text)),
                  patch.object(runtime.pwd, "getpwnam", lambda user: SimpleNamespace(pw_uid=uids[user]))):
                users = firewall_users(cfg)
                inputs = people.inputs(cfg, {name: uids[name] for name in firewall_names(users)})
                hosts = people.resolve(inputs, state=path, strict=True, accounts=people.Accounts())
                operators = people.operator_uids(cfg["operators"], people.Accounts())
                off = {**cfg, "engineer": None}
                runtime.render_firewall(off, {"atlas": 4097, "ouzel": 4098}, hosts, operators, firewall_users(off))
                before = (path / "firewall.nft").read_text().splitlines()
                with patch.object(runtime.pwd, "getpwnam", side_effect=AssertionError("firewall resolved a new UID")):
                    runtime.render_firewall(cfg, {"atlas": 4097, "ouzel": 4098}, hosts, operators, users)
                after = (path / "firewall.nft").read_text().splitlines()
        self.assertEqual(len(before), len(after))
        change, = [(old, new) for old, new in zip(before, after) if old != new]
        self.assertIn(f'tcp dport {cfg["proxy"]["port"]} ', change[0])

        def members(line):  # the UIDs in the rule's set, in whatever order nft is given them
            return set(line.partition("{")[2].partition("}")[0].replace(",", " ").split())

        self.assertEqual(members(change[1]), members(change[0]) | {"790"})
        self.assertEqual(change[1].partition("{")[0], change[0].partition("{")[0])

    def test_settings_publication_checks_the_current_primary_gid_and_passes_it_to_write(self):
        cfg = enabled()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "identity").mkdir()
            (root / "identity" / engineer_install.USER).write_text("990\n")
            current = SimpleNamespace(pw_uid=990, pw_dir=str(root / "engineer"), pw_gid=990, pw_name=engineer_install.USER)
            group = SimpleNamespace(gr_gid=990, gr_mem=[])
            with patch.multiple(runtime, STATE=root, ETC=root), \
                    patch.multiple(runtime.installer_io, ROOT_DIRECTORY=root, ROOT_UID=os.getuid(),
                                   BOOTSTRAP_CHECKOUT=root), \
                    patch.object(runtime, "account"), patch.object(runtime.pwd, "getpwnam", return_value=current), \
                    patch.object(runtime.pwd, "getpwall", return_value=[current]), \
                    patch.object(runtime.grp, "getgrall", return_value=[]), \
                    patch.object(runtime.grp, "getgrnam", return_value=group), patch.object(runtime, "write") as write:
                runtime.engineer_units(cfg, {"example-engineer": "fixture-password"}, [])
                path, _, mode, gid = write.call_args_list[1].args
                self.assertEqual((path, mode, gid), (root / "engineer.json", 0o640, 990))
                write.reset_mock()

                def settings(*args, **kwargs):
                    current.pw_gid = 991  # The same registered UID and home, with its primary group changed.
                    return {}

                with patch.object(engineer_install, "settings", side_effect=settings), \
                        self.assertRaisesRegex(Invalid, "must be the primary group"):
                    runtime.engineer_units(cfg, {"example-engineer": "fixture-password"}, [])
                write.assert_not_called()
                current.pw_gid = 990
                for membership in ("supplementary", "alias", "primary"):
                    with self.subTest(membership=membership):
                        group.gr_mem = ["fixture-other"] if membership == "supplementary" else []
                        alias = [SimpleNamespace(gr_gid=990, gr_mem=["fixture-other"])] if membership == "alias" else []
                        passwd = [current]
                        if membership == "primary":
                            passwd.append(SimpleNamespace(pw_name="fixture-other", pw_gid=990))
                        with patch.object(runtime.pwd, "getpwall", return_value=passwd), \
                                patch.object(runtime.grp, "getgrall", return_value=alias), \
                                self.assertRaisesRegex(Invalid, "must be dedicated"):
                            runtime.engineer_units(cfg, {"example-engineer": "fixture-password"}, [])
                        write.assert_not_called()

    def test_recording_the_engineers_retired_units_marks_the_install_for_a_systemd_reload(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            kept = ["subspace-fleet-gateway.service"]
            units = ["subspace-fleet-engineer.service", "subspace-fleet-engineer-daily.timer"]
            with patch.object(runtime, "ETC", root), patch.object(runtime, "STATE", root), \
                    patch.object(runtime, "UNITS", root / "units"), patch.object(runtime, "RETIRED_UNITS", root / "retired-units"), \
                    patch.object(runtime.os, "fchown", lambda *_args: None), \
                    patch.object(runtime.grp, "getgrnam", lambda _name: SimpleNamespace(gr_gid=os.getgid())):
                runtime.record_units([*kept, *units], [], [])
                (root / "pending").unlink()
                runtime.record_units(kept, [*kept, *units], [])
            self.assertEqual((root / "retired-units").read_text().split(), sorted(units))
            self.assertTrue((root / "pending").exists())

    def test_a_changed_file_marks_the_install_pending_and_only_retirement_marks_a_reload(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder)
            units = state / "systemd"
            units.mkdir()
            unit = units / "subspace-fleet-example.service"
            install_pending, reload_pending = (state / name for name in ("pending", "pending-unit-reload"))
            with patch.multiple(runtime, STATE=state, SYSTEMD=units), \
                    patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()):
                runtime.write(unit, "[Install]\n", 0o644)
                # A pending install reloads systemd (install.sh reload_pending_units): the marker is retirement's.
                self.assertEqual((install_pending.exists(), reload_pending.exists()), (True, False))
                install_pending.unlink()
                runtime.write(unit, "[Install]\n", 0o644)
                self.assertFalse(install_pending.exists())
                runtime.write(state / "fixture.json", "{}")
                self.assertTrue(install_pending.exists())
                self.assertFalse(reload_pending.exists())

    def test_the_engineers_unit_inventory_is_one_tuple(self):
        files = engineer_install.unit_files(Path("/var/lib/subspace-fleet/engineer"),
                                            Path("/etc/subspace-fleet/engineer.json"), Path("/opt/subspace-fleet"), **UNIT_FIXTURE)
        self.assertEqual(tuple(files), engineer_install.UNITS)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            engineer_install.main(["units"])
        self.assertEqual(tuple(output.getvalue().split()), engineer_install.INSTALLED_UNITS)

    def test_engineer_settings_never_keep_an_access_acl(self):
        import struct
        entry = lambda tag, perm, ident=0xFFFFFFFF: struct.pack("<HHI", tag, perm, ident)  # noqa: E731
        # user::rw- user:<another>:r-- group::r-- mask::r-- other::---
        acl = struct.pack("<I", 2) + entry(1, 6) + entry(2, 4, 65534) + entry(4, 4) + entry(0x10, 4) + entry(0x20, 0)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text("{}")
            try:
                os.setxattr(path, runtime.installer_io.ACCESS_ACL, acl)
            except OSError:
                self.skipTest("this filesystem keeps no POSIX ACLs")
            ids = os.getuid(), os.getgid()
            # The same bytes and mode, but an ACL that adds a reader: replaced, never kept.
            path.chmod(0o640)
            runtime.installer_io.install_text(path, "{}", 0o640, *ids, durable=False, no_acl=True)
            self.assertFalse(runtime.installer_io.has_access_acl(path))
            # mkstemp inherits the named ACL entry but masks it to 0600. It must be removed before the write.
            os.setxattr(folder, "system.posix_acl_default", acl)
            real = tempfile.NamedTemporaryFile
            remove = os.removexattr
            writes = []

            def acl_file(*args, **kwargs):
                stream = real(*args, **kwargs)
                self.assertTrue(runtime.installer_io.has_access_acl(stream.name))
                write = stream.write

                def check_write(content):
                    self.assertFalse(runtime.installer_io.has_access_acl(stream.name))
                    self.assertEqual(os.fstat(stream.fileno()).st_mode & 0o777, 0o640)
                    writes.append(content)
                    return write(content)

                stream.write = check_write
                return stream

            def remove_before_widening(fd, name):
                self.assertIsInstance(fd, int)
                self.assertEqual(os.fstat(fd).st_mode & 0o777, 0o600)
                self.assertEqual(os.fstat(fd).st_size, 0)
                return remove(fd, name)

            with patch.object(runtime.installer_io, "publish", wraps=runtime.installer_io.publish) as publish, \
                    patch.object(runtime.installer_io.tempfile, "NamedTemporaryFile", side_effect=acl_file), \
                    patch.object(os, "removexattr", side_effect=remove_before_widening):
                runtime.installer_io.install_text(path, '{"changed": true}', 0o640, *ids, durable=False, no_acl=True)
            publish.assert_called_once()
            self.assertEqual(writes, ['{"changed": true}'])
            self.assertFalse(runtime.installer_io.has_access_acl(path))
            self.assertEqual(oct(path.stat().st_mode & 0o777), "0o640")

    def test_no_systemd_beside_live_systemd_is_refused_only_with_the_engineer(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            etc, units, drop_ins = root / "etc", root / "systemd", root / "sudoers.d"
            for directory in (etc, units, drop_ins):
                directory.mkdir()
            off, on = root / "off.json", root / "on.json"
            off.write_text(json.dumps({"engineer": {"enabled": False}}))
            on.write_text(json.dumps({"engineer": {"enabled": True}}))

            def allowed(*config):
                try:
                    engineer_install.main(["allow-no-systemd", *map(str, config)])
                except SystemExit as stop:
                    self.assertEqual(str(stop), f"subspace-fleet: {engineer_install.NO_SYSTEMD_REFUSED}")
                    return False
                return True

            with patch.object(engineer_install.installer_io, "SYSTEMD", units), \
                    patch.object(engineer_install, "SUDOERS_D", drop_ins), \
                    patch.object(engineer_install.installer_io, "ETC", etc):
                # Neither installed nor enabled: --no-systemd works as on main, install and uninstall alike.
                self.assertEqual((allowed(off), allowed()), (True, True))
                # The candidate enables it.
                self.assertFalse(allowed(on))
                # It is installed, by any of its parts, whatever the candidate says.
                for part in (units / engineer_install.ENGINEER_SERVICE, etc / "engineer.json",
                             drop_ins / engineer_install.USER):
                    with self.subTest(part=part.name):
                        part.write_text("installed\n")
                        self.assertEqual((allowed(off), allowed()), (False, False))
                        part.unlink()
                (drop_ins / engineer_install.USER).symlink_to(root / "missing")
                self.assertFalse(allowed(off), "a dangling sudo rule still counts as installed")
                (drop_ins / engineer_install.USER).unlink()
                broken = root / "invalid.json"
                broken.write_text("{")
                with self.assertRaisesRegex(SystemExit, r"invalid\.json is not valid UTF-8 JSON"):
                    allowed_command = ["allow-no-systemd", str(broken)]
                    engineer_install.main(allowed_command)
                drop_ins.chmod(0o600)
                with patch.object(os, "geteuid", return_value=1234), patch.object(os, "access", return_value=False), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertTrue(allowed(off), "a non-root dry run defers the unreadable rule check")
                    self.assertIn(f"The real run checks: Cannot search {drop_ins}", output.getvalue())
                    self.assertFalse(allowed(on), "a known enabled candidate is still refused")
        self.assertIn("run without --no-systemd, or turn the Engineer off with a normal run first",
                      engineer_install.NO_SYSTEMD_REFUSED)

    def test_a_waiting_run_takes_its_snapshot_and_systemd_check_under_the_lock(self):
        installer = Path(__file__).resolve().parents[1]
        script = (installer / "install.sh").read_text()
        lock = script.index('\n    acquire_install_lock /run/lock/subspace-fleet.lock\n')
        self.assertLess(lock, script.index("\nresolve_inputs\n"))
        self.assertLess(script.index("\nresolve_inputs\n"), script.index("\nsnapshot_inputs\n"))
        self.assertLess(script.index("\nsnapshot_inputs\n"), script.index("\ncheck_systemd_mode\n"))
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("safe_lock", "acquire_install_lock", "resolve_inputs", "staged_input_limit", "snapshot_config", "snapshot_inputs", "systemd_running",
                                         "check_systemd_mode"))
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "pid1").write_text("systemd\n")
            config, lockfile = root / "fleet.json", root / "installer.lock"
            config.write_text(json.dumps({"engineer": {"enabled": False}}))
            installed = root / "installed"
            installed.mkdir()
            sidecar = root / "fleet.secrets.json"
            sidecar.touch()
            body = r"""
here=$1 action=upgrade config=$2 no_systemd=true dry_run=false scratch= wait_for_install_lock=true
etc=$3/installed secrets= app_secrets= prune_secrets=false
installer_lock_busy=false
export TMPDIR=$3
trap 'if [[ -n $scratch ]]; then rm -rf -- "$scratch"; fi' EXIT
die() { printf '%s\n' "$*" >&2; exit 1; }
python3() {  # installer_io.py's snapshot, then engineer_install.py allow-no-systemd CONFIG on what it took
    if [[ $2 == snapshot-input ]]; then command python3 -B "$@"; return; fi
    if grep -q '"enabled": true' "$3"; then echo 'refused: the Chief Engineer is enabled' >&2; return 1; fi
}
""" + functions.replace("/proc/1/comm", str(root / "pid1")) + r"""
acquire_install_lock "$4"
resolve_inputs
[[ $secrets == "$etc/secrets.json" ]] || die 'used stale secrets selection'
snapshot_inputs
check_systemd_mode
printf 'mutation\n' > "$3/mutated"
"""
            with open(lockfile, "w") as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                waiting = subprocess.Popen(["bash", "-euc", body, "fixture", installer, config, root, lockfile],
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                # While the second run waits, the installed definition turns the Engineer on.
                config.write_text(json.dumps({"engineer": {"enabled": True}}))
                sidecar.unlink()
                (installed / "secrets.json").touch()
            _, stderr = waiting.communicate(timeout=10)
            self.assertEqual(waiting.returncode, 1, stderr)
            self.assertIn("the Chief Engineer is enabled", stderr)
            self.assertFalse((root / "mutated").exists(), "refused before anything changes")

    def test_the_candidate_snapshot_reads_one_regular_file_and_never_blocks_on_a_fifo(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config, fifo = root / "fleet.json", root / "swapped"
            config.write_text('{"name": "Example Fleet"}\n')
            os.mkfifo(fifo)  # No writer: an ordinary open would wait for one.
            helper = Path(__file__).resolve().parents[1] / "lib/installer_io.py"
            copied = subprocess.run([sys.executable, "-B", helper, "snapshot-input", config, root / "copy.json"],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(copied.returncode, 0, copied.stderr)
            self.assertEqual((root / "copy.json").read_text(), config.read_text())
            self.assertEqual(stat.S_IMODE((root / "copy.json").stat().st_mode), 0o600)
            refused = subprocess.run([sys.executable, "-B", helper, "snapshot-input", fifo, root / "fifo.json"],
                                     capture_output=True, text=True, timeout=10)
            self.assertEqual(refused.returncode, 1)
            self.assertIn(f"{fifo} is not a regular file", refused.stderr)
            self.assertFalse((root / "fifo.json").exists(), "nothing is written for it")
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        snapshot = re.search(r"(?ms)^snapshot_inputs\(\) \{\n.*?^\}\n", script).group(0)
        self.assertIn('python3 "$here/lib/installer_io.py" snapshot-input "$config" "$scratch/input-fleet.json"',
                      snapshot)

    def test_uninstall_retires_before_removing_settings_and_reads_both_final_entries(self):
        installer = Path(__file__).resolve().parents[1]
        script = (installer / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("systemd_running", "check_systemd_mode", "revoke_engineer_sudo",
                                         "unit_enablement_links", "loaded_units", "stop_loaded",
                                         "reload_unit_files", "reload_pending_units", "validate_unit_names",
                                         "retire_unit_files", "load_engineer_units", "contains", "uninstall"))
        start = r'''
etc=$1 state=$1 app=$1/app engineer_rule=$1/sudo-rule no_systemd=$2 action=uninstall dry_run=false sort_fails=$3
here=$4 python=$5 installer_lib=$4/lib
die() { printf '%s\n' "$*" >&2; exit 1; }
python3() {
    [[ ! -e $engineer_rule && -f $etc/engineer.json ]]
    if [[ $2 == units ]]; then "$python" -B "$@"; else printf '%s\n' "$*" > "$state/ingress-cleanup"; fi
}
fixture_nft() { return 1; }
sort() {
    if [[ ${2:-} == -- && ${3:-} == - ]]; then
        printf '%s\n' "${@:4}" >> "$state/inventory-reads"
        if "$sort_fails"; then return 1; fi
    fi
    command sort "$@"
}
systemctl() {
    printf '%s\n' "$*" >> "$state/systemctl-calls"
    case $1 in
        list-jobs) ;;
        list-units)
            shift 5
            for unit; do printf '%s loaded active running\n' "$unit"; done ;;
        stop) test -f "$etc/engineer.json"; echo "$*" ;;
        daemon-reload) [[ ! -e $state/fail-reload ]] || return 1; echo "$*" ;;
        *) echo "$*" ;;
    esac
}
'''
        active, retired = "subspace-fleet-example.service", "subspace-fleet-old.service"
        engineer = engineer_install.ENGINEER_SERVICE
        for live, failure in ((False, None), (True, None), (False, "unreadable"), (False, "invalid"), (True, "reload"),
                              (True, "main")):
            with self.subTest(live=live, failure=failure), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                systemd = root / "unit-files"
                links = systemd / "multi-user.target.wants"
                links.mkdir(parents=True)
                (root / "pid1").write_text("systemd\n" if live else "init\n")
                for name, content in (("units", active), ("retired-units", "ssh.service" if failure == "invalid" else retired),
                                      ("engineer.json", "{}"), ("restart.json", "[]"),
                                      ("subspace-fleet.conf", "fixture"), ("sudo-rule", "fixture")):
                    (root / name).write_text(content)  # Deliberately omit the final newline in each list.
                for unit in (active, retired, engineer):
                    if failure != "main":  # main's uninstall removed them, then stopped before its daemon-reload.
                        (systemd / unit).touch()
                        (links / unit).symlink_to(systemd / unit)
                body = (functions.replace("/etc/systemd/system", str(systemd))
                        .replace("/proc/1/comm", str(root / "pid1"))
                        .replace("/usr/local/bin/subspace-fleetctl", str(root / "fleetctl"))
                        .replace("/etc/needrestart/conf.d", str(root))
                        .replace("/usr/sbin/nft", "fixture_nft"))
                command = start + body + "\nrequest_grant=$etc/engineer-requests.json request_guard=$etc/engineer-requests.json.publishing\nrevoke_request_grant() { :; }\ncheck_systemd_mode\nuninstall\n"
                arguments = ["bash", "-euc", command, "fixture", root, "false" if live else "true",
                             "true" if failure == "unreadable" else "false", installer, sys.executable]
                if failure == "reload":
                    # The reload after retirement fails: the units are gone but the obligation stays with the state,
                    # and a retry finishes it before deleting anything else.
                    (root / "fail-reload").touch()
                    first = subprocess.run(arguments, capture_output=True, text=True, timeout=5)
                    self.assertNotEqual(first.returncode, 0)
                    self.assertTrue((root / "pending-unit-reload").exists())
                    self.assertTrue((root / "engineer.json").exists() and (root / "units").exists())
                    self.assertFalse(any(path.is_file() for path in systemd.iterdir()))
                    (root / "fail-reload").unlink()
                    (root / "inventory-reads").unlink()
                    (root / "systemctl-calls").unlink()
                final = subprocess.run(arguments, capture_output=True, text=True, timeout=5)
                if failure in ("reload", "main"):
                    # A live uninstall reloads once, always, so a retry finishes the reload an interrupted one owed
                    # with or without its marker (main's left none).
                    self.assertEqual(final.returncode, 0, final.stderr)
                    self.assertIn("daemon-reload", (root / "systemctl-calls").read_text().splitlines())
                    self.assertFalse((root / "pending-unit-reload").exists())
                    self.assertFalse((root / "units").exists() or (root / "engineer.json").exists())
                    continue
                self.assertEqual((root / "inventory-reads").read_text().splitlines(),
                                 [str(root / name) for name in ("units", "retired-units")])
                self.assertFalse((root / "sudo-rule").exists())
                if failure:
                    self.assertEqual(final.returncode, 1, final.stderr)
                    self.assertIn("no unit was retired", final.stderr)
                    self.assertTrue((root / "engineer.json").exists())
                    self.assertFalse((root / "ingress-cleanup").exists())
                    self.assertFalse((root / "systemctl-calls").exists())
                    self.assertTrue(all((systemd / unit).is_file() and (links / unit).is_symlink()
                                        for unit in (active, retired)))
                    continue
                self.assertEqual(final.returncode, 0, final.stderr)
                self.assertTrue((root / "ingress-cleanup").is_file())
                self.assertFalse((root / "engineer.json").exists())
                self.assertFalse(any(path.is_file() for path in systemd.iterdir()))
                if live:
                    self.assertFalse(any(links.iterdir()))
                else:
                    # As on main, --no-systemd removes a unit's file only: its links stay and no reload is
                    # owed, so an offline reinstall that writes the file again keeps the previous enablement.
                    self.assertEqual(sorted(path.name for path in links.iterdir()), sorted((active, retired, engineer)))
                    self.assertFalse((root / "pending-unit-reload").exists())
                    for unit in (active, retired, engineer):
                        (systemd / unit).write_text("[Install]\n")
                        self.assertTrue((links / unit).exists(), "enabled again with its file")
                for name in ("units", "retired-units", "restart.json", "subspace-fleet.conf"):
                    self.assertFalse((root / name).exists(), name)
                if live:
                    stopped = {unit for line in final.stdout.splitlines() if line.startswith("stop -- ")
                               for unit in line.split()[2:]}
                    self.assertTrue({active, retired} <= stopped)
                else:
                    self.assertFalse((root / "systemctl-calls").exists())

    def test_local_irc_seeds_the_engineers_account_and_channel(self):
        config = example_config()
        config["engineer"] = {"enabled": True, "account": "example-engineer", "channel": "#example-fleet-repairs"}
        config["irc"] = {**LOCAL_IRC, "compose": {"operator": "ircop", "ref": "0" * 40}}
        cfg = validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"},
                       check_files=False)
        written = {}
        with patch.object(runtime, "write", lambda path, content, *_a, **_k: written.__setitem__(path.name, content)), \
                patch.object(runtime, "directory", lambda *_args: None):
            saved = extra_snapshot(cfg, None, {}, False)
            password = EngineerCredentials.load(saved["engineer"]).password(cfg)
            extra = {}
            runtime.render_irc(cfg, {"example-engineer": password}, extra)
        # Every seeded name is recorded, add-only, in the protected cache, before Ergo's accounts are written.
        self.assertEqual(list(written)[:2], ["extra-secrets.json", "accounts.json"])
        # The operator's account too, which Ergo seeds from IRC_OPER_NAME, not accounts.json.
        seeded = {entry["name"].lower() for entry in json.loads(written["accounts.json"])} | {"ircop"}
        self.assertEqual(set(json.loads(written["extra-secrets.json"])["provisionedLocalAccounts"]), seeded)
        self.assertEqual(set(extra["provisionedLocalAccounts"]), seeded)
        # After an operator change, no first Engineer claim takes the old operator's account.
        moved = {**config, "engineer": {**config["engineer"], "account": "ircop"},
                 "irc": {**config["irc"], "compose": {**config["irc"]["compose"], "operator": "ircop2"}}}
        moved_cfg = validate(moved, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"},
                             check_files=False)
        with self.assertRaisesRegex(Invalid, "already held by another account of this fleet"):
            extra_snapshot(moved_cfg, None, {"provisionedLocalAccounts": extra["provisionedLocalAccounts"]},
                                   False)
        self.assertIn({"name": "example-engineer", "password": password},
                      json.loads(written["accounts.json"]))
        self.assertIn({"name": "#example-fleet-repairs"}, json.loads(written["channels.json"]))
        cfg["medical"] = {"account": "example-medical", "channel": cfg["engineer"]["channel"]}
        with patch.object(runtime, "write", lambda path, text, *_a, **_k: written.__setitem__(path.name, text)), \
             patch.object(runtime, "directory"):
            runtime.render_irc(cfg, {"example-engineer": password, "example-medical": "fixture-medical-password"},
                               {"provisionedLocalAccounts": ["example-retired"]})
        self.assertIn("example-retired", json.loads(written["extra-secrets.json"])["provisionedLocalAccounts"])
        names = [entry["name"] for entry in json.loads(written["channels.json"])]
        self.assertEqual(len(names), len(set(names)))
        config["engineer"]["channel"] = cfg["irc"]["auditChannel"]
        with self.assertRaisesRegex(Invalid, "cannot be the private Fleet Audit channel"):
            validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"}, check_files=False)

    def test_local_irc_states_its_revision_only_for_a_verified_build(self):
        # A build the source defines, from a checkout clean at the pin, gets the revision label; a dirty checkout or an
        # image-only service gets none (the revision stays unknown), and with the Engineer off nothing changes.
        def render(enabled, compose, dirty=False):
            with tempfile.TemporaryDirectory() as folder:
                app = Path(folder)
                checkout = runtime.source_checkout(app, "irc", "0" * 40)
                (checkout / "subspace-irc").mkdir(parents=True)
                (checkout / "subspace-irc/compose.yaml").write_text(compose)
                git = ["git", "-C", str(checkout), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"]
                subprocess.run([*git, "init", "-q"], check=True)
                subprocess.run([*git, "add", "-A"], check=True)
                subprocess.run([*git, "commit", "-qm", "fixture"], check=True)
                ref = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True,
                                     text=True).stdout.strip()
                if dirty == "ignored":
                    (checkout / ".git/info/exclude").write_text("extra.txt\n")
                    (checkout / "subspace-irc/extra.txt").write_text("local input")
                elif dirty:
                    (checkout / "subspace-irc/compose.yaml").write_text(compose + "# local change\n")
                checkout.rename(runtime.source_checkout(app, "irc", ref))
                config = example_config()
                if enabled:
                    config["engineer"] = {"enabled": True, "account": "example-engineer"}
                config["irc"] = {**LOCAL_IRC, "compose": {"operator": "ircop", "ref": ref}}
                cfg = validate(config, {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"},
                               check_files=False)
                written = {}
                def write(path, text, *_args, **_options):
                    written[path.name] = text

                with patch.object(runtime, "APP", app), patch.object(runtime, "directory"), \
                        patch.object(runtime, "write", write):
                    runtime.render_irc(cfg, {"example-engineer": "fixture-password"}, {})
                return json.loads(written["override.json"])["services"]["irc"], ref

        built = "services:\n  irc:\n    build:\n      context: .\nvolumes:\n  irc-data:\n"
        image = "services:\n  irc:\n    image: example.com/ergo:latest\n  other:\n    build: .\n"
        service, ref = render(True, built)
        self.assertEqual((service["container_name"], service["build"]),
                         ("subspace-fleet-irc-irc-1", {"labels": {"org.opencontainers.image.revision": ref}}))
        external = built.replace("context: .", "context: ../outside")
        extension = image + built.replace("services:", "x-example:")
        for enabled, compose, dirty in ((True, built, "ignored"), (True, external, False),
                                        (True, extension, False),
                                        (True, built, True), (True, image, False), (False, image, False),
                                        (False, built, False)):
            with self.subTest(enabled=enabled, compose=compose, dirty=dirty):
                service, _ = render(enabled, compose, dirty)
                self.assertNotIn("build", service)
                self.assertEqual("container_name" in service, enabled)

    def test_irc_up_after_a_failed_upgrade_uses_only_the_rendered_irc_inputs(self):
        with tempfile.TemporaryDirectory() as folder:
            etc = Path(folder)
            (etc / "irc").mkdir()
            (etc / "irc/source").write_text(str(etc / "source") + "\n")
            # The upgrade published new fleet settings but failed before rendering new IRC files.
            config = {"engineer": {"enabled": True, "account": "new-engineer"}, "irc": {"mode": "local"}}
            (etc / "fleet.json").write_text(json.dumps(config))
            (etc / "irc/accounts.json").write_text("[]")
            with patch.object(runtime, "ETC", etc), \
                    patch.object(runtime, "read_json", side_effect=AssertionError("not an IRC input")), \
                    patch.object(runtime.os, "execvpe") as launch:
                runtime.main(["irc", "up"])
            launch.assert_called_once()
            program, args, _ = launch.call_args.args
            self.assertEqual(program, "docker")
            self.assertEqual(args[-6:], ["up", "--detach", "--wait", "--wait-timeout", "240", "--build"])


class InstallLockOwnership(unittest.TestCase):
    """runtime.install_lock(), maintenance's hold on install.sh's lock, over a private temporary root."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.lock = Path(folder.name) / "lock" / "subspace-fleet.lock"
        self.lock.parent.mkdir(mode=0o755)
        self.installed_owner = runtime.INSTALL_LOCK_OWNER
        patcher = patch.multiple(runtime, INSTALL_LOCK=self.lock, INSTALL_LOCK_OWNER=os.getuid())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_installed_it_is_root_only(self):
        self.assertEqual(self.installed_owner, 0)
        with patch.object(runtime, "INSTALL_LOCK_OWNER", 0), self.assertRaises(runtime.Invalid), runtime.install_lock():
            self.fail("an account's own folder or lock is not root's")
        self.lock.touch(mode=0o644)
        with patch.object(runtime, "engineer_model", SimpleNamespace(protected_parents=lambda *_: True)), \
                patch.object(runtime, "INSTALL_LOCK_OWNER", 0), self.assertRaises(runtime.Invalid), \
                runtime.install_lock():
            self.fail("nor is a lock file of this account's")

    def test_the_lock_keeps_its_identity_and_excludes_a_competing_holder(self):
        with runtime.install_lock() as held:
            identity = os.fstat(held.fileno()).st_ino
            with open(self.lock, "a") as other, self.assertRaises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with runtime.install_lock() as again:
            self.assertEqual(os.fstat(again.fileno()).st_ino, identity)

    def test_a_lock_replaced_during_the_wait_or_an_unprotected_parent_is_refused(self):
        flock = fcntl.flock

        def replacing(lock, operation):
            flock(lock, operation)
            self.lock.rename(self.lock.with_name("old.lock"))
            self.lock.touch(mode=0o600)
        with patch.object(runtime.fcntl, "flock", replacing), self.assertRaises(runtime.Invalid):
            with runtime.install_lock():
                self.fail("never yielded")
        self.lock.unlink()
        self.lock.parent.chmod(0o775)
        with self.assertRaises(runtime.Invalid), runtime.install_lock():
            self.fail("never yielded")
        self.assertFalse(self.lock.exists(), "refused before the lock was created")


if __name__ == "__main__":
    unittest.main()
