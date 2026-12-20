#!/usr/bin/env python3
"""The installer's side of the Chief Engineer (lib/engineer_install.py and its runtime.py callers): its settings,
IRC credential, units and sudoers rule, against temporary paths. sessions_test.py renders a whole fleet with it."""

import contextlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import DEFAULT, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer  # noqa: E402
import engineer_grant  # noqa: E402
import engineer_install  # noqa: E402
from engineer_model import ENGINEER_USER, MODEL_AGENT, MODEL_STEPS  # noqa: E402
from fleet_proxy import PROXY_KEY_ENV  # noqa: E402
from fixture import passwd  # noqa: E402
from policy_test import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402
import people  # noqa: E402
from runtime import Invalid, validate  # noqa: E402

RULE = "ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL\n"
HAS_VISUDO = os.access(engineer_install.VISUDO, os.X_OK)


def enabled(irc=None, **settings):
    config = example_config()
    config["engineer"] = {"enabled": True, "account": "example-engineer", **settings}
    secrets = officer_secrets()
    if irc:
        config["irc"] = irc
        secrets["ircOperatorPassword"] = "fixture-operator-password"
    return validate(config, secrets, check_files=False)


GRANT_TEXT = '{\n  "0": "root",\n  "1700": "maintainer"\n}\n'
LOCAL_IRC = {"mode": "local", "allowedAccounts": ["operator"], "auth": "password",
             "compose": {"operator": "ircop", "ref": "1" * 40}}



def fresh_requests(cfg):
    return people.request_uids(cfg["engineer"])


def fresh_humans(cfg):
    """The fleet's people with its request policy resolved afresh, as a first install checks them."""
    return people.human_uids(cfg, people.request_uids(cfg["engineer"]))


class ConfigTests(unittest.TestCase):
    def test_root_has_its_own_failure_messages(self):
        cfg = enabled(requestUsers=["maintainer"])
        with patch.object(people.pwd, "getpwuid", side_effect=KeyError(0)), \
                self.assertRaisesRegex(Invalid, "^Cannot resolve root's passwd name for the Engineer request grant"):
            people.request_uids(cfg["engineer"])
        with passwd({"maintainer": 1700}), patch.object(people.pwd, "getpwnam", lambda name: SimpleNamespace(
                pw_uid={"root": 1700, "maintainer": 1700}[name])), \
                self.assertRaisesRegex(Invalid, "^Root's passwd name must name UID 0"):
            people.request_uids(cfg["engineer"])
        self.assertEqual(people.request_uids(None), {}, "the Engineer off admits no one")

    def test_request_users_are_opted_in_separately_and_must_exist(self):
        cfg = enabled(requestUsers=["maintainer"])
        self.assertEqual(cfg["engineer"]["requestUsers"], ["maintainer"])
        with passwd({"maintainer": 1700}):
            self.assertEqual(fresh_humans(cfg), people.HumanUids(set(), {0: "root", 1700: "maintainer"}, set()))
        # Peer credentials carry only a UID, so an alias sharing another account's UID is refused.
        with passwd({"maintainer-old": 1700, "maintainer": 1700}), self.assertRaisesRegex(Invalid, "shares its UID"):
            fresh_humans(cfg)
        with passwd({}), \
             self.assertRaisesRegex(Invalid, "Every engineer.requestUsers entry must name an existing Linux account"):
            fresh_humans(cfg)
        for users, message in (("maintainer", "engineer.requestUsers must be an array"),
                               (["ss-service"], "engineer.requestUsers cannot name fleet service users"),
                               (["bad name"], "engineer.requestUsers Linux username"), ([True], "Linux username")):
            with self.subTest(users=users), self.assertRaisesRegex(Invalid, message):
                enabled(requestUsers=users)

    def test_dashboard_operator_can_share_a_nonservice_uid_with_the_engineer_off(self):
        cfg = {**enabled(), "engineer": None, "operators": ["viewer-alias"]}
        with passwd({"viewer": 1700, "viewer-alias": 1700}), \
                patch.object(runtime.pwd, "getpwuid", side_effect=AssertionError("dashboard only needs UIDs")):
            self.assertEqual(fresh_humans(cfg), people.HumanUids({1700}, {}, set()))
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be operators"):
                people.check_people(fresh_humans(cfg), {1700})

    def test_no_persons_uid_may_be_a_service_proxy_or_the_gateways_whatever_its_name(self):
        cfg = enabled(requestUsers=["maintainer"])
        uids = {"root": 0, "maintainer": 1800}

        def account(user):
            return SimpleNamespace(pw_uid=uids[user], pw_name=user, pw_shell="/usr/sbin/nologin")

        def named(uid):
            return account([u for u in uids if uids[u] == uid][-1]) if uid else SimpleNamespace(pw_name="root")
        with patch.object(runtime.pwd, "getpwnam", account), patch.object(runtime.pwd, "getpwuid", named):
            # SO_PEERCRED sees only the UID, so a name without ss- that resolves to a service's is that service, and
            # the same one rule holds for the dashboard's operators.
            for someone in (cfg, {**cfg, "operators": ["maintainer"], "engineer": {**cfg["engineer"],
                                                                                   "requestUsers": []}}):
                with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be operators"):
                    people.check_people(fresh_humans(someone), {1800})
            uids["maintainer"] = 1700
            humans = fresh_humans(cfg)
            people.check_people(humans, {1800})
            self.assertEqual(humans, people.HumanUids(set(), {0: "root", 1700: "maintainer"}, set()))
            # Nor can the loopback gateway run as a request user's account.
            with self.assertRaisesRegex(Invalid, "separate from operators and fleet services"):
                runtime.web.gateway_uid({"user": "maintainer", "port": 1}, [], people.gateway_protected(humans, set()))
            # A Slack participant's model proxy account is not a person's, by name or by UID.
            proxy = {"users": ["UFIXTURE2"], "channels": ["CFIXTURE1"], "modelProxyUser": "example-proxy",
                     "backend": {"url": "http://localhost:4120", "directory": "/srv/participants"}}
            members = [{**cfg["members"][0], "slack": {"participants": proxy}}, *cfg["members"][1:]]
            uids["example-proxy"] = 1700
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be operators"):
                people.check_people(humans, people.slack_model_proxy_uids({**cfg, "members": members}, ()))
            with self.assertRaisesRegex(Invalid, "modelProxyUser must be its dedicated service account"):
                people.slack_model_proxy_uids({**cfg, "members": members}, ["example-proxy"])

    def test_a_real_install_reads_the_identity_registry_strictly(self):
        with tempfile.TemporaryDirectory() as state, patch.object(runtime, "STATE", Path(state)):
            self.assertEqual(people.fleet_service_uids(runtime.STATE, strict=True), set(), "never installed here")
            (Path(state) / "slug").write_text("example-fleet\n")
            self.assertEqual(people.fleet_service_uids(runtime.STATE, strict=False), set(), "a plan leaves it to the real run")
            with self.assertRaisesRegex(Invalid, "identity registry is missing"):
                people.fleet_service_uids(runtime.STATE, strict=True)
            (Path(state) / "identity").mkdir()
            (Path(state) / "identity" / "ss-gateway").write_text("not a UID")
            with self.assertRaisesRegex(Invalid, "identity registry is unreadable"):
                people.fleet_service_uids(runtime.STATE, strict=True)

    def test_maintenance_keeps_working_with_a_request_user_that_no_longer_exists(self):
        config = example_config()
        config["engineer"] = {"enabled": True, "account": "example-engineer", "requestUsers": ["departed"]}
        with tempfile.TemporaryDirectory() as folder, patch.object(runtime, "ETC", Path(folder)), \
                patch.object(runtime.pwd, "getpwnam", side_effect=KeyError("departed")):
            for name, data in (("fleet.json", config), ("secrets.json", officer_secrets())):
                (Path(folder) / name).write_text(json.dumps(data))
                (Path(folder) / name).chmod(0o600)
            runtime.commission(False)  # Nothing is pinned here, and nothing refuses the stale name.

    def test_off_by_default_and_validated_when_on(self):
        self.assertIsNone(validate(example_config(), officer_secrets(), check_files=False)["engineer"])
        self.assertEqual(enabled()["engineer"], {
            "account": "example-engineer", "channel": "#example-fleet-starbase", "checkIntervalSeconds": 300,
            "model": {"family": "claude", "model": "claude-opus-5-5", "effort": "xhigh"},
            "deploymentRepository": None, "requestAccounts": [], "requestUsers": []})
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
        config = example_config()
        config["captains"][0]["id"] = "engineer"
        with self.assertRaisesRegex(Invalid, "engineer member ID is reserved"):
            validate(config, officer_secrets(), check_files=False)

    def test_the_engineers_model_errors_name_the_provider_prefix(self):
        for model, message in (
                ("claude-proxy/gpt-6.2-sol", r"^The engineer model claude-proxy/gpt-6\.2-sol names the wrong provider: "
                                             r".* Use openai-proxy/gpt-6\.2-sol\.$"),
                ("openai-proxy/gpt-6.2-sol#max",
                 r"^Reasoning effort 'max' is not available for the engineer model openai-proxy/gpt-6\.2-sol, which "
                 r"offers low, medium, high, xhigh\.$"),
                ("anthropic/claude-opus-5-5",
                 r"^The engineer model must name the claude-proxy or openai-proxy provider\.$"),
                (5, r"^Give the engineer model as provider/model with an optional #effort\.$")):
            with self.subTest(model=model), self.assertRaisesRegex(Invalid, message):
                enabled(model=model)
        self.assertEqual(enabled(model="openai-proxy/gpt-6.2-sol#high")["engineer"]["model"],
                         {"family": "codex", "model": "gpt-6.2-sol", "effort": "high"})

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
        (self.secrets / "engineer").mkdir(mode=0o700, parents=True, exist_ok=True)
        path = self.secrets / "engineer" / "irc-password"
        path.write_text(password + "\n")
        path.chmod(0o600)

    def snapshot(self, cfg, previous, prune=False, directory=None):
        return runtime.extra_snapshot(cfg, directory, {"engineer": previous} if previous is not None else {},
                                      prune)["engineer"]

    def test_a_password_that_is_not_text_is_refused_by_its_file_name(self):
        self.supply("x")
        (self.secrets / "engineer/irc-password").write_bytes(b"\xff\n")
        with self.assertRaisesRegex(Invalid, r"^engineer/irc-password is not UTF-8 text\.$"):
            self.snapshot(self.remote, None, directory=self.secrets)

    def test_a_local_password_is_generated_and_kept_and_a_remote_one_is_supplied(self):
        with self.assertRaisesRegex(Invalid, "Supply irc-password in the engineer secrets directory"):
            self.snapshot(self.remote, None)
        first = self.snapshot(self.local, None)
        self.assertTrue(first["generated"])
        self.assertEqual(self.snapshot(self.local, first, prune=True), first)
        self.assertEqual(self.snapshot({**self.local, "engineer": None}, first, prune=True), {})
        # A move to a remote server drops the generated password, which that server never registered.
        with self.assertRaisesRegex(Invalid, "Supply irc-password in the engineer secrets directory"):
            self.snapshot(self.remote, first)

    def test_a_supplied_password_is_read_here_kept_and_dropped_by_a_prune(self):
        self.supply("fixture-supplied-password")
        supplied = self.snapshot(self.remote, {}, directory=self.secrets)
        self.assertEqual(supplied, {"irc-password": "fixture-supplied-password", "generated": False})
        # Kept by an upgrade without the secrets directory, local or remote.
        self.assertEqual(self.snapshot(self.remote, supplied), supplied)
        self.assertEqual(self.snapshot(self.local, supplied), supplied)
        # A prune keeps only a generated password: a supplied one must be supplied again.
        with self.assertRaisesRegex(Invalid, "Supply irc-password"):
            self.snapshot(self.remote, supplied, prune=True)
        self.assertTrue(self.snapshot(self.local, supplied, prune=True)["generated"])
        self.assertEqual(self.snapshot(self.remote, supplied, prune=True, directory=self.secrets), supplied)
        # The server's own rules still apply to it.
        self.supply("x" * 300)
        with self.assertRaisesRegex(Invalid, "engineer IRC password"):
            self.snapshot(self.remote, {}, directory=self.secrets)


class SettingsTests(unittest.TestCase):
    def test_units_run_unsandboxed_and_independent_with_a_daily_check(self):
        home = Path("/var/lib/subspace-fleet/engineer")
        files = engineer_install.unit_files(home, Path("/srv/example/etc"), Path("/opt/subspace-fleet"))
        self.assertEqual(set(files), {"subspace-fleet-engineer.service", "subspace-fleet-engineer-daily.service",
                                      "subspace-fleet-engineer-daily.timer", "subspace-fleet-engineer-model.service"})
        service, daily, timer = (files[name] for name in ("subspace-fleet-engineer.service",
                                                           "subspace-fleet-engineer-daily.service",
                                                           "subspace-fleet-engineer-daily.timer"))
        self.assertIn("ExecStart=/usr/bin/python3 /opt/subspace-fleet/lib/engineer.py run "
                      "--config /srv/example/etc/engineer.json", service.splitlines())
        for line in ("User=ss-fleet-engineer", "Restart=always", "WantedBy=multi-user.target",
                     "StartLimitIntervalSec=0", f"WorkingDirectory={home}"):
            self.assertIn(line, service.splitlines())
        worker = files["subspace-fleet-engineer-model.service"]
        for unit in (service, daily, worker):
            # Nothing that waits for or stops with another fleet service, nor a sandbox that would stop sudo.
            self.assertNotRegex(unit, r"(?m)^(After|Requires|BindsTo|PartOf|Requisite|Wants)=")
            self.assertNotRegex(unit, r"NoNewPrivileges|CapabilityBoundingSet|RestrictSUIDSGID|ProtectSystem|"
                                      r"PrivateDevices|SystemCallFilter|LogNamespace")
            self.assertNotIn("LoadCredential", unit)
        self.assertIn("RuntimeDirectory=subspace-fleet-engineer", service.splitlines())
        self.assertNotIn("RuntimeDirectory=", daily)
        self.assertNotIn("RuntimeDirectory=", worker)
        self.assertIn("Restart=always", worker.splitlines())
        self.assertIn("engineer.py model-worker --config /srv/example/etc/engineer.json", worker)
        self.assertIn("engineer.py check --config", daily)
        self.assertTrue({"OnCalendar=daily", "Persistent=true", "WantedBy=timers.target"} <= set(timer.splitlines()))

    def test_settings_name_each_components_source_and_the_service_accepts_them(self):
        url = "https://git.example.com/example/deployment.git"
        cfg = enabled(LOCAL_IRC, deploymentRepository=url)
        home = Path("/var/lib/subspace-fleet/engineer")
        irc = runtime.service_irc(cfg, "example-engineer", "#example-fleet-starbase", "fixture-engineer-password")
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(engineer_install.engineer_model, "BOOTSTRAP_CHECKOUT", Path(folder)):
            payload = {"repo": "https://git.example.com/example/subspace.git", "commit": "2" * 40}
            (Path(folder) / "source.json").write_text(json.dumps(payload))
            settings = engineer_install.settings(
                cfg, home=home, irc=irc, units=["subspace-fleet-gateway.service"], etc=runtime.ETC, app=runtime.APP,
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
                        self.assertEqual(engineer_install.payload_source(), origin)
                    self.assertEqual(len(errors.getvalue().splitlines()), int(warned))
        self.assertEqual(settings["components"]["irc"], {
            "checkout": f"{runtime.APP}/src/irc-{'1' * 40}", "repo": runtime.SUBSPACE_REPO, "ref": "1" * 40})
        self.assertEqual((settings["deploymentRepository"], settings["deploymentRepositoryUrl"]),
                         (str(home / "deployment"), url))
        self.assertEqual((settings["checkIntervalSeconds"], settings["units"]),
                         (300, ["subspace-fleet-gateway.service"]))
        self.assertFalse({"localRequestUids", "requestOperatorUids"} & settings.keys(), "the grant has its own file")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps({**settings, "stateDir": folder}))
            loaded = engineer.load_config(path)
            engineer.check_model_settings(path)
            with patch.object(engineer.jobs.ModelWorker, "loop", autospec=True) as loop, patch.object(engineer.os, "umask"):
                engineer.main(["model-worker", "--config", str(path)])
            loop.assert_called_once()
            worker, = loop.call_args.args
            self.assertEqual((worker.config, worker.settings), (loaded, path))
            self.assertFalse((Path(folder) / "check.lock").exists())
        self.assertEqual((loaded.interval, loaded.irc.account, loaded.checkout),
                         (300, "example-engineer", Path(settings["components"]["subspace"]["checkout"])))
        # The timer and worker are watched, but not the health service or the check the timer starts.
        own = engineer_install.unit_files(home, runtime.ETC, runtime.APP)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "engineer.json"
            path.write_text(json.dumps({**settings, "units": ["subspace-fleet-gateway.service", *own]}))
            loaded = engineer.load_config(path)
        self.assertEqual(loaded.units, ("subspace-fleet-gateway.service", "subspace-fleet-engineer-model.service",
                                        "subspace-fleet-engineer-daily.timer"))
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

            def write(path, content, mode, group="root"):
                path.write_text(content)
                written[path.name] = mode, group

            with (patch.object(runtime, "ETC", etc), patch.object(runtime, "SYSTEMD", etc), patch.object(runtime, "APP", etc),
                  patch.object(runtime, "STATE", etc / "state"), patch.object(runtime, "directory"),
                  patch.object(runtime, "write", write), patch.object(runtime, "account") as account,
                  patch.object(engineer_install, "payload_source", return_value={"repo": None, "ref": None})):
                identity = ENGINEER_USER, etc / "state/engineer"
                runtime.provision_accounts({**cfg, "engineer": None})
                self.assertNotIn(identity, [call.args for call in account.call_args_list])
                account.reset_mock()
                runtime.provision_accounts(cfg)
                self.assertEqual([call.args for call in account.call_args_list].count(identity), 1)
                account.reset_mock()
                runtime.engineer_units(cfg, {"engineer": {"irc-password": "fixture-password"}}, [])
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
                self.assertEqual(written, {"engineer.json": (0o640, "ss-fleet-engineer"),
                                           "engineer-opencode.json": (0o640, "ss-fleet-engineer"),
                                           **{unit: (0o644, "root") for unit in settings["units"]}})
                self.assertEqual(sorted(path.name for path in etc.glob("engineer*")),
                                 ["engineer-opencode.json", "engineer.json"])
                # A rotated key reaches the Engineer at the next install.
                rotated = {**cfg, "proxy": {**cfg["proxy"], "key": "fixture-rotated-proxy-key"}}
                runtime.engineer_units(rotated, {"engineer": {"irc-password": "fixture-password"}}, [])
                self.assertEqual(json.loads((etc / "engineer.json").read_text())["proxyKey"],
                                 "fixture-rotated-proxy-key")
                runtime.engineer_units({**cfg, "engineer": None}, {}, [])
                self.assertEqual(list(etc.glob("engineer*.json")), [])
                account.assert_not_called()

    def test_operators_are_looked_up_before_anything_is_written(self):
        with patch.object(runtime, "write") as write, \
                patch.object(runtime, "provision_accounts") as provision, \
                patch.object(runtime, "check_engineer_identity"), \
                patch.object(people, "firewall_uids", side_effect=Invalid("fixture operators")):
            with self.assertRaisesRegex(Invalid, "fixture operators"):
                runtime.render(enabled(), {})
        write.assert_not_called()
        provision.assert_not_called()

    def test_a_render_resolves_no_requester_and_a_maintenance_render_no_one(self):
        cfg = enabled(requestUsers=["maintainer"])
        with patch.object(people, "request_uids", side_effect=AssertionError("looked up")), \
                patch.object(runtime, "check_engineer_identity"), patch.object(engineer_install, "check_sudo"), \
                patch.object(runtime, "render_fleet") as rendered, \
                patch.object(engineer_install, "grant_sudo"), \
                patch.object(people, "fleet_service_uids", return_value=set()), \
                passwd({"maintainer": 1700}):
            runtime.render(cfg, {})
            self.assertEqual(rendered.call_args.kwargs["humans"], people.HumanUids(set(), {}, set()))
        with tempfile.TemporaryDirectory() as state, patch.object(runtime, "STATE", Path(state)), \
                patch.object(people, "firewall_uids", side_effect=AssertionError("looked up")), \
                patch.object(runtime, "check_crew_ids"), patch.object(runtime, "check_engineer_identity"), \
                patch.object(engineer_install, "check_sudo"), \
                patch.object(runtime, "provision_accounts", side_effect=StopIteration), self.assertRaises(StopIteration):
            runtime.render(cfg, {}, install=False)

    def test_the_one_grant_encoder_writes_only_what_reads_back(self):
        self.assertEqual(engineer_grant.encode({1700: "maintainer", 0: "root"}), GRANT_TEXT)
        for grant in ({1700: "Bad Name"}, {2**32 - 1: "maintainer"}, {"1700": "maintainer"},
                      {uid: "a" * 32 for uid in range(1, 3000)}):
            with self.subTest(grant=len(grant)), self.assertRaisesRegex(ValueError, "Malformed local request grant"):
                engineer_grant.encode(grant)

    def test_prepare_checks_host_identities_before_anything_changes_and_publishing_comes_before_pending_clears(self):
        installer = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        order = [installer.index(step) for step in ('acquire_install_lock /run/lock', '"$runtime" narrow-requests',
                                                    'ensure_packages python3', 'rows=$(payload_rows)',
                                                    'ensure_packages git', 'python3 "$runtime" prepare',
                                                    'install -d -m 0755 "$app"', 'runtime.py" grant-requests',
                                                    'rm -f -- "$state/pending-fleet')]
        self.assertEqual(order, sorted(order))
        proxy = {"users": ["UFIXTURE2"], "channels": ["CFIXTURE1"], "modelProxyUser": "example-proxy",
                 "backend": {"url": "http://localhost:4120", "directory": "/srv/participants"}}
        cfg = enabled(requestUsers=["maintainer"])
        cfg = {**cfg, "members": [{**cfg["members"][0], "slack": {"participants": proxy}}, *cfg["members"][1:]]}
        with tempfile.TemporaryDirectory() as state, patch.object(runtime, "STATE", Path(state)):
            with passwd({"maintainer": 1700, "example-proxy": 1800}):
                self.assertEqual(runtime.check_hosts(cfg, fresh_requests(cfg), strict=True).proxies, {1800})
                (Path(state) / "identity").mkdir()
                (Path(state) / "identity" / "ss-gateway").write_text("1700\n")
                with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                    runtime.check_hosts(cfg, fresh_requests(cfg), strict=True)

    def test_an_overlay_service_uid_cannot_be_a_requester_by_any_name(self):
        cfg = {**enabled(requestUsers=["maintainer"]), "sites": [{"name": "fixture", "overlayUser": "overlay-node"}]}
        with tempfile.TemporaryDirectory() as state, patch.object(runtime, "STATE", Path(state)):
            with passwd({"maintainer": 1700, "overlay-node": 1800}):
                self.assertEqual(runtime.check_hosts(cfg, fresh_requests(cfg), strict=True).requests,
                                 {0: "root", 1700: "maintainer"})
            with passwd({"maintainer": 1700, "overlay-node": 1700}), \
                    self.assertRaisesRegex(Invalid, "overlayUser overlay-node shares a UID with an Engineer request user"):
                runtime.check_hosts(cfg, fresh_requests(cfg), strict=True)
            operator = {**cfg, "operators": ["maintainer"], "engineer": None}
            with passwd({"maintainer": 1700, "overlay-node": 1700}):
                self.assertEqual(runtime.check_hosts(operator, fresh_requests(operator), strict=True).operators, {1700})

    def test_render_takes_config_and_secrets_with_an_optional_prune(self):
        with patch.object(runtime, "read_json", return_value={}), patch.object(runtime, "validate") as check, \
                patch.object(runtime, "installed_fleet_config", return_value=(None, None)), \
                patch.object(runtime, "render") as render, patch.object(runtime, "captain_roots", return_value={}), \
                patch.multiple(runtime, require_usage_guard_source=DEFAULT, require_fleet_chat_source=DEFAULT,
                               require_peer_message_source=DEFAULT, require_slack_participant_source=DEFAULT,
                               require_officer_tool_sources=DEFAULT, check_new_crew_named=DEFAULT), \
                patch.object(runtime.os, "access", return_value=False):
            check.return_value = {**enabled(), "incidentMonitoring": [], "agentDispatch": None}
            runtime.main(["render", "fleet.json", "secrets.json"])  # As the container smoke test runs it.
            self.assertIs(render.call_args.args[2], False)
            runtime.main(["render", "fleet.json", "secrets.json", "true"])
            self.assertIs(render.call_args.args[2], True)
            for argv in (["fleet.json"], ["fleet.json", "secrets.json", "true", "/tmp/stage"]):
                with self.subTest(argv=argv), self.assertRaisesRegex(Invalid, r"render takes CONFIG SECRETS \[PRUNE\]"):
                    runtime.main(["render", *argv])
            with self.assertRaisesRegex(Invalid, "PRUNE must be true or false"):
                runtime.main(["render", "fleet.json", "secrets.json", "yes"])

    def test_grant_requests_publishes_the_installed_fleets_checked_grant(self):
        with tempfile.TemporaryDirectory() as folder:
            etc = Path(folder)
            config = {**example_config(), "engineer": {"enabled": True, "account": "example-engineer",
                                                       "requestUsers": ["maintainer"]}}
            (etc / "fleet.json").write_text(json.dumps(config))
            (etc / "secrets.json").write_text(json.dumps(officer_secrets()))
            for name in ("fleet.json", "secrets.json"):
                (etc / name).chmod(0o600)
            (etc / "identity").mkdir()
            grant = etc / "engineer-requests.json"
            with (patch.object(runtime, "ETC", etc), patch.object(runtime, "STATE", etc),
                  patch.multiple(engineer_grant, PATH=etc / "listener.json", OWNER=os.getuid()), patch.object(os, "fchown"),
                  passwd({"maintainer": 1700})):
                runtime.main(["grant-requests"])
                self.assertEqual(engineer_grant.load(grant), {0: "root", 1700: "maintainer"})
                self.assertFalse(engineer_grant.PATH.exists(), "publishing uses runtime.ETC, not the listener's path")
                (etc / "identity" / "ss-gateway").write_text("1700\n")  # Now a fleet service's UID.
                with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                    runtime.main(["grant-requests"])
                (etc / "identity" / "ss-gateway").unlink()
                # A resolved grant too large to write fails the command itself, leaving the grant as it was.
                with patch.object(engineer_grant, "LIMIT", 20), \
                        self.assertRaisesRegex(Invalid, "request grant cannot be written: it must fit 20 bytes"):
                    runtime.main(["grant-requests"])
                self.assertEqual(engineer_grant.load(grant), {0: "root", 1700: "maintainer"})
                (etc / "fleet.json").write_text(json.dumps({**config, "engineer": {"enabled": False}}))
                runtime.main(["grant-requests"])
                self.assertFalse(grant.exists(), "the Engineer off: no grant")

    def test_installer_only_publishes_admissions_after_activation_and_commissioning(self):
        installer = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        early = installer[installer.index('grant_options=()'):installer.index('install -d -m 0755 "$app"')]
        late = installer[installer.index('python3 "$app/lib/runtime.py" render'):]
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            etc, scratch = work / "etc", work / "scratch"
            etc.mkdir()
            scratch.mkdir()
            path = etc / "engineer-requests.json"
            old = {0: "root", 1700: "kept", 1703: "removed"}
            new = {0: "root", 1700: "kept", 1702: "added"}
            helper = work / "fixture.py"
            helper.write_text(f'''import os
import sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, {str(Path(runtime.__file__).parent)!r})
import engineer_grant
import runtime
etc, scratch, failure = map(Path, sys.argv[1:4])
command, *args = sys.argv[4:]
with patch.object(runtime, "ETC", etc), patch.multiple(engineer_grant, PATH=etc / "engineer-requests.json",
                                                         OWNER=os.getuid()), patch.object(os, "fchown"):
    if command == "prepare":  # As prepare narrows from the validated request policy.
        runtime.publish_grant(engineer_grant.narrowed(runtime.read_grant(), {{"root", "kept", "added"}}))
    elif command == "grant-requests":  # As the installed fleet.json resolves it.
        if failure.name == "grant":
            sys.exit(5)
        with patch.object(runtime, "checked_config"), patch.object(runtime, "check_hosts") as checked:
            checked.return_value.requests = ({new!r} if not args else
                                             {{uid: name for uid, name in {new!r}.items() if runtime.read_grant().get(uid) == name}})
            runtime.grant_requests(args)
    elif command == "commission" and args[-1] != "existing" and failure.name == "commission":
        sys.exit(8)
    elif command == "check" and failure.name == "check":
        sys.exit(7)
''')
            shell = '''
etc=$1 scratch=$2 failure=$3 app=$4 runtime=fixture config=fleet.json secrets=secrets.json app_secrets=
prune_secrets=false no_systemd=false verify_toolchains=false reapply=$5 source=("" "" remote) state=$scratch
python3() { local script=$1; shift; "$PYTHON" "$app/fixture.py" "$etc" "$scratch" "$failure" "$@"; }
start_services() { [[ $failure != activation ]]; }
revoke_engineer_sudo() { :; }
die() { exit 9; }
'''
            (work / "lib").mkdir()
            register = work / "lib/fleetctl.py"
            register.write_text("#!/bin/sh\nexit 0\n")
            register.chmod(0o755)
            for failure, reapply in [(name, "false") for name in
                                     ("before-render", "check", "activation", "commission", "grant", "none")] + [("none", "true")]:
                with self.subTest(failure=failure, reapply=reapply):
                    path.write_text(engineer_grant.encode(old))
                    (scratch / "pending").touch()
                    middle = 'exit 6\n' if failure == "before-render" else ""
                    result = subprocess.run(["bash", "-euc", shell + early + middle + late, "fixture", etc, scratch,
                                             failure, work, reapply], env={**os.environ, "PYTHON": sys.executable},
                                            capture_output=True, timeout=10)
                    self.assertEqual(result.returncode == 0, failure == "none", result.stderr)
                    self.assertEqual(engineer_grant.decode(path.read_text()),
                                     new if failure == "none" and reapply == "false" else {0: "root", 1700: "kept"})
                    self.assertEqual((scratch / "pending").exists(), failure != "none",
                                     "the install stays pending unless its grant was published")

    def test_reinstall_replaces_an_invalid_utf8_grant_at_its_original_path(self):
        class FixturePath(type(Path())):
            # Model the installer replacing a file it already owns on a VM.
            def stat(self, **kwargs):
                info = super().stat(**kwargs)
                return SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_gid=0, st_size=info.st_size)

        with tempfile.TemporaryDirectory() as folder, patch.object(runtime.os, "fchown"):
            path = FixturePath(folder) / "engineer-requests.json"
            path.write_bytes(b"\xff")
            path.chmod(0o644)
            with patch.object(runtime, "ETC", FixturePath(folder)):
                runtime.publish_grant(engineer_grant.narrowed(runtime.read_grant(), {"maintainer"}))
                self.assertFalse(path.exists(), "an unreadable grant narrows to nobody: no file, never {}")
                path.write_bytes(b"\xff")
                runtime.publish_grant({0: "root", 1700: "maintainer"})
            self.assertEqual(engineer_grant.decode(path.read_text()), {0: "root", 1700: "maintainer"})

    def test_firewall_adds_the_engineer_only_to_the_model_proxy(self):
        cfg = enabled()
        uids = {"root": 0, runtime.VIEW: 701, "ss-atlas": 702, "ss-ouzel": 703, runtime.GATEWAY: 704, ENGINEER_USER: 790}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "identity").mkdir()
            with (patch.object(runtime, "STATE", path), patch.object(runtime, "ETC", path),
                  patch.object(runtime, "SYSTEMD", path), patch.object(runtime.network, "resolvers", return_value=[]),
                  patch.object(runtime, "write", lambda target, text, *_: target.write_text(text)),
                  patch.object(runtime.pwd, "getpwnam", lambda user: SimpleNamespace(pw_uid=uids[user]))):
                operators = fresh_humans(cfg)
                runtime.render_firewall({**cfg, "engineer": None}, {"atlas": 4097, "ouzel": 4098}, operators)
                before = (path / "firewall.nft").read_text().splitlines()
                runtime.render_firewall(cfg, {"atlas": 4097, "ouzel": 4098}, operators)
                after = (path / "firewall.nft").read_text().splitlines()
        self.assertEqual(len(before), len(after))
        change, = [(old, new) for old, new in zip(before, after) if old != new]
        self.assertIn(f'tcp dport {cfg["proxy"]["port"]} ', change[0])

        def members(line):  # the UIDs in the rule's set, in whatever order nft is given them
            return set(line.partition("{")[2].partition("}")[0].replace(",", " ").split())

        self.assertEqual(members(change[1]), members(change[0]) | {"790"})
        self.assertEqual(change[1].partition("{")[0], change[0].partition("{")[0])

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
            runtime.render_irc(cfg, {"engineer": {"irc-password": "fixture-engineer-password"}})
        self.assertIn({"name": "example-engineer", "password": "fixture-engineer-password"},
                      json.loads(written["accounts.json"]))
        self.assertIn({"name": "#example-fleet-repairs"}, json.loads(written["channels.json"]))


class SudoTests(unittest.TestCase):
    """The rule, against a temporary sudoers file and drop-in directory."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.drop_ins = self.root / "sudoers.d"
        self.drop_ins.mkdir()
        (self.root / "sudoers").write_text(f"Defaults env_reset\n@includedir {self.drop_ins}\n")
        for name, value in (("SUDOERS", self.root / "sudoers"), ("SUDOERS_D", self.drop_ins),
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

    def test_each_missing_prerequisite_stops_before_anything_is_written(self):
        cases = (("SUDO", ("/nonexistent/sudo",), "needs sudo: /nonexistent/sudo is not executable"),
                 ("VISUDO", "/nonexistent/visudo", "needs sudo: /nonexistent/visudo is not executable"),
                 ("SUDOERS_D", self.root / "absent", r"needs the directory \S+/absent"),
                 ("SUDOERS", self.root / "absent-sudoers", r"needs \S+/absent-sudoers to include \S+/sudoers\.d"))
        for name, value, message in cases:
            with self.subTest(name=name), patch.object(engineer_install, name, value), \
                    self.assertRaisesRegex(Invalid, message):
                engineer_install.check_sudo()
        self.assertEqual(os.listdir(self.drop_ins), [])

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
            # The registered account, the same UID and home, or none yet, passes; the symlinked drop-in directory
            # is what stops these renders.
            for account in (SimpleNamespace(pw_uid=990, pw_dir=home), None):
                def named(user):
                    if user == "root":
                        return SimpleNamespace(pw_uid=0)
                    if account is None:
                        raise KeyError(user)
                    return account
                with patch.object(runtime.pwd, "getpwnam", side_effect=named), \
                        self.assertRaisesRegex(Invalid, "needs the directory"):
                    runtime.render(cfg, {})
            # Deleted and made again by someone else, with another UID: a dry run refuses it and changes nothing; a
            # real run removes the rule first, as it names the account.
            with patch.object(runtime.pwd, "getpwnam", lambda user: SimpleNamespace(pw_uid=0 if user == "root" else 1234,
                                                                                   pw_dir=home)):
                with self.assertRaisesRegex(Invalid, r"outside this fleet\. Resolve"):
                    runtime.engineer_preflight(real=False)
                self.assertTrue(self.rule.exists())
                with self.assertRaisesRegex(Invalid, "outside this fleet, so its sudo rule was removed"):
                    runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())

    def test_render_checks_sudoers_once_after_identity(self):
        order = []
        with patch.object(runtime, "check_engineer_identity", side_effect=lambda **_: order.append("identity")), \
             patch.object(engineer_install, "check_sudoers", side_effect=lambda: order.append("sudoers")), \
             patch.object(runtime, "render_fleet", side_effect=lambda *_, **__: order.append("render")), \
             patch.object(engineer_install, "grant_sudo", side_effect=lambda _: order.append("grant")), \
             patch.object(people, "firewall_uids", side_effect=lambda *_: order.append("hosts")), \
             patch.object(people, "check_people"), patch.object(people, "fleet_service_uids"):
            runtime.render(enabled(), {})
        self.assertEqual(order, ["identity", "hosts", "sudoers", "render", "grant"])

    def test_a_failing_host_preflight_never_leaves_a_stale_rule(self):
        # The Engineer's account is not this fleet's: its rule goes, by name, before the host preflight could fail.
        self.rule.write_text(RULE)
        with patch.object(runtime, "account_matches", return_value=False), \
                patch.object(runtime.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=1900)), \
                patch.object(people, "firewall_uids", side_effect=Invalid("fixture host preflight")) as preflight:
            with self.assertRaisesRegex(Invalid, "outside this fleet, so its sudo rule was removed"):
                runtime.render(enabled(), {})
        self.assertFalse(self.rule.exists())
        preflight.assert_not_called()

    def test_only_an_unreadable_sudoers_path_is_left_to_the_real_run(self):
        self.drop_ins.rmdir()
        for real in (False, True):
            with self.subTest(real=real), self.assertRaisesRegex(Invalid, "needs the directory"):
                engineer_install.preflight(real=real)
        self.drop_ins.mkdir()
        self.assertFalse(engineer_install.preflight(real=False))
        with patch.object(engineer_install.os, "access", lambda path, _mode: path != self.drop_ins):
            self.assertTrue(engineer_install.preflight(real=False))
            with self.assertRaisesRegex(Invalid, "Cannot read"):
                engineer_install.preflight(real=True)

    def test_a_render_without_the_engineer_revokes_its_sudo_before_anything_can_fail(self):
        self.rule.write_text(RULE)
        cfg = validate(example_config(), officer_secrets(), check_files=False)
        with patch.object(runtime, "check_crew_ids", side_effect=Invalid("fixture failure")), \
                patch.object(people, "firewall_uids"), patch.object(people, "check_people"), \
                patch.object(people, "fleet_service_uids"):
            with self.assertRaisesRegex(Invalid, "fixture failure"):
                runtime.render(cfg, {})
            self.assertFalse(self.rule.exists())
            self.rule.mkdir()
            with self.assertRaisesRegex(Invalid, "is a directory, not the Chief Engineer's rule"):
                runtime.render(cfg, {})


class PrepareTests(unittest.TestCase):
    def test_narrowing_comes_first_and_survives_any_later_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            etc, stage = root / "etc", root / "stage"
            etc.mkdir()
            stage.mkdir()
            config = {**example_config(), "operatorUsers": ["deleted"],
                      "engineer": {"enabled": True, "account": "example-engineer", "requestUsers": []}}
            private = root / "fleet.secrets.json"
            private.write_text(json.dumps(officer_secrets()))
            private.chmod(0o600)
            secrets = root / "secrets/engineer"
            secrets.mkdir(parents=True, mode=0o700)
            (secrets / "irc-password").write_text("fixture-engineer-password\n")
            (secrets / "irc-password").chmod(0o600)
            path = etc / "engineer-requests.json"
            fleet = root / "fleet.json"
            prepare = ["prepare", str(fleet), str(private), str(stage), str(secrets.parent), "false"]
            with (patch.object(runtime, "ETC", etc), patch.object(runtime, "STATE", root / "state"),
                  patch.multiple(engineer_grant, PATH=path, OWNER=os.getuid()), patch.object(os, "fchown"),
                  patch.object(runtime, "engineer_preflight"),
                  patch.object(runtime, "readable_without_credentials", return_value=True),
                  patch.object(runtime, "require_officer_tool_sources")):
                # The removed requester goes in the same edit as a misspelt setting, a deleted dashboard account,
                # a failing network check or a missing CA file: narrowing, which reads the engineer section alone
                # and looks up no account, has already revoked it when prepare refuses.
                for change, accounts, failing, message in (
                        ({"engineer": {**config["engineer"], "checkIntervalSecnds": 300}}, {"deleted": 1800}, None,
                         "engineer contains an unknown field: checkIntervalSecnds"),
                        ({}, {}, None, "Every operatorUsers entry must name an existing Linux account"),
                        ({}, {"deleted": 1800}, Invalid("fixture network check"), "fixture network check"),
                        ({"irc": {**config["irc"], "tls": True, "caFile": str(root / "missing-ca.pem")}},
                         {"deleted": 1800}, None, "irc.caFile must name an existing file")):
                    path.write_text(GRANT_TEXT)
                    fleet.write_text(json.dumps({**config, **change}))
                    with self.subTest(message=message):
                        with patch.object(people.pwd, "getpwuid", side_effect=AssertionError("looked up")), \
                                patch.object(people.pwd, "getpwnam", side_effect=AssertionError("looked up")):
                            runtime.main(["narrow-requests", str(fleet)])
                        self.assertEqual(engineer_grant.load(path), {0: "root"})
                        with passwd(accounts), patch.object(runtime, "check_sign_in", side_effect=failing), \
                                self.assertRaisesRegex(Invalid, message):
                            runtime.main(prepare)
                        self.assertEqual(engineer_grant.load(path), {0: "root"})
                # A request policy that cannot be read keeps root alone and stops the install; the Engineer off
                # removes the grant.
                for section, message in (({"enabled": True, "requestUsers": ["Bad Name"]}, "Invalid engineer"),
                                         ({"enabled": "yes"}, "Expected true or false"),
                                         ([], "engineer must be an object")):
                    path.write_text(GRANT_TEXT)
                    fleet.write_text(json.dumps({**config, "engineer": section}))
                    with self.subTest(section=section), self.assertRaisesRegex(Invalid, message):
                        runtime.main(["narrow-requests", str(fleet)])
                    self.assertEqual(engineer_grant.load(path), {0: "root"})
                fleet.write_text("not JSON\n")
                path.write_text(GRANT_TEXT)
                with self.assertRaisesRegex(Invalid, "Cannot read JSON"):
                    runtime.main(["narrow-requests", str(fleet)])
                self.assertEqual(engineer_grant.load(path), {0: "root"})
                fleet.write_text(json.dumps({**config, "engineer": {"enabled": False}}))
                runtime.main(["narrow-requests", str(fleet)])
                self.assertFalse(path.exists(), "the Engineer off admits no one")

    def test_a_failing_bootstrap_after_narrowing_keeps_the_revocation(self):
        """install.sh narrows straight after taking its lock, so a bootstrap step that then fails cannot undo it."""
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        start = script.index("acquire_install_lock /run/lock/subspace-fleet.lock\n")
        narrow = script[start:script.index("\nfi\n", start) + 4]
        bootstrap = script[script.index("if ! command -v git >/dev/null; then"):]
        bootstrap = bootstrap[:bootstrap.index("\nfi\n") + 4]
        program = ("runtime=runtime.py action=$1 config=fleet.json\n"
                   "acquire_install_lock() { echo lock; }\n"
                   "python3() { echo \"python3 $*\"; }\n"
                   "command() { [[ $2 == python3 ]]; }\n"
                   "ensure_packages() { echo \"apt $*\"; return 100; }\n" + narrow + bootstrap)
        for action, expected in (("upgrade", ["lock", "python3 runtime.py narrow-requests fleet.json", "apt git"]),
                                 ("uninstall", ["lock", "apt git"])):
            with self.subTest(action=action):
                result = subprocess.run(["bash", "-euc", program, "narrow-test", action], capture_output=True,
                                        text=True)
                self.assertEqual(result.returncode, 100, result.stderr)
                self.assertEqual(result.stdout.splitlines(), expected)

    def test_a_reapply_after_failed_revocation_never_readmits_the_removed_user(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            old = {**example_config(), "engineer": {"enabled": True, "account": "example-engineer",
                                                    "requestUsers": ["maintainer"]}}
            new = {**old, "irc": {**old["irc"], "tls": True, "caFile": str(root / "missing-ca.pem")},
                   "engineer": {**old["engineer"], "requestUsers": []}}
            desired, installed, secrets = (root / name for name in ("desired.json", "fleet.json", "secrets.json"))
            for path, content in ((desired, new), (installed, old), (secrets, officer_secrets())):
                path.write_text(json.dumps(content))
                path.chmod(0o600)
            grant = root / engineer_grant.FILENAME
            with (patch.object(runtime, "ETC", root), patch.object(runtime, "STATE", root),
                  patch.object(engineer_grant, "OWNER", os.getuid()), patch.object(os, "fchown"),
                  patch.object(runtime, "engineer_preflight"), patch.object(runtime, "require_officer_tool_sources"),
                  patch.object(runtime, "readable_without_credentials", return_value=True)):
                with passwd({"maintainer": 1700}):
                    runtime.main(["grant-requests"])
                    self.assertEqual(engineer_grant.load(grant), {0: "root", 1700: "maintainer"})
                runtime.main(["narrow-requests", str(desired)])
                with self.assertRaisesRegex(Invalid, "irc.caFile must name an existing file"):
                    runtime.main(["prepare", str(desired), str(secrets), str(root / "stage"), "", "false"])
                self.assertEqual(engineer_grant.load(grant), {0: "root"})
                self.assertEqual(json.loads(installed.read_text()), old)
                stage = root / "stage"
                stage.mkdir()
                supplied = root / "supplied/engineer"
                supplied.mkdir(mode=0o700, parents=True)
                password = supplied / "irc-password"
                password.write_text("fixture-engineer-password\n")
                password.chmod(0o600)
                with passwd({}):  # The old fleet still names maintainer, but that account no longer exists.
                    runtime.main(["narrow-requests", str(installed)])
                    self.assertEqual(engineer_grant.load(grant), {0: "root"}, "narrowing never readmits")
                    runtime.main(["prepare", str(installed), str(secrets), str(stage), str(supplied.parent), "false", "--reapply"])
                    (root / "extra-secrets.json").write_bytes((stage / "extra-secrets.json").read_bytes())
                    (root / "extra-secrets.json").chmod(0o600)
                    with (patch.object(runtime, "check_engineer_identity"), patch.object(engineer_install, "check_sudo"),
                          patch.object(engineer_install, "grant_sudo"), patch.object(runtime, "render_fleet") as rendered):
                        runtime.main(["render", str(installed), str(secrets), "false"])
                        self.assertEqual(rendered.call_args.kwargs["humans"].requests, {}, "render resolves none")
                    runtime.main(["grant-requests", "--reapply"])
                    self.assertEqual(engineer_grant.load(grant), {0: "root"})
                    grant.unlink()
                    runtime.main(["grant-requests", "--reapply"])
                    self.assertFalse(grant.exists(), "a repair does not recreate an absent grant")

    def test_prepare_asks_install_sh_for_sudo_only_when_the_engineer_is_on(self):
        for on in (True, False):
            with self.subTest(on=on), tempfile.TemporaryDirectory() as folder:
                work = Path(folder)
                config = example_config()
                if on:
                    config["engineer"] = {"enabled": True, "account": "example-engineer"}
                    (work / "secrets/engineer").mkdir(mode=0o700, parents=True)
                    (work / "secrets/engineer/irc-password").write_text("fixture-engineer-password\n")
                    (work / "secrets/engineer/irc-password").chmod(0o600)
                (work / "fleet.json").write_text(json.dumps(config))
                (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
                (work / "fleet.secrets.json").chmod(0o600)
                (work / "stage").mkdir()
                inputs = [str(work / "fleet.json"), str(work / "fleet.secrets.json")]
                directory = str(work / "secrets") if on else ""
                sudoers = work / "sudoers"
                with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                        patch.object(runtime, "readable_without_credentials", return_value=True), \
                        patch.object(runtime, "require_officer_tool_sources"), \
                        patch.object(engineer_install, "SUDOERS", sudoers), \
                        patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                        patch.object(engineer_install, "SUDO", (str(work / "absent-sudo"),)), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    (work / "sudoers.d").mkdir()
                    prepare = ["prepare", *inputs, str(work / "stage"), directory, "false"]
                    plan = ["plan", *inputs, directory, "false", "no-systemd"]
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
                    if on:
                        sudoers.touch()
                        for argv in (prepare, plan):
                            with patch.object(runtime.pwd, "getpwnam", side_effect=KeyError("ss-fleet-engineer")), \
                                    patch.object(engineer_install, "check_sudoers", side_effect=Invalid("fixture sudoers")), \
                                    self.assertRaisesRegex(Invalid, "fixture sudoers"):
                                runtime.main(argv)
                self.assertEqual((work / "stage" / "engineer-sudo").exists(), on)
                staged = json.loads((work / "stage" / "extra-secrets.json").read_text())["engineer"]
                self.assertEqual(staged.get("irc-password"), "fixture-engineer-password" if on else None)


    def test_prepare_removes_a_re_created_accounts_rule_and_plan_changes_nothing(self):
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
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", work / "sudoers"), \
                    patch.object(engineer_install, "SUDOERS_D", drop_ins), \
                    patch.object(runtime.pwd, "getpwnam", lambda _user: stranger), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(Invalid, r"outside this fleet\. Resolve"):
                    runtime.main(["plan", *inputs, "", "false", "no-systemd"])
                self.assertEqual(rule.read_text(), RULE)
                with self.assertRaisesRegex(Invalid, "outside this fleet, so its sudo rule was removed"):
                    runtime.main(["prepare", *inputs, str(work / "stage"), "", "false"])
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
            (work / "secrets/engineer").mkdir(mode=0o700, parents=True)
            (work / "secrets/engineer/irc-password").write_text("fixture-engineer-password\n")
            (work / "secrets/engineer/irc-password").chmod(0o600)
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
            with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                    patch.object(runtime, "readable_without_credentials", return_value=True), \
                    patch.object(runtime, "require_officer_tool_sources"), \
                    patch.object(engineer_install, "SUDOERS", sudoers), \
                    patch.object(engineer_install, "SUDOERS_D", work / "sudoers.d"), \
                    patch.object(runtime.pwd, "getpwnam", lambda user: SimpleNamespace(pw_uid=0) if user == "root" else account), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                # The installed modes, as a user other than root sees them: root's sudoers and identity records.
                sudoers.chmod(0o000)
                identity.chmod(0o000)  # 0700 and root's on a VM: unreadable either way.
                try:
                    runtime.main(plan)
                    self.assertIn("The real run checks ss-fleet-engineer", output.getvalue())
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


if __name__ == "__main__":
    unittest.main()
