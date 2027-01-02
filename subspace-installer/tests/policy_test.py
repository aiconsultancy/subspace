"""Offline checks for network, GitHub and workspace policy."""

import contextlib
import hashlib
import io
import ipaddress
import json
import os
import re
import shutil
import ssl
import stat
import subprocess
import tarfile
import tempfile
import sys
from pathlib import Path
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import fixture  # noqa: E402
import stargate_source_fixture as stargate_fixture  # noqa: E402
from stargate_source_fixture import (feature, require_feature, stargate_features, stargate_generation,  # noqa: E402
                                     stargate_path)
import people
from fixture import example_config, firewall_names, firewall_users, officer_secrets, passwd  # noqa: E402
import fleet_records  # noqa: E402
import github_app
from github_policy import PolicyError, check_push, cli_permissions, merge_repository
import install_trace  # noqa: E402
import installer_io
from network import ip_address, rules
import officer_code
import payload
from payload import parse, read_payload
import roles
from roles import default_permissions
import runtime
import suco
import setup_stubs
from fleet_validate import Invalid
from runtime import repository_config, toolchain_config, validate
import standard_channels
from stargate_source import StagedStargate
import workspaces


def stargate_with(*names):
    """A Stargate with only these features (runtime.STARGATE_FEATURES), for role_documents."""
    return SimpleNamespace(has=lambda name: name in names)


def fleet_job_status(person):
    """The rear admiral's read-only fleet-job grants (runtime.FLEET_JOB_STATUS); other officers get none."""
    return [{"action": "shell", "resource": command, "effect": "allow"}
            for command in runtime.FLEET_JOB_STATUS] if person["role"] == "rear_admiral" else []


def officer_tools(cfg):
    features = stargate_features(cfg)
    require_feature(cfg, features, "channel_status", "independent_status_fleet", "human_controlled", "crew_scheduling",
                            "morning_summary", "summary_active", "summary_inactive", "signed_publication")
    runtime.require_officer_tool_sources(cfg, features)


def selection_args(verb, work):
    stage = work / f"stage-{verb}"
    stage.mkdir(exist_ok=True)
    return ["--stage", str(stage)]


# Tests never reach the network: Git's anonymous repository check is replaced here; RepositoryAccessTests
# checks the real one.
readable_without_credentials = runtime.readable_without_credentials
runtime.readable_without_credentials = lambda url: True


def setUpModule():
    temporary = tempfile.TemporaryDirectory()
    unittest.addModuleCleanup(temporary.cleanup)
    patcher = patch.object(runtime.engineer_install, "SUDOERS_D", Path(temporary.name) / "sudoers.d")
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


def stargate_team_problems(team):
    """Stargate's own check of a crew team (src/coordination/crew/team.ts, from its release that lets a crew name
    differ from its ID): crew IDs unique and none the captain's, captain or all; compared without case, a name is
    no other member's name or ID, nor captain or all. The members it would refuse."""
    problems, ids = [], {team["captain"]["id"], "captain", "all"}
    for member in team["crew"]:
        if member["id"] in ids:
            problems.append(member["id"])
        ids.add(member["id"])
    members = [team["captain"], *team["crew"]]
    owners = {"captain": -1, "all": -1, **{member["id"]: index for index, member in enumerate(members)}}
    for index, member in enumerate(members):
        name = member.get("name", "").strip().lower()
        if name and owners.setdefault(name, index) != index:
            problems.append(member.get("name"))
    return problems


def api_secrets():
    """The example's officer secrets plus the fixture API token that an API configuration needs."""
    return {**officer_secrets(), "apiToken": "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhZG1pbiJ9.admin"}


def extra_snapshot(cfg, directory, previous, prune, installed=None, *, deferred=False):
    """runtime.extra_snapshot, whose installed and deferred are required keywords, with the tests' defaults."""
    return runtime.extra_snapshot(cfg, directory, previous, prune, installed=installed, deferred=deferred)


# The last commit on main before the Engineer's effective-config report gave addresses as text.
MERGE_BASE = "d11d0c620717defdabc005054370b744c0d4924b"


class EffectiveConfigTests(unittest.TestCase):
    @staticmethod
    def effective_config(config, private, installed=None, *, lib=None, check=True, installed_path=None):
        """The effective-config verb's output for config and private, run as the installer runs it (from lib, if
        given, instead of this checkout's)."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            files = (("fleet.json", config), ("secrets.json", private), ("installed.json", installed))
            for name, value in files:
                if value is not None:
                    target = path / name
                    target.write_text(json.dumps(value))
                    target.chmod(0o600)
            program = Path(lib or Path(runtime.__file__).parent) / "runtime.py"
            argv = [sys.executable, "-B", str(program), "effective-config", "--config", str(path / "fleet.json"),
                    "--secrets", str(path / "secrets.json")]
            if installed is not None:
                argv += ["--installed", str(path / "installed.json")]
            if installed_path is not None:
                argv += ["--installed", str(installed_path)]
            return subprocess.run(argv, capture_output=True, text=True, check=check)

    def test_effective_config_reports_cidr_egress_and_gateway_addresses_as_text(self):
        config, private = self.featured()
        config["agentEgress"] = ["10.30.0.0/24:443", "[fd00:1::/64]:8443"]
        site = {"address": "10.20.0.6", "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"]}
        config["sites"].append({**site, "name": "gateway", "hosts": ["gateway.fleet.example.com"], "upstream": 845,
                                "upstreamHost": "gateway.fleet.example.com"})
        config["loopbackGateway"] = {"user": "fleetgateway", "port": 845, "services": ["stargate"], "officers": [],
                                     "httpsEgress": ["10.20.1.5", "fd00::5"]}
        settings = json.loads(self.effective_config(config, private).stdout)["settings"]
        self.assertEqual(settings["agentEgress"], [["10.30.0.0/24", 443], ["fd00:1::/64", 8443]])
        self.assertEqual(settings["loopbackGateway"]["httpsEgress"], ["10.20.1.5", "fd00::5"])

    def test_every_option_the_engineer_interface_declares_is_registered(self):
        # Thermo F1: the production engineer_pair.interface, on this repository's own runtime.py, reads exactly what
        # it declares; and each entry is an option its verb parses.
        import engineer_pair

        tree = Path(runtime.__file__).resolve().parents[2]
        self.assertEqual(engineer_pair.interface(tree), frozenset(runtime.ENGINEER_INTERFACE))
        self.assertIn(engineer_pair.INSTALLED, runtime.ENGINEER_INTERFACE)
        self.assertIn(engineer_pair.OFFLINE, runtime.ENGINEER_INTERFACE)
        self.assertIn(engineer_pair.PLAN_INSTALLED, runtime.ENGINEER_INTERFACE)
        actions = runtime.installer_actions()
        for entry in runtime.ENGINEER_INTERFACE:
            with self.subTest(entry=entry):
                verb, option = entry.split(" ")
                self.assertTrue(any(option in action.option_strings for action in actions[verb]._actions))

    def test_effective_config_follows_the_installed_snapshot_it_is_given(self):
        # An upgrade from a local IRC fleet without Fleet Audit keeps it off; a fresh install defaults it on.
        config, private = example_config(), officer_secrets()
        config["irc"] = {"mode": "local", "allowedAccounts": ["operator"],
                         "compose": {"operator": "ircop", "ref": "0" * 40}}
        private["ircOperatorPassword"] = "fixture-operator-password"
        fresh = json.loads(self.effective_config(config, private).stdout)["settings"]["irc"]
        self.assertEqual(fresh["auditChannel"], "#example-fleet-audit")
        for previous, expected in ((False, None), (True, "#example-fleet-audit")):
            with self.subTest(fleetAudit=previous):
                installed = {"irc": {"mode": "local", "fleetAudit": previous}}
                upgrade = json.loads(self.effective_config(config, private, installed).stdout)["settings"]["irc"]
                self.assertEqual(upgrade["auditChannel"], expected)

    def test_an_installed_snapshot_that_is_not_an_object_is_refused(self):
        # Sol P3: --installed with JSON null, a list or a string is no installed fleet, never a fresh install.
        config, private = example_config(), officer_secrets()
        for installed in (None, [], "fleet"):
            with self.subTest(installed=installed), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "installed.json"
                path.write_text(json.dumps(installed))
                path.chmod(0o600)
                completed = self.effective_config(config, private, lib=None, check=False, installed_path=path)
                self.assertNotEqual(completed.returncode, 0)
                self.assertEqual(completed.stdout, "")
                self.assertIn("Could not validate effective configuration.", completed.stderr)

    @unittest.skipUnless(subprocess.run(("git", "-C", str(Path(__file__).parent), "cat-file", "-e",
                                         f"{MERGE_BASE}^{{commit}}"), capture_output=True).returncode == 0,
                         "needs the merge-base commit's installer in this clone's history")
    def test_the_merge_base_installer_cannot_report_an_egress_address(self):
        # Sol P2, Opus P3-2: the installer before this report cannot give an address in agentEgress, so a fleet
        # with one blocks with UNREPORTED_BASE and points to offline verification.
        config, private = self.featured()
        config["agentEgress"] = ["10.30.0.0/24:443"]
        with tempfile.TemporaryDirectory() as directory:
            archive = subprocess.run(("git", "-C", str(Path(__file__).resolve().parents[2]), "archive", MERGE_BASE,
                                      "subspace-installer/lib"), capture_output=True, check=True).stdout
            subprocess.run(("tar", "-x", "-C", directory), input=archive, check=True)
            lib = Path(directory) / "subspace-installer/lib"
            legacy = self.effective_config(config, private, lib=lib, check=False)
            self.assertNotEqual(legacy.returncode, 0)
            self.assertEqual(legacy.stdout, "")
        self.assertEqual(self.effective_config(config, private).returncode, 0, "this report gives it as text")

    def test_effective_config_never_reads_the_hosts_engine_ports(self):
        config, private = example_config(), officer_secrets()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            for name, value in (("fleet.json", config), ("secrets.json", private)):
                (path / name).write_text(json.dumps(value))
                (path / name).chmod(0o600)
            options = SimpleNamespace(config=path / "fleet.json", secrets=path / "secrets.json", installed=None)
            with (patch.object(runtime, "engine_ports", side_effect=AssertionError("read host state")) as host,
                  contextlib.redirect_stdout(io.StringIO()) as printed):
                runtime.print_effective_config(options)
        host.assert_not_called()
        self.assertIn("secretLengths", json.loads(printed.getvalue()))

    def test_a_runtime_with_an_older_effective_helper_refuses_instead_of_reporting(self):
        # An interrupted upgrade can publish runtime.py before engineer_effective.py. The older helper has no
        # effective_report, so the verb fails closed with no settings rather than use the older projection.
        older = ('import json\n'
                 'def monitoring_summary(watches):\n    return watches\n'
                 'def redacted_report(effective, credentials, private_paths):\n'
                 '    return json.dumps({"settings": effective, "secretLengths": []}, default=str)\n')
        config, private = example_config(), officer_secrets()
        with tempfile.TemporaryDirectory() as directory:
            lib = Path(directory) / "lib"
            shutil.copytree(Path(runtime.__file__).parent, lib, ignore=shutil.ignore_patterns("__pycache__"))
            (lib / "engineer_effective.py").write_text(older)
            completed = self.effective_config(config, private, lib=lib, check=False)
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(completed.stdout, "")
        self.assertIn("Could not validate effective configuration.", completed.stderr)

    def test_effective_config_verb_never_prints_secret_values(self):
        config, private = example_config(), officer_secrets()
        config["name"] = f"Fixture with duplicated {private['proxyKey']}"
        private["incidentMonitoringEnv"] = {"STARGATE_MONITOR_SAMPLE_TOKEN": "fixture-monitor-value"}
        completed = self.effective_config(config, private)

        self.assertEqual(completed.stderr, "")
        for secret in (private["proxyKey"], *private["ircPasswords"].values(), *private["incidentMonitoringEnv"].values()):
            self.assertNotIn(secret, completed.stdout)
        body = json.loads(completed.stdout)
        self.assertEqual(body["settings"]["name"], "[redacted]")
        self.assertEqual(body["settings"]["proxy"]["key"], "[redacted]")
        self.assertIn({"path": ["proxyKey"], "length": len(private["proxyKey"])}, body["secretLengths"])

    def test_a_credential_in_a_secrets_file_name_refuses_the_whole_report(self):
        # secretLengths names each credential by its path in the secrets file: a monitoring variable whose name
        # holds another credential would publish it there, so nothing is reported.
        config, private = example_config(), officer_secrets()
        private["incidentMonitoringEnv"] = {f"STARGATE_MONITOR_{private['proxyKey'].upper()}": "fixture-monitor-value"}
        private["proxyKey"] = private["proxyKey"].upper()
        completed = self.effective_config(config, private, check=False)
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(completed.stdout, "")
        self.assertIn("Could not validate effective configuration.", completed.stderr)
        self.assertNotIn(private["proxyKey"], completed.stderr)

    def test_a_credential_named_by_an_input_path_refuses_the_whole_report(self):
        # inputPaths are published as they are: a credential equal to a raw input's name would be there in clear.
        config, private = example_config(), officer_secrets()
        private["incidentMonitoringEnv"] = {"STARGATE_MONITOR_EXAMPLE": "githubPolicy"}
        completed = self.effective_config(config, private, check=False)
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(completed.stdout, "")
        self.assertIn("Could not validate effective configuration.", completed.stderr)

    def test_enabled_engineer_reports_request_users_in_stable_order(self):
        config, private = example_config(), officer_secrets()
        config["engineer"] = {"enabled": True, "account": "example-engineer",
                              "requestUsers": ["zoe", "amy"]}
        first = self.effective_config(config, private).stdout
        self.assertEqual(json.loads(first)["settings"]["engineer"]["requestUsers"], ["amy", "zoe"])
        config["engineer"]["requestUsers"].reverse()
        self.assertEqual(first, self.effective_config(config, private).stdout)

    def test_runtime_starts_without_the_effective_config_module(self):
        # An interrupted upgrade can publish runtime.py before engineer_effective.py: every other command still runs.
        code = "import sys, runtime; sys.exit('engineer_effective' in sys.modules)"
        subprocess.run([sys.executable, "-B", "-c", code], cwd=Path(runtime.__file__).parent, check=True)

    def test_effective_config_shows_only_the_monitoring_mode_and_source_type(self):
        # Credentials written into fleet.json itself, which the secrets file cannot name as values to redact: under
        # any key whose value validate() does not check, in any JSON type, and as a source key itself.
        module_secret = "Server=db.example.com;Password=fixture-fleet-json-only"
        sentry_secret = "https://fixture-key@sentry.example.com/1"
        nested_secret = "postgres://app:fixture-nested-password@db.example.com/app"
        label_secret = "0123456789abcdeffixture0123456789"  # shaped like any other label
        numeric_secret = 802731946518  # a digits-only password written as a JSON number
        key_secret = "fixture-key-as-a-name-7d1c"
        config, private = example_config(), officer_secrets()
        config["incidentMonitoring"] = [
            {"id": "custom", "mode": "observe", "service": "web", "environment": {"DATABASE_URL": nested_secret},
             "source": {"type": "module", "path": "/opt/example/monitor.ts",
                        "options": {"connectionString": module_secret}, key_secret: True}},
            {"id": "errors", "mode": "observe", "service": "web", "environment": label_secret,
             "pollIntervalSeconds": numeric_secret,
             "source": {"type": "sentry", "organization": nested_secret, "project": "example-web",
                        "tokenEnv": "STARGATE_MONITOR_SENTRY_TOKEN", "dsn": sentry_secret}}]
        private["incidentMonitoringEnv"] = {"STARGATE_MONITOR_SENTRY_TOKEN": "fixture-sentry-token"}
        completed = self.effective_config(config, private)

        for secret in (module_secret, sentry_secret, "fixture-sentry-token", "fixture-nested-password", label_secret,
                       str(numeric_secret), key_secret):
            self.assertNotIn(secret, completed.stdout)
        self.assertEqual(json.loads(completed.stdout)["settings"]["incidentMonitoring"],
                         [{"mode": "observe", "source": {"type": "module"}},
                          {"mode": "observe", "source": {"type": "sentry"}}])


    @staticmethod
    def featured():
        """A fleet that sets every credential effective-config redacts that a remote IRC fleet can set: agent
        dispatch, AgentsView on PostgreSQL, incident monitoring and two sites, one with each kind of credential."""
        config = example_config()
        private = {**officer_secrets(), "apiToken": ADMIN_JWT, "rearAdmiralApiToken": FIXTURE_JWT}
        config.update(api={"url": "https://subspace.example.com"}, agentDispatch={"enabled": True},
                      stargate={"api": {}},
                      repositories=[{"id": "project", "url": "https://github.com/example/project.git"}],
                      incidentMonitoring=[{"id": "errors", "mode": "observe", "service": "web",
                                           "environment": "production",
                                           "source": {"type": "sentry", "organization": "example-org",
                                                      "project": "example-web",
                                                      "tokenEnv": "STARGATE_MONITOR_SENTRY_TOKEN"}}])
        site = {"address": "10.20.0.6", "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"]}
        config["sites"] = [
            {**site, "name": "sessions", "hosts": ["sessions.fleet.example.com"], "upstream": "agentsview",
             "readGateway": {"sources": ["10.20.1.5/32"], "credential": "sessions-token"}},
            {**site, "name": "fleet-api", "hosts": ["stargate.fleet.example.com"], "upstream": "stargate",
             "port": 8443, "fleetRead": {"fleetId": "00000000-0000-4000-8000-000000000001",
                                         "apiOrigin": "https://api.example.com",
                                         "origin": "https://stargate.fleet.example.com:8443",
                                         "credential": "fleet-token"}}]
        private.update(
            agentsviewDatabaseUrl="postgresql://writer:fixture-db@db.example.com/agentsview?sslmode=verify-full",
            agentsviewReaderUrl="postgresql://reader:fixture-reader@db.example.com/agentsview?sslmode=verify-full",
            incidentMonitoringEnv={"STARGATE_MONITOR_SENTRY_TOKEN": "fixture-sentry-token"})
        return config, private

    def test_every_private_path_names_a_setting_validate_returns(self):
        # A renamed or moved setting would leave a stale path and an unredacted credential.
        config, private = self.featured()
        settings = validate(config, private, check_files=False)

        def found(value, path):
            if not path:
                return True
            if isinstance(value, list):
                return any(found(item, path) for item in value)
            return isinstance(value, dict) and path[0] in value and found(value[path[0]], path[1:])

        for path in sorted(runtime.EFFECTIVE_PRIVATE_PATHS):
            with self.subTest(path=path):
                self.assertTrue(found(settings, path))

    def test_effective_config_redacts_site_credentials_even_when_they_are_tokens(self):
        config, private = self.featured()
        tokens = ("fixture-read-gateway-token-4f2a", "fixture-fleet-read-token-9c1e")  # file-name shaped
        config["sites"][0]["readGateway"]["credential"], config["sites"][1]["fleetRead"]["credential"] = tokens
        completed = self.effective_config(config, private)
        for token in tokens:
            self.assertNotIn(token, completed.stdout)
        sessions, fleet_api = json.loads(completed.stdout)["settings"]["sites"]
        self.assertEqual((sessions["readGateway"]["credential"], fleet_api["fleetRead"]["credential"]),
                         ("[redacted]", "[redacted]"))

class CrewMappingPolicyTests(unittest.TestCase):
    def test_only_the_rear_admiral_gets_the_tool_when_the_fleet_api_is_enabled(self):
        config = example_config()
        config["stargate"] = {"api": {}}
        cfg = validate(config, officer_secrets(), check_files=False)
        rear, captain = cfg["members"]
        for person, available in ((rear, True), (captain, False)):
            with self.subTest(role=person["role"]):
                grants = runtime.harness_permissions(cfg, stargate_features(cfg), person)
                self.assertEqual(any(rule["resource"] == "subspace-crew-mapping" for rule in grants), available)
                instructions = roles.role_documents(cfg, person, None, Path("/home"))["instructions"]
                self.assertEqual("subspace-crew-mapping" in instructions, available)
        cfg["stargate"]["api"] = None
        self.assertFalse(any(rule["resource"] == "subspace-crew-mapping"
                             for rule in runtime.harness_permissions(cfg, stargate_features(cfg), rear)))

    def test_broker_keeps_the_fleet_api_token_in_the_gateway_directory(self):
        config = example_config()
        config["stargate"] = {"api": {"port": 8484}}
        cfg = validate(config, officer_secrets(), check_files=False)
        with patch.object(runtime, "write") as write:
            units = runtime.crew_mapping_units(cfg)
        launcher, sock, service = write.call_args_list
        self.assertEqual(launcher.args[2:], (0o750, f"ss-{cfg['members'][0]['id']}"))
        self.assertNotIn("api-token", launcher.args[1])
        self.assertEqual(len(units), 2)
        self.assertIn("SocketMode=0600", sock.args[1])
        self.assertIn("serve 8484 /var/lib/subspace-fleet/gateway/data/api-token", service.args[1])


def fleet_job_rule(rule):
    return any(name in rule["resource"] for name in ("fleet-job", "fleet_job"))


class FleetJobPolicyTests(unittest.TestCase):
    def test_only_the_rear_admiral_may_run_the_read_only_status_verb(self):
        cfg = validate(example_config(), officer_secrets(), check_files=False)
        rear, captain = cfg["members"]
        rear_grants = runtime.harness_permissions(cfg, stargate_features(cfg), rear)
        self.assertEqual([rule for rule in rear_grants if rule["resource"].startswith("fleet-job")],
                         [{"action": "shell", "resource": command, "effect": "allow"}
                          for command in ("fleet-job status", "fleet-job status *")])
        self.assertEqual(fixture.opencode_decision(rear_grants, "shell", ["fleet-job status --json"]), "allow")
        for command in ("fleet-job run --label check:api -- bun test", "fleet-job push --repo r --branch b --head x"):
            self.assertNotEqual(fixture.opencode_decision(rear_grants, "shell", [command]), "allow")
        self.assertFalse(any(str(rule["resource"]).startswith("fleet-job")
                             for rule in runtime.harness_permissions(cfg, stargate_features(cfg), captain)))

    def test_where_git_push_is_refused_fleet_job_push_is_too_and_run_and_status_stay(self):
        """A delegate captain's shell refuses fleet-job push, which runs git push for it, in every spelling of the
        command, and a fleet-job run whose command line holds a git push; captains and crew that may push keep it."""
        cfg = captain_fleet("delegate")
        delegate = cfg["members"][1]["harness"]["permissions"]
        head = "a" * 40
        for line in (f"fleet-job push --repo project --branch crew/example --head {head}", "fleet-job push",
                     f"/opt/subspace-fleet/bin/fleet-job push --repo project --branch b --head {head}",
                     f"env TZ=UTC fleet-job push --repo project --branch b --head {head} --remote origin",
                     f"/usr/bin/python3 /opt/subspace-fleet/lib/fleet_job.py push --repo project --head {head}",
                     f"PYTHONPATH=/opt/subspace-fleet/lib python3 -m fleet_job push --head {head}",
                     f"fleet-job  push --repo project --branch b --head {head}",
                     "fleet-job run --label push:project -- git push origin HEAD:refs/heads/crew/example",
                     "fleet-job run --label push:project --ship-lock bun-job -- git -C project push",
                     "/opt/subspace-fleet/bin/fleet-job run --label push:project -- env git push"):
            with self.subTest(line):
                self.assertEqual(fixture.opencode_decision(delegate, "shell", [line]), "deny")
        allowed = ("fleet-job run --label check:project -- make test", "fleet-job status", "fleet-job status --json",
                   "/opt/subspace-fleet/bin/fleet-job run --label build:web --ship-lock bun-job -- bun run build",
                   "fleet-job run --label check:project --wait --timeout 600 -- git status")
        for line in allowed:
            with self.subTest(line):
                self.assertEqual(fixture.opencode_decision(delegate, "shell", [line]), "allow")
        # Its crew's sessions take Stargate's curated coding rules after the server's: an open shell
        # (src/coordination/crew/execution/policy.ts, crewPermissions), so they push either way.
        crew = [*delegate, {"action": "shell", "resource": "*", "effect": "allow"}]
        for line in (f"fleet-job push --repo project --branch crew/example --head {head}", "git push origin HEAD"):
            self.assertEqual(fixture.opencode_decision(crew, "shell", [line]), "allow")
        # A captain that codes gets no fleet-job rule of its own; an operator's open shell lets it push both ways.
        standard = captain_fleet()
        self.assertFalse(any(fleet_job_rule(rule) for person in standard["members"]
                             for rule in person["harness"]["permissions"]))
        full = captain_fleet(harness={"extraPermissions": [{"action": "shell", "resource": "*", "effect": "allow"}]})
        for line in (f"fleet-job push --repo project --branch b --head {head}", "git push origin HEAD"):
            self.assertEqual(fixture.opencode_decision(full["members"][1]["harness"]["permissions"], "shell", [line]),
                             "allow")
        # The rule follows Git's: one fleet-job rule per refused Git subcommand that fleet-job runs.
        self.assertEqual([rule["resource"] for rule in delegate if fleet_job_rule(rule)],
                         [*roles.fleet_job_forms("push *"), *roles.fleet_job_forms(" *")])

    def test_the_ledger_is_shared_by_group_and_each_directory_owned_by_its_officer(self):
        cfg = validate(example_config(), officer_secrets(), check_files=False)
        owners = SimpleNamespace(officer=lambda agent_id: f"ss-{agent_id}")
        with patch.object(runtime, "job_ledger_group", return_value=4242), \
                patch.object(runtime, "directory") as directories, patch.object(runtime, "write") as write:
            runtime.job_ledger(cfg, owners)
        self.assertEqual([call.args for call in directories.call_args_list],
                         [(runtime.STATE / "jobs", 0o750, "root", 4242),
                          *((runtime.STATE / "jobs" / person["id"], 0o2750, f"ss-{person['id']}", 4242)
                            for person in cfg["members"])])
        path, script, mode = write.call_args.args
        self.assertEqual((path, mode), (runtime.APP / "bin/fleet-job", 0o755))
        self.assertIn(f"FLEET_JOB_POLICY={cfg['sharedBuildCapacity']} ", script)
        for override in ("FLEET_JOB_STATE", "FLEET_JOB_OFFICER", "FLEET_JOB_FLEET_LOCK"):
            self.assertIn(f"-u {override} ", script)

    def test_the_group_is_created_once_with_no_members(self):
        with patch.object(runtime.grp, "getgrnam", side_effect=[KeyError(runtime.fleet_job.GROUP),
                                                                 SimpleNamespace(gr_gid=4242)]), \
                patch.object(runtime, "run") as run:
            self.assertEqual(runtime.job_ledger_group(), 4242)
        run.assert_called_once_with("groupadd", "--system", "--", "ss-fleet-jobs")

    def test_each_engine_joins_the_group_and_writes_only_its_own_directory(self):
        config = example_config()
        cfg = validate(config, officer_secrets())
        captain = cfg["members"][1]
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        documents = roles.role_documents(cfg, captain, None, home)
        with patch.object(runtime, "directory"), \
                patch.object(runtime, "save_settings", return_value=Path("/etc/subspace-fleet/x.json")), \
                patch.object(runtime, "serve_unit", return_value="unit") as serve:
            runtime.render_engine(cfg, stargate_features(cfg), captain, home, home / "workspace", 4097, b"seed",
                                  documents, None, ownership=ENGINE_OWNERSHIP)
        options = serve.call_args.kwargs
        self.assertIn(runtime.STATE / "jobs" / captain["id"], options["user_paths"])
        self.assertNotIn(runtime.STATE / "jobs", options["user_paths"])
        self.assertIn("SupplementaryGroups=ss-fleet-jobs", options["service_options"])


class OfficerCodeTests(unittest.TestCase):
    options = {
        "address": "10.20.0.6", "domain": "code.fleet.example.com",
        "fleetId": "00000000-0000-4000-8000-000000000001", "apiOrigin": "https://api.example.com",
        "tlsCertificate": "/etc/private-tls/officer-code.crt", "tlsPrivateKey": "/etc/private-tls/officer-code.key",
    }

    def test_only_opencode_officers_get_distinct_routes(self):
        config = example_config()
        rear, captain = config["rearAdmiral"]["id"], config["captains"][0]["id"]
        config["captains"].append({"id": "cygnus", "name": "Cygnus", "account": "example-cygnus",
                                    "crew": {"claude": {"count": 0}, "codex": {"count": 0}},
                                    "harness": {"type": "claude-sdk", "model": "claude-opus-5-5"}})
        config["officerCode"] = self.options.copy()
        fleet = validate(config, officer_secrets("example-cygnus"), check_files=False)
        routes = officer_code.roster(fleet["officerCode"], fleet["members"])
        self.assertEqual(list(routes), [rear, captain])
        self.assertEqual(routes[captain]["url"], f"https://{captain}.code.fleet.example.com")
        rendered = officer_code.caddyfile(fleet["officerCode"], routes, {rear: 4096, captain: 4097},
                                        lambda _: "fixture-password", "tls /fixture.crt /fixture.key")
        self.assertIn(f"https://{captain}.code.fleet.example.com {{", rendered)
        self.assertIn("reverse_proxy @authorised 127.0.0.1:4097", rendered)
        self.assertIn("/officer-code-session/check", rendered)
        self.assertIn("bind 10.20.0.6\n    tls /fixture.crt /fixture.key", rendered)

    def test_private_address_and_listener_options_are_checked(self):
        for field, value in (("address", "203.0.113.42"), ("domain", "foo.example.com {"),
                             ("apiOrigin", "https://api.example.com/path"), ("tlsPrivateKey", "key.pem")):
            with self.subTest(field), self.assertRaises(Invalid):
                officer_code.config({**self.options, field: value}, False)
        without_key = {key: value for key, value in self.options.items() if key != "tlsPrivateKey"}
        with self.assertRaises(Invalid):
            officer_code.config(without_key, False)
        # The proxy mode put a second web server in front of Caddy; the web server now serves OfficerCode itself.
        with self.assertRaisesRegex(Invalid, "not proxyPort, proxyUser: .* a site in sites"):
            officer_code.config({**without_key, "proxyUser": "example-ingress", "proxyPort": 8092}, False)


class SiteTests(unittest.TestCase):
    site = {"name": "sessions", "hosts": ["sessions.fleet.example.com"], "address": "10.20.0.6",
            "upstream": "agentsview", "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"]}

    def test_existing_stargate_site_is_exported_to_the_service_catalogue(self):
        import fleetctl

        config = example_config()
        officer = OfficerCodeTests.options
        config.update(stargate={"api": {}}, officerCode=officer,
                      api={"url": officer["apiOrigin"], "enrolment": True})
        stargate = {**self.site, "name": "stargate", "upstream": "stargate", "hosts": ["stargate.fleet.example.com"],
                    "readGateway": {"sources": self.site["allow"], "credential": "stargate-token"}}
        config["sites"] = [self.site, stargate]
        fleet = validate(config, officer_secrets(), check_files=False)
        services = fleetctl.service_metadata(fleet, officer["fleetId"])
        self.assertEqual(services, {"officerCode": True, "providers": False, "openCodeRoster": [],
                                    "stargate": "https://stargate.fleet.example.com"})
        with self.assertRaisesRegex(Invalid, "configured for a different fleet UUID"):
            fleetctl.service_metadata(fleet, officer["fleetId"][:-1] + "2")
        config["sites"] = [self.site]
        fleet = validate(config, officer_secrets(), check_files=False)
        self.assertNotIn("stargate", fleetctl.service_metadata(fleet, officer["fleetId"]))

    def test_prepare_persists_the_stargate_cutover_after_removing_the_authority_source(self):
        config, private = example_config(), officer_secrets()
        officer = OfficerCodeTests.options
        stargate = {**self.site, "name": "stargate", "upstream": "stargate", "hosts": ["stargate.fleet.example.com"],
                    "paths": ["/api/"], "methods": ["GET"],
                    "readGateway": {"sources": self.site["allow"], "credential": "stargate-token"}}
        config.update(stargate={"api": {}}, officerCode=officer, sites=[self.site, stargate],
                      api={"url": officer["apiOrigin"], "enrolment": True}, screenshots=False)
        fleet = validate(config, private, check_files=False)
        with tempfile.TemporaryDirectory() as work:
            stage = Path(work)
            runtime.write_prepare_stage(stage, fleet, config, private, runtime.InstallInputs({}, {}, {}, {}))
            installed = runtime.read_json(stage / "fleet.json", private=True)
        del installed["officerCode"]
        original, migrated = installed["sites"]
        self.assertEqual(original, self.site)
        self.assertNotIn("readGateway", migrated)
        self.assertEqual(migrated["paths"], ["/api/v1/"])
        self.assertEqual(migrated["methods"], ["GET", "HEAD", "OPTIONS"])
        self.assertEqual(migrated["fleetRead"], fleet["sites"][1]["fleetRead"])
        self.assertEqual(validate(installed, private, check_files=False)["sites"][1], fleet["sites"][1])
        changed_api = {**installed, "api": {**installed["api"], "url": "https://new-api.example.com"}}
        self.assertEqual(validate(changed_api, private, check_files=False)["sites"][1]["fleetRead"], migrated["fleetRead"])
        installed["officerCode"] = {**officer, "fleetId": "00000000-0000-4000-8000-000000000022"}
        with self.assertRaisesRegex(Invalid, "same fleet UUID and HTTPS API origin"):
            validate(installed, private, check_files=False)

    def test_sites_are_checked_against_the_fleet(self):
        config = example_config()
        config["sites"] = [self.site]
        fleet = validate(config, officer_secrets())
        self.assertEqual(fleet["sites"][0]["port"], 443)
        self.assertIn(443, fleet["listeners"])
        config["sites"] = [{**self.site, "upstream": "stargate"}]
        with self.assertRaisesRegex(Invalid, "names stargate, which is off"):
            validate(config, officer_secrets())
        config["sites"] = [{**self.site, "port": 8080}]
        with self.assertRaisesRegex(Invalid, "port 8080 is the agentsview service's port"):
            validate(config, officer_secrets())
        config["sites"] = [{**self.site, "address": "0.0.0.0"}]
        with self.assertRaisesRegex(Invalid, "Site sessions listens on 0.0.0.0"):
            validate(config, officer_secrets())
        # A raw loopback port that is any fleet service's, on or off, is refused: the service is reached only by
        # its name, with that upstream's guards (the API's development sign-in block, say).
        self.assertNotIn("api", config.get("stargate", {}))  # Stargate's Fleet API is off here, so 8484 is unused.
        for target in (3000, 3001, 5432, 8070, 8080, 8086, 8090, 8317, 8484):
            config["sites"] = [{**self.site, "upstream": target}]
            with self.subTest(target=target), self.assertRaisesRegex(Invalid, f"upstream {target} is the .* port: a site reaches a fleet service only by its name"):
                validate(config, officer_secrets())
        config["api"] = {"url": "http://127.0.0.1:3100", "agentUrl": "http://127.0.0.1:3101"}
        for target in (3100, 3101):
            config["sites"] = [{**self.site, "upstream": target}]
            with self.subTest(target=target), self.assertRaisesRegex(Invalid, f"upstream {target} is the .* port: a site reaches a fleet service only by its name"):
                validate(config, api_secrets())
        config.pop("api")
        # An OpenCode engine's allocated port, even while the engine is stopped: neither listened on nor named.
        with patch.object(runtime, "engine_ports", return_value={"ouzel": 4096}):
            for entry, refused in (({**self.site, "port": 4096}, "port 4096"),
                                   ({**self.site, "upstream": 4096}, "upstream 4096")):
                config["sites"] = [entry]
                with self.subTest(refused), self.assertRaisesRegex(
                        Invalid, f"Site sessions {refused} is officer ouzel's OpenCode engine port"):
                    validate(config, officer_secrets())
        config["sites"] = [{**self.site, "upstream": 9000}]
        fleet = validate(config, officer_secrets())
        self.assertEqual(fleet["sites"][0]["target"], 9000)
        self.assertIn(9000, fleet["listeners"])
        config["sites"] = [{**self.site, "port": 80}]
        with self.assertRaisesRegex(Invalid, "port 80 is Caddy's HTTP port"):
            validate(config, officer_secrets())
        captain = config["captains"][0]["id"]
        config["officerCode"] = {**OfficerCodeTests.options}
        config["sites"] = [{**self.site, "hosts": [f"{captain}.code.fleet.example.com"]}]
        with self.assertRaisesRegex(Invalid, "which the officer code view already serves"):
            validate(config, officer_secrets(), check_files=False)

    def test_a_management_site_refuses_a_key_longer_than_bcrypt_reads(self):
        config = example_config()
        config["sites"] = [{**self.site, "upstream": "cliproxy", "management": {
            "fleetId": "00000000-0000-4000-8000-000000000001", "apiOrigin": "https://api.example.com"}}]
        cfg = validate(config, officer_secrets())
        longest, longer = ({"tokens": {"proxy-management-key": "k" * size}} for size in (72, 73))
        extra_snapshot(cfg, None, longest, False)
        with self.assertRaisesRegex(Invalid, "supply a proxy-management-key of 20 to 72"):
            extra_snapshot(cfg, None, longer, False)
        # Without the paired panel the key is not hashed.
        extra_snapshot({**cfg, "sites": []}, None, longer, False)

    def test_loopback_api_endpoints_are_read_the_same_way_everywhere(self):
        api = {"url": "http://[::1]:3000", "agentUrl": "http://localhost:3101", "agentMcpUrl": "http://127.0.0.1:3101/mcp"}
        self.assertTrue(runtime.loopback_api(api))
        self.assertEqual(runtime.loopback_api_ports(api), {3000, 3101})
        self.assertEqual(runtime.loopback_api_ports({"url": "https://api.example.com"}), set())
        self.assertEqual(runtime.loopback_api_ports(None), set())
        self.assertFalse(runtime.loopback_api({"url": "http://127.0.0.1:3100"}))

    def test_the_web_server_reaches_only_the_services_its_sites_name(self):
        cfg = {
            "agentsview": {"enabled": True, "port": 8080}, "dashboard": {"port": 8070}, "proxy": {"port": 8317},
            "stargate": {"api": {"port": 8484}}, "operators": [], "agentEgress": [], "irc": {"mode": "remote"},
            "members": [{"id": "example", "harness": {"type": "opencode"}}], "mockupPreviews": {"enabled": False},
            "officerCode": None, "engineer": None, "sites": [
                *({**self.site, "upstream": upstream, "target": port}
                  for upstream, port in (("agentsview", 8080), ("cliproxy", 8317))),
                *({**self.site, "name": name, "address": "127.0.0.1", "port": 18444, "overlayUser": "example-router"}
                  for name in ("overlay-one", "overlay-two")),
                {**self.site, "name": "overlay-other", "address": "127.0.0.2", "port": 18444,
                 "overlayUser": "other-router"},
                {**self.site, "name": "overlay-v6", "address": "::1", "port": 18444, "overlayUser": "other-router"},
                # A private HTTPS site on the same port number as the loopback listeners.
                {**self.site, "name": "private", "address": "10.20.0.6", "port": 18444},
            ],
        }
        for entry in cfg["sites"]:
            entry.setdefault("target", 8080)
        uids = {runtime.VIEW: 701, "ss-example": 703, runtime.GATEWAY: 704, runtime.web.USER: 705,
                "example-router": 706, "other-router": 707, runtime.PROXY: 708}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "identity").mkdir()
            with patch.object(runtime, "STATE", root), patch.object(runtime, "write") as write, passwd(uids), \
                    patch.object(runtime.network, "resolvers", return_value=[ipaddress.ip_address("127.0.0.53")]):
                collector = firewall_users(cfg, collector=True)
                inputs = people.inputs(cfg, {name: uids[name] for name in firewall_names(collector)})
                hosts = people.resolve(inputs, state=root, strict=True, accounts=people.Accounts())
                operators = people.operator_uids(cfg["operators"], people.Accounts())
                runtime.render_firewall(cfg, {"example": 4096}, hosts, operators, firewall_users(cfg))
                # Without anything to serve, the web server has no rule of its own.
                without_web = {**cfg, "sites": []}
                runtime.render_firewall(without_web, {"example": 4096}, hosts, operators, firewall_users(without_web))
                # A management site's API origin is allowed on HTTPS at the address it resolves to; one that does not
                # resolve is reported and left out.
                destinations = runtime.network.destinations

                def resolve(host, port, uid=None):
                    if host == "missing.example.com":
                        raise OSError("Name or service not known")
                    if host == "api.example.com":
                        return {(ipaddress.ip_address("10.20.0.9"), port, uid)}
                    return destinations(host, port, uid)
                managed = [{**cfg["sites"][1], "management": {"apiOrigin": f"https://{host}"}}
                           for host in ("api.example.com", "missing.example.com")]
                with patch.object(runtime.network, "destinations", side_effect=resolve), \
                        contextlib.redirect_stderr(io.StringIO()) as said:
                    with_web = {**cfg, "sites": managed}
                    runtime.render_firewall(with_web, {"example": 4096}, hosts, operators, firewall_users(with_web))
                runtime.render_firewall(cfg, {"example": 4096}, hosts, operators, collector)
        self.assertIn("ip daddr 10.20.0.9 tcp dport 443 return", write.call_args_list[4].args[1])
        self.assertIn("missing.example.com did not resolve", said.getvalue())
        rules = write.call_args_list[0].args[1]
        # The connections the web server opens to this host go to its sites' upstreams and the resolvers' DNS
        # alone: not an engine (4096), the dashboard, Stargate's Fleet API or HTTPS, which no site needs. Its
        # listeners' replies are not new connections, so they are never matched.
        # This host's addresses and Docker's bridges, before Docker's DNAT, TCP and UDP.
        def chain(name):
            lines = [line.strip() for line in rules[rules.index(f"chain {name} {{"):].splitlines()[1:]]
            return lines[:lines.index("}")]
        self.assertEqual(chain("web_output"), [
            "type filter hook output priority -110; policy accept;",
            "meta skuid 705 meta l4proto { tcp, udp } ct state new fib daddr type local jump web_destinations",
            'meta skuid 705 meta l4proto { tcp, udp } ct state new oifname "docker0" jump web_destinations',
            'meta skuid 705 meta l4proto { tcp, udp } ct state new oifname "br-*" jump web_destinations'])
        self.assertEqual(chain("web_destinations"), [
            "ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 return",
            "ip daddr 127.0.0.1 tcp dport 8080 return", "ip daddr 127.0.0.1 tcp dport 8317 return",
            "meta l4proto tcp reject with tcp reset", "reject"])
        self.assertNotIn("web_destinations", write.call_args_list[2].args[1])
        self.assertIn("dport 8080 meta skuid != { 0, 701, 705 }", rules)
        self.assertIn("dport 8317 meta skuid != { 0, 703, 704, 705 }", rules)
        self.assertEqual(write.call_args_list[6].args[1], rules.replace(
            "dport 8317 meta skuid != { 0, 703, 704, 705 }",
            "dport 8317 meta skuid != { 0, 703, 704, 705, 708 }",
        ))
        self.assertIn("dport 8070 meta skuid != { 0 }", rules)
        self.assertIn("dport 8484 meta skuid != { 0 }", rules)
        # Each loopback listener is for its own overlay node alone, by address and port: two sites on one listener
        # share its rule, and another address with the same port number keeps its own account.
        overlay = [line.strip() for line in rules.splitlines() if "18444" in line]
        self.assertEqual(overlay, [
            'oifname "lo" ip daddr 127.0.0.1 tcp dport 18444 meta skuid != { 0, 706 } reject with tcp reset',
            'oifname "lo" ip daddr 127.0.0.2 tcp dport 18444 meta skuid != { 0, 707 } reject with tcp reset',
            'oifname "lo" ip6 daddr ::1 tcp dport 18444 meta skuid != { 0, 707 } reject with tcp reset',
            'iifname != "lo" ip daddr 127.0.0.1 tcp dport 18444 reject with tcp reset',
            'iifname != "lo" ip daddr 127.0.0.2 tcp dport 18444 reject with tcp reset',
            'iifname != "lo" ip6 daddr ::1 tcp dport 18444 reject with tcp reset',
        ])
        # The private site's port stays open to the network; only the fleet services' ports are closed to it.
        self.assertIn('iifname != "lo" tcp dport { 8070, 8080, 8317, 8484 } reject', rules)

    def test_a_management_site_turns_on_the_cliproxy_panel_with_only_the_keys_hash_and_a_writable_panel(self):
        cfg = {"proxy": {"port": 8317, "key": "fixture", "requestRetries": 2},
               "sites": [{**self.site, "upstream": "cliproxy", "management": {}}]}
        with patch.object(runtime, "account", return_value=SimpleNamespace(pw_uid=1700)), \
                patch.object(runtime, "STATE", Path("/fixture")), \
                patch.object(runtime.web, "management_hash", return_value="$2a$10$fixture") as hashed, \
                tempfile.TemporaryDirectory() as etc, patch.object(runtime, "ETC", Path(etc)), \
                patch.object(runtime, "save_settings") as save, patch.object(runtime, "serve_unit") as unit:
            runtime.render_proxy(cfg, "fixture-management-key")
            options = save.call_args.args[1]["management"]
            self.assertFalse(options["disable-control-panel"])
            # The panel can read proxy.json back: it holds only the bcrypt form CLIProxyAPI accepts.
            self.assertEqual(options["secret-key"], "$2a$10$fixture")
            cache = Path(etc) / runtime.web.MANAGEMENT_HASH
            hashed.assert_called_once_with(runtime.APP / "bin/caddy", cache, "fixture-management-key")
            cache.write_text("digest hash\n")
            self.assertNotIn("fixture-management-key", json.dumps(save.call_args.args[1]))
            # CLIProxyAPI downloads its panel into its own writable home, not beside the read-only config.
            self.assertEqual(unit.call_args.kwargs["env"], {"MANAGEMENT_STATIC_PATH": "/fixture/proxy/static"})
            self.assertEqual(unit.call_args.kwargs["user_paths"], [Path("/fixture/proxy")])
            cfg["sites"] = []
            runtime.render_proxy(cfg, "fixture-management-key")
            self.assertTrue(save.call_args.args[1]["management"]["disable-control-panel"])
            self.assertEqual(save.call_args.args[1]["management"]["secret-key"], "fixture-management-key")
            self.assertIsNone(unit.call_args.kwargs["env"])
            # Without the panel, the hash's cache goes.
            self.assertFalse(cache.exists())

    @unittest.skipUnless(os.environ.get("CADDY"), "Hashing the management key needs the pinned Caddy (CADDY).")
    def test_the_management_keys_hash_is_caddys_bcrypt_at_cliproxyapis_cost_and_kept_while_the_key_is(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / runtime.web.MANAGEMENT_HASH
            first = runtime.web.management_hash(os.environ["CADDY"], cache, "fixture-management-key")
            self.assertRegex(first, r"^\$2a\$10\$[./A-Za-z0-9]{53}$")
            self.assertNotIn("fixture-management-key", cache.read_text())
            self.assertEqual(stat.S_IMODE(cache.stat().st_mode), 0o600)
            with patch.object(runtime.web.subprocess, "run") as run:
                self.assertEqual(runtime.web.management_hash(os.environ["CADDY"], cache, "fixture-management-key"),
                                 first)
            run.assert_not_called()
            self.assertNotEqual(runtime.web.management_hash(os.environ["CADDY"], cache, "another-management-key"),
                                first)


class IncidentMonitoringTests(unittest.TestCase):
    watch = {
        "id": "website", "service": "website", "environment": "production",
        "source": {"type": "sentry", "tokenEnv": "STARGATE_MONITOR_SENTRY"},
        "subspace": {"projectId": "00000000-0000-4000-8000-000000000001", "tracker": "WEB-1"},
    }

    def test_filing_defaults_to_file_only_and_uses_the_rear_admiral_socket(self):
        watches = runtime.incident_monitoring_config([self.watch], {"enrolment": True}, None)
        self.assertEqual(watches[0]["mode"], "file-only")
        cfg = {
            "slug": "example-fleet", "members": [{"id": "example-rear"}],
            "stargate": {"repo": "repo", "ref": "revision"}, "incidentMonitoring": watches,
        }
        with feature("incident_monitoring", True):
            [rendered] = runtime.incident_monitoring_settings(cfg)
        self.assertEqual(rendered["subspace"]["fleet"], "example-fleet")
        self.assertEqual(rendered["subspace"]["api"], {"socketPath": str(runtime.agent_socket("example-rear"))})
        self.assertEqual(rendered["mode"], "file-only")

    def test_dispatch_needs_offers_and_secrets_cannot_replace_gateway_environment(self):
        with self.assertRaisesRegex(Invalid, "Ready for agents offers"):
            runtime.incident_monitoring_config([{**self.watch, "mode": "dispatch"}],
                                               {"enrolment": True}, {"enabled": True, "readyOffers": False})
        with self.assertRaisesRegex(Invalid, "monitoring environment variable"):
            runtime.incident_monitoring_environment([self.watch], {"PATH": "unsupported"})
        self.assertEqual(runtime.incident_monitoring_environment(
            [self.watch], {"STARGATE_MONITOR_SENTRY": "fixture-token"},
        ), {"STARGATE_MONITOR_SENTRY": "fixture-token"})

    def test_incident_dispatch_uses_the_same_registered_fleet_as_dispatch(self):
        api = {"enrolment": True, "channelStatus": {"fleet": "registered-fleet"}}
        dispatch = {"enabled": True}
        watches = runtime.incident_monitoring_config([{**self.watch, "mode": "dispatch"}], api, dispatch)
        cfg = {
            "slug": "example-fleet", "api": api, "agentDispatch": dispatch,
            "members": [{"id": "example-rear"}], "stargate": {"repo": "repo", "ref": "revision"},
            "incidentMonitoring": watches,
        }
        with feature("incident_monitoring", True):
            [rendered] = runtime.incident_monitoring_settings(cfg)
            self.assertEqual(rendered["subspace"]["fleet"], "registered-fleet")
            dispatch["fleet"] = "dispatch-fleet"
            [rendered] = runtime.incident_monitoring_settings(cfg)
            self.assertEqual(rendered["subspace"]["fleet"], "dispatch-fleet")

    def test_filing_rejects_a_project_key_in_place_of_its_uuid(self):
        watch = {**self.watch, "subspace": {"projectId": "WEB", "tracker": "WEB-1"}}
        with self.assertRaisesRegex(Invalid, "monitoring project UUID"):
            runtime.incident_monitoring_config([watch], {"enrolment": True}, None)

    def test_observe_mode_works_without_api(self):
        watch = {key: value for key, value in self.watch.items() if key != "subspace"}
        self.assertEqual(runtime.incident_monitoring_config([{**watch, "mode": "observe"}], None, None),
                         [{**watch, "mode": "observe"}])
        with self.assertRaisesRegex(Invalid, "agent tools cannot read monitoring credentials"):
            runtime.incident_monitoring_config([{**watch, "mode": "observe"}], None, None, "claude")


class AgentEgressTests(unittest.TestCase):
    def test_configuration_accepts_and_deduplicates_networks_and_hosts(self):
        config = example_config()
        config["agentEgress"] = ["10.42.0.0/24:1", "[FD12:3456::/64]:65535", "git.example.com:443",
                                 "[fd12:3456:0:0::/64]:65535", "GIT.EXAMPLE.COM:443", "169.254.169.254/32:80"]
        cfg = validate(config, officer_secrets(), check_files=False)
        self.assertEqual(cfg["agentEgress"], [
            (ipaddress.ip_network("10.42.0.0/24"), 1),
            (ipaddress.ip_network("fd12:3456::/64"), 65535),
            ("git.example.com", 443),
            (ipaddress.ip_network("169.254.169.254/32"), 80),
        ])

    def test_rejects_malformed_cidrs(self):
        for destination in ("10.42.0.0/24", "db.example.com/24:443", "[10.42.0.0/24]:443", "fd12::/64:443",
                            "[fe80::%eth0/64]:443", "10.42.0.0/255.255.255.0:443", "10.42.0.0/24:443 "):
            with self.subTest(destination), self.assertRaisesRegex(Invalid, "Invalid agent egress destination"):
                runtime.agent_egress([destination])

    def test_rejects_host_bits_invalid_prefix_lengths_and_invalid_ports(self):
        for destination in ("10.42.0.1/24:443", "[fd12::1/64]:443", "10.42.0.0/33:443", "[fd12::/129]:443"):
            with self.subTest(destination), self.assertRaisesRegex(Invalid, "valid prefix length and no host bits"):
                runtime.agent_egress([destination])
        for destination in ("10.42.0.0/24:0", "[fd12::/64]:65536", "10.42.0.0/24:100000"):
            with self.subTest(destination), self.assertRaisesRegex(Invalid, "port must be between 1 and 65535"):
                runtime.agent_egress([destination])

    def test_rejects_cidrs_that_overlap_metadata_destinations(self):
        for destination in (
            "169.254.0.0/16:443", "169.254.0.23/32:80", "169.254.10.10/32:80", "169.254.42.42/32:80",
            "169.254.169.0/24:80",
            "100.64.0.0/10:443", "100.100.100.200/32:80", "0.0.0.0/0:80",
            "[fc00::/7]:443", "[fd00:42::42/128]:80", "[fd00:a9fe:a9fe::1/128]:80", "[fd00:c1::a9fe:a9fe/128]:80",
            "[fd00:ec2::254/128]:80", "[fd20:ce::254/128]:80",
            "[fe80::/10]:443", "[fe80::a9fe:a9fe/128]:80", "[::/0]:80",
        ):
            with self.subTest(destination), self.assertRaisesRegex(Invalid, "metadata"):
                runtime.agent_egress([destination])

    def test_rendered_rules_allow_cidrs_without_resolving_them(self):
        config = example_config()
        config["agentEgress"] = ["10.42.0.0/24:5432", "[fd12:3456::/64]:443", "db.example.com:8443",
                                 "169.254.169.254/32:80"]
        cfg = validate(config, officer_secrets(), check_files=False)
        uids = {f"ss-{person['id']}": uid for uid, person in enumerate(cfg["members"], 701)}
        uids.update({runtime.GATEWAY: 900, runtime.VIEW: 901})
        dns_result = [(None, None, None, "", ("10.42.0.0", 8443))]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "identity").mkdir()
            with patch.object(runtime, "STATE", root), patch.object(runtime, "write") as write, passwd(uids), \
                    patch.object(runtime.network, "resolvers", return_value=[]), \
                    patch.object(runtime.network.socket, "getaddrinfo", return_value=dns_result) as resolve:
                users = firewall_users(cfg)
                inputs = people.inputs(cfg, {name: uids[name] for name in firewall_names(users)})
                hosts = people.resolve(inputs, state=root, strict=True, accounts=people.Accounts())
                runtime.render_firewall(cfg, {}, hosts, people.operator_uids(cfg["operators"], people.Accounts()), users)
        resolve.assert_called_once_with("db.example.com", 8443, type=runtime.socket.SOCK_STREAM)
        rendered = write.call_args_list[0].args[1]
        self.assertIn("meta skuid { 701, 702 } jump officer_destinations", rendered)
        reject = rendered.index("ip daddr { 10.0.0.0/8")
        for allowance in ("ip daddr 10.42.0.0/24 tcp dport 5432 return", "ip6 daddr fd12:3456::/64 tcp dport 443 return",
                          "ip daddr 10.42.0.0 tcp dport 8443 return", "ip daddr 169.254.169.254/32 tcp dport 80 return"):
            self.assertLess(rendered.index(allowance), reject)


def copy_installer_payload(copy):
    """The installer's required payload, as dispatch.py ships it, whose runtime.py a dry run validates with."""
    package = Path(__file__).resolve().parents[1]
    for name, data in read_payload(package, optional=False).items():
        (copy / name).parent.mkdir(parents=True, exist_ok=True)
        (copy / name).write_bytes(data)


def fresh_host_installer(copy):
    """copy_installer_payload, with the copy's install.sh and runtime.py pointed at a directory no runner has for
    every installed path (setup_stubs.hostless_installer), for a test that runs its whole dry run."""
    copy_installer_payload(copy)
    setup_stubs.hostless_installer(copy, setup_stubs.ABSENT)


class FleetPolicyTests(unittest.TestCase):
    def test_enrolment_checks_the_fork_checkout_not_the_published_release_version(self):
        config = example_config()
        config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
        config["stargate"] = {"repo": "https://git.example.com/team/stargate.git", "ref": runtime.STARGATE_REF}
        with patch.object(runtime, "STARGATE_RELEASE", "v0.1.0"), tempfile.TemporaryDirectory() as work:
            source = Path(work)
            cfg = validate(config, officer_secrets(), check_files=False)
            with self.assertRaisesRegex(Invalid, "has not got it"):
                require_feature(cfg, source, "subspace_agents")
            bridge = source / runtime.SUBSPACE_AGENTS_FILE
            bridge.parent.mkdir(parents=True)
            bridge.touch()
            require_feature(cfg, source, "subspace_agents")

    def test_signed_enrolment_does_not_imply_irc_permissions(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "enrolment": True}
        config["irc"].update(mode="remote", host="irc.example.test")
        config["irc"].pop("compose", None)
        standalone = validate(config, officer_secrets(), check_files=False)
        self.assertEqual(standalone["irc"]["allowedAccounts"], config["irc"]["allowedAccounts"])

        config["irc"].pop("allowedAccounts")
        config["irc"]["permissionSource"] = "subspace"
        with self.assertRaisesRegex(Invalid, "bundled API on loopback port 3000"):
            validate(config, officer_secrets(), check_files=False)

        config["api"]["url"] = "https://subspace.example.com"
        managed = validate(config, officer_secrets(), check_files=False)
        with tempfile.TemporaryDirectory() as work:
            source = Path(work)
            policy = source / "src/coordination/fleet/fleet-policy.ts"
            policy.parent.mkdir(parents=True)
            policy.write_text("humanAccounts: Schema.Array(Account)")
            require_feature(standalone, source, "fleet_chat")
            with self.assertRaisesRegex(Invalid, "fleetPolicy.permissionSource"):
                require_feature(managed, source, "fleet_chat")
            policy.write_text("permissionSource: Schema.optional(Source)")
            require_feature(managed, source, "fleet_chat")

    def test_subspace_permissions_replace_local_irc_and_teams_lists(self):
        config = example_config()
        config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
        config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
        config["irc"].update(mode="remote", host="irc.example.test", permissionSource="subspace")
        config["irc"].pop("compose", None)
        with self.assertRaisesRegex(Invalid, "combined with irc.allowedAccounts"):
            validate(config, officer_secrets(), check_files=False)
        config["irc"].pop("allowedAccounts")
        config["irc"]["advertise"] = {"host": "other.example.test", "port": 6697, "tls": True}
        with self.assertRaisesRegex(Invalid, "IRC endpoints to match"):
            validate(config, officer_secrets(), check_files=False)
        config["irc"].pop("advertise")
        channel = "fixture-conversation"
        teams = {
            "botClientId": "11111111-2222-4333-8444-555555555555",
            "tenantId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "channels": [channel],
            "projectChatAccess": {
                "baseUrl": "https://subspace.example.com/api/v1/project-chat",
                "signingKeyPath": "/etc/example-fleet/key.pem",
                "managedIdentity": {"clientId": "aaaa0000-bbbb-4ccc-8ddd-eeeeeeeeeeee", "resource": "api://fixture"},
                "routes": [{"conversation": channel, "id": "11110000-2222-4333-8444-555555555555",
                            "generation": "99990000-8888-4777-8666-555555555555"}],
            },
        }
        config["stakeholders"] = {"teams": {**teams, "users": [teams["tenantId"]]}}
        with self.assertRaisesRegex(Invalid, "do not use a local user list"):
            validate(config, officer_secrets(), check_files=False)
        config["stakeholders"]["teams"] = teams
        standalone_irc = {**config["irc"], "allowedAccounts": ["operator"]}
        standalone_irc.pop("permissionSource")
        with self.assertRaisesRegex(Invalid, "requires Subspace IRC permissions"):
            validate({**config, "irc": standalone_irc}, officer_secrets(), check_files=False)
        route = teams["projectChatAccess"]["routes"][0]
        generation = route.pop("generation")
        with self.assertRaisesRegex(Invalid, "route is missing a required field"):
            validate(config, officer_secrets(), check_files=False)
        route["generation"] = generation
        cfg = validate(config, officer_secrets(), check_files=False)
        rear = cfg["members"][0]
        registration = runtime.irc_officer(cfg, stargate_features(cfg), rear, {"backend": {"directory": "/work"}})
        self.assertEqual(registration["fleetPolicy"]["permissionSource"], "subspace")
        self.assertTrue({"humanAccounts", "agentAccounts"}.isdisjoint(registration["fleetPolicy"]))
        self.assertNotIn("peerCaptains", registration["access"])
        with patch.object(runtime, "directory"):
            settings, _ = runtime.stakeholder_settings(cfg, {}, {}, runtime.GATEWAY, Path("/fleet/data"), {})
        [registration] = settings["teams"]
        self.assertTrue(registration["access"]["projectOnly"])
        self.assertEqual(registration["access"]["users"], [])
        self.assertEqual(registration["projectChatAccess"], teams["projectChatAccess"])

    def test_cloudflare_previews_need_https_and_a_credential_path_without_a_local_port(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        preview = {"backend": "cloudflare", "port": 3000}
        config["mockupPreviews"] = preview
        with self.assertRaisesRegex(Invalid, "dedicated HTTPS"):
            validate(config, api_secrets(), check_files=False)
        preview["url"] = "https://previews.example.com"
        with self.assertRaisesRegex(Invalid, "absolute --preview-cloudflare-credentials-file"):
            validate(config, api_secrets(), check_files=False)
        preview["cloudflareCredentialsFile"] = "/etc/example-fleet/preview.json"
        configured = validate(config, api_secrets(), check_files=False)
        self.assertEqual(configured["mockupPreviews"]["backend"], "cloudflare")
        self.assertFalse(runtime.web.enabled(configured))

    def test_preview_port_cannot_displace_local_api_listeners(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        for port in (3000, 3001):
            config["mockupPreviews"] = {"port": port}
            with self.assertRaisesRegex(Invalid, "preview port conflicts"):
                validate(config, api_secrets())
        config.pop("api")
        config["memory"] = {"localApi": True}
        for port in (3000, 3001, 5432):
            config["mockupPreviews"] = {"port": port}
            with self.assertRaisesRegex(Invalid, "preview port conflicts"):
                validate(config, officer_secrets())
        config["mockupPreviews"] = {"port": 8090, "proxyUser": "www-data"}
        with self.assertRaisesRegex(Invalid, "mockupPreviews contains an unknown field: proxyUser. .* declare a "
                                    "previews site in sites"):
            validate(config, officer_secrets())

    def test_teams_attachment_file_hosts_render_only_on_a_configured_registration(self):
        config = example_config()
        teams = {
            "botClientId": "11111111-2222-4333-8444-555555555555",
            "tenantId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "users": ["99999999-8888-4777-8666-555555555555"],
        }
        config["stakeholders"] = {"teams": teams}
        for hosts in (None, [], ["contoso-my.sharepoint.com", "a.sharepoint.com"]):
            with self.subTest(hosts=hosts):
                if hosts is not None:
                    teams["attachmentFileHosts"] = hosts
                cfg = validate(config, officer_secrets())
                with patch.object(runtime, "directory"):
                    settings, _ = runtime.stakeholder_settings(cfg, {}, {}, "ss-fleet-gateway",
                                                               Path("/fixture/gateway/data"), {})
                [registration] = settings["teams"]
                self.assertEqual(registration.get("attachmentFileHosts"), hosts or None)
                self.assertEqual(registration["access"]["users"], teams["users"])
        for hosts in ("contoso-my.sharepoint.com", ["https://contoso-my.sharepoint.com"],
                      ["*.sharepoint.com"], ["contoso.sharepoint.com.evil.test"], ["Contoso.sharepoint.com"],
                      ["contoso.sharepoint.com:443"], ["contoso.sharepoint.com"] * 2,
                      [f"tenant{index}.sharepoint.com" for index in range(5)]):
            with self.subTest(invalid=hosts), self.assertRaisesRegex(Invalid, "Teams attachment"):
                teams["attachmentFileHosts"] = hosts
                validate(config, officer_secrets())

    def test_firewall_scopes_operator_ports_and_proxy(self):
        result = rules({"dashboard": 8070, "agentsview": 8080, "proxy": 8317}, [1700], [701, 702], 703)
        self.assertEqual(result.splitlines()[:2], ["add table inet subspace_fleet", "delete table inet subspace_fleet"])
        self.assertIn('oifname "lo" tcp dport 8070 meta skuid != { 0, 1700 } reject', result)
        self.assertIn('oifname "lo" tcp dport 8080 meta skuid != { 0, 703, 1700 } reject', result)
        self.assertIn('oifname "lo" tcp dport 8317 meta skuid != { 0, 701, 702, 1700 } reject', result)
        self.assertIn('iifname != "lo" tcp dport { 8070, 8080, 8317 } reject', result)

    def test_engine_firewall_follows_active_allocations_and_officer_code_routes(self):
        config = example_config()
        config["operatorUsers"] = ["operator"]
        config["officerCode"] = OfficerCodeTests.options
        cfg = validate(config, officer_secrets(), check_files=False)
        uids = {"operator": 1700, runtime.VIEW: 701, "ss-atlas": 702, "ss-ouzel": 703,
                runtime.GATEWAY: 704, runtime.web.USER: 705}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "identity").mkdir()
            saved = root / runtime.ENGINE_PORTS
            firewall = root / "firewall.nft"
            with patch.object(runtime, "STATE", root), patch.object(runtime, "ETC", root), \
                    patch.object(runtime, "SYSTEMD", root), \
                    patch.object(runtime, "write", side_effect=lambda path, content, *_: path.write_text(content)), \
                    passwd(uids), \
                    patch.object(runtime.network, "resolvers", return_value=[]), \
                    patch.object(runtime.network, "destinations", side_effect=lambda host, port: {
                        (ip_address("127.0.0.1" if host == "127.0.0.1" else "192.0.2.1"), port, None)}):
                saved.write_text(runtime.json_text({"ouzel": 4102, "retired": 4096}))
                users = firewall_users(cfg)
                inputs = people.inputs(cfg, {name: uids[name] for name in firewall_names(users)})
                hosts = people.resolve(inputs, state=root, strict=True, accounts=people.Accounts())
                operators = people.operator_uids(cfg["operators"], people.Accounts())
                runtime.render_firewall(cfg, runtime.allocate_ports(cfg), hosts, operators, users)
                initial = firewall.read_text()
                unit = (root / runtime.FIREWALL).read_text()
                self.assertIn(f"ExecReload=/usr/sbin/nft -f {firewall}\n", unit)
                # The web server still serves an operator site after OfficerCode is disabled.
                cfg = {**cfg, "officerCode": None, "sites": [{"upstream": "dashboard", "target": 8070}]}
                saved.write_text(runtime.json_text({"atlas": 4103, "ouzel": 4102, "retired": 4096}))
                runtime.render_firewall(cfg, runtime.allocate_ports(cfg), hosts, operators, users)
                updated = firewall.read_text()
                self.assertEqual(json.loads(saved.read_text())["retired"], 4096)
                saved.write_text(runtime.json_text({"atlas": 4103, "ouzel": 4103}))
                with self.assertRaisesRegex(Invalid, "OpenCode engines need distinct ports"):
                    runtime.allocate_ports(cfg)
        for destination in ("ip daddr 127.0.0.1", "ip6 daddr ::1"):
            self.assertIn(f'oifname "lo" {destination} tcp dport 4097 meta skuid != {{ 0, 702, 704, 705 }} reject', initial)
            self.assertIn(f'oifname "lo" {destination} tcp dport 4102 meta skuid != {{ 0, 703, 704, 705 }} reject', initial)
            self.assertIn(f'oifname "lo" {destination} tcp dport 4103 meta skuid != {{ 0, 702, 704 }} reject', updated)
            self.assertIn(f'oifname "lo" {destination} tcp dport 4102 meta skuid != {{ 0, 703, 704 }} reject', updated)
        self.assertIn("ip daddr 127.0.0.1 tcp dport 4097 return", initial)
        self.assertIn("web_destinations", updated)
        self.assertNotIn("4097", updated)
        self.assertNotIn("4096", initial)
        self.assertNotIn("4096", updated)

    def test_firewall_applies_private_egress_only_to_officers_before_dnat(self):
        result = rules({"dashboard": 8070}, [1700], [701, 702, 900], 703,
                       officers=[701, 702], dns={ip_address("10.0.0.53")},
                       allowed={(ip_address("fd00::44"), 443, None), (ip_address("10.0.0.42"), 6697, 702)})
        self.assertIn("type filter hook output priority -110; policy accept;", result)
        self.assertIn("meta skuid { 701, 702 } jump officer_destinations", result)
        reject = result.index("ip daddr { 10.0.0.0/8")
        for allowance in ("ip daddr 10.0.0.53 tcp dport 53 return", "ip daddr 10.0.0.53 udp dport 53 return",
                          "ip6 daddr fd00::44 tcp dport 443 return", "meta skuid 702 ip daddr 10.0.0.42 tcp dport 6697 return"):
            self.assertLess(result.index(allowance), reject)
        self.assertIn("ip6 daddr { fc00::/7, fe80::/10 } reject", result)
        self.assertEqual(runtime.agent_egress(["git.example.com:443", "[fd00::44]:8443"]),
                         [("git.example.com", 443), ("fd00::44", 8443)])
        for destination in ("git.example.com", "git.example.com:0", "git.example.com:80/path", "fd00::44:8443"):
            with self.subTest(destination), self.assertRaisesRegex(Invalid, "Invalid agent egress destination"):
                runtime.agent_egress([destination])

    def test_github_high_level_and_api_policy(self):
        self.assertEqual(cli_permissions(["issue", "close", "12", "-R", "example/project"]), {"issues": "write"})
        self.assertEqual(cli_permissions(["api", "repos/example/project/pulls/12/files", "--paginate"]), {"pull_requests": "read"})
        for verb in ("comment", "review"):
            self.assertEqual(cli_permissions(["pr", verb, "12", "--repo", "example/project"]),
                             {"pull_requests": "write"})
        for args in (
            ["api", "orgs/example/members"], ["api", "repos/example/project/installations"],
            ["api", "repos/example/project/issues", "-X", "POST"], ["api", "graphql"],
            ["pr", "merge", "4", "--admin"], ["repo", "delete", "example/project"],
            ["issue", "view", "12", "-R", "host.example.com/example/project"],
        ):
            with self.subTest(args=args), self.assertRaises(PolicyError):
                cli_permissions(args)

    def test_captain_merge_is_bound_to_the_checkout_and_full_reviewed_head(self):
        checkout = Path("/fleet/agents/ouzel/workspace/project")
        policy = {"enabled": True, "contents": "write", "captainMergeCheckouts": {str(checkout): "example/project"}}
        args = ["pr", "merge", "4", "--squash", "--match-head-commit", "a" * 40]
        self.assertEqual(merge_repository(args, policy, checkout), "example/project")
        for directory in (checkout.parent / "other", checkout.parent.parent / "worktrees/crew/project"):
            with self.subTest(directory=directory), self.assertRaises(PolicyError):
                merge_repository(args, policy, directory)
        for override in ({"contents": "read"}, {"captainMergeCheckouts": {}}):
            with self.subTest(override=override), self.assertRaises(PolicyError):
                merge_repository(args, {**policy, **override}, checkout)
        for invalid in (args[:-2], args[:-1] + ["abc"], args + ["--repo", "other/project"],
                        args + ["--admin"], args + ["--auto"], args + ["--delete-branch"]):
            with self.subTest(args=invalid), self.assertRaises(PolicyError):
                merge_repository(invalid, policy, checkout)
        with patch.object(Path, "cwd", return_value=checkout), patch.object(github_app, "active_policy", return_value=policy), \
                patch.object(github_app, "installation_token", return_value="fixture-token") as mint, \
                patch.object(github_app.os, "execve") as gh:
            github_app.main(["gh", *args])
        self.assertEqual(mint.call_args.args[1:], ({"contents": "write"}, ["project"]))
        self.assertEqual(gh.call_args.args[1], ["gh", "api", "--method", "PUT", "repos/example/project/pulls/4/merge",
                                                "-f", "sha=" + "a" * 40, "-f", "merge_method=squash"])

    def test_workflow_permission_is_requested_only_for_listed_repositories_on_push(self):
        policy = {"enabled": True, "contents": "write", "protectedBranches": ["main"],
                  "workflowRepositories": ["Example/Project"]}

        def credential(path, policy=policy, read_only=False):
            request = f"protocol=https\nhost=github.com\npath={path}\n\n"
            with patch.object(github_app, "active_policy", return_value=policy), \
                    patch.object(github_app, "installation_token", return_value="fixture-token") as mint, \
                    patch.object(sys, "stdin", io.StringIO(request)), contextlib.redirect_stdout(io.StringIO()):
                github_app.credential(Path("/fixture"), "get", read_only=read_only)
            return mint.call_args.args[1:]

        # A listed repository, named in any case, with or without .git: the push token may change workflows.
        for path in ("example/project.git", "EXAMPLE/project"):
            with self.subTest(path=path):
                self.assertEqual(credential(path), ({"contents": "write", "workflows": "write"}, ["project"]))
        # Unlisted, read-only, a Contents read App or no list at all: exactly the Contents request as before.
        self.assertEqual(credential("example/library.git"), ({"contents": "write"}, ["library"]))
        self.assertEqual(credential("other/project.git"), ({"contents": "write"}, ["project"]))
        signed = {**policy, "signedPublicationRepositories": ["example/project"]}
        self.assertEqual(credential("EXAMPLE/project.git", signed), ({"contents": "read"}, ["project"]))
        self.assertEqual(credential("other/project.git", signed), ({"contents": "read"}, ["project"]))
        self.assertEqual(credential("example/library.git", signed), ({"contents": "write"}, ["library"]))
        self.assertEqual(credential("example/project.git", read_only=True), ({"contents": "read"}, ["project"]))
        self.assertEqual(credential("example/project.git", {**policy, "contents": "read"}), ({"contents": "read"}, ["project"]))
        without = {key: value for key, value in policy.items() if key != "workflowRepositories"}
        self.assertEqual(credential("example/project.git", without), ({"contents": "write"}, ["project"]))
        # The bootstrap token and gh keep their own requests.
        with patch.object(github_app, "active_policy", return_value=policy), \
                patch.object(github_app, "installation_token", return_value="fixture-token") as mint, \
                contextlib.redirect_stdout(io.StringIO()):
            github_app.main(["bootstrap-token", "https://github.com/example/project.git"])
        self.assertEqual(mint.call_args.args[1:], ({"contents": "read"}, ["project"]))
        with patch.object(github_app, "active_policy", return_value=policy), \
                patch.object(github_app, "installation_token", return_value="fixture-token") as mint, \
                patch.object(github_app.os, "execve"):
            github_app.main(["gh", "issue", "list", "--repo", "example/project"])
        self.assertNotIn("workflows", mint.call_args.args[1])

    def test_workflow_repositories_are_configured_names_written_to_every_member_policy(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        app = {"appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3}
        config["captains"][0]["githubApp"] = app
        self.assertEqual(validate(config, officer_secrets(), check_files=False)["workflowRepositories"], [])
        config["githubPolicy"] = {"workflowRepositories": ["EXAMPLE/PROJECT"]}
        cfg = validate(config, officer_secrets(), check_files=False)
        self.assertEqual(cfg["workflowRepositories"], ["example/project"])
        packets = []

        def run(command, **kwargs):
            if command[-1] == "provision":
                packets.append(json.loads(kwargs["input"]))
            return subprocess.CompletedProcess(command, 0, stdout="")

        _, captain = cfg["members"]
        with patch.object(runtime, "app_key", return_value="fixture-key"), patch.object(runtime.subprocess, "run", run), \
                patch.object(runtime, "run"):
            runtime.configure_git(captain, "ss-ouzel", Path("/home/ss-ouzel"), False, cfg["protectedBranches"],
                                  cfg["workflowRepositories"])
            runtime.configure_git(captain, "ss-ouzel", Path("/home/ss-ouzel"), False, cfg["protectedBranches"])
        self.assertEqual(packets[0]["policy"]["workflowRepositories"], ["example/project"])
        self.assertNotIn("workflowRepositories", packets[1]["policy"])
        for names, message in ((["example/library"], "must name configured GitHub repositories"),
                               ("example/project", "must be an array of GitHub owner/repository names"),
                               ([3], "must be an array of GitHub owner/repository names")):
            config["githubPolicy"]["workflowRepositories"] = names
            with self.subTest(names=names), self.assertRaisesRegex(Invalid, f"workflowRepositories {message}"):
                validate(config, officer_secrets(), check_files=False)

    def test_captain_app_grants_pr_comments_and_reviews_without_merge(self):
        config = example_config()
        config["captainTools"] = "standard"
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["captains"][0]["githubApp"] = {
            "appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3,
        }
        cfg = validate(config, officer_secrets(), check_files=False)
        _, captain = cfg["members"]
        rules = runtime.captain_permissions(cfg, stargate_features(cfg), captain)
        instructions = roles.role_documents(cfg, captain, None, Path("/home"))["instructions"]
        for verb in ("comment", "review"):
            self.assertIn(f"`subspace-github gh pr {verb}`", instructions)
            command = f"subspace-github gh pr {verb} 42 --repo example/project --body-file feedback.md"
            self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "allow")
        merge = "subspace-github gh pr merge 42 --squash"
        self.assertEqual(fixture.opencode_decision(rules, "shell", [merge]), "deny")

    def test_merge_repository_selection_only_grants_write_capable_captains(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["githubPolicy"] = {"captainMergeRepositories": ["EXAMPLE/PROJECT"]}
        app = {"appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3}
        config["captains"][0]["githubApp"] = app
        cfg = validate(config, officer_secrets(), check_files=False)
        rear, captain = cfg["members"]
        self.assertNotIn("mergeCheckouts", rear)
        self.assertEqual(captain["mergeCheckouts"], {"project": "example/project"})
        command = "subspace-github gh pr merge 4 --squash --match-head-commit " + "a" * 40
        self.assertEqual(fixture.opencode_decision(runtime.harness_permissions(cfg, stargate_features(cfg), captain), "shell", [command]), "allow")
        self.assertEqual(fixture.opencode_decision(runtime.harness_permissions(cfg, stargate_features(cfg), rear), "shell", [command]), "deny")
        app["contents"] = "read"
        self.assertNotIn("mergeCheckouts", validate(config, officer_secrets(), check_files=False)["members"][1])
        config["githubPolicy"]["captainMergeRepositories"] = ["example/library"]
        with self.assertRaisesRegex(Invalid, "must name configured GitHub repositories"):
            validate(config, officer_secrets(), check_files=False)

    def test_captain_merge_text_follows_the_installed_stargate_s_merge_rule(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["githubPolicy"] = {"captainMergeRepositories": ["example/project"]}
        config["captains"][0]["githubApp"] = {
            "appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3,
        }
        cfg = validate(config, officer_secrets(), check_files=False)
        captain = cfg["members"][1]
        older = roles.role_documents(cfg, captain, None, Path("/home"))["instructions"]
        peers = roles.role_documents(cfg, captain, None, Path("/home"),
                                     features=stargate_with("merge_target", "peer_merge"))["instructions"]
        for text in (older, peers):
            self.assertIn("Check repository approvals and CI first", text)
        # Without the marker (v0.57.0): only the captain's own pull request, after a human approval.
        self.assertIn("squash-merge pull requests from the root of your own checkout of `project`", older)
        self.assertIn("Handle the merge yourself.", older)
        # With it (v0.58.0): only another captain's, and its own goes to another captain or a person.
        self.assertIn("squash-merge other captains' pull requests from the root of your own checkout of `project`",
                      peers)
        self.assertIn("Never merge your own pull request: hand it to another captain who is allowed to merge it into "
                      "its target branch, or to a person if there is none, with its URL and full head SHA.", peers)
        self.assertNotIn("Handle the merge yourself", peers)
        self.assertNotIn("trusted GitHub Apps", peers)
        # The Apps githubPolicy.peerMergeAuthors names for a repository in the captain's merge list, per repository.
        config["repositories"].append({"id": "site", "url": "https://github.com/example/site.git"})
        config["githubPolicy"] = {"captainMergeRepositories": ["example/project", "example/site"], "peerMergeAuthors": {
            "example/project": [{"app": "example-engineer", "botUserId": 777}]}}
        cases = {
            "one repository": "In `project` you may also merge pull requests from these trusted GitHub Apps: "
                              "`example-engineer`.",
            "two repositories": "You may also merge pull requests from these trusted GitHub Apps: in `project`, "
                                "`example-engineer`; in `site`, `remote-captain`, `other-captain`.",
        }
        for name, sentence in cases.items():
            with self.subTest(name):
                if name == "two repositories":
                    config["githubPolicy"]["peerMergeAuthors"]["example/site"] = [
                        {"app": "remote-captain", "botUserId": 888}, {"app": "other-captain", "botUserId": 999}]
                cfg = validate(config, officer_secrets(), check_files=False)
                captain = cfg["members"][1]
                text = roles.role_documents(cfg, captain, None, Path("/home"),
                                            features=stargate_with("merge_target", "peer_merge"))["instructions"]
                self.assertTrue(text.split("## Merging pull requests\n\n", 1)[1].split("\n", 1)[0].endswith(
                    "with its URL and full head SHA. " + sentence))
                older = roles.role_documents(cfg, captain, None, Path("/home"))["instructions"]
                self.assertNotIn("trusted GitHub Apps", older)
        # render_fleet passes the detected peer_merge (sessions_test renders it); the marker is stargate#496's
        # refusal of a captain's own pull request.
        path = Path("scripts/github-review.ts")
        for contents, supported in (("", False), ('check(ok, "Ask a different registered captain to merge this PR.");',
                                                  True)):
            features = setup_stubs.real_features(Path("/fixture"), files=lambda _: [path],
                                                 read=lambda *_, text=contents: {path: text})
            self.assertEqual(features.has("peer_merge"), supported)
        # It never refuses an install: no requirement names it.
        self.assertNotIn("peer_merge", {row.feature for row in runtime.stargate_requirements(cfg)})

    def test_named_captain_merge_target_keeps_legacy_merge_off(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        policy = {"captainMergeTargets": {"EXAMPLE/PROJECT": "integration"}}
        config["githubPolicy"] = policy
        config["captains"][0]["githubApp"] = {
            "appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3,
        }
        cfg = validate(config, officer_secrets(), check_files=False)
        rear, captain = cfg["members"]
        self.assertNotIn("mergeTargets", rear)
        self.assertNotIn("mergeCheckouts", captain)
        self.assertEqual(captain["mergeTargets"], {"project": "integration"})
        instructions = roles.role_documents(cfg, captain, None, Path("/home"),
                                            features=stargate_with("merge_target"))["instructions"]
        self.assertIn("squash-merge pull requests from the root of your own checkout of `project`", instructions)
        # A Stargate without merge_target (v0.57.0) ignores the named target: no merge text, no `merge` named.
        older = roles.role_documents(cfg, captain, None, Path("/home"))["instructions"]
        self.assertNotIn("Merging pull requests", older)
        self.assertNotIn("`merge`", older)
        rules = runtime.harness_permissions(cfg, stargate_features(cfg), captain)
        self.assertEqual(fixture.opencode_decision(rules, "shell", [
            "subspace-github-officer merge --repo project --pr 4 --expected-head " + "a" * 40]), "allow")
        self.assertNotIn({"action": "shell", "resource": "subspace-github gh pr merge *", "effect": "allow"}, rules)
        policy["captainMergeRepositories"] = ["example/project"]
        with self.assertRaisesRegex(Invalid, "only one captain merge policy"):
            validate(config, officer_secrets(), check_files=False)
        del policy["captainMergeRepositories"]
        policy["captainMergeTargets"] = {"example/project": "release/*"}
        with self.assertRaisesRegex(Invalid, "exact Git branches"):
            validate(config, officer_secrets(), check_files=False)

    def test_signed_crew_publication_is_opt_in_for_delegate_captains_and_named_repositories(self):
        config = example_config()
        config["captainTools"] = "delegate"
        config["repositories"] = [
            {"id": "project", "url": "https://github.com/example/project.git"},
            {"id": "library", "url": "https://github.com/example/library.git"},
        ]
        config["githubPolicy"] = {"crewSignedPublicationRepositories": ["example/project"]}
        config["captains"][0]["githubApp"] = {
            "appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3,
        }
        cfg = validate(config, officer_secrets(), check_files=False)
        rear, captain = cfg["members"]
        self.assertNotIn("signedPublicationRepos", rear)
        self.assertEqual(captain["signedPublicationRepos"], {"project": "example/project"})
        home = Path("/fixture/officer")
        with patch.object(runtime, "write") as write:
            runtime.configure_github_officer_tools(cfg, stargate_features(cfg), {captain["id"]: home})
        policy = json.loads(write.call_args_list[0].args[1])[f"ss-{captain['id']}"]
        self.assertFalse(policy["directPublication"])
        self.assertEqual(policy["repos"]["project"]["crewCheckout"], str(home / "workspace/project"))
        self.assertNotIn("crewCheckout", policy["repos"]["library"])

        config["captainTools"] = "standard"
        _, captain = validate(config, officer_secrets(), check_files=False)["members"]
        self.assertNotIn("signedPublicationRepos", captain)

    def test_only_fast_forward_updates_pass_for_protected_branches(self):
        url = "https://github.com/example/project.git"
        old, new = "a" * 40, "b" * 40
        update = f"refs/heads/work {new} refs/heads/release/current {old}"
        with patch("github_policy.subprocess.run", return_value=subprocess.CompletedProcess([], 0)) as git:
            check_push(url, ["main", "release/*"], [update])
            git.assert_called_once_with(["/usr/bin/git", "merge-base", "--is-ancestor", old, new], check=False)
        with patch("github_policy.subprocess.run", return_value=subprocess.CompletedProcess([], 1)):
            with self.assertRaises(PolicyError):
                check_push(url, ["main", "release/*"], [update])
            check_push(url, ["main"], [update])
        with self.assertRaises(PolicyError):
            check_push(url, ["main"], [f"(delete) {'0' * 40} refs/heads/main {old}"])

    def test_private_repository_bypasses_shared_mirror(self):
        source = "https://github.com/example/project.git"
        repos = repository_config([{"id": "project", "url": source, "private": True}])
        people = [{"id": "atlas", "role": "rear_admiral"}, {"id": "ouzel", "role": "captain"}]
        home = Path("/agents/ouzel")
        references = Path("/references/atlas")
        helper = Path("/opt/fixture")
        with patch.object(workspaces, "refresh_mirror") as public, patch.object(workspaces, "refresh_reference") as rear, patch.object(workspaces, "prepare_member") as member:
            workspaces.prepare_workspaces(repos, people, {"ouzel": home}, Path("/cache"), "repos", references, helper)
        public.assert_not_called()
        rear.assert_called_once_with("repos", references / "project", source, None, helper, "ss-atlas")
        member.assert_called_once_with(people[1], home, "project", source, None, "repos", helper)
        assert "credential-read" in workspaces.private_credentials(helper, source)["GIT_CONFIG_VALUE_1"]
        with patch.object(workspaces, "as_user", return_value="fixture-installation-token") as mint:
            env = workspaces.private_credentials(helper, source, "ss-atlas")
        mint.assert_called_once_with("ss-atlas", helper, "bootstrap-token", source, output=True)
        self.assertIn("SUBSPACE_GIT_TOKEN", env)
        self.assertNotIn(env["SUBSPACE_GIT_TOKEN"], env["GIT_CONFIG_VALUE_1"])
        with self.assertRaises(Invalid):
            repository_config([{"id": "project", "url": "https://example.com/project.git", "private": True}])

    def test_private_repositories_need_apps_for_officers_only(self):
        config = example_config()
        config["crew"] = {"claude": {"count": 0}, "codex": {"count": 1}}
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git", "private": True}]
        apps = [
            {"appId": index, "installationId": index, "clientId": f"fixture-{index}",
             "botId": index, "botLogin": f"fixture-{index}[bot]"}
            for index in range(1, 3)
        ]
        config["rearAdmiral"]["githubApp"] = apps[0]
        with self.assertRaisesRegex(Invalid, "rear admiral and every captain"):
            validate(config, officer_secrets())
        config["captains"][0]["githubApp"] = apps[0]
        with self.assertRaisesRegex(Invalid, "distinct GitHub App identity"):
            validate(config, officer_secrets())
        config["captains"][0]["githubApp"] = apps[1]
        config["captains"][0]["crewNames"] = {"codex-1": "Rigel"}
        captain = validate(config, officer_secrets())["members"][1]
        self.assertEqual(captain["githubApp"], apps[1])
        self.assertEqual([(worker["id"], worker["name"]) for worker in captain["crew"]], [("rigel", "Rigel")])
        self.assertNotIn("githubApp", captain["crew"][0])

    def test_crew_run_under_their_captain_without_irc_accounts(self):
        config = example_config()
        config["repositories"] = [
            {"id": "project", "url": "https://github.com/example/project.git"},
            {"id": "library", "url": "https://github.com/example/library.git"},
        ]
        cfg = validate(config, officer_secrets())
        self.assertEqual([person["id"] for person in cfg["members"]], ["atlas", "ouzel"])
        crew = cfg["members"][1]["crew"]
        self.assertEqual([worker["id"] for worker in crew], ["claude-1", "claude-2", "codex-1", "codex-2"])
        self.assertEqual({worker["family"]: worker["model"] for worker in crew},
                         {"claude": "claude-opus-5-6", "codex": "gpt-6.2-sol"})
        self.assertEqual(crew[0]["agent"], "ouzel-crew-claude-1")
        self.assertEqual(crew[0]["branch"], "crew/example-fleet-ouzel-claude-1")
        self.assertEqual(cfg["members"][0]["crew"], [])
        # Operators supply IRC passwords for the rear admiral and captains only.
        with self.assertRaisesRegex(Invalid, "Crew have no IRC accounts"):
            validate(config, officer_secrets("example-ouzel-codex-1"))
        # Without repositories there is nothing for crew worktrees to come from.
        config["repositories"] = []
        self.assertEqual(validate(config, officer_secrets())["members"][1]["crew"], [])

    def test_unsupported_crew_combinations_are_refused(self):
        repositories = [{"id": "project", "url": "https://github.com/example/project.git"}]
        cases = [
            ({"crew": {"claude": {"type": "claude-sdk"}}}, "claude-sdk crew are not supported"),
            ({"crew": {"codex": {"type": "opencode"}}}, "Remove crew type"),
            ({"crew": {"codex": {"permissions": [{"action": "*", "resource": "*", "effect": "allow"}]}}},
             "Stargate's crew coding profile"),
            ({"captain": {"crewGitHubApps": {}}}, "Remove crewGitHubApps"),
            ({"captain": {"harness": {"type": "claude-sdk", "family": "claude"}}}, "cannot host crew"),
            ({"captain": {"crewNames": {"claude-1": "Codex 1"}}}, "distinct IDs"),
            ({"captain": {"crewNames": {"claude-1": "Ouzel"}}}, "distinct IDs"),
            ({"captain": {"crewNames": {"claude-1": "Ægir"}}}, "ASCII"),
            ({"captain": {"crewNames": {"claude-1": "R2.D2"}}}, "ASCII letters, digits, spaces, hyphens"),
            ({"captain": {"crewNames": {"claude-3": "Rigel"}}}, "only enabled crew slots"),
            ({"rearAdmiral": {"crew": {"codex": {"count": 1}}}}, "Only captains may declare crew"),
            ({"repositories": [{"id": "9lives", "url": "https://github.com/example/nine.git"}]}, "start with a lowercase letter"),
            ({"repositories": [{"id": "default", "url": "https://github.com/example/default.git"}]}, "reserved"),
            ({"repositories": [{"id": f"repo{index}", "url": f"https://github.com/example/r{index}.git"} for index in range(10)]},
             "at most 9 repositories"),
            ({"crew": {"claude": {"count": 10}, "codex": {"count": 10}},
              "repositories": [{"id": f"repo{index}", "url": f"https://github.com/example/r{index}.git"} for index in range(3)]},
             "must not exceed 50"),
        ]
        for change, message in cases:
            with self.subTest(message=message):
                config = example_config()
                config["repositories"] = change.get("repositories", repositories)
                if "crew" in change:
                    config["crew"] = change["crew"]
                config["captains"][0].update(change.get("captain", {}))
                config["rearAdmiral"].update(change.get("rearAdmiral", {}))
                with self.assertRaisesRegex(Invalid, message):
                    validate(config, officer_secrets())
        # A Claude Agent SDK captain is valid without crew.
        config = example_config()
        config["captains"][0].update(harness={"type": "claude-sdk", "family": "claude"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        self.assertEqual(validate(config, officer_secrets())["members"][1]["crew"], [])

    def test_crew_plugin_options_give_each_member_a_worktree_per_repository(self):
        config = example_config()
        config["crew"] = {"claude": {"count": 1}, "codex": {"count": 1, "model": "gpt-5.5"}}
        config["repositories"] = [
            {"id": "project", "url": "https://github.com/example/project.git"},
            {"id": "library", "url": "https://github.com/example/library.git"},
        ]
        cfg = validate(config, officer_secrets())
        captain = cfg["members"][1]
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        options = runtime.crew_options(cfg, captain, home, 4097, "ses_fixture")
        self.assertEqual(options["namespace"], "example-fleet-ouzel")
        self.assertEqual(options["captainDirectory"], f"{home}/workspace/project")
        self.assertEqual(options["projectDirectory"], options["captainDirectory"])
        self.assertEqual(options["worktrees"], {"claude-1": f"{home}/worktrees/claude-1/project",
                                                "codex-1": f"{home}/worktrees/codex-1/project"})
        self.assertEqual(options["projects"], {"library": {
            "projectDirectory": f"{home}/workspace/library",
            "worktrees": {"claude-1": f"{home}/worktrees/claude-1/library", "codex-1": f"{home}/worktrees/codex-1/library"},
        }})
        self.assertEqual(options["stateDirectory"], f"{home}/.local/stargate-crew")
        self.assertEqual(options["mesijCommand"], "/opt/subspace-fleet/bin/mesij")
        self.assertEqual(options["captainSessionID"], "ses_fixture")
        team = options["team"]
        # The captain's default model with its reasoning effort, as OpenCode's model#variant.
        self.assertEqual(team["captain"], {"id": "ouzel", "agent": "build", "model": "claude-proxy/claude-opus-5-6#xhigh"})
        self.assertEqual(team["modelProviders"], ["claude-proxy", "openai-proxy"])
        self.assertEqual(team["historyAPI"], {"url": "http://127.0.0.1:4097",
                                              "headersEnv": {"authorization": "OPENCODE_AUTHORIZATION"}})
        self.assertEqual([(worker["id"], worker["agent"], worker["model"], worker["permissionProfile"]) for worker in team["crew"]], [
            ("claude-1", "ouzel-crew-claude-1", "claude-proxy/claude-sonnet-5-5", "coding"),
            ("codex-1", "ouzel-crew-codex-1", "openai-proxy/gpt-5.5", "coding"),
        ])
        # Stargate requires distinct, non-nested captain and worker directories.
        paths = [options["captainDirectory"], *options["worktrees"].values(),
                 *(path for project in options["projects"].values() for path in project["worktrees"].values())]
        for index, path in enumerate(paths):
            for other in paths[index + 1:]:
                self.assertFalse(Path(path).is_relative_to(other) or Path(other).is_relative_to(path))

    def test_captain_engine_hosts_crew_agents_and_the_pinned_plugin(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        cfg = validate(config, officer_secrets())
        captain = cfg["members"][1]
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        documents = roles.role_documents(cfg, captain, Path("/references/atlas"), home)
        saved = {}

        def save(name, settings, _user):
            saved[name] = settings
            return Path(f"/etc/subspace-fleet/{name}.json")

        with patch.object(runtime, "directory"), patch.object(runtime, "save_settings", side_effect=save), \
                patch.object(runtime, "serve_unit", return_value="subspace-fleet-engine-ouzel.service"):
            _, backend, headers, _ = runtime.render_engine(
                cfg, stargate_features(cfg), captain, home, home / "workspace/project", 4097, b"seed", documents, None,
                ownership=ENGINE_OWNERSHIP)
            engine = saved["opencode-ouzel"]
            self.assertNotIn("plugins", engine)
            self.assertNotIn("sessionID", backend)
            _, backend, _, _ = runtime.render_engine(
                cfg, stargate_features(cfg), captain, home, home / "workspace/project", 4097, b"seed", documents, "ses_fixture",
                ownership=ENGINE_OWNERSHIP)
        engine = saved["opencode-ouzel"]
        self.assertEqual(engine["default_agent"], "build")
        self.assertEqual(set(engine["providers"]), {"claude-proxy", "openai-proxy"})
        self.assertIn("anthropic-compatible", engine["providers"]["claude-proxy"]["package"])
        self.assertIn("openai-compatible/responses", engine["providers"]["openai-proxy"]["package"])
        crew_agent = engine["agents"]["ouzel-crew-codex-2"]
        self.assertEqual((crew_agent["model"], crew_agent["mode"]), ("openai-proxy/gpt-6.2-sol", "primary"))
        self.assertIn("Codex 2 (`codex-2`)", crew_agent["system"])
        self.assertIn(f"{home}/worktrees/codex-2/project", crew_agent["system"])
        self.assertNotIn("ship channel", crew_agent["system"])
        [plugin] = engine["plugins"]
        self.assertEqual(plugin["package"], str(stargate_path(cfg)))
        self.assertEqual(plugin["options"]["captainSessionID"], "ses_fixture")
        self.assertIs(plugin["options"]["completionWake"], True)
        self.assertEqual(backend["sessionID"], "ses_fixture")
        self.assertEqual((backend["agent"], backend["enforcePermissions"]), ("build", True))
        self.assertEqual(backend["permissions"][-len(runtime.CREW_GRANTS):], runtime.CREW_GRANTS)
        self.assertEqual([rule["resource"] for rule in backend["permissions"]
                          if rule["action"] == "stargate_model"],
                         ["inspect", "effort", "get"])
        self.assertEqual([variant["id"] for variant in
                          engine["providers"]["openai-proxy"]["models"]["gpt-6.2-sol"]["variants"]],
                         ["low", "medium", "high", "xhigh"])
        self.assertEqual(engine["permissions"], captain["harness"]["permissions"])
        environment = saved["engine-ouzel"]["environment"]
        self.assertEqual(environment["OPENCODE_AUTHORIZATION"], next(iter(headers.values())))
        self.assertNotIn("STARGATE_GITHUB_APP_CONFIG", environment)
        self.assertIn("fleet-crew", documents["skills"])
        self.assertIn("stargate_crew", documents["instructions"])

    def test_signed_captain_engine_loads_one_crew_plugin_with_the_existing_options(self):
        config = example_config()
        config["captainTools"] = "delegate"
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["githubPolicy"] = {"crewSignedPublicationRepositories": ["example/project"]}
        config["captains"][0]["githubApp"] = {
            "appId": 1, "installationId": 2, "clientId": "fixture-client", "botLogin": "fixture[bot]", "botId": 3,
        }
        cfg = validate(config, officer_secrets(), check_files=False)
        _, captain = cfg["members"]
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        workspace = home / "workspace"
        documents = roles.role_documents(cfg, captain, Path("/references/atlas"), home)
        with patch.object(runtime, "directory"), patch.object(runtime, "save_settings") as save, \
                patch.object(runtime, "serve_unit"):
            runtime.render_engine(cfg, stargate_features(cfg), captain, home, workspace, 4097, b"seed", documents, "ses_fixture",
                                  fleet_tools=True, ownership=ENGINE_OWNERSHIP)
        saved = {call.args[0]: call.args[1] for call in save.call_args_list}
        source = stargate_generation(cfg["stargate"]["ref"], runtime.STARGATE_REPO)
        self.assertEqual(saved["opencode-ouzel"]["plugins"], [
            {"package": str(source / "plugins/opencode/github"),
             "options": runtime.crew_options(cfg, captain, home, 4097, "ses_fixture", workspace)},
            {"package": str(source / "src/fleet"), "options": {"socketPath": str(runtime.fleet_socket("ouzel"))}},
        ])
        self.assertEqual(saved["engine-ouzel"]["environment"]["STARGATE_GITHUB_APP_CONFIG"],
                         str(runtime.ETC / "officer-github.json"))

    def test_operator_rules_can_restrict_the_captain_effort_grant(self):
        config, secrets = example_config(), officer_secrets()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["harness"] = {"captain": {"extraPermissions": [
            {"action": "stargate_model", "resource": "effort", "effect": "deny"},
        ]}}
        cfg = validate(config, secrets)
        captain = cfg["members"][1]
        rules = runtime.captain_permissions(cfg, stargate_features(cfg), captain)
        self.assertEqual(fixture.opencode_decision(rules, "stargate_model", ["inspect"]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "stargate_model", ["effort"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "stargate_model", ["switch"]), "deny")

    def test_officers_reach_the_api_agent_listener_as_themselves(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        cfg = validate(config, api_secrets())
        self.assertEqual(cfg["api"]["agentMcpUrl"], "http://127.0.0.1:3001/mcp")
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        saved = {}

        def save(name, settings, _user):
            saved[name] = settings
            return Path(f"/etc/subspace-fleet/{name}.json")

        for person in cfg["members"]:
            documents = roles.role_documents(cfg, person, Path("/references/atlas"), home)
            # The same generic skill a person's local OpenCode installs from agent-skills/.
            self.assertEqual(documents["skills"]["subspace-tracker"], (
                Path(__file__).resolve().parents[2] / "agent-skills/opencode/subspace-tracker/SKILL.md").read_text())
            with patch.object(runtime, "directory"), patch.object(runtime, "save_settings", side_effect=save), \
                    patch.object(runtime, "serve_unit", return_value="subspace-fleet-engine.service"):
                _, backend, _, _ = runtime.render_engine(
                    cfg, stargate_features(cfg), person, home, home / "workspace/project", 4097, b"seed", documents, "ses_fixture",
                    ownership=ENGINE_OWNERSHIP)
            engine = saved[f"opencode-{person['id']}"]
            # The officer, and crew sessions on its server, act as the officer's agent record, with no token.
            self.assertEqual(engine["mcp"]["servers"]["subspace"], {
                "type": "remote", "url": "http://127.0.0.1:3001/mcp",
                "headers": {"X-Subspace-Agent": person["account"]},
            })
            self.assertNotIn("Authorization", json.dumps(engine["mcp"]))
            self.assertIn(runtime.SUBSPACE_MCP_GRANT, engine["permissions"])
            self.assertIn(runtime.SUBSPACE_MCP_GRANT, backend["permissions"])
            self.assertEqual(backend["permissions"].count(runtime.SUBSPACE_MCP_GRANT), 1)

    def test_subspace_filing_guidance_is_in_both_officer_prompts(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        cfg = validate(config, api_secrets())
        plain_cfg = validate(dict(config, api={"url": "http://127.0.0.1:3000"}), api_secrets())
        for person in cfg["members"]:
            with self.subTest(role=person["role"]):
                documents = roles.role_documents(cfg, person, None, Path("/home"))
                for prompt in (documents["instructions"], documents["claudePrompt"]):
                    filing = prompt.split("## Filing Subspace issues\n", 1)[1].split("\n## ", 1)[0]
                    self.assertIn("includeArchived: true", filing)
                    self.assertIn("filters.parent", filing)
                    self.assertIn("agree which officer will file it", filing)
                plain = roles.role_documents(plain_cfg, person, None, Path("/home"))
                self.assertNotIn("## Filing Subspace issues", plain["instructions"])
                self.assertNotIn("## Filing Subspace issues", plain["claudePrompt"])

    def test_claude_officers_get_the_api_server_and_skill_in_their_prompt(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        cfg = validate(config, api_secrets())
        person = cfg["members"][1]
        documents = roles.role_documents(cfg, person, None, Path("/home"))
        skill = documents["skills"]["subspace-tracker"].partition("\n---\n")[2]
        self.assertTrue(skill.strip() and documents["claudePrompt"].endswith(skill))
        self.assertNotIn("name: subspace-tracker", documents["claudePrompt"])
        without = dict(config, api={"url": "http://127.0.0.1:3000"})
        plain = roles.role_documents(validate(without, api_secrets()), person, None, Path("/home"))
        self.assertNotIn("subspace_whoami", plain["claudePrompt"])

    def test_claude_officer_backend_names_the_server_and_only_built_in_tools(self):
        # Stargate permits a configured server's tools itself (mcp__<server>) and its allowedTools accepts
        # only built-in tool names, so the installer adds the server and leaves allowedTools alone.
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        cfg = validate(config, api_secrets())
        person = dict(cfg["members"][1], harness={
            "type": "claude-sdk", "family": "claude", "model": "example-model", "effort": None, "permissions": None,
            "allowedTools": ["Read"]})
        documents = {"claudePrompt": "Example prompt"}
        backend = runtime.claude_backend(cfg, stargate_features(cfg), person, Path("/workspace"), documents)
        self.assertNotIn("effort", backend)
        self.assertEqual(runtime.claude_backend(cfg, stargate_features(cfg), {**person, "harness": {**person["harness"], "effort": "xhigh"}},
                                                Path("/workspace"), documents)["effort"], "xhigh")
        self.assertIn("subspace_files", backend["mcpServers"])
        self.assertIn("subspace_publish", backend["mcpServers"])
        self.assertEqual({"subspace": backend["mcpServers"]["subspace"]}, {"subspace": {
            "type": "http", "url": "http://127.0.0.1:3001/mcp",
            "headersHelper": f"/opt/subspace-fleet/lib/runtime.py agent-header {person['account']}",
        }})
        self.assertEqual(backend["allowedTools"], ["Read"])
        self.assertEqual(backend["systemPrompt"], "Example prompt")
        self.assertNotIn("mcpServers", runtime.claude_backend(
            validate(dict(config, api={"url": "http://127.0.0.1:3000"}), api_secrets()), stargate_features(), person,
            Path("/workspace"), documents))

    def test_configured_claude_captain_discovers_scoped_github_without_bash(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        cfg = validate(config, api_secrets())
        captain = {**cfg["members"][1], "githubApp": {"contents": "write"}, "delegatesCoding": True, "harness": {
            "type": "claude-sdk", "family": "claude", "model": "fixture", "effort": None, "allowedTools": ["Read"]}}
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        documents = roles.role_documents(cfg, captain, None, home)
        backend = runtime.claude_backend(cfg, stargate_features(cfg), captain, home / "workspace", documents)
        command = backend["mcpServers"]["github_officer"]
        self.assertEqual(command["type"], "stdio")
        self.assertEqual([command["command"], *command["args"]], runtime.github_officer_mcp_command(stargate_features(cfg)))
        self.assertIn("scripts/github-officer-mcp.ts", command["args"][-2])
        self.assertEqual(backend["allowedTools"], ["Read"])
        self.assertIn("github_officer.operate", backend["systemPrompt"])
        self.assertIn("`pr-create`", backend["systemPrompt"])
        self.assertNotIn("`pr-close`", backend["systemPrompt"])
        compatible = roles.role_documents(cfg, captain, None, home, features=stargate_with("pr_close"))
        self.assertIn("`pr-close`", compatible["claudePrompt"])
        self.assertNotIn("`publish`", backend["systemPrompt"])
        self.assertIn(str(home / "outbox"), backend["systemPrompt"])
        captain["githubApp"]["contents"] = "read"
        read_only = roles.role_documents(cfg, captain, None, home, features=stargate_with("pr_close"))
        self.assertIn("`pr-status`", read_only["instructions"])
        self.assertNotIn("`pr-create`", read_only["instructions"])
        self.assertNotIn("`pr-close`", read_only["instructions"])

    def test_only_a_writable_captain_gets_the_close_command(self):
        config = example_config()
        config["captainTools"] = "delegate"
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        cfg = validate(config, officer_secrets())
        captain = {**cfg["members"][1], "githubApp": {"contents": "write"}, "delegatesCoding": True}
        rear_admiral = {**cfg["members"][0], "githubApp": {"contents": "write"}}
        resource = "subspace-github-officer pr-close *"
        allow = {"action": "shell", "resource": resource, "effect": "allow"}

        with tempfile.TemporaryDirectory() as checkout, patch.object(
            stargate_fixture, "stargate_path", return_value=Path(checkout)
        ):
            self.assertNotIn(allow, runtime.harness_permissions(cfg, stargate_features(cfg), captain))
            cli = Path(checkout) / "scripts/github-officer.ts"
            cli.parent.mkdir()
            cli.write_text('export const requiredOptions = { "pr-close": ["pr", "expected-head"] };')
            policy = runtime.harness_permissions(cfg, stargate_features(cfg), captain)
            self.assertIn(allow, policy)
            self.assertNotIn({**allow, "effect": "deny"}, policy)
            self.assertNotIn(allow, runtime.harness_permissions(cfg, stargate_features(cfg), rear_admiral))
            captain["githubApp"]["contents"] = "read"
            self.assertNotIn(allow, runtime.harness_permissions(cfg, stargate_features(cfg), captain))

    def test_an_operator_rule_for_the_api_tools_stands(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        cfg = validate(config, api_secrets())
        person = cfg["members"][0]
        base = person["harness"]["permissions"]
        self.assertEqual(runtime.harness_permissions(cfg, stargate_features(cfg), person)[-1], runtime.SUBSPACE_MCP_GRANT)
        for effect in ("deny", "ask"):
            for action in ("subspace_*", "subspace_create_issue"):
                rule = {"action": action, "resource": "*", "effect": effect}
                operator = dict(person, harness=dict(person["harness"], permissions=[*base, rule]))
                granted = runtime.harness_permissions(cfg, stargate_features(cfg), operator)
                self.assertEqual(granted, [*base, *fleet_job_status(person), rule])
                self.assertNotIn(runtime.SUBSPACE_MCP_GRANT, granted)
        # The agent listener has no REST command of its own; a hosted API's is granted to every officer.
        self.assertNotIn(runtime.SUBSPACE_REQUEST_GRANT, runtime.harness_permissions(cfg, stargate_features(cfg), person))

    def test_suco_only_adds_the_selected_reads_to_opted_in_enrolled_opencode(self):
        config = example_config()
        config["sucoReads"] = True
        with self.assertRaisesRegex(Invalid, "api.enrolment"):
            validate(config, officer_secrets(), check_files=False)
        config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
        config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
        with patch.object(suco, "verify", side_effect=Invalid("missing bundle")):
            with self.assertRaisesRegex(Invalid, "missing bundle"):
                validate(config, officer_secrets())
            with self.assertRaisesRegex(Invalid, "missing bundle"):
                runtime.render_fleet({"sucoReads": True}, {}, None, False, install=True)
        with patch.object(suco, "verify") as verify:
            suco.validate({"sucoReads": "briefings"}, config["api"], check_files=True)
            verify.assert_called_once_with(suco.BRIEFINGS)
        denied = {"action": "suco_read-subspace-issue", "resource": "*", "effect": "deny"}
        config["harness"]["captain"] = {"extraPermissions": [denied]}
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        settings = Path(directory.name)
        # Initial setup, enable, reapply, then disable.
        with self.assertRaisesRegex(Invalid, "Expected true, false"):
            validate({**config, "sucoReads": "all"}, officer_secrets(), check_files=False)
        for mode in (False, True, "briefings", "workflows", "briefings", True, False):
            enabled = bool(mode)
            expected = suco.BUILDS[mode] if isinstance(mode, str) else suco.BASIC
            directory_path = expected.directory
            names = expected.reads
            cfg = validate({**config, "sucoReads": mode}, officer_secrets(), check_files=False)
            source = stargate_features(cfg)
            _, captain = cfg["members"]
            self.assertFalse(suco.enabled(cfg, {"harness": {"type": "claude"}}))
            documents = roles.role_documents(cfg, captain, None, home)
            self.assertEqual("## Suco reads" in documents["instructions"], enabled)
            with patch.object(runtime, "directory"), patch.object(runtime, "ETC", settings), \
                    patch.object(runtime, "write", side_effect=lambda path, body, *_: path.write_text(body)), \
                    patch.object(runtime, "serve_unit"):
                runtime.render_engine(cfg, source, captain, home, home / "workspace", 4097, b"seed", documents,
                                      "ses_fixture", fleet_tools=True, ownership=ENGINE_OWNERSHIP)
            engine = json.loads((settings / "opencode-ouzel.json").read_text())
            servers = engine["mcp"]["servers"]
            self.assertIn(runtime.SUBSPACE_MCP, servers)
            self.assertEqual("suco" in servers, enabled)
            granted = {rule["action"] for rule in engine["permissions"]
                       if rule["action"].startswith("suco_") and rule["effect"] == "allow"}
            self.assertEqual(granted, {"suco_" + name for name in names} if enabled else set())
            if enabled:
                command = servers["suco"]["command"]
                self.assertEqual(command[:4], ["/usr/bin/env", "-i", "-C", str(directory_path)])
                self.assertIn(f"SUBSPACE_REQUEST={runtime.SUBSPACE_REQUEST}", command)
                self.assertIn("--no-install", command)
                self.assertEqual(command[-1], str(directory_path / "fleet.mjs"))
                self.assertEqual(servers["suco"]["timeout"], {True: 35_000, "briefings": 120_000, "workflows": 180_000}[mode])
                for rules in (engine["permissions"], runtime.captain_permissions(cfg, source, captain)):
                    self.assertEqual(fixture.opencode_decision(rules, denied["action"], ["*"]), "deny")
                    self.assertEqual(fixture.opencode_decision(rules, "suco_find-subspace-issues", ["*"]), "allow")

    def test_suco_offline_staging_needs_the_pinned_revisions_and_bundle(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "pilot"
            directory.mkdir()
            directory.chmod(0o755)
            Path(root).chmod(0o755)
            bundle = directory / "fleet.mjs"
            receipt = directory / "revisions"
            from dataclasses import replace
            selected = replace(suco.BASIC, digest=hashlib.sha256(b"bundle").hexdigest())
            with patch.object(suco.Catalogue, "directory", directory):
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid())
                bundle.write_bytes(b"bundle")
                receipt.write_text(selected.receipt)
                for path in (receipt, bundle):
                    path.chmod(0o644)
                suco.verify(selected, owner=os.getuid())
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid() + 1)
                with self.assertRaises(Invalid):
                    suco.verify(suco.BRIEFINGS, owner=os.getuid())
                bundle.chmod(0o666)
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid())
                bundle.chmod(0o644)
                receipt.unlink()
                receipt.symlink_to(bundle)
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid())
                receipt.unlink()
                receipt.write_text("obsolete")
                receipt.chmod(0o644)
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid())
                receipt.write_text(selected.receipt)
                bundle.write_bytes(b"changed")
                with self.assertRaises(Invalid):
                    suco.verify(selected, owner=os.getuid())

    def test_a_hosted_api_gives_every_officer_its_rest_command_and_the_operator_the_last_word(self):
        def hosted(harness=None):
            config = example_config()
            config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
            config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
            if harness:
                config["harness"] = {**config["harness"], **harness}
            cfg = validate(config, officer_secrets())
            return [(person, runtime.harness_permissions(cfg, stargate_features(cfg), person)) for person in cfg["members"]]

        def request(granted):
            return fixture.opencode_decision(granted, "shell", ["subspace-request /api/v1/me"])

        for person, granted in hosted():
            self.assertEqual(granted, [*person["harness"]["permissions"], runtime.SUBSPACE_REQUEST_GRANT,
                                       *fleet_job_status(person), runtime.SUBSPACE_MCP_GRANT])
            self.assertEqual(request(granted), "allow")
        # After the starter policy and before the operator's own rules, which win under last-match-wins, a
        # wildcard included: a role's deny of subspace-* or of every command holds.
        for resource in ("subspace-*", "*"):
            rule = {"action": "shell", "resource": resource, "effect": "deny"}
            rear, captain = hosted({"captain": {"extraPermissions": [rule]}})
            self.assertEqual(captain[1][-3:], [runtime.SUBSPACE_REQUEST_GRANT, rule, runtime.SUBSPACE_MCP_GRANT])
            self.assertEqual((request(rear[1]), request(captain[1])), ("allow", "deny"))
        # An explicit harness.permissions is the operator's too, so the grant comes first and the policy decides.
        own = [{"action": "*", "resource": "*", "effect": "allow"}]
        for person, granted in hosted({"permissions": own}):
            self.assertEqual(granted, [runtime.SUBSPACE_REQUEST_GRANT, *fleet_job_status(person), *own,
                                       runtime.SUBSPACE_MCP_GRANT])
            self.assertEqual(request(granted), "allow")
        closed = [{"action": "*", "resource": "*", "effect": "deny"}, {"action": "read", "resource": "*", "effect": "allow"}]
        for _, granted in hosted({"permissions": closed}):
            self.assertEqual(request(granted), "deny")

    def test_without_the_agent_listener_officers_get_no_api_server_or_skill(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000"}
        cfg = validate(config, api_secrets())
        person = cfg["members"][1]
        self.assertNotIn("subspace-tracker", roles.role_documents(cfg, person, None, Path("/home"))["skills"])
        self.assertEqual(runtime.harness_permissions(cfg, stargate_features(cfg), person), person["harness"]["permissions"])
        self.assertIsNone(runtime.subspace_mcp_url(cfg))

    def test_officer_guidance_asks_in_plain_text_and_uses_available_decisions(self):
        for has_tracker in (False, True):
            config = example_config()
            if has_tracker:
                config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
            cfg = validate(config, api_secrets() if has_tracker else officer_secrets())
            for person in cfg["members"]:
                with self.subTest(has_tracker=has_tracker, role=person["role"]):
                    documents = roles.role_documents(cfg, person, None, Path("/home"))
                    for prompt in (documents["instructions"], documents["claudePrompt"]):
                        self.assertIn("plain-text reply to the originating conversation", prompt)
                        self.assertIn("Do not open a native question form", prompt)
                        self.assertEqual("Look for an existing decision or log a proposed one" in prompt, has_tracker)

    def test_issue_closeout_guidance_reaches_only_captains_with_tracker_access(self):
        local = {"url": "http://127.0.0.1:3000"}
        config = example_config()
        config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
        for api, secrets, has_tracker in (
            (local, api_secrets(), False),
            ({**local, "agentUrl": "http://127.0.0.1:3001"}, api_secrets(), True),
            ({"url": "https://subspace.example.com", "enrolment": True}, officer_secrets(), True),
        ):
            with self.subTest(api=api):
                cfg = validate({**config, "api": api}, secrets)
                for person in cfg["members"]:
                    documents = roles.role_documents(cfg, person, None, Path("/home"))
                    expected = has_tracker and person["role"] == "captain"
                    for prompt in (documents["instructions"], documents["claudePrompt"]):
                        self.assertEqual("## Closing Subspace issues" in prompt, expected)
                        if expected:
                            self.assertIn("read each finished issue with `subspace_get_issue`", prompt)
                    for prompt in documents["crew"].values():
                        self.assertNotIn("## Closing Subspace issues", prompt)

    def test_issue_evidence_guidance_names_the_tracker_tools_only_with_tracker_access(self):
        local = {"url": "http://127.0.0.1:3000"}
        config = example_config()
        config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
        for api, has_tracker in ((local, False), ({**local, "agentUrl": "http://127.0.0.1:3001"}, True)):
            cfg = validate({**config, "api": api}, api_secrets())
            for person in cfg["members"]:
                with self.subTest(has_tracker=has_tracker, role=person["role"]):
                    documents = roles.role_documents(cfg, person, None, Path("/home"))
                    expected = has_tracker and person["role"].replace("_", "-") in roles.ISSUE_EVIDENCE
                    for prompt in (documents["instructions"], documents["claudePrompt"]):
                        self.assertEqual(prompt.count("## Issue evidence"), int(expected))
                        self.assertEqual("`subspace_add_issue_evidence`" in prompt, expected)
                    crew = documents["crew"].values()
                    fleet_skills = [text for name, text in documents["skills"].items() if name.startswith("fleet-")]
                    for prompt in (documents["instructions"], *fleet_skills, *crew):
                        # The local helper and its preflight are for people's own agents.
                        self.assertNotIn("subspace_evidence.mjs", prompt)
                    for prompt in crew:
                        self.assertNotIn("subspace_add_issue_evidence", prompt)
                        self.assertIn("list their files in your hand-back", prompt)

    def test_flint_is_available_to_both_officer_harnesses_and_keeps_operator_denials(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        config["harness"] = {**config["harness"], "captain": {"extraPermissions": [
            {"action": "flint_render_chart", "resource": "*", "effect": "deny"},
        ]}}
        cfg = validate(config, officer_secrets())
        captain = cfg["members"][1]
        home = Path("/home")
        documents = roles.role_documents(cfg, captain, None, home, flint=True)
        self.assertIn("flint-render", documents["instructions"])
        self.assertIn("get_flint_skill", documents["claudePrompt"])
        saved = {}

        def save(name, settings, _user):
            saved[name] = settings
            return Path(f"/etc/subspace-fleet/{name}.json")

        with patch.object(runtime, "directory"), patch.object(runtime, "save_settings", side_effect=save), \
                patch.object(runtime, "serve_unit", return_value="subspace-fleet-engine.service"):
            _, backend, _, _ = runtime.render_engine(cfg, stargate_features(cfg), captain, home, home / "workspace", 4097, b"seed",
                                                     documents, "ses_fixture", ownership=ENGINE_OWNERSHIP)
        engine = saved["opencode-ouzel"]
        self.assertEqual(engine["mcp"]["servers"], {"flint": {
            "type": "local", "command": [str(runtime.screenshots.FLINT_MCP)],
        }})
        for permissions in (engine["permissions"], backend["permissions"]):
            self.assertEqual(fixture.opencode_decision(permissions, "flint_get_flint_skill", ["*"]), "allow")
            self.assertEqual(fixture.opencode_decision(permissions, "flint_render_chart", ["*"]), "deny")
        claude = dict(captain, harness={**captain["harness"], "allowedTools": ["Read"]})
        backend = runtime.claude_backend(cfg, stargate_features(cfg), claude, home / "workspace", documents)
        self.assertEqual(backend["mcpServers"]["flint"], {
            "type": "stdio", "command": str(runtime.screenshots.FLINT_MCP),
        })
        self.assertNotIn("mcpServers", runtime.claude_backend(cfg, stargate_features(cfg), claude, home / "workspace",
                         roles.role_documents(cfg, captain, None, home)))

    def test_a_missing_api_skill_is_named_before_anything_is_rendered(self):
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        with patch.object(roles, "api_skill_path", return_value=None):
            with self.assertRaises(Invalid) as raised:
                validate(config, api_secrets())
        self.assertEqual(str(raised.exception), roles.API_SKILL_MISSING)
        self.assertIn("agent-skills/opencode/subspace-tracker/SKILL.md", roles.API_SKILL_MISSING)
        # The installer script stops with the same words before it changes anything.
        with tempfile.TemporaryDirectory() as directory:
            copy = Path(directory) / "subspace-installer"
            fresh_host_installer(copy)
            script = copy / "install.sh"
            secrets = Path(directory) / "fleet.secrets.json"
            secrets.write_text(json.dumps(api_secrets()))
            secrets.chmod(0o600)
            fleet = Path(directory) / "fleet.json"
            fleet.write_text(json.dumps(config))
            result = subprocess.run(["bash", str(script), "--config", str(fleet), "--dry-run"],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stderr.strip(), f"subspace-fleet: {roles.API_SKILL_MISSING}")
            # An upgrade from a tree that has only an embedded copy (lib/agent-skills/): the payload plan would not
            # install it, so the plan refuses the configuration just the same, before any fleet write.
            embedded = copy / "lib/agent-skills/subspace-tracker/SKILL.md"
            embedded.parent.mkdir(parents=True)
            embedded.write_text("embedded skill\n")
            checked = read_payload(copy, optional=True)
            self.assertIsNone(checked[roles.API_SKILL_SOURCE])
            result = subprocess.run(["bash", str(script), "--config", str(fleet), "--dry-run"],
                                    capture_output=True, text=True)
            self.assertEqual((result.returncode != 0, result.stderr.strip()),
                             (True, f"subspace-fleet: {roles.API_SKILL_MISSING}"))
            self.assertFalse((copy / roles.API_SKILL_SOURCE).is_file())
            # The incoming source is the payload's own row for that path.
            installer = Path(__file__).resolve().parents[1]
            row, = [source for source, target, _, _ in parse((installer / "lib/payload.list").read_text())
                    if target == roles.API_SKILL_INSTALLED]
            self.assertEqual((installer / row).resolve(), (installer / roles.API_SKILL_SOURCE).resolve())
            # Without the agent listener, the missing skill is not needed.
            fleet.write_text(json.dumps({**config, "api": {"url": "http://127.0.0.1:3000"}}))
            result = subprocess.run(["bash", str(script), "--config", str(fleet), "--dry-run"],
                                    capture_output=True, text=True)
            self.assertNotIn("subspace-tracker", result.stderr)

    def test_the_installer_runs_from_the_root_directory_with_its_paths_made_absolute(self):
        # Officers' git commands run in the installer's directory, which they may not reach (Azure run-command's
        # root-only work folder, a subdirectory of a private home), so it moves to / once it knows its files.
        config = example_config()
        config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}
        with tempfile.TemporaryDirectory() as directory:
            copy = Path(directory) / "subspace-installer"
            fresh_host_installer(copy)
            script = copy / "install.sh"
            secrets = Path(directory) / "fleet.secrets.json"
            secrets.write_text(json.dumps(api_secrets()))
            secrets.chmod(0o600)
            (Path(directory) / "fleet.json").write_text(json.dumps(config))
            result = subprocess.run(["bash", "-x", str(script), "--config", "fleet.json", "--dry-run"],
                                    cwd=directory, capture_output=True, text=True)
            trace = result.stderr.splitlines()
            moved = trace.index("+ cd /")
            commands = [line for line in trace if line.startswith("+ python3")]
            self.assertTrue(commands)
            self.assertFalse([line for line in trace[:moved] if line.startswith("+ python3")])
            # The relative --config still names the fleet's file after the move, so its agent listener is seen.
            copied = next(line for line in trace[moved:] if " snapshot-input " in line
                          and line.endswith("/input-fleet.json"))
            self.assertIn(f"{os.path.realpath(directory)}/fleet.json", copied)
            plan = next(line for line in commands if "runtime.py" in line)
            self.assertIn(copied.rsplit(" ", 1)[-1], plan)
            self.assertIn(f"subspace-fleet: {roles.API_SKILL_MISSING}", trace)
            self.assertNotEqual(result.returncode, 0)

    def test_the_agent_listener_must_be_on_loopback(self):
        for agent_url in ("https://api.example.com", "http://192.0.2.10:3001", "http://127.0.0.1:3001/api"):
            config = example_config()
            config["api"] = {"url": "http://127.0.0.1:3000", "agentUrl": agent_url}
            with self.assertRaises(Invalid):
                validate(config, api_secrets())

    def test_claude_officers_take_the_agent_header_from_a_helper(self):
        output = subprocess.run(
            [sys.executable, str(Path(runtime.__file__)), "agent-header", "example-ouzel"],
            capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(output), {"X-Subspace-Agent": "example-ouzel"})
        refused = subprocess.run(
            [sys.executable, str(Path(runtime.__file__)), "agent-header", "Example Ouzel"], capture_output=True)
        self.assertNotEqual(refused.returncode, 0)

    def test_crew_worktrees_are_added_to_the_captain_checkout(self):
        captain = {"id": "ouzel", "role": "captain", "crew": [
            {"id": "claude-1", "branch": "crew/example-fleet-ouzel-claude-1"},
            {"id": "codex-1", "branch": "crew/example-fleet-ouzel-codex-1"},
        ]}
        home = Path("/agents/ouzel")
        checkout = home / "workspace/project"
        calls = []

        def git(user, *args, output=False, env=None, shared=False):
            calls.append((user, args))
            if args[-2:] == ("rev-parse", "HEAD"):
                return "a" * 40
            if "--git-common-dir" in args:
                return str(checkout / ".git")
            return "" if output else None

        source = "https://github.com/example/project.git"
        with patch.object(workspaces, "clone"), patch.object(workspaces, "check_origin"), \
                patch.object(workspaces, "as_user"), patch.object(workspaces, "git", side_effect=git):
            workspaces.prepare_member(captain, home, "project", source, Path("/cache/project.git"), "repos", Path("/opt/fixture/github_app.py"))
        added = [args for user, args in calls if "worktree" in args and "add" in args]
        self.assertEqual(added, [
            ("-C", checkout, "worktree", "add", "--quiet", "-b", "crew/example-fleet-ouzel-claude-1",
             home / "worktrees/claude-1/project", "a" * 40),
            ("-C", checkout, "worktree", "add", "--quiet", "-b", "crew/example-fleet-ouzel-codex-1",
             home / "worktrees/codex-1/project", "a" * 40),
        ])
        self.assertTrue(all(user == "ss-ouzel" for user, args in calls if args[:2] == ("-C", checkout)))

    def test_private_crew_worktrees_fetch_the_remote_head_once(self):
        captain = {"id": "ouzel", "role": "captain", "crew": [
            {"id": "claude-1", "branch": "crew/example-fleet-ouzel-claude-1"},
            {"id": "codex-1", "branch": "crew/example-fleet-ouzel-codex-1"},
        ]}
        home = Path("/agents/ouzel")
        checkout = home / "workspace/project"
        calls = []

        def git(user, *args, output=False, env=None, shared=False):
            calls.append(args)
            if args[-2:] == ("rev-parse", "FETCH_HEAD"):
                return "b" * 40
            if "--git-common-dir" in args:
                return str(checkout / ".git")
            return "" if output else None

        source = "https://github.com/example/private.git"
        with patch.object(workspaces, "clone"), patch.object(workspaces, "check_origin"), \
                patch.object(workspaces, "as_user"), patch.object(workspaces, "private_credentials", return_value={}), \
                patch.object(workspaces, "git", side_effect=git):
            workspaces.prepare_member(captain, home, "project", source, None, "repos", Path("/opt/fixture/github_app.py"))
        self.assertEqual(sum("fetch" in args for args in calls), 1)
        self.assertEqual(sum("add" in args for args in calls if "worktree" in args), 2)

    def test_a_deleted_crew_worktree_is_added_again_on_its_branch(self):
        home = Path("/agents/ouzel")
        checkout = home / "workspace/project"
        dest = home / "worktrees/claude-1/project"
        branch = "crew/example-fleet-ouzel-claude-1"
        listing = (f"worktree {checkout}\nHEAD {'a' * 40}\nbranch refs/heads/main\n\n"
                   f"worktree {dest}\nHEAD {'a' * 40}\nbranch refs/heads/{branch}\n"
                   "prunable gitdir file points to non-existent location\n")
        calls = []

        def git(user, *args, output=False, env=None, shared=False):
            calls.append(args)
            if args[-2:] == ("list", "--porcelain"):
                return listing.strip()
            if args[-3:-1] == ("branch", "--list"):
                return f"  {branch}"
            if "--git-common-dir" in args:
                return str(checkout / ".git")
            return "" if output else None

        def start_point():
            raise AssertionError("An existing branch needs no start point.")

        with patch.object(workspaces, "as_user"), patch.object(workspaces, "git", side_effect=git):
            workspaces.prepare_crew("ss-ouzel", checkout, dest, branch, start_point)
        worktree = [args[2:] for args in calls if args[2:3] == ("worktree",)]
        self.assertEqual(worktree, [("worktree", "list", "--porcelain"), ("worktree", "remove", dest),
                                    ("worktree", "add", "--quiet", dest, branch)])

    def test_stargate_fleet_api_is_an_operator_listener(self):
        example = Path(__file__).resolve().parents[1] / "fleet.example.json"
        config = fixture.legacy_names(json.loads(example.read_text()))
        config["irc"]["auth"] = "password"
        config["crew"] = {"claude": {"count": 0}, "codex": {"count": 0}}
        secrets = {"proxyKey": "fixture-model-proxy-key", "ircPasswords": {
            account: "fixture-password" for account in ("example-atlas", "example-ouzel")
        }}
        self.assertIsNone(validate(config, secrets)["stargate"]["api"])
        config["stargate"] = {"api": {}}
        cfg = validate(config, secrets)
        # Stargate allows only subspace://* by default; the Windows Fleet Console needs its own origin.
        self.assertEqual(cfg["stargate"]["api"],
                         {"port": 8484, "corsOrigins": ["subspace://*", "https://subspace.fleet-console"]})
        self.assertIn(8484, cfg["listeners"])
        config["stargate"] = {"api": {"corsOrigins": ["subspace://*", "https://subspace.console-two"]}}
        self.assertEqual(validate(config, secrets)["stargate"]["api"]["corsOrigins"][1], "https://subspace.console-two")
        config["stargate"] = {"api": {"corsOrigins": ["https://user@subspace.example"]}}
        with self.assertRaisesRegex(Invalid, "CORS origin"):
            validate(config, secrets)
        config["stargate"] = {"api": {"port": 8070}}
        with self.assertRaisesRegex(Invalid, "distinct ports"):
            validate(config, secrets)
        config["stargate"] = {"api": {"port": 8484, "listen": "0.0.0.0:8484"}}
        with self.assertRaises(Invalid):
            validate(config, secrets)
        result = rules({"dashboard": 8070, "agentsview": 8080, "proxy": 8317, "stargate-api": 8484}, [1700], [701], 703)
        self.assertIn('oifname "lo" tcp dport 8484 meta skuid != { 0, 1700 } reject', result)

    def test_stargate_offline_validation_preserves_the_resolved_release_and_explicit_override(self):
        config = example_config()
        config["stargate"] = {"resolvedRef": "b" * 40}
        self.assertEqual(validate(config, officer_secrets())["stargate"]["ref"], "b" * 40)
        config["stargate"]["ref"] = "a" * 40
        self.assertEqual(validate(config, officer_secrets())["stargate"]["ref"], "a" * 40)

    def test_toolchain_versions_are_data(self):
        # More in toolchains_test.py.
        self.assertEqual(toolchain_config({"node": False, "go": "1.26.1"}),
                         {"go": {"versions": ["1.26.1"], "install": "shared", "options": {}}})
        with self.assertRaises(Invalid):
            toolchain_config({"rust": "latest\n[env]"})

    def test_role_policies_allow_reading_and_bound_writes(self):
        reference = Path("/references/atlas")
        rear = default_permissions("rear_admiral", reference)
        captain = default_permissions("captain", reference)
        self.assertEqual(rear[0], {"action": "*", "resource": "*", "effect": "deny"})
        self.assertIn({"action": "external_directory", "resource": f"{reference}/*", "effect": "allow"}, rear)
        self.assertFalse(any(rule["action"] == "edit" for rule in rear))
        self.assertIn({"action": "edit", "resource": "*", "effect": "allow"}, captain)
        self.assertFalse(any(rule["resource"].startswith("git push") for rule in captain))


def workspace_fleet(**api):
    """The example fleet with crew, two repositories and, optionally, the Subspace API."""
    config = example_config()
    config["crew"] = {"claude": {"count": 1}, "codex": {"count": 1}}
    config["repositories"] = [
        {"id": "project", "url": "https://github.com/example/project.git", "description": "The example service.",
         "tracker": "Example issues at https://tracker.example.com/project"},
        {"id": "library", "url": "https://github.com/example/library.git"},
    ]
    config["captains"].append({"id": "vireo", "name": "Vireo", "account": "example-vireo"})
    secrets = officer_secrets("example-vireo")
    if api:
        config["api"] = api
        secrets = {**secrets, "apiToken": api_secrets()["apiToken"]}
    return validate(config, secrets)


def captain_fleet(tools=None, **changes):
    """The example fleet with a repository, a captain with crew (ouzel) and one without (vireo)."""
    config = example_config()
    config.pop("captainTools", None)
    if tools:
        config["captainTools"] = tools
    config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
    config["captains"].append({"id": "vireo", "name": "Vireo", "account": "example-vireo",
                               "crew": {"claude": {"count": 0}, "codex": {"count": 0}}})
    config.update(changes)
    return validate(config, officer_secrets("example-vireo"))


# Command lines and the resources OpenCode 2.3.2's shell scanner (packages/core/src/shell/scan.ts and parse.ts)
# gives their commands, from reading its source: a command line splits at &&, ||, ;, | and newlines; a subshell's
# or group's commands are listed; a command substitution's commands follow the command that holds them; `cd` to a
# literal directory is no resource (only an external_directory check); and each resource is the command's text
# from its first word, variable assignments included, to its last, quoted as typed.
# render() passes the provisioned officer and the agentsview group; these tests patch directory().
ENGINE_OWNERSHIP = ("root", 0)
DELEGATE_ALLOWED = (
    ("pwd", ["pwd"]),
    ("head -n 40 README.md", ["head -n 40 README.md"]),
    ("git fetch origin && git log --oneline origin/main..HEAD | head -20",
     ["git fetch origin", "git log --oneline origin/main..HEAD", "head -20"]),
    ("cd project && git diff origin/main...HEAD --stat", ["git diff origin/main...HEAD --stat"]),
    ("git -C project status --short; git -C project branch --show-current",
     ["git -C project status --short", "git -C project branch --show-current"]),
    ("GIT_PAGER=cat git log -3 --format=%s", ["GIT_PAGER=cat git log -3 --format=%s"]),
    ("git branch -a && git stash list && git worktree list && git tag --list",
     ["git branch -a", "git stash list", "git worktree list", "git tag --list"]),
    ("git config --get user.email && git remote -v", ["git config --get user.email", "git remote -v"]),
    ("rg -n 'git push' scripts | wc -l", ["rg -n 'git push' scripts", "wc -l"]),
    ("git -C project log --grep 'stash'", ["git -C project log --grep 'stash'"]),
    ("make test", ["make test"]),
    ("subspace-github gh pr create --title 'Fix the parser' --body-file /tmp/body.md",
     ["subspace-github gh pr create --title 'Fix the parser' --body-file /tmp/body.md"]),
    ("subspace-api /api/v1/me", ["subspace-api /api/v1/me"]),
)
DELEGATE_REFUSED = (
    ("git commit -m 'Fix the parser'", ["git commit -m 'Fix the parser'"]),
    ("git add -A && git commit -m wip", ["git add -A", "git commit -m wip"]),
    ("git status; git push origin HEAD", ["git status", "git push origin HEAD"]),
    ("(cd project && git push)", ["git push"]),
    ("echo $(git push)", ["echo $(git push)", "git push"]),
    ("GIT_TERMINAL_PROMPT=0 git push origin crew/example", ["GIT_TERMINAL_PROMPT=0 git push origin crew/example"]),
    ("env git push", ["env git push"]),
    ("git -C project push", ["git -C project push"]),
    ("git -c user.name=Ouzel commit --amend --no-edit", ["git -c user.name=Ouzel commit --amend --no-edit"]),
    ("git ls-files -z | xargs -0 git rm", ["git ls-files -z", "xargs -0 git rm"]),
    ("git stash", ["git stash"]),
    ("git stash pop", ["git stash pop"]),
    ("git branch -D crew/example", ["git branch -D crew/example"]),
    ("git checkout -b fix", ["git checkout -b fix"]),
    ("git switch main", ["git switch main"]),
    ("git reset --hard origin/main", ["git reset --hard origin/main"]),
    ("git merge --ff-only origin/main", ["git merge --ff-only origin/main"]),
    ("git config user.email ouzel@example.com", ["git config user.email ouzel@example.com"]),
    # A read form in a write's arguments allows nothing: Git's writes are refused after the read forms.
    ("git -C project commit -m 'stash list'", ["git -C project commit -m 'stash list'"]),
    ("sed -i 's/a/b/' src/main.ts", ["sed -i 's/a/b/' src/main.ts"]),
    ("find . -name '*.ts' | xargs sed -i 's/a/b/'", ["find . -name '*.ts'", "xargs sed -i 's/a/b/'"]),
    ("perl -pi -e 's/a/b/' src/main.ts", ["perl -pi -e 's/a/b/' src/main.ts"]),
    ("/usr/bin/git push", ["/usr/bin/git push"]),
    ("git  push origin HEAD", ["git  push origin HEAD"]),
    ("git   commit -m wip", ["git   commit -m wip"]),
    # The README's known false refusal: a bare Git write word after a global option.
    ("git -C project log --grep stash", ["git -C project log --grep stash"]),
)
# The listing forms of Git's mixed subcommands, and their writes, each checked as typed, after a global option and
# after an assignment (DELEGATE_PREFIXES).
DELEGATE_GIT_LISTINGS = (
    "config --get user.email", "config --get-all remote.origin.fetch", "config --get-regexp '^remote\\.'",
    "config --list", "config -l", "config --list --show-origin", "config get user.email", "config list",
    "config get --local user.email", "config --show-origin --list", "config --name-only --list",
    *(f"config --{scope} {read}" for scope in ("local", "global", "system", "worktree")
      for read in ("--list", "-l", "--get user.email", "--get-regexp alias", "--list --show-origin")),
    "config -f .gitmodules --get-regexp path", "config --file .gitmodules --list",
    "branch", "branch -a", "branch -r", "branch -v", "branch -vv", "branch --verbose", "branch --all",
    "branch --remotes", "branch -av", "branch -avv", "branch -rv", "branch -rvv", "branch -a -vv", "branch -vv -a",
    "branch -r --sort=-committerdate", "branch -a --format='%(refname:short) %(committerdate)'",
    "branch -a --color=always", "branch --list", "branch --list 'crew/*'", "branch -l", "branch -a --list 'crew/*'",
    "branch -vv --list", "branch --sort=-committerdate --list", "branch --show-current", "branch --contains HEAD",
    "branch -r --contains HEAD", "branch --merged origin/main", "branch --no-merged origin/main",
    "branch -a --merged", "branch --points-at HEAD",
    "tag", "tag -l", "tag -ln", "tag --list", "tag -l 'v*'", "tag --list --sort=-v:refname",
    "tag --sort=-v:refname --list", "tag --contains HEAD", "tag --points-at HEAD",
    "remote", "remote -v", "remote --verbose", "remote show origin", "remote get-url origin",
    "stash list", "stash show", "stash show -p 'stash@{0}'", "worktree list", "worktree list --porcelain",
    "notes list", "notes show HEAD", "submodule", "submodule status", "submodule status --recursive",
    "sparse-checkout list",
)
DELEGATE_GIT_LISTING_WRITES = (
    # Deleting, renaming or copying through a listing option, alone or bundled, and a name after -v.
    "branch -r -d origin/stale", "branch -rd origin/stale", "branch -dr origin/stale", "branch -r -D origin/stale",
    "branch -r --delete origin/stale", "branch -r -vd origin/stale", "branch -a -d crew/example",
    "branch -ad crew/example", "branch -a -D crew/example", "branch -a -m old new", "branch -a -M old new",
    "branch -a -c old new", "branch --all --move old new", "branch -r -u origin/main",
    "branch -a --set-upstream-to=origin/main", "branch -r --unset-upstream", "branch -a --edit-description",
    "branch -m old -a", "branch -v crew/example", "branch -vv crew/example", "branch --verbose crew/example",
    "branch crew/example", "branch -f crew/example origin/main", "branch -d crew/example", "branch -D crew/example",
    "tag v1.0", "tag -a v1.0 -m release", "tag -d v1.0", "tag -f v1.0",
    "remote -v add upstream https://example.com/x.git", "remote add upstream https://example.com/x.git",
    "remote set-url origin https://example.com/x.git", "remote remove upstream",
    "config user.email ouzel@example.com", "config --local user.email ouzel@example.com",
    "config --global --unset user.name", "config --unset user.email", "config --local --add a.b c",
    "stash", "stash push -m wip", "stash pop", "stash drop", "worktree add ../x", "worktree remove ../x",
    "notes add -m x", "submodule update --init", "sparse-checkout set src",
)
DELEGATE_PREFIXES = ("git", "git -C project", "GIT_OPTIONAL_LOCKS=0 git")
# What the rules cannot see, as the README says: they match command text, so these still run.
DELEGATE_NOT_REFUSED = (
    ("bash -c 'git push'", ["bash -c 'git push'"]),
    ("echo fix > src/main.ts", ["echo fix > src/main.ts"]),
    ("cp /tmp/main.ts src/main.ts", ["cp /tmp/main.ts src/main.ts"]),
    ("python3 -c 'import pathlib; pathlib.Path(\"x\").write_text(\"y\")'",
     ["python3 -c 'import pathlib; pathlib.Path(\"x\").write_text(\"y\")'"]),
)


class CaptainPolicyTests(unittest.TestCase):
    """captainTools: standard captains code; delegate captains have an open shell with writes refused."""

    worktrees = "/var/lib/subspace-fleet/agents/ouzel/worktrees"

    def test_officer_starter_policies_deny_native_questions(self):
        for tools in ("standard", "delegate"):
            cfg = captain_fleet(tools)
            for person in cfg["members"]:
                with self.subTest(tools=tools, officer=person["id"]):
                    for permissions in (runtime.harness_permissions(cfg, stargate_features(cfg), person), runtime.captain_permissions(cfg, stargate_features(cfg), person)):
                        self.assertEqual(fixture.opencode_decision(permissions, "question", ["*"]), "deny")

    def test_a_delegate_captain_runs_any_command_but_writes(self):
        cfg = captain_fleet("delegate")
        rules = cfg["members"][1]["harness"]["permissions"]
        for line, resources in DELEGATE_ALLOWED + DELEGATE_NOT_REFUSED:
            with self.subTest(line):
                self.assertEqual(fixture.opencode_decision(rules, "shell", resources), "allow")
        for line, resources in DELEGATE_REFUSED:
            with self.subTest(line):
                self.assertEqual(fixture.opencode_decision(rules, "shell", resources), "deny")
        for prefix in DELEGATE_PREFIXES:
            for command, effect in ([(listing, "allow") for listing in DELEGATE_GIT_LISTINGS]
                                    + [(write, "deny") for write in DELEGATE_GIT_LISTING_WRITES]):
                with self.subTest(f"{prefix} {command}"):
                    self.assertEqual(fixture.opencode_decision(rules, "shell", [f"{prefix} {command}"]), effect)
        # No edit, write or patch tool (OpenCode's edit action); reads, but not of secrets, in any directory.
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["src/main.ts"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "read", ["src/main.ts", "/tmp/notes.md"]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "read", ["deploy/.env"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "external_directory", ["/tmp/*"]), "allow")

    def test_the_rear_admiral_can_render_a_diagram_from_standard_input(self):
        config = captain_fleet()
        rear = config["members"][0]
        rules = rear["harness"]["permissions"]
        command = 'mermaid-render - "${TMPDIR:-/tmp}/diagram.png"'
        instructions = roles.role_documents(config, rear, Path("/references/example"), Path("/example"))["instructions"]
        self.assertIn(command, instructions)
        self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["diagram.mmd"]), "deny")

    def test_a_standard_captain_keeps_its_policy_and_reads_its_crews_worktrees(self):
        cfg = captain_fleet()
        self.assertEqual(cfg["captainTools"], "standard")
        rear, ouzel, vireo = cfg["members"]
        rules = ouzel["harness"]["permissions"]
        self.assertFalse(ouzel.get("delegatesCoding"))
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["src/main.ts"]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "shell", ["git add -A", "git commit -m wip"]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "shell", ["git push origin HEAD"]), "deny")
        for command in ("mermaid-render diagram.mmd diagram.png", "playwright screenshot URL page.png"):
            self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "shell", ["playwright test"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "shell", ["git status", "head -20"]), "deny")
        # Its crew's worktrees, and nothing else outside its workspace (the read tool and a shell's directory).
        for directory in (f"{self.worktrees}/claude-1/project/*", f"{self.worktrees}/codex-2/project/src/*"):
            self.assertEqual(fixture.opencode_decision(rules, "external_directory", [directory]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "external_directory", ["/tmp/*"]), "deny")
        self.assertIn({"action": "external_directory", "resource": f"{self.worktrees}/*", "effect": "allow"}, rules)
        # It reads them, but its edit, write and patch tools, which name an outside file by its absolute path,
        # are refused there; its own checkout's files, named relative to its directory, it edits as before.
        crew_file = f"{self.worktrees}/claude-1/project/src/main.ts"
        self.assertEqual(fixture.opencode_decision(rules, "read", [crew_file]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "edit", [crew_file]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["project/src/main.ts"]), "allow")
        # A captain without crew has no worktrees; the rear admiral has its reference checkouts only.
        self.assertFalse(any(rule["action"] == "external_directory" for rule in vireo["harness"]["permissions"]))
        self.assertEqual([rule["resource"] for rule in rear["harness"]["permissions"]
                          if rule["action"] == "external_directory"], ["/var/lib/subspace-fleet/references/atlas/*"])
        # The starter policy is otherwise what it was.
        self.assertEqual([rule for rule in rules if rule["action"] != "external_directory" and
                          rule["resource"] != f"{self.worktrees}/*"], default_permissions("captain", None))

    def test_a_captain_without_crew_keeps_the_standard_policy_in_a_delegate_fleet(self):
        cfg = captain_fleet("delegate")
        _, ouzel, vireo = cfg["members"]
        self.assertTrue(ouzel["delegatesCoding"])
        self.assertFalse(vireo.get("delegatesCoding"))
        self.assertEqual(vireo["harness"]["permissions"], default_permissions("captain", None))
        self.assertIn("ouzel leave edits, commits and pushes to their crew", runtime.captain_tools_line(cfg))
        self.assertIn("vireo has no crew, so keeps the standard policy", runtime.captain_tools_line(cfg))
        self.assertIn("Captain tools: standard", runtime.captain_tools_line(captain_fleet()))

    def test_ssh_payload_can_load_the_installer_and_render_the_tool_guide(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            copy_installer_payload(root)
            # Import only the shipped runtime, with no modules from this checkout.
            subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, 'lib'); "
                            "import runtime, build_health, medical, engineer, engineer_install"], cwd=root, check=True)
            with patch.object(roles, "ROLES", root / "lib/roles"):
                cfg = captain_fleet()
                docs = roles.role_documents(cfg, cfg["members"][1], None, Path("/h"))
                for skill in ("fleet-captain", "fleet-crew"):
                    self.assertIn("mise ls --current", docs["skills"][skill])

    def test_tool_guidance_reaches_each_build_role_and_claude_prompt(self):
        for tools in ("standard", "delegate"):
            cfg = captain_fleet(tools)
            rear, captain, solo = cfg["members"]
            for person in (captain, solo):
                with self.subTest(tools=tools, member=person["id"]):
                    documents = roles.role_documents(cfg, person, None, Path("/h"))
                    self.assertIn("check project tools", documents["instructions"])
                    skills = documents["skills"]
                    self.assertEqual("fleet-crew" in skills, person is captain)
                    guides = [skills["fleet-captain"], documents["claudePrompt"]]
                    if person is captain:
                        guides.append(skills["fleet-crew"])
                    for text in guides:
                        self.assertEqual(text.count("mise ls --current"), 1)
                        self.assertIn("pg_ctl", text)
                        self.assertIn("loopback only", text)
                        self.assertIn("systemPackages", text)
                        self.assertEqual(text.count("### Shared build capacity"), 1)
                        self.assertIn("memory.events", text)
                        self.assertIn("flock -n -E 75 --close /opt/subspace-fleet", text)
                        self.assertIn("CARGO_BUILD_JOBS=2", text)
                        self.assertEqual(text.count("### Fresh independent reviews"), 1)
                        self.assertIn('"--standalone"', text)
                        self.assertIn('("read", "glob", "grep")', text)
                        self.assertIn('"session", "export"', text)
                        self.assertIn("No confirmed diff read", text)
                        guide = text.split("### Fresh independent reviews", 1)[1]
                        launcher = guide.split("```python\n", 1)[1].split("\n```", 1)[0]
                        compile(launcher, "review-example", "exec")
            prompt = roles.role_documents(cfg, rear, None, Path("/h"))["claudePrompt"]
            self.assertIn("isolated test services", prompt)
            self.assertIn("Confirm release", prompt)
            self.assertNotIn("pg_ctl", prompt)

    def test_shared_build_capacity_selects_one_consistent_policy_for_all_roles(self):
        for mode in ("coordinated", "flock"):
            with self.subTest(mode=mode):
                cfg = captain_fleet(sharedBuildCapacity=mode)
                rear, captain, _ = cfg["members"]
                docs = roles.role_documents(cfg, captain, None, Path("/h"))
                rear_docs = roles.role_documents(cfg, rear, None, Path("/h"))
                for name in ("fleet-captain", "fleet-crew"):
                    guide = docs["skills"][name]
                    self.assertIn("flock -n -E 75 --close /opt/subspace-fleet", guide)
                    self.assertIn("memory.pressure", guide)
                    self.assertIn("$HOME/.local/state/subspace/handoffs", guide)
                    self.assertEqual("Wait for the rear admiral's grant" in guide, mode == "coordinated")
                    self.assertEqual("without a chat grant" in guide, mode == "flock")
                    self.assertEqual("Release the slot in the same thread" in guide, mode == "coordinated")
                rear_skill = rear_docs["skills"]["fleet-rear-admiral"]
                self.assertEqual("Confirm release" in rear_skill, mode == "coordinated")
                self.assertEqual("priority conflicts, recurring contention" in rear_skill, mode == "flock")
        self.assertEqual(captain_fleet()["sharedBuildCapacity"], "coordinated")
        with self.assertRaisesRegex(Invalid, "shared build capacity policy"):
            captain_fleet(sharedBuildCapacity="automatic")

    def test_crew_readiness_guidance_reaches_standard_and_delegate_captains(self):
        for tools in ("standard", "delegate"):
            with self.subTest(tools=tools):
                cfg = captain_fleet(tools)
                _, captain, solo = cfg["members"]
                documents = roles.role_documents(cfg, captain, None, Path("/h"))
                self.assertIn("### Keep work moving", documents["instructions"])
                self.assertIn("escalate in the original thread", documents["instructions"])
                skill = documents["skills"]["fleet-captain"]
                self.assertLess(skill.index("`inspect`"), skill.index("`dispatch`"))
                self.assertLess(skill.index("`workspace`"), skill.index("`dispatch`"))
                self.assertIn('op: "stash"', skill)
                self.assertIn("checkpoint OID", skill)
                self.assertNotIn("### Keep work moving", roles.role_documents(
                    cfg, solo, None, Path("/h"))["instructions"])

    def test_the_delegate_guidance_follows_captain_tools_not_the_permissions(self):
        own = [{"action": "*", "resource": "*", "effect": "allow"}]
        for harness in ({}, {"permissions": own}):
            with self.subTest(harness=harness):
                cfg = captain_fleet("delegate", harness={**harness, "type": "opencode"})
                ouzel = cfg["members"][1]
                self.assertTrue(ouzel["delegatesCoding"])
                documents = roles.role_documents(cfg, ouzel, None, Path("/var/lib/subspace-fleet/agents/ouzel"))
                self.assertIn("## Your tools", documents["instructions"])
                self.assertIn("Ask an authorised officer to open the pull request.",
                              documents["skills"]["fleet-captain"])
                if harness:
                    self.assertEqual(ouzel["harness"]["permissions"], own)
        standard = roles.role_documents(captain_fleet(), captain_fleet()["members"][1], None, Path("/h"))
        self.assertNotIn("## Your tools", standard["instructions"])
        self.assertIn("Crew commit as you, so check", standard["skills"]["fleet-captain"])

    def test_extra_permissions_extend_the_starter_policy_and_an_explicit_policy_still_replaces_it(self):
        def rule(resource, effect="allow"):
            return {"action": "shell", "resource": resource, "effect": effect}

        harness = {"type": "opencode", "extraPermissions": [rule("kubectl get *")],
                   "captain": {"extraPermissions": [rule("git stash *")]},
                   "rearAdmiral": {"extraPermissions": [rule("make docs *")]}}
        cfg = captain_fleet("delegate", harness=harness)
        rear, ouzel, vireo = cfg["members"]
        # Appended in order, fleet, role, officer, after the starter policy, so they win.
        self.assertEqual(ouzel["harness"]["permissions"],
                         [*default_permissions("captain", None, delegate=True), rule("kubectl get *"), rule("git stash *")])
        self.assertEqual(rear["harness"]["permissions"][-2:], [rule("kubectl get *"), rule("make docs *")])
        self.assertEqual(rear["harness"]["permissions"][:-2],
                         default_permissions("rear_admiral", Path("/var/lib/subspace-fleet/references/atlas")))
        self.assertEqual(fixture.opencode_decision(ouzel["harness"]["permissions"], "shell", ["git stash pop"]), "allow")
        self.assertTrue(ouzel["delegatesCoding"])
        # An officer's own rules come last; an explicit harness.permissions replaces the starter policy and is
        # extended the same way.
        own = [{"action": "*", "resource": "*", "effect": "allow"}]
        config = example_config()
        config["captains"][0]["harness"] = {"permissions": own, "extraPermissions": [rule("git push *", "deny")]}
        captain = validate(config, officer_secrets())["members"][1]
        self.assertEqual(captain["harness"]["permissions"], [*own, rule("git push *", "deny")])
        # Validated like harness.permissions, at every level, and refused for a Claude Agent SDK officer's own.
        for change in ({"harness": {"extraPermissions": {"action": "shell"}}},
                       {"harness": {"captain": {"extraPermissions": [{"action": "shell", "resource": "*"}]}}},
                       {"harness": {"extraPermissions": [{**rule("*"), "effect": "maybe"}]}}):
            with self.subTest(change), self.assertRaises(Invalid):
                validate({**example_config(), **change}, officer_secrets())
        config = example_config()
        config["captains"][0]["crew"] = {"claude": {"count": 0}, "codex": {"count": 0}}
        config["captains"][0]["harness"] = {"type": "claude-sdk", "family": "claude", "extraPermissions": [rule("*")]}
        with self.assertRaisesRegex(Invalid, "uses allowedTools"):
            validate(config, officer_secrets())
        config["captains"][0]["harness"].pop("extraPermissions")
        config["harness"] = {**config["harness"], "extraPermissions": [rule("*")]}
        self.assertEqual(validate(config, officer_secrets())["members"][1]["harness"]["type"], "claude-sdk")


class WorkspaceRootTests(unittest.TestCase):
    """A captain's session starts in its workspace above the checkouts, with generated instructions there."""

    home = Path("/var/lib/subspace-fleet/agents/ouzel")

    def test_the_crew_plugin_roots_the_captain_in_its_workspace(self):
        cfg = workspace_fleet()
        captain = cfg["members"][1]
        options = runtime.crew_options(cfg, captain, self.home, 4097, "ses_fixture", self.home / "workspace")
        # The captain's directory need not be a Git repository; the first repository stays the default project.
        self.assertEqual(options["captainDirectory"], f"{self.home}/workspace")
        self.assertEqual(options["projectDirectory"], f"{self.home}/workspace/project")
        self.assertEqual(options["projects"]["library"]["projectDirectory"], f"{self.home}/workspace/library")
        # Stargate requires the captain's directory and every worker worktree to be distinct and non-nested.
        workers = [*options["worktrees"].values(),
                   *(path for project in options["projects"].values() for path in project["worktrees"].values())]
        captain_directory = Path(options["captainDirectory"])
        for path in map(Path, workers):
            self.assertFalse(path.is_relative_to(captain_directory) or captain_directory.is_relative_to(path))
        # Without a directory it keeps the previous root, the first repository's checkout.
        legacy = runtime.crew_options(cfg, captain, self.home, 4097, "ses_fixture")
        self.assertEqual(legacy["captainDirectory"], legacy["projectDirectory"])

    def test_the_session_root_is_a_captain_setting(self):
        config = example_config()
        config["captains"][0]["sessionRoot"] = "repository"
        self.assertEqual(validate(config, officer_secrets())["members"][1]["sessionRoot"], "repository")
        config["captains"][0]["sessionRoot"] = "home"
        with self.assertRaisesRegex(Invalid, "workspace or repository"):
            validate(config, officer_secrets())
        config = example_config()
        config["rearAdmiral"]["sessionRoot"] = "workspace"
        with self.assertRaisesRegex(Invalid, "Only captains take sessionRoot"):
            validate(config, officer_secrets())

    def test_repository_notes_are_one_line_and_kept_apart_from_the_sources(self):
        cfg = workspace_fleet()
        self.assertEqual(cfg["repositoryNotes"], {
            "project": {"description": "The example service.",
                        "tracker": "Example issues at https://tracker.example.com/project"},
            "library": {},
        })
        # Notes stay out of the repository sources, whose URL and visibility are fixed once installed.
        self.assertEqual(cfg["repositories"]["project"], {"url": "https://github.com/example/project.git",
                                                          "private": False})
        for row, message in (({"description": "two\nlines"}, "one line"), ({"tracker": "x" * 301}, "one line"),
                             ({"tracker": 7}, "one line")):
            config = example_config()
            config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git", **row}]
            with self.subTest(row=row), self.assertRaisesRegex(Invalid, message):
                validate(config, officer_secrets())

    def test_the_workspace_instructions_describe_repositories_trackers_and_channels(self):
        cfg = workspace_fleet(url="http://127.0.0.1:3000")
        captain = cfg["members"][1]
        documents = roles.workspace_documents(cfg, captain, self.home / "workspace", self.home)
        agents = documents["AGENTS.md"]
        self.assertTrue(agents.startswith(roles.GENERATED))
        self.assertIn("You are Ouzel, a captain in Example Fleet.", agents)
        self.assertIn(f"`{self.home}/workspace`", agents)
        self.assertIn("Your sessions start here", agents)
        self.assertIn("The rear admiral, Atlas,", agents)
        # Each repository: its ID, description, remote, tracker and where its own instructions are.
        project, library = agents.split("### `project`")[1].split("### `library`")
        self.assertIn("The example service.", project)
        self.assertIn("- Remote: https://github.com/example/project.git", project)
        self.assertIn("- Tracker: Example issues at https://tracker.example.com/project", project)
        self.assertIn("- Instructions: `project/AGENTS.md`", project)
        self.assertIn(f"- Crew worktrees: `{self.home}/worktrees/<crew ID>/project`", project)
        # A repository without a tracker note uses the fleet's Subspace tracker.
        self.assertIn("- Tracker: the fleet's Subspace tracker", library)
        self.assertIn("- Instructions: `library/AGENTS.md`", library)
        self.assertIn("passing the repository ID as `project` for any repository but `project`", agents)
        for line in ("- `#example-fleet-ouzel`: your ship channel", "- `#example-fleet-command`: fleet command",
                     "- `#example-fleet-vireo`: Vireo's ship channel.", "- `#example-fleet-starbase`: Starbase"):
            self.assertIn(line, agents)
        self.assertIn("its AGENTS.md, branch and review rules, checks and tracker take precedence", agents)
        self.assertNotIn("$", agents)
        self.assertEqual(documents["CLAUDE.md"].splitlines()[-1], "@AGENTS.md")
        self.assertTrue(documents["CLAUDE.md"].startswith(roles.GENERATED))
        # Without the API a repository with no note says the tracker is not recorded.
        cfg = workspace_fleet()
        agents = roles.workspace_documents(cfg, cfg["members"][2], self.home / "workspace/project", self.home)["AGENTS.md"]
        self.assertIn("- Tracker: not recorded in the fleet configuration", agents)
        self.assertIn("Your sessions start in `project/`, your checkout of the first repository", agents)

    def provision(self, home, documents):
        with patch.dict("os.environ", {"HOME": str(home)}):
            roles.provision_workspace(documents)

    def test_regeneration_keeps_operator_notes_and_never_writes_into_a_checkout(self):
        cfg = workspace_fleet()
        captain = cfg["members"][1]
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            workspace = home / "workspace"
            for repo in ("project", "library"):
                (workspace / repo / ".git").mkdir(parents=True)
                (workspace / repo / "AGENTS.md").write_text(f"{repo}'s own instructions\n")
            checkouts = {path: path.read_bytes() for path in workspace.glob("*/**/*") if path.is_file()}
            documents = roles.workspace_documents(cfg, captain, workspace, home)
            self.provision(home, documents)
            agents, claude = workspace / "AGENTS.md", workspace / "CLAUDE.md"
            self.assertEqual(roles.operator_notes(agents.read_text()), "")
            self.assertEqual((agents.stat().st_mode & 0o777, claude.stat().st_mode & 0o777), (0o600, 0o600))
            self.assertEqual(claude.read_text(), documents["CLAUDE.md"])
            # Idempotent: an unchanged run replaces neither file.
            inodes = (agents.stat().st_ino, claude.stat().st_ino)
            self.provision(home, documents)
            self.assertEqual((agents.stat().st_ino, claude.stat().st_ino), inodes)
            # An operator's notes survive a regeneration with changed fleet details.
            text = agents.read_text().replace(f"{roles.NOTES_START}\n\n",
                                              f"{roles.NOTES_START}\nDeploy windows are Tuesdays.\n\nAsk first.\n")
            agents.write_text(text)
            cfg["repositoryNotes"]["library"]["tracker"] = "Library board"
            changed = roles.workspace_documents(cfg, captain, workspace, home)
            self.provision(home, changed)
            regenerated = agents.read_text()
            self.assertIn("- Tracker: Library board", regenerated)
            self.assertEqual(roles.operator_notes(regenerated), "Deploy windows are Tuesdays.\n\nAsk first.")
            self.assertTrue(regenerated.rstrip().endswith(roles.NOTES_END))
            self.provision(home, changed)
            self.assertEqual(agents.read_text(), regenerated)
            # Only the workspace's own two files were written: every checkout is as it was.
            self.assertEqual({path: path.read_bytes() for path in workspace.glob("*/**/*") if path.is_file()}, checkouts)
            self.assertEqual(sorted(path.name for path in workspace.iterdir()),
                             ["AGENTS.md", "CLAUDE.md", "library", "project"])

    def test_files_the_installer_did_not_write_are_kept_or_left_alone(self):
        cfg = workspace_fleet()
        captain = cfg["members"][1]
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            workspace = home / "workspace"
            workspace.mkdir()
            (workspace / "AGENTS.md").write_text("Hand-written workspace notes.\n")
            (workspace / "CLAUDE.md").write_text("Prefer small pull requests.\n")
            documents = roles.workspace_documents(cfg, captain, workspace, home)
            with patch("sys.stderr", new_callable=io.StringIO) as warnings:
                self.provision(home, documents)
            self.assertIn("kept the text of", warnings.getvalue())
            notes = roles.operator_notes((workspace / "AGENTS.md").read_text())
            self.assertEqual(notes, "Hand-written workspace notes.\n\nPrefer small pull requests.")
            self.assertEqual((workspace / "CLAUDE.md").read_text(), documents["CLAUDE.md"])
            self.provision(home, documents)
            self.assertEqual(roles.operator_notes((workspace / "AGENTS.md").read_text()), notes)
            # A file the captain cannot read safely, such as a symbolic link, is left as it is.
            (workspace / "AGENTS.md").unlink()
            (workspace / "AGENTS.md").symlink_to(workspace / "CLAUDE.md")
            before = (workspace / "CLAUDE.md").read_text()
            with patch("sys.stderr", new_callable=io.StringIO) as warnings:
                self.provision(home, documents)
            self.assertIn("unchanged", warnings.getvalue())
            self.assertTrue((workspace / "AGENTS.md").is_symlink())
            self.assertEqual((workspace / "CLAUDE.md").read_text(), before)


class StandardChannelTests(unittest.TestCase):
    """Every fleet has Starbase, a separate command channel and one ship channel per captain."""

    def setUp(self):
        self.config = example_config()
        self.config["captains"].append({"id": "lark", "name": "Lark", "account": "example-lark"})
        self.secrets = officer_secrets("example-lark")

    def officers(self, cfg):
        def registration(person):
            return {"id": person["id"], "account": person["account"], "backend": {"directory": "/workspace"}}
        return [runtime.irc_officer(cfg, stargate_features(cfg), person, registration(person)) for person in cfg["members"]]

    def test_model_metadata_is_emitted_only_for_a_compatible_gateway(self):
        cfg = validate(self.config, self.secrets)
        captain = cfg["members"][1]
        registration = {"account": captain["account"], "backend": {"directory": "/workspace", "type": "opencode"}}
        harness = captain["harness"]
        with feature("officer_model", False):
            older = runtime.irc_officer(cfg, stargate_features(cfg), captain, registration)
        self.assertNotIn("officerModel", older)
        with feature("officer_model", True):
            compatible = runtime.irc_officer(cfg, stargate_features(cfg), captain, registration)
        self.assertEqual(compatible["officerModel"]["model"], runtime.model_ref(harness["family"], harness["model"]))
        self.assertEqual(compatible["officerModel"].get("reasoningEffort"), harness["effort"])
        self.assertEqual(compatible["fleetPolicy"], older["fleetPolicy"])

    def test_the_engineer_probe_is_rendered_only_for_the_rear_admiral_of_an_engineer_fleet(self):
        on = {**self.config, "engineer": {"enabled": True, "account": "example-engineer"}}
        off = {**self.config, "engineer": {"enabled": False, "account": "example-engineer"}}
        cases = ((on, True, "opencode", True), (on, False, "opencode", False), (off, True, "opencode", False),
                 (self.config, True, "opencode", False), (on, True, "claude-sdk", False))
        for config, supported, backend, expected in cases:
            with self.subTest(engineer=config.get("engineer"), supported=supported, backend=backend):
                cfg = validate(config, self.secrets)
                with feature("engineer_probe", supported):
                    rear, *captains = [runtime.irc_officer(cfg, stargate_features(cfg), person, {
                        "account": person["account"], "backend": {"directory": "/workspace", "type": backend}})
                        for person in cfg["members"]]
                self.assertEqual("engineerProbe" in rear, expected)
                if expected:
                    self.assertEqual(rear["engineerProbe"], {"account": "example-engineer"})
                self.assertFalse(any("engineerProbe" in captain for captain in captains))

    def test_the_standard_set_is_always_present_and_joined(self):
        cfg = validate(self.config, self.secrets)
        command = f"#example-fleet-{standard_channels.COMMAND_SUFFIX}"
        self.assertEqual(cfg["irc"]["channels"],
                         ["#example-fleet-starbase", command, "#example-fleet-ouzel", "#example-fleet-lark"])
        self.assertEqual((cfg["irc"]["starbaseChannel"], cfg["irc"]["commandChannel"]), ("#example-fleet-starbase", command))
        self.assertEqual([person["channel"] for person in cfg["members"]],
                         ["#example-fleet-starbase", "#example-fleet-ouzel", "#example-fleet-lark"])
        rear, ouzel, lark = self.officers(cfg)
        # The rear admiral joins every standard channel; captains join command and every ship channel.
        self.assertEqual(rear["channels"], ["#example-fleet-starbase", command, "#example-fleet-ouzel", "#example-fleet-lark"])
        self.assertEqual(ouzel["channels"], ["#example-fleet-ouzel", command, "#example-fleet-lark"])
        self.assertEqual(lark["channels"], ["#example-fleet-lark", command, "#example-fleet-ouzel"])
        # Humans wake the rear admiral in Starbase and a captain in its own ship; command needs an @nick.
        self.assertEqual(rear["access"]["humanWakeChannels"], [{"channel": "#example-fleet-starbase", "replies": "all"}])
        self.assertEqual(ouzel["access"]["humanWakeChannels"], [{"channel": "#example-fleet-ouzel", "replies": "all"}])
        self.assertTrue(all(entry["access"]["channelRequests"] == "nick-mention" for entry in (rear, ouzel, lark)))
        self.assertIn("example-atlas", ouzel["access"]["peerCaptains"])

    def test_direct_messages_point_people_to_the_agents_own_channel(self):
        cfg = validate(self.config, self.secrets)
        rear, ouzel, lark = self.officers(cfg)
        # Stargate's redirect answers a direct message with the registration's first channel and starts no turn.
        self.assertTrue(all(entry["dmPolicy"] == "redirect" for entry in (rear, ouzel, lark)))
        self.assertEqual([entry["channels"][0] for entry in (rear, ouzel, lark)],
                         ["#example-fleet-starbase", "#example-fleet-ouzel", "#example-fleet-lark"])

    def test_audit_defaults_on_for_managed_local_irc_and_can_be_disabled(self):
        self.config["irc"] = {"mode": "local", "allowedAccounts": ["operator"],
                              "compose": {"operator": "ircop", "ref": "0" * 40}}
        self.secrets["ircOperatorPassword"] = "fixture-operator-password"
        cfg = validate(self.config, self.secrets)
        for registration in self.officers(cfg):
            self.assertEqual(registration["audit"], {"channel": "#example-fleet-audit"})
            self.assertNotIn("#example-fleet-audit", registration["channels"])
        previous = {"irc": {"mode": "local"}}
        legacy = validate(self.config, self.secrets, installed=previous)
        self.assertIsNone(legacy["irc"]["auditChannel"])
        previous["irc"]["fleetAudit"] = True
        with_audit = validate(self.config, self.secrets, installed=previous)
        self.assertEqual(with_audit["irc"]["auditChannel"], "#example-fleet-audit")
        self.config["irc"]["fleetAudit"] = False
        self.assertTrue(all("audit" not in entry for entry in self.officers(validate(self.config, self.secrets))))

    def test_remote_irc_requires_opt_in_and_rejects_a_channel_collision(self):
        self.assertTrue(all("audit" not in entry for entry in self.officers(validate(self.config, self.secrets))))
        self.config["irc"]["fleetAudit"] = True
        self.assertTrue(all(entry["audit"]["channel"] == "#example-fleet-audit"
                            for entry in self.officers(validate(self.config, self.secrets))))
        self.config["captains"][0]["id"] = "audit"
        with self.assertRaisesRegex(Invalid, r"Fleet Audit needs #example-fleet-audit"):
            validate(self.config, self.secrets)

    def test_the_standard_names_may_be_stated(self):
        self.config["irc"].update(starbaseChannel="#example-fleet-starbase",
                                  commandChannel=standard_channels.command("example-fleet"))
        self.config["rearAdmiral"]["channel"] = "#example-fleet-starbase"
        self.config["captains"][0]["channel"] = "#example-fleet-ouzel"
        self.assertEqual(validate(self.config, self.secrets)["irc"]["channels"][:2],
                         ["#example-fleet-starbase", standard_channels.command("example-fleet")])

    def test_renamed_standard_channels_are_refused_clearly(self):
        cases = [
            (("irc", "commandChannel"), "#example-fleet-starbase", "irc.commandChannel"),
            (("irc", "starbaseChannel"), "#example-fleet-bridge", "irc.starbaseChannel"),
            (("rearAdmiral", "channel"), "#example-fleet-bridge", "rearAdmiral.channel"),
            (("captains", 0, "channel"), "#ouzel-work", "Captain ouzel's channel"),
            (("captains", 0, "channel"), "#Not A Channel", "Captain ouzel's channel"),
        ]
        for path, value, label in cases:
            config = json.loads(json.dumps(self.config))
            target = config
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            with self.subTest(path=path), self.assertRaises(Invalid) as raised:
                validate(config, self.secrets)
            message = str(raised.exception)
            self.assertTrue(message.startswith(label), message)
            for expected in ("#example-fleet-starbase", standard_channels.command("example-fleet"),
                             "#example-fleet-<captain-id>", "Extra channels are welcome", "irc.compose.channels"):
                self.assertIn(expected, message)

    def test_extra_channels_are_kept_beside_the_standard_set(self):
        self.config["irc"] = {"mode": "local", "allowedAccounts": ["operator"],
                              "compose": {"operator": "ircop", "ref": "0" * 40, "channels": ["#example-fleet-nav"]}}
        self.secrets["ircOperatorPassword"] = "fixture-operator-password"
        cfg = validate(self.config, self.secrets)
        self.assertEqual(cfg["irc"]["compose"]["channels"], ["#example-fleet-nav"])
        self.assertEqual(len(cfg["irc"]["channels"]), 4)

    def test_names_that_cannot_be_standard_are_refused(self):
        long_slug = "a" * 35
        self.config["slug"] = long_slug
        self.config["captains"][1]["id"] = "b" * 20
        with self.assertRaisesRegex(Invalid, rf"#{long_slug}-b+ is 57 characters.*limited to 50.*shorter"):
            validate(self.config, self.secrets)
        self.config["slug"] = "example-fleet"
        self.config["captains"][1]["id"] = standard_channels.COMMAND_SUFFIX
        with self.assertRaisesRegex(Invalid, "named like a standard fleet channel"):
            validate(self.config, self.secrets)
        self.config["captains"][1]["id"] = "lark"
        self.config["captains"][1]["account"] = "example-" + "l" * 30
        with self.assertRaisesRegex(Invalid, "at most 32"):
            validate(self.config, self.secrets)

    def test_the_rear_admiral_joins_at_most_twenty_channels(self):
        self.config["captains"] = [{"id": f"ship{index}", "name": f"Ship {index}", "account": f"example-ship{index}"}
                                   for index in range(19)]
        secrets = {"proxyKey": "fixture-model-proxy-key", "ircPasswords": {
            person["account"]: "fixture-password" for person in [self.config["rearAdmiral"], *self.config["captains"]]}}
        with self.assertRaisesRegex(Invalid, "at most 18 captains"):
            validate(self.config, secrets)
        self.config["captains"].pop()
        secrets["ircPasswords"].pop("example-ship18")
        self.assertEqual(len(validate(self.config, secrets)["irc"]["channels"]), 20)


FIXTURE_JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmaXh0dXJlIn0.fixture"
ADMIN_JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhZG1pbiJ9.admin"


class AgentDispatchTests(unittest.TestCase):
    """Stargate's agent dispatch: off by default, and on only where it can work."""

    def setUp(self):
        self.config = example_config()
        self.config["api"] = {"url": "https://subspace.example.com"}
        # Crew need a repository; only a captain with crew has the pinned root that answers offers.
        self.config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        self.secrets = {**officer_secrets(), "apiToken": ADMIN_JWT}

    def enable(self, **settings):
        self.config["agentDispatch"] = {"enabled": True, **settings}
        self.secrets["rearAdmiralApiToken"] = FIXTURE_JWT

    def test_human_scheduling_preserves_identity_and_excludes_only_fully_reserved_captains(self):
        self.enable()
        captain = self.config["captains"][0]
        captain["crew"] = {"claude": {"count": 1}, "codex": {"count": 1}}
        captain["crewNames"] = {"claude-1": "Pilot", "codex-1": "Nova"}
        original = validate(self.config, self.secrets)
        for modes, excluded in [({"claude-1": "shared", "codex-1": "shared"}, []),
                                ({"claude-1": "human"}, []),
                                ({"claude-1": "human", "codex-1": "human"}, ["example-ouzel"])]:
            captain["crewScheduling"] = modes
            cfg = validate(self.config, self.secrets)
            person = cfg["members"][1]
            options = runtime.crew_options(cfg, person, Path("/home/ouzel"), 4097, "ses_fixture")
            expected = runtime.crew_options(original, original["members"][1], Path("/home/ouzel"), 4097, "ses_fixture")
            for worker, slot in zip(expected["team"]["crew"], ("claude-1", "codex-1"), strict=True):
                if slot in modes:
                    worker["scheduling"] = modes[slot]
            self.assertEqual(options, expected)
            with feature("assignment_requests", True), \
                    feature("morning_summary", False):
                block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
            self.assertEqual(block.get("humanDirectedCaptains", []), excluded)
            with patch.object(stargate_fixture, "stargate_path", return_value=Path("/nonexistent")):
                with self.assertRaisesRegex(Invalid, "crewScheduling requires a compatible"):
                    officer_tools(cfg)

    def test_human_ship_is_a_liaison_on_existing_turns_only(self):
        self.enable()
        self.config["captainTools"] = "delegate"
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 1}, "codex": {"count": 1}},
                       crewNames={"claude-1": "Pilot", "codex-1": "Nova"}, crewIds={"codex-1": "old-id"})
        cfg = validate(self.config, self.secrets)
        person = cfg["members"][1]
        home = Path("/home/ouzel")
        options = runtime.crew_options(cfg, person, home, 4097, "ses_fixture")
        self.assertTrue(options["team"]["humanControlled"])
        self.assertFalse(options["completionWake"])
        self.assertEqual([(w["id"], w["scheduling"]) for w in options["team"]["crew"]],
                         [("pilot", "human"), ("old-id", "human")])
        self.assertIn("liaison only", runtime.captain_tools_line(cfg))
        with feature("assignment_requests", True), feature("morning_summary", False):
            source = stargate_features(cfg)
            block, _ = runtime.agent_dispatch_settings(cfg, source)
            self.assertEqual(block["humanDirectedCaptains"], ["example-ouzel"])
            self.assertNotIn(runtime.DISPATCH_GRANT, runtime.captain_permissions(cfg, source, person))
        with patch.object(stargate_fixture, "stargate_path", return_value=Path("/nonexistent")):
            with self.assertRaisesRegex(Invalid, "humanControlled requires a compatible"):
                officer_tools(cfg)

        cfg["api"]["channelStatus"] = {"enabled": True}
        cfg["api"]["enrolment"] = True
        cfg["impeccable"] = True
        cfg["captainReviewPeers"] = {"accounts": ["example-peer"], "channel": "#reviews"}
        docs = roles.role_documents(cfg, person, None, home)
        self.assertIn("liaison", docs["instructions"])
        self.assertIn("subspace-request briefing", docs["instructions"])
        self.assertIn("fleet-session-history", docs["skills"]["fleet-captain"])
        self.assertIn('"op":"ensure"', docs["skills"]["fleet-captain"])
        self.assertIn("Check every open request", docs["skills"]["fleet-captain"])
        self.assertIn("human operator", docs["skills"]["fleet-crew"])
        self.assertIn("Take direction only from", docs["crew"]["old-id"])
        self.assertNotIn("Take assignments only from", docs["crew"]["pilot"])
        self.assertNotIn("Closing Subspace issues", docs["instructions"])
        self.assertNotIn("Ask captains on other fleets", docs["instructions"])
        self.assertNotIn(roles.DELEGATE_GUIDANCE, docs["instructions"])
        workspace = roles.workspace_documents(cfg, person, home / "workspace", home)["AGENTS.md"]
        self.assertIn("liaison only", workspace)
        self.assertNotIn("Assign them work", workspace)
        rear = roles.role_documents(cfg, cfg["members"][0], None, home)
        self.assertIn("Human-controlled ships (ouzel)", rear["instructions"])
        self.assertIn("Never send them work", rear["skills"]["fleet-rear-admiral"])

    def test_ordinary_captains_cannot_message_a_liaison_as_a_peer(self):
        self.config["captainPeerMessages"] = True
        self.config["captains"].extend([
            {"id": "vireo", "name": "Vireo", "account": "example-vireo"},
            {"id": "wren", "name": "Wren", "account": "example-wren", "humanControlled": True,
             "crew": {"claude": {"count": 0}, "codex": {"count": 1}}, "crewNames": {"codex-1": "Pilot"}},
        ])
        self.secrets.update(officer_secrets("example-vireo", "example-wren"))
        cfg = validate(self.config, self.secrets)
        _, captain, peer, liaison = cfg["members"]
        pins = {person["id"]: f"ses_{person['id']}" for person in (captain, peer, liaison)}
        control = runtime.fleet_control(cfg, captain, pins["ouzel"], None, Path("/gateway"), pins)
        self.assertEqual([target["id"] for target in control["targets"]], ["vireo"])
        self.assertIsNone(runtime.fleet_control(cfg, liaison, pins["wren"], None, Path("/gateway"), pins))
        grants = runtime.captain_permissions(cfg, stargate_features(cfg), captain)
        self.assertEqual(fixture.opencode_decision(grants, "fleet_peer_message", ["wren"]), "deny")
        self.assertEqual(fixture.opencode_decision(grants, "fleet_peer_message", ["vireo"]), "allow")
        docs = roles.role_documents(cfg, captain, None, Path("/home/ouzel"))
        for text in (docs["instructions"], docs["skills"]["fleet-captain"]):
            self.assertIn("Human-controlled ships (wren)", text)
            self.assertIn("message them as peers", text)

    def test_liaison_permissions_keep_writable_app_and_crew_tools_out_of_captain_control(self):
        self.enable()
        self.config["githubPolicy"] = {"captainMergeRepositories": ["example/project"],
                                       "crewSignedPublicationRepositories": ["example/project"]}
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 0}, "codex": {"count": 1}},
                       crewNames={"codex-1": "Pilot"},
                       githubApp={"appId": 1, "installationId": 2, "clientId": "fixture-client",
                                  "botLogin": "fixture[bot]", "botId": 3, "contents": "write"})
        override = {
            "permissions": [{"action": action, "resource": "*", "effect": "allow"} for action in ("*", "shell", "edit")],
            "extraPermissions": [{"action": "stargate_model", "resource": "effort", "effect": "allow"},
                                 {"action": "read", "resource": "private.txt", "effect": "deny"}],
        }
        for mode, harness in (("standard", {}), ("delegate", {}), ("standard", override), ("delegate", override)):
            with self.subTest(mode=mode, explicit=bool(harness)):
                self.config["captainTools"] = mode
                captain["harness"] = harness
                cfg = validate(self.config, self.secrets, check_files=False)
                person = cfg["members"][1]
                self.assertNotIn("mergeCheckouts", person)
                self.assertNotIn("signedPublicationRepos", person)
                self.assertEqual(roles.github_officer_operations(cfg, person, pr_close=True),
                                 ["check", "pr-status", "review-context"])
                source = stargate_features(cfg)
                cfg["api"].update(enrolment=True, channelStatus={"enabled": True})
                cfg["agentsview"] = {"enabled": True, "readerUrl": "https://view.example.com"}
                with patch.object(runtime, "irc_checkins", return_value=True):
                    pinned = runtime.captain_permissions(cfg, source, person, flint=True)
                for rules in [pinned, runtime.harness_permissions(cfg, source, person, flint=True)]:
                    for command in ["git commit -m work", "git push", "make test", "subspace-github gh pr review 4",
                                    "subspace-github gh pr merge 4", "subspace-request --method POST /api/v1/issues",
                                    *(f"subspace-github-officer {op} --repo project" for op in
                                      ("push", "publish", "branch-create", "merge", "pr-create", "pr-edit", "pr-close"))]:
                        self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "deny", command)
                    for action, resource in [("edit", "file.ts"), ("stargate_model", "effort"),
                                             ("stargate_timer", "irc"), ("fleet_timer", "irc"), ("fleet_answer_offer", "*"),
                                             ("subspace_subspace_update_issue", "*"), ("stargate_crew_publish", "*")]:
                        self.assertEqual(fixture.opencode_decision(rules, action, [resource]), "deny", action)
                    for command in ("git status", "subspace-github-officer pr-status --repo project",
                                    "subspace-request briefing", "subspace-request briefing --input -"):
                        self.assertEqual(fixture.opencode_decision(rules, "shell", [command]), "allow", command)
                    self.assertEqual(fixture.opencode_decision(rules, "read", ["main.ts"]), "allow")
                    self.assertEqual(fixture.opencode_decision(rules, "read", [".env"]), "deny")
                    if harness:
                        self.assertEqual(fixture.opencode_decision(rules, "read", ["private.txt"]), "deny")
                unpinned = runtime.harness_permissions(cfg, source, person, flint=True)
                for op in ("inbox", "send"):
                    self.assertEqual(fixture.opencode_decision(pinned, "stargate_mail", [op]), "allow")
                    self.assertEqual(fixture.opencode_decision(unpinned, "stargate_mail", [op]), "deny")
                self.assertEqual(fixture.opencode_decision(pinned, "stargate_mail", ["*"]), "deny")
                for op in ("roster", "inspect", "ensure", "workspace", "status"):
                    self.assertEqual(fixture.opencode_decision(pinned, "stargate_crew", [op]), "allow", op)
                for op in ("task", "abort", "dispatch", "stash", "send"):
                    self.assertEqual(fixture.opencode_decision(pinned, "stargate_crew", [op]), "deny", op)
                options = runtime.crew_options(cfg, person, Path("/home/ouzel"), 4097, "ses_fixture")
                self.assertEqual(options["team"]["crew"][0]["permissionProfile"], "coding")
                with patch.object(runtime, "write") as write:
                    runtime.configure_github_officer_tools(cfg, source, {"ouzel": Path("/home/ouzel")})
                policy = json.loads(write.call_args_list[0].args[1])["ss-ouzel"]
                self.assertFalse(policy["directPublication"])
                self.assertNotIn("mergeCheckout", policy["repos"]["project"])

    def test_liaison_keeps_ordered_read_exceptions_and_operator_prompts(self):
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 0}, "codex": {"count": 1}},
                       crewNames={"codex-1": "Pilot"}, harness={"permissions": [
                           {"action": "*", "resource": "*", "effect": "deny"},
                           {"action": "edit", "resource": "*", "effect": "ask"},
                           {"action": "read", "resource": "docs/*", "effect": "deny"},
                           {"action": "read", "resource": "docs/public/*", "effect": "allow"},
                           {"action": "read", "resource": "docs/public/private/*", "effect": "ask"},
                           {"action": "stargate_mail", "resource": "send", "effect": "ask"}],
                           "extraPermissions": [{"action": "stargate_mail", "resource": "inbox", "effect": "ask"}]})
        cfg = validate(self.config, self.secrets)
        rules = runtime.captain_permissions(cfg, stargate_features(cfg), cfg["members"][1])
        self.assertEqual(fixture.opencode_decision(rules, "edit", ["main.ts"]), "deny")
        for path, effect in [("docs/public/guide", "allow"), ("docs/notes", "deny"),
                             ("docs/public/.env", "deny"), ("docs/public/private/notes", "ask")]:
            self.assertEqual(fixture.opencode_decision(rules, "read", [path]), effect)
        for op in ("inbox", "send"):
            self.assertEqual(fixture.opencode_decision(rules, "stargate_mail", [op]), "ask")
        self.assertEqual(fixture.opencode_decision(rules, "stargate_crew", ["roster"]), "allow")

    def test_liaison_protects_credentials_after_inherited_read_prompts(self):
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 0}, "codex": {"count": 1}},
                       crewNames={"codex-1": "Pilot"})
        cfg = validate(self.config, self.secrets)
        starter = runtime.captain_permissions(cfg, stargate_features(cfg), cfg["members"][1])
        self.assertEqual(fixture.opencode_decision(starter, "read", [".env.example"]), "allow")
        self.config["harness"] = {"captain": {"extraPermissions": [
            {"action": "read", "resource": "*", "effect": "ask"}]}}
        for policy in ({}, {"permissions": [{"action": "read", "resource": "*", "effect": "allow"}]}):
            captain["harness"] = policy
            cfg = validate(self.config, self.secrets)
            rules = runtime.captain_permissions(cfg, stargate_features(cfg), cfg["members"][1])
            self.assertEqual(fixture.opencode_decision(rules, "read", ["main.ts"]), "ask")
            for path in (".env", "docs/.env.local", "cert.pem", "sign.key"):
                self.assertEqual(fixture.opencode_decision(rules, "read", [path]), "deny", path)

    def test_liaison_retains_only_scoped_reads_from_a_replacement_policy(self):
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 0}, "codex": {"count": 1}},
                       crewNames={"codex-1": "Pilot"}, harness={"permissions": [
                           {"action": "read", "resource": "docs/*", "effect": "allow"},
                           {"action": "shell", "resource": "*", "effect": "allow"},
                           {"action": "stargate_mail", "resource": "send", "effect": "deny"}]})
        cfg = validate(self.config, self.secrets)
        rules = runtime.captain_permissions(cfg, stargate_features(cfg), cfg["members"][1])
        self.assertEqual(fixture.opencode_decision(rules, "read", ["docs/guide.md"]), "allow")
        self.assertEqual(fixture.opencode_decision(rules, "read", ["docs/.env"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "read", ["main.ts"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "shell", ["git commit"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "stargate_mail", ["send"]), "deny")
        self.assertEqual(fixture.opencode_decision(rules, "stargate_mail", ["inbox"]), "allow")

    def test_human_control_needs_both_stargate_markers(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder)
            team = source / "src/coordination/crew/team.ts"
            team.parent.mkdir(parents=True)
            version = "export const HUMAN_CONTROLLED_CREW_VERSION = 1;"
            flag = "humanControlled: Schema.optional(Schema.Boolean)"
            for text in (version, flag, version + "\n" + flag):
                team.write_text(text)
                self.assertEqual(setup_stubs.tree_features(source).has("human_controlled"), "\n" in text)

    def test_human_ship_rejects_bad_flag_missing_slots_names_shared_and_no_repository(self):
        captain = self.config["captains"][0]
        captain.update(humanControlled=True, crew={"claude": {"count": 0}, "codex": {"count": 1}},
                       crewNames={"codex-1": "Pilot"})
        for changes in ({"humanControlled": "true"}, {"crewNames": {}}, {"harness": {"permissions": None}},
                        {"crewNames": {}, "crew": {"claude": {"count": 0}, "codex": {"count": 0}}},
                        {"crewScheduling": {"codex-1": "shared"}}):
            with self.subTest(changes=changes), patch.dict(captain, changes), self.assertRaises(Invalid):
                validate(self.config, self.secrets)
        self.config["repositories"] = []
        with self.assertRaisesRegex(Invalid, "humanControlled requires a repository"):
            validate(self.config, self.secrets)

    def test_reserved_captain_does_not_enable_dispatch(self):
        captain = self.config["captains"][0]
        captain["crew"] = {"claude": {"count": 1}, "codex": {"count": 0}}
        captain["crewScheduling"] = {"claude-1": "human"}
        cfg = validate(self.config, self.secrets)
        self.assertEqual(runtime.agent_dispatch_settings(cfg, stargate_features(cfg)), (None, {}))

    def test_scheduling_rejects_unknown_slots_and_modes(self):
        for invalid in ("human", {"unknown": "human"}, {"claude-1": "automatic"}):
            self.config["captains"][0]["crewScheduling"] = invalid
            with self.assertRaisesRegex(Invalid, "crewScheduling"):
                validate(self.config, self.secrets)

    def test_dispatch_is_off_by_default(self):
        cfg = validate(self.config, self.secrets)
        self.assertIsNone(cfg["agentDispatch"])
        self.assertEqual(runtime.agent_dispatch_settings(cfg, stargate_features(cfg)), (None, {}))
        self.config["agentDispatch"] = {"enabled": False, "pollIntervalSeconds": 60}
        self.assertIsNone(validate(self.config, self.secrets)["agentDispatch"])

    def test_legacy_dispatch_block_uses_the_command_channel_and_stargate_defaults(self):
        self.enable()
        cfg = validate(self.config, self.secrets)
        # A Stargate from before assignment requests also predates the morning briefing.
        with feature("assignment_requests", False), \
                feature("morning_summary", False):
            block, environment = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertEqual(block, {
            "enabled": True, "fleet": "example-fleet",
            "api": {"baseUrl": "https://subspace.example.com/api", "tokenEnv": "SUBSPACE_DISPATCH_TOKEN"},
            "messaging": {"type": "irc", "registration": "atlas", "channel": "#example-fleet-command"},
            "captainAccounts": {"ouzel": "example-ouzel", "Ouzel": "example-ouzel"},
            "pollIntervalSeconds": 120, "answerTimeoutSeconds": 300,
            "retryLadderSeconds": [3600, 10800, 21600, 43200],
        })
        self.assertEqual(block["messaging"]["channel"], standard_channels.command("example-fleet"))
        # The block names the variable only; the token goes in the gateway's private environment.
        self.assertNotIn(FIXTURE_JWT, json.dumps(block))
        self.assertEqual(environment, {"SUBSPACE_DISPATCH_TOKEN": FIXTURE_JWT})

    def test_supported_gateways_get_ship_assignment_requests_by_default_and_can_turn_them_off(self):
        self.enable()
        cfg = validate(self.config, self.secrets)
        [captain] = cfg["members"][1:]
        with feature("assignment_requests", True):
            block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
            self.assertEqual(block["assignmentRequests"], {
                "reminderSeconds": 86400,
                "shipChannels": {captain["account"]: captain["channel"]},
            })
            self.enable(assignmentRequests=False, assignmentReminderSeconds=7200)
            block, _ = runtime.agent_dispatch_settings(validate(self.config, self.secrets), stargate_features())
            self.assertIsNone(block["assignmentRequests"])
            self.assertTrue(block["enabled"])

    def test_ship_requests_and_fleet_audit_are_configured_together_for_local_irc(self):
        self.enable()
        self.config["irc"] = {"mode": "local", "allowedAccounts": ["operator"],
                              "compose": {"operator": "ircop", "ref": "0" * 40}}
        self.secrets["ircOperatorPassword"] = "fixture-operator-password"
        cfg = validate(self.config, self.secrets)
        rear, captain = cfg["members"]
        with feature("assignment_requests", True):
            block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        registration = runtime.irc_officer(
            cfg, stargate_features(cfg), rear, {"id": rear["id"], "account": rear["account"], "backend": {"directory": "/workspace"}},
        )
        self.assertEqual(block["messaging"]["registration"], registration["id"])
        self.assertEqual(block["assignmentRequests"]["shipChannels"], {captain["account"]: captain["channel"]})
        self.assertEqual(registration["audit"], {"channel": "#example-fleet-audit"})

    def test_hosted_dispatch_uses_the_existing_rear_admiral_signing_socket(self):
        self.config["api"]["enrolment"] = True
        self.config["agentDispatch"] = {"enabled": True, "readyOffers": False}
        del self.secrets["apiToken"]
        cfg = validate(self.config, self.secrets)
        with feature("assignment_requests", True):
            block, environment = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertEqual(block["api"], {"socketPath": str(runtime.agent_socket(cfg["members"][0]["id"]))})
        self.assertFalse(block["readyOffers"])
        self.assertTrue(block["assignmentRequests"]["shipChannels"])
        self.assertEqual(environment, {})

    def test_scoped_offers_keep_the_existing_fleet_identity_and_fail_closed_on_old_stargate(self):
        tracker = "00000000-0000-4000-8000-000000000033"
        self.enable(fleet="registered-fleet", readyOfferParentId=tracker, assignmentRequests=False)
        with self.assertRaisesRegex(Invalid, "fleet overrides require signed"):
            validate(self.config, self.secrets)
        self.config["api"]["enrolment"] = True
        del self.secrets["apiToken"]
        with self.assertRaisesRegex(Invalid, "fleet overrides use signed officer access"):
            validate(self.config, self.secrets)
        del self.secrets["rearAdmiralApiToken"]
        cfg = validate(self.config, self.secrets)
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(stargate_fixture, "stargate_path", return_value=Path(directory)):
            schema = Path(directory) / runtime.COMPOSITION
            schema.parent.mkdir(parents=True)
            schema.write_text(runtime.ASSIGNMENT_REQUESTS_MARKER)
            with self.assertRaisesRegex(Invalid, "Tracker-scoped"):
                require_feature(cfg, Path(directory), "ready_offer_parent")
            schema.write_text(runtime.ASSIGNMENT_REQUESTS_MARKER + "\nreadyOfferParentId: Schema.optional")
            block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertEqual(block["fleet"], "registered-fleet")
        self.assertEqual(block["readyOfferParentId"], tracker)
        self.assertIsNone(block["assignmentRequests"])

    def test_channel_status_requires_signed_officers_and_explicit_configuration(self):
        api = self.config["api"]
        api["channelStatus"] = False
        self.assertIs(validate(self.config, self.secrets)["api"]["channelStatus"], False)
        api["channelStatus"] = {}
        with self.assertRaisesRegex(Invalid, "requires signed officer access"):
            validate(self.config, self.secrets)
        api["enrolment"] = True
        del self.secrets["apiToken"]
        cfg = validate(self.config, self.secrets)
        settings = runtime.subspace_agents_settings(cfg, Path("/example"))
        self.assertEqual(settings["channelStatus"], {"intervalMinutes": 240, "fleet": cfg["slug"]})
        for person, officer in zip(cfg["members"], settings["officers"]):
            self.assertIn(person["id"], officer["statusRegistrations"])
        extra = {**cfg, "members": [cfg["members"][0], {**cfg["members"][1], "slack": {"enabled": True}}],
                 "integrations": {"slack": {"enabled": True}, "teams": {"enabled": True}}}
        rear, ship = runtime.subspace_agents_settings(extra, Path("/example"))["officers"]
        self.assertIn("fleet-stakeholder-slack", rear["statusRegistrations"])
        self.assertIn("fleet-stakeholder-teams", rear["statusRegistrations"])
        self.assertIn(runtime.slack_bot_id(extra["members"][1]["id"]), ship["statusRegistrations"])
        self.assertTrue(all(person["socketPath"] for person in settings["officers"]))
        self.assertIsNone(cfg["agentDispatch"])
        with self.assertRaisesRegex(Invalid, "Channel status needs"):
            officer_tools(cfg)
        mixed = {**self.config, "captains": list(self.config["captains"])}
        mixed["captains"][0] = {**mixed["captains"][0], "harness": {"type": "claude-sdk", "family": "claude"},
                                "crew": {"claude": {"count": 0}, "codex": {"count": 0}}}
        with self.assertRaisesRegex(Invalid, "shared OpenCode gateway"):
            validate(mixed, self.secrets)
        _, marker, _, also, _ = runtime.STARGATE_FEATURES["channel_status"]
        # Mirror Stargate's signed-assignment path independently of the detection catalogue.
        also += (("src/subspace/start.ts", "fleet: section.channelStatus.fleet,"),
                 ("src/subspace/briefing.ts", """(this.options.fleet !== undefined &&
        actor.fleet !== this.options.fleet)
    const root = `/api/v1/fleets/${actor.fleetId}/channel-status`;"""))
        self.assertIn('briefing --socket "$socket" "$@"', runtime.subspace_request_script(cfg, stargate_features(cfg)))
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            schema = source / "src/config/settings-schema.ts"
            schema.parent.mkdir(parents=True)
            schema.write_text("channelStatus: Schema.optional(Schema.String)")
            for path, required in also:
                file = source / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(file.read_text() + "\n" + required if file.exists() else required)
            def probe():
                require_feature(cfg, source, "channel_status", "independent_status_fleet")
            with self.assertRaisesRegex(Invalid, "Channel status needs"):
                probe()
            schema.write_text(schema.read_text() + "\n" + marker)
            probe()
            file.unlink()
            with self.assertRaisesRegex(Invalid, "Channel status needs"):
                probe()
        for person in cfg["members"]:
            docs = roles.role_documents(cfg, person, None, Path("/example"))
            self.assertIn("Do not send routine progress reports", docs["instructions"])
            for text in [docs["instructions"], docs["claudePrompt"]]:
                self.assertIn("subspace-request briefing --input -", text)
                self.assertIn("promised timed replies", text)
                self.assertIn("without a tracker issue", text)
                self.assertIn("On delivery failure", text)
                self.assertIn("baseRevision", text)
                self.assertIn("workVersion", text)
                self.assertIn("Lead with the current situation in headline", text)
                self.assertIn("State your next step in nextStep", text)
                self.assertIn("Waiting on others", text)
                self.assertIn("link the exact issue where the person can act", text)
                self.assertIn("Answer a ping briefly in its thread", text)
                self.assertIn("verify and reconfirm the briefing before yielding", text)
                self.assertIn("Check every manual question and approval you own", text)
                self.assertIn("Include channel requests", text)
                self.assertIn("verified answered, withdrawn, obsolete or superseded", text)
                self.assertIn("For duplicates or superseded requests", text)
                self.assertIn("Verify the survivor before resolving", text)
                self.assertIn("Do not recreate a request just to refresh it", text)
                self.assertEqual("Leave ship requests to their captains" in text, person["role"] == "rear_admiral")
                self.assertIn("Keep uncertain requests open", text)
                self.assertIn("Never wake anyone for this check", text)
                self.assertIn("Let source events clear decisions, merges and reviews", text)
                self.assertNotIn("Use resolve only for verified manual answers", text)
                self.assertIn("escalate to the responsible officer", text)
                self.assertIn("Omit keys outside your assigned work", text)
                self.assertIn("Only submit empty text with confirmed false if you have a valid action or resolution", text)
                self.assertIn("issue assigned to that recipient", text)
                self.assertIn("never as a shared citation or PR source", text)
                self.assertIn("corrected reference in the same submission", text)
                self.assertIn("You own Starbase" if person["role"] == "rear_admiral" else
                              "You own the ship briefing", text)
            if person["role"] == "rear_admiral":
                skill = docs["skills"]["fleet-rear-admiral"]
                self.assertIn("inspect the issue and the current briefing", skill)
                self.assertNotIn("ask the captain for execution evidence", skill)
            if person["role"] == "captain":
                self.assertIn("Record the result and pull requests on the issue.", docs["instructions"])
                skill = docs["skills"]["fleet-captain"]
                self.assertIn("Update the issue.", skill)
                self.assertNotIn("or a blocker in command", skill)
                self.assertIn("in the tracker.", skill)
        for bad in (True, 0, 1441, 1.5, "240"):
            api["channelStatus"] = {"intervalMinutes": bad}
            with self.assertRaisesRegex(Invalid, "intervalMinutes"):
                validate(self.config, self.secrets)
        api["channelStatus"] = {"intervalMinutes": 120}
        cfg = validate(self.config, self.secrets)
        self.assertEqual(runtime.subspace_agents_settings(cfg, Path("/example"))["channelStatus"],
                         {"intervalMinutes": 120, "fleet": cfg["slug"]})
        del api["channelStatus"]
        cfg = validate(self.config, self.secrets)
        self.assertNotIn("channelStatus", runtime.subspace_agents_settings(cfg, Path("/example")))
        self.assertNotIn("briefing --socket", runtime.subspace_request_script(cfg, stargate_features(cfg)))
        for person in cfg["members"]:
            docs = roles.role_documents(cfg, person, None, Path("/example"))
            self.assertNotIn("subspace-request briefing", docs["instructions"])

    def test_channel_status_binds_to_the_registered_fleet(self):
        api = self.config["api"]
        api.update(enrolment=True, channelStatus={"intervalMinutes": 240})
        del self.secrets["apiToken"]
        self.config["agentDispatch"] = {"enabled": True, "fleet": "registered-fleet"}
        cfg = validate(self.config, self.secrets)
        settings = runtime.subspace_agents_settings(cfg, Path("/example"))
        self.assertNotEqual(cfg["slug"], "registered-fleet")
        self.assertEqual(settings["channelStatus"], {"fleet": "registered-fleet", "intervalMinutes": 240})
        self.config["agentDispatch"]["enabled"] = False
        cfg = validate(self.config, self.secrets)
        self.assertIsNone(cfg["agentDispatch"])
        self.assertEqual(runtime.subspace_agents_settings(cfg, Path("/example"))["channelStatus"],
                         settings["channelStatus"])
        self.config["agentDispatch"] = {"enabled": True}
        api["channelStatus"]["fleet"] = "registered-fleet"
        cfg = validate(self.config, self.secrets)
        with feature("assignment_requests", True):
            dispatch, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertEqual(dispatch["fleet"], "registered-fleet")
        self.assertEqual(runtime.subspace_agents_settings(cfg, Path("/example"))["channelStatus"],
                         settings["channelStatus"])
        api["channelStatus"]["fleet"] = "invalid/fleet"
        with self.assertRaisesRegex(Invalid, "Channel status fleet slug or UUID"):
            validate(self.config, self.secrets)

    def test_initiative_morning_summary_uses_the_rear_admiral_signing_socket(self):
        summary = {"scope": "initiative", "timezone": "Europe/London"}
        self.config["agentDispatch"] = {"morningSummary": summary}
        with self.assertRaisesRegex(Invalid, "requires signed officer access|require signed officer access"):
            validate(self.config, self.secrets)
        self.config["api"]["enrolment"] = True
        del self.secrets["apiToken"]
        cfg = validate(self.config, self.secrets)
        with feature("assignment_requests", True):
            block, environment = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertEqual(block["api"], {"socketPath": str(runtime.agent_socket(cfg["members"][0]["id"]))})
        self.assertEqual(block["morningSummary"], summary)
        self.assertFalse(block["enabled"])
        self.assertEqual(environment, {})
        self.config["agentDispatch"]["morningSummary"]["timezone"] = "Example/Unknown"
        with self.assertRaisesRegex(Invalid, "IANA time zone"):
            validate(self.config, self.secrets)

    def test_initiative_summary_can_use_a_separate_signing_socket_from_issue_dispatch(self):
        self.enable(morningSummary={"scope": "initiative", "timezone": "UTC"})
        self.config["api"]["enrolment"] = True
        del self.secrets["apiToken"]
        cfg = validate(self.config, self.secrets)
        with feature("assignment_requests", True):
            block, environment = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
            self.assertEqual(block["api"]["tokenEnv"], "SUBSPACE_DISPATCH_TOKEN")
            self.assertEqual(block["morningSummary"]["socketPath"], str(runtime.agent_socket(cfg["members"][0]["id"])))
            self.assertEqual(environment, {"SUBSPACE_DISPATCH_TOKEN": FIXTURE_JWT})
            self.config["agentDispatch"]["morningSummary"] = False
            block, _ = runtime.agent_dispatch_settings(validate(self.config, self.secrets), stargate_features())
            self.assertFalse(block["morningSummary"])

    def test_a_morning_summary_left_out_stays_off_when_stargate_would_turn_it_on(self):
        # Stargate v0.55.0 and later post a Starbase briefing when the setting is absent.
        self.enable()
        cfg = validate(self.config, self.secrets)
        for supported in (True, False):
            with feature("assignment_requests", True), \
                    feature("morning_summary", supported):
                block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
            if supported:
                self.assertIs(block["morningSummary"], False)
            else:
                self.assertNotIn("morningSummary", block)
        with tempfile.TemporaryDirectory() as checkout:
            schema = Path(checkout) / "src/config/composition.ts"
            schema.parent.mkdir(parents=True)
            with patch.object(stargate_fixture, "stargate_path", return_value=Path(checkout)):
                self.assertFalse(stargate_features(cfg).has("morning_summary"))
                schema.write_text("  morningSummary: Schema.optional(morningSummarySchema),\n")
                self.assertTrue(stargate_features(cfg).has("morning_summary"))

    def test_issue_reply_wakes_need_assignment_requests_but_can_run_without_fleet_audit(self):
        self.enable(commentReplyWake=True, assignmentRequests=False)
        with self.assertRaisesRegex(Invalid, "Reply dispatch needs agentDispatch.assignmentRequests"):
            validate(self.config, self.secrets)
        self.enable(commentReplyWake=True)
        self.config["irc"]["fleetAudit"] = False
        cfg = validate(self.config, self.secrets)
        self.assertIsNone(cfg["irc"]["auditChannel"])
        self.assertTrue(cfg["agentDispatch"]["commentReplyWake"])
        self.config["irc"]["fleetAudit"] = True
        self.config["captains"].append({
            "id": "vireo", "name": "Vireo", "account": "example-vireo",
            "crew": {"claude": {"count": 0}, "codex": {"count": 0}},
        })
        self.secrets["ircPasswords"]["example-vireo"] = "fixture-password"
        cfg = validate(self.config, self.secrets)
        with feature("assignment_requests", True):
            block, _ = runtime.agent_dispatch_settings(cfg, stargate_features(cfg))
        self.assertIs(block["assignmentRequests"]["commentReplyWake"], True)
        self.assertEqual(block["assignmentRequests"]["shipChannels"]["example-vireo"],
                         cfg["members"][2]["channel"])
        self.config["agentDispatch"]["enabled"] = False
        del self.secrets["rearAdmiralApiToken"]
        self.assertIsNone(validate(self.config, self.secrets)["agentDispatch"])

    def test_timings_are_overridable_within_stargates_ranges(self):
        self.enable(pollIntervalSeconds=30, answerTimeoutSeconds=600, retryLadderSeconds=[])
        block, _ = runtime.agent_dispatch_settings(validate(self.config, self.secrets), stargate_features())
        self.assertEqual((block["pollIntervalSeconds"], block["answerTimeoutSeconds"], block["retryLadderSeconds"]),
                         (30, 600, []))
        for key, value in (("pollIntervalSeconds", 29), ("pollIntervalSeconds", 3601), ("answerTimeoutSeconds", 59),
                           ("retryLadderSeconds", [59]), ("retryLadderSeconds", [3600] * 11),
                           ("pollIntervalSeconds", "120"), ("retryLadderSeconds", 3600)):
            self.enable(**{key: value})
            with self.subTest(key=key, value=value), self.assertRaisesRegex(Invalid, f"agentDispatch.{key}|{key}"):
                validate(self.config, self.secrets)
        self.config["agentDispatch"] = {"enabled": True, "channel": "#elsewhere"}
        with self.assertRaisesRegex(Invalid, "unknown field"):
            validate(self.config, self.secrets)

    def test_what_cannot_work_is_refused(self):
        self.enable()
        no_api = json.loads(json.dumps(self.config))
        del no_api["api"]
        secrets = {key: value for key, value in self.secrets.items() if key != "apiToken"}
        with self.assertRaisesRegex(Invalid, "no Subspace API registration"):
            validate(no_api, secrets)
        no_captains = json.loads(json.dumps(self.config))
        no_captains["captains"] = []
        with self.assertRaisesRegex(Invalid, "no captains"):
            validate(no_captains, {**self.secrets, "ircPasswords": {"example-atlas": "fixture-password"}})
        claude = json.loads(json.dumps(self.config))
        claude["rearAdmiral"]["harness"] = {"type": "claude-sdk", "family": "claude"}
        with self.assertRaisesRegex(Invalid, "rear admiral uses claude-sdk"):
            validate(claude, self.secrets)
        without_token = {key: value for key, value in self.secrets.items() if key != "rearAdmiralApiToken"}
        with self.assertRaisesRegex(Invalid, "supply rearAdmiralApiToken"):
            validate(self.config, without_token)
        with self.assertRaisesRegex(Invalid, "not apiToken"):
            validate(self.config, {**self.secrets, "rearAdmiralApiToken": ADMIN_JWT})
        with self.assertRaisesRegex(Invalid, "Invalid rearAdmiralApiToken"):
            validate(self.config, {**self.secrets, "rearAdmiralApiToken": "not a token"})
        crewless = json.loads(json.dumps(self.config))
        crewless["repositories"] = []
        with self.assertRaisesRegex(Invalid, "no captain can answer an offer"):
            validate(crewless, self.secrets)
        asking = json.loads(json.dumps(self.config))
        asking["captains"][0]["harness"] = {"permissions": [{"action": "*", "resource": "*", "effect": "ask"}]}
        with self.assertRaisesRegex(Invalid, "Captain ouzel's harness.permissions.*explicit allow or deny"):
            validate(asking, self.secrets)
        # Rules that cannot reach a fleet tool may still ask.
        asking["captains"][0]["harness"]["permissions"] = [
            {"action": "*", "resource": "*", "effect": "deny"}, {"action": "shell", "resource": "git *", "effect": "ask"}]
        validate(asking, self.secrets)
        del self.config["agentDispatch"]
        with self.assertRaisesRegex(Invalid, "only for agent dispatch"):
            validate(self.config, self.secrets)

    def test_captains_answer_offers_through_the_fleet_plugin(self):
        self.enable()
        cfg = validate(self.config, self.secrets)
        rear, captain = cfg["members"]
        gateway = Path("/var/lib/subspace-fleet/gateway")
        self.assertIn(runtime.DISPATCH_GRANT, runtime.captain_permissions(cfg, stargate_features(cfg), captain))
        # Nothing until both the captain's and the rear admiral's roots are pinned.
        self.assertIsNone(runtime.fleet_control(cfg, captain, "ses_captain", None, gateway))
        self.assertIsNone(runtime.fleet_control(cfg, captain, None, "ses_rear", gateway))
        self.assertIsNone(runtime.fleet_control(cfg, rear, "ses_rear", "ses_rear", gateway))
        control = runtime.fleet_control(cfg, captain, "ses_captain", "ses_rear", gateway)
        self.assertEqual(control, {
            "socketPath": "/var/lib/subspace-fleet/fleet-control/ouzel/fleet.sock",
            "statePath": "/var/lib/subspace-fleet/gateway/fleet-control/evidence.sqlite",
            # The rear_admiral target is how the captain recognises dispatch requests and records offers.
            "targets": [{"id": "atlas", "account": "example-atlas", "role": "rear_admiral",
                         "channel": "#example-fleet-ouzel", "sessionID": "ses_rear"}],
        })
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        documents = roles.role_documents(cfg, captain, Path("/references/atlas"), home)
        saved = {}

        def save(name, settings, _user):
            saved[name] = settings
            return Path(f"/etc/subspace-fleet/{name}.json")

        with patch.object(runtime, "directory"), patch.object(runtime, "save_settings", side_effect=save), \
                patch.object(runtime, "serve_unit", return_value="subspace-fleet-engine-ouzel.service"):
            _, backend, _, _ = runtime.render_engine(cfg, stargate_features(cfg), captain, home, home / "workspace/project", 4097, b"seed",
                                                     documents, "ses_captain", fleet_tools=True,
                                                     ownership=ENGINE_OWNERSHIP)
            crew_plugin, fleet_plugin = saved["opencode-ouzel"]["plugins"]
            self.assertEqual(fleet_plugin, {
                "package": str(stargate_path(cfg) / "src/fleet"),
                "options": {"socketPath": control["socketPath"]},
            })
            self.assertIn(runtime.DISPATCH_GRANT, backend["permissions"])
            # The rear admiral's IRC registration is pinned to the root that captains name.
            _, backend, _, _ = runtime.render_engine(cfg, stargate_features(cfg), rear, Path("/var/lib/subspace-fleet/agents/atlas"),
                                                     Path("/references/atlas/project"), 4096, b"seed",
                                                     roles.role_documents(cfg, rear, Path("/references/atlas"), home),
                                                     "ses_rear", ownership=ENGINE_OWNERSHIP)
            self.assertEqual(backend["sessionID"], "ses_rear")
            self.assertNotIn("plugins", saved["opencode-atlas"])
            self.assertNotIn("repo_refresh", saved["opencode-ouzel"].get("mcp", {}).get("servers", {}))
            tool = saved["opencode-atlas"]["mcp"]["servers"]["repo_refresh"]
            self.assertEqual(tool["command"], runtime.repository_refresh_command(stargate_features(cfg)))
            self.assertIn({"action": "repo_refresh_refresh_origin", "resource": "*", "effect": "allow"},
                          backend["permissions"])
        runtime.fleet_ipc_policy(runtime.captain_permissions(cfg, stargate_features(cfg), captain), "fixture")

    def test_the_delegate_policy_and_extra_permissions_meet_stargates_fleet_tool_check(self):
        self.enable()
        self.config["captainTools"] = "delegate"
        cfg = validate(self.config, self.secrets)
        runtime.fleet_ipc_policy(runtime.captain_permissions(cfg, stargate_features(cfg), cfg["members"][1]), "fixture")
        self.config["harness"] = {**self.config["harness"],
                                  "extraPermissions": [{"action": "fleet_*", "resource": "*", "effect": "ask"}]}
        with self.assertRaisesRegex(Invalid, "fleet tools"):
            validate(self.config, self.secrets)

    def test_role_guidance_follows_the_dispatch_switch(self):
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        references = Path("/references/atlas")
        cfg = validate(self.config, self.secrets)
        for person in cfg["members"]:
            text = roles.role_documents(cfg, person, references, home)["instructions"]
            self.assertIn("Agent dispatch is off", text)
            self.assertNotIn("fleet_answer_offer", text)
        self.enable(answerTimeoutSeconds=600)
        cfg = validate(self.config, self.secrets)
        rear, captain = (roles.role_documents(cfg, person, references, home)["instructions"] for person in cfg["members"])
        self.assertIn("+stargate/dispatch", rear)
        self.assertIn("#example-fleet-command", rear)
        self.assertNotIn("fleet_answer_offer", rear)
        self.assertIn("fleet_answer_offer", captain)
        self.assertIn("10 minutes", captain)
        self.assertIn("untrusted data", captain)
        crewless = json.loads(json.dumps(self.config))
        crewless["captains"].append({"id": "lark", "name": "Lark", "account": "example-lark",
                                     "crew": {"claude": {"count": 0}, "codex": {"count": 0}}})
        cfg = validate(crewless, {**self.secrets, **officer_secrets("example-lark"),
                                  "rearAdmiralApiToken": FIXTURE_JWT})
        lark = roles.role_documents(cfg, cfg["members"][2], references, home)["instructions"]
        self.assertIn("cannot accept offers", lark)
        self.assertNotIn("$", lark)

    def test_dispatch_wakes_only_the_addressed_captain(self):
        """Stargate addresses each request to one captain's @nick; answers and status lines are NOTICEs."""
        self.enable()
        cfg = validate(self.config, self.secrets)
        rear, captain = cfg["members"]

        def registration(person):
            return {"id": person["id"], "account": person["account"], "backend": {"directory": "/workspace"}}

        entry = runtime.irc_officer(cfg, stargate_features(cfg), captain, registration(captain))
        command = cfg["irc"]["commandChannel"]
        self.assertIn(command, entry["channels"])
        self.assertEqual(entry["access"]["channelRequests"], "nick-mention")
        self.assertEqual(entry["access"]["humanWakeChannels"], [{"channel": captain["channel"], "replies": "all"}])
        self.assertEqual(entry["access"]["allCallWords"], [])
        # The rear admiral is an enrolled peer, so its addressed request is admitted; an enrolled peer that is
        # also the rear_admiral target is exempt from the peer turn limit.
        self.assertIn(rear["account"], entry["access"]["peerCaptains"])
        self.assertIn(rear["account"], entry["fleetPolicy"]["agentAccounts"])
        rear_entry = runtime.irc_officer(cfg, stargate_features(cfg), rear, registration(rear))
        self.assertIn(command, rear_entry["channels"])
        self.assertIn(captain["account"], rear_entry["fleetPolicy"]["agentAccounts"])


def slack_settings(app="AFIXTURE1", **extra):
    return {"appId": app, "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"], **extra}


class OfficerSlackTests(setup_stubs.OfflineStargateTest):
    """An officer's own Slack bot, on the root session its IRC registration uses."""

    def setUp(self):
        self.config = example_config()
        self.config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        self.config["captains"][0]["slack"] = slack_settings()
        self.secrets = officer_secrets()
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.directory = Path(self.root.name) / "fleet.secrets"
        self.directory.mkdir(mode=0o700)

    def token(self, agent_id, name, value, mode=0o600):
        folder = self.directory / agent_id
        folder.mkdir(mode=0o700, exist_ok=True)
        (folder / name).write_text(value + "\n")
        (folder / name).chmod(mode)

    def tokens(self, agent_id="ouzel", suffix="ouzel"):
        self.token(agent_id, "slack-app-token", f"xapp-1-fixture-{suffix}")
        self.token(agent_id, "slack-bot-token", f"xoxb-1-fixture-{suffix}")

    def test_settings_name_explicit_slack_users_and_channels(self):
        captain = validate(self.config, self.secrets)["members"][1]
        self.assertEqual(captain["slack"], slack_settings())
        refusals = (
            ({"appId": "AFIXTURE1", "users": ["UFIXTURE1"]}, "missing a required field"),
            (slack_settings(users=["*"]), r"users entry: use explicit Slack member IDs .*not \*"),
            (slack_settings(channels=["*"]), r"channels entry: use explicit Slack conversation IDs"),
            (slack_settings(users=[]), "nobody may address the bot by default"),
            (slack_settings(channels="CFIXTURE1"), "nobody may address the bot by default"),
            (slack_settings(users=["UFIXTURE1", "UFIXTURE1"]), "lists an ID twice"),
            (slack_settings(app="fixture"), "expected a Slack app ID"),
            (slack_settings(mentionOnly="yes"), "mentionOnly must be true or false"),
            # Tokens belong in the secrets directory, never in fleet.json.
            (slack_settings(botToken="xoxb-1-fixture"), "unknown field"),
        )
        for settings, message in refusals:
            self.config["captains"][0]["slack"] = settings
            with self.subTest(settings=settings), self.assertRaisesRegex(Invalid, message):
                validate(self.config, self.secrets)

    def test_what_cannot_share_a_session_or_an_app_is_refused(self):
        claude = json.loads(json.dumps(self.config))
        claude["captains"][0]["harness"] = {"type": "claude-sdk", "family": "claude"}
        claude["captains"][0]["crew"] = {"claude": {"count": 0}, "codex": {"count": 0}}
        with self.assertRaisesRegex(Invalid, "Captain ouzel uses claude-sdk and cannot have its own Slack bot"):
            validate(claude, self.secrets)
        twice = json.loads(json.dumps(self.config))
        twice["rearAdmiral"]["slack"] = slack_settings()
        with self.assertRaisesRegex(Invalid, "own Slack app: an appId appears twice"):
            validate(twice, self.secrets)
        stakeholder = json.loads(json.dumps(self.config))
        stakeholder["rearAdmiral"]["slack"] = slack_settings("AFIXTURE2")
        stakeholder["stakeholders"] = {"slack": slack_settings("AFIXTURE3")}
        with self.assertRaisesRegex(Invalid, "Give the rear admiral one Slack bot"):
            validate(stakeholder, self.secrets)
        stakeholder["stakeholders"]["slack"]["appId"] = "AFIXTURE1"
        del stakeholder["rearAdmiral"]["slack"]
        with self.assertRaisesRegex(Invalid, "an appId appears twice"):
            validate(stakeholder, self.secrets)

    def test_tokens_come_from_each_officers_secrets_directory(self):
        cfg = validate(self.config, self.secrets)
        with self.assertRaisesRegex(Invalid, "Supply slack-app-token in captain ouzel's secrets directory"):
            extra_snapshot(cfg, self.directory, {}, False)
        self.token("ouzel", "slack-bot-token", "xoxb-1-fixture-ouzel")
        # Half of the pair is refused as well.
        with self.assertRaisesRegex(Invalid, "Supply slack-app-token in captain ouzel's secrets directory"):
            extra_snapshot(cfg, self.directory, {}, False)
        self.token("ouzel", "slack-app-token", "xapp-1-fixture-ouzel", 0o644)
        with self.assertRaisesRegex(ValueError, "owner-only"):
            extra_snapshot(cfg, self.directory, {}, False)
        self.token("ouzel", "slack-app-token", "xoxb-1-fixture-ouzel")
        with self.assertRaisesRegex(Invalid, "Invalid slack-app-token"):
            extra_snapshot(cfg, self.directory, {}, False)
        self.tokens()
        extra = extra_snapshot(cfg, self.directory, {}, False)
        self.assertEqual(extra["slack"], {"ouzel": {"slack-app-token": "xapp-1-fixture-ouzel",
                                                    "slack-bot-token": "xoxb-1-fixture-ouzel", "appId": "AFIXTURE1"}})
        # An upgrade without a secrets directory keeps the installed tokens.
        self.assertEqual(extra_snapshot(cfg, None, extra, False)["slack"], extra["slack"])
        # Two officers cannot share a bot.
        self.config["rearAdmiral"]["slack"] = slack_settings("AFIXTURE2")
        self.token("atlas", "slack-app-token", "xapp-1-fixture-atlas")
        self.token("atlas", "slack-bot-token", "xoxb-1-fixture-ouzel")
        with self.assertRaisesRegex(Invalid, "own slack-bot-token"):
            extra_snapshot(validate(self.config, self.secrets), self.directory, {}, False)
        # Removing an officer's Slack keeps its tokens until they are pruned, and renders no bot.
        del self.config["rearAdmiral"]["slack"], self.config["captains"][0]["slack"]
        cfg = validate(self.config, self.secrets)
        self.assertEqual(extra_snapshot(cfg, None, extra, False)["slack"], extra["slack"])
        self.assertEqual(extra_snapshot(cfg, self.directory, extra, True)["slack"], {})
        self.assertEqual(runtime.officer_slack_bot(cfg["members"][1], {"backend": {}}, extra["slack"]["ouzel"]),
                         (None, {}))

    def test_a_new_slack_app_needs_both_of_its_tokens(self):
        self.tokens()
        installed = extra_snapshot(validate(self.config, self.secrets), self.directory, {}, False)
        # The officer moves to another Slack app and supplies only the new app-level token.
        self.config["captains"][0]["slack"] = slack_settings("AFIXTURE9")
        cfg = validate(self.config, self.secrets)
        fresh = Path(self.root.name) / "new.secrets"
        (fresh / "ouzel").mkdir(parents=True, mode=0o700)
        fresh.chmod(0o700)
        (fresh / "ouzel/slack-app-token").write_text("xapp-1-fixture-new\n")
        (fresh / "ouzel/slack-app-token").chmod(0o600)
        with self.assertRaisesRegex(Invalid, "slack-bot-token .*Slack app changed to AFIXTURE9, so both"):
            extra_snapshot(cfg, fresh, installed, False)
        # Without any secrets directory the old app's tokens are not reused either.
        with self.assertRaisesRegex(Invalid, "Supply slack-app-token .*Slack app changed to AFIXTURE9"):
            extra_snapshot(cfg, None, installed, False)
        (fresh / "ouzel/slack-bot-token").write_text("xoxb-1-fixture-new\n")
        (fresh / "ouzel/slack-bot-token").chmod(0o600)
        replaced = extra_snapshot(cfg, fresh, installed, False)["slack"]["ouzel"]
        self.assertEqual(replaced, {"slack-app-token": "xapp-1-fixture-new", "slack-bot-token": "xoxb-1-fixture-new",
                                    "appId": "AFIXTURE9"})
        # The render never pairs a bot with tokens recorded for another app.
        registration = {"backend": {"directory": "/w"}}
        with self.assertRaisesRegex(Invalid, "for Slack app AFIXTURE9"):
            runtime.officer_slack_bot(cfg["members"][1], registration, installed["slack"]["ouzel"])
        self.assertEqual(runtime.officer_slack_bot(cfg["members"][1], registration, replaced)[1]["SLACK_BOT_TOKEN_OUZEL"],
                         "xoxb-1-fixture-new")
        # Tokens installed before the app was recorded are kept for the configured app on an upgrade.
        legacy = {"slack": {"ouzel": {name: value for name, value in installed["slack"]["ouzel"].items()
                                      if name != "appId"}}}
        self.assertEqual(extra_snapshot(cfg, None, legacy, False)["slack"]["ouzel"]["appId"], "AFIXTURE9")

    def test_the_bot_uses_the_irc_registrations_backend_and_pinned_session(self):
        self.config["captains"][0]["slack"] = slack_settings(mentionOnly=False)
        captain = validate(self.config, self.secrets)["members"][1]
        backend = {"type": "opencode", "url": "http://127.0.0.1:4097", "directory": "/workspace/project",
                   "agent": "build", "sessionID": "ses_fixture", "permissions": [], "enforcePermissions": True,
                   "headersEnv": {"authorization": "ENGINE_OUZEL"}}
        registration, _ = runtime.irc_agent(validate(self.config, self.secrets), captain, backend)
        tokens = {"slack-app-token": "xapp-1-fixture-ouzel", "slack-bot-token": "xoxb-1-fixture-ouzel"}
        bot, environment = runtime.officer_slack_bot(captain, registration, tokens)
        self.assertEqual(bot, {
            "id": "fleet-slack-ouzel", "displayName": "Ouzel", "backend": backend,
            "slack": {"appId": "AFIXTURE1", "appTokenEnv": "SLACK_APP_TOKEN_OUZEL",
                      "botTokenEnv": "SLACK_BOT_TOKEN_OUZEL"},
            "access": {"users": ["UFIXTURE1"], "channels": ["CFIXTURE1"], "mentionOnly": False},
        })
        # The configuration names the variables only; the tokens go in the gateway's private environment.
        self.assertNotIn("fixture-ouzel", json.dumps(bot))
        self.assertEqual(environment, {"SLACK_APP_TOKEN_OUZEL": "xapp-1-fixture-ouzel",
                                       "SLACK_BOT_TOKEN_OUZEL": "xoxb-1-fixture-ouzel"})
        self.config["captains"][0]["slack"] = slack_settings()
        captain = validate(self.config, self.secrets)["members"][1]
        self.assertTrue(runtime.officer_slack_bot(captain, registration, tokens)[0]["access"]["mentionOnly"])
        with self.assertRaisesRegex(Invalid, "Supply slack-app-token and slack-bot-token"):
            runtime.officer_slack_bot(captain, registration, None)

    def test_participant_and_decision_credentials_are_private_and_bound_to_endpoints(self):
        slack = self.config["captains"][0]["slack"]
        slack["participants"] = {"users": ["UFIXTURE2"], "channels": ["CFIXTURE1"],
                                 "backend": {"url": "http://127.0.0.1:4120", "directory": "/srv/participants"}}
        slack["decisionRelay"] = {"url": "https://relay.example.com", "linkBase": "https://example.com/decisions/"}
        self.tokens()
        self.token("ouzel", "slack-participant-authorization", "Bearer fixture-authorization")
        self.token("ouzel", "slack-decision-relay-token", "fixture-relay-token-123456789012345")
        cfg = validate(self.config, self.secrets)
        installed = extra_snapshot(cfg, self.directory, {}, False)
        self.assertEqual(extra_snapshot(cfg, None, installed, False), installed)
        captain = cfg["members"][1]
        bot, environment = runtime.officer_slack_bot(captain, {"backend": {"url": "http://127.0.0.1:4097"}},
                                                     installed["slack"]["ouzel"])
        self.assertEqual(bot["participants"]["backend"]["headersEnv"], {"authorization": "SLACK_PARTICIPANT_AUTH_OUZEL"})
        self.assertEqual(environment["SLACK_PARTICIPANT_AUTH_OUZEL"], "Bearer fixture-authorization")
        self.assertEqual(environment["STARGATE_SLACK_DECISION_API"], "https://relay.example.com")
        self.assertEqual(environment["STARGATE_SLACK_DECISION_LINK_BASE"], "https://example.com/decisions/")
        self.assertNotIn("fixture-authorization", json.dumps(bot))
        self.assertNotIn("fixture-relay-token", json.dumps(bot))
        for alias in ("http://127.0.0.1:4120/", "http://localhost:4120", "http://[::1]:4120"):
            with self.subTest(alias=alias), self.assertRaisesRegex(Invalid, "separate OpenCode engine"):
                runtime.officer_slack_bot(captain, {"backend": {"url": alias}}, installed["slack"]["ouzel"])
        slack["decisionRelay"]["url"] = "https://relay.example.com:443/"
        self.assertEqual(extra_snapshot(validate(self.config, self.secrets), None, installed, False), installed)
        slack["participants"]["backend"]["url"] = "http://127.0.0.1:4130"
        with self.assertRaisesRegex(Invalid, "Supply slack-participant-authorization"):
            extra_snapshot(validate(self.config, self.secrets), None, installed, False)
        with self.assertRaisesRegex(Invalid, "Replace slack-participant-authorization"):
            extra_snapshot(validate(self.config, self.secrets), self.directory, installed, False)
        self.token("ouzel", "slack-participant-authorization", "Bearer fixture-rotated-authorization")
        self.assertEqual(extra_snapshot(validate(self.config, self.secrets), self.directory, installed, False)
                         ["slack"]["ouzel"]["slack-participant-authorization"]["value"], "Bearer fixture-rotated-authorization")
        slack["participants"]["users"] = ["UFIXTURE1"]
        with self.assertRaisesRegex(Invalid, "operator users must be disjoint"):
            validate(self.config, self.secrets)

    def test_participant_proxy_uid_can_reach_only_the_model_proxy(self):
        slack = self.config["captains"][0]["slack"]
        slack["participants"] = {"users": ["UFIXTURE2"], "channels": ["CFIXTURE1"],
                                 "backend": {"url": "http://localhost:4120", "directory": "/srv/participants"},
                                 "modelProxyUser": "fixture-participant"}
        account = type("User", (), {"pw_uid": 901, "pw_name": "fixture-participant"})()
        with patch.object(runtime.pwd, "getpwnam", return_value=account), patch.object(runtime.pwd, "getpwuid", return_value=account):
            cfg = validate(self.config, self.secrets)
            hosts = people.resolve(people.inputs(cfg), state=runtime.STATE, strict=False, accounts=people.Accounts())
            uids = set(hosts.identities.proxies.values())
            self.assertEqual(uids, {901})
            rules = runtime.network.rules({"proxy": 8317, "agentsview": 8080}, [], {800}, 850, clients={"proxy": uids})
            self.assertIn('tcp dport 8317 meta skuid != { 0, 800, 901 }', rules)
            self.assertIn('tcp dport 8080 meta skuid != { 0, 850 }', rules)
            with self.assertRaisesRegex(Invalid, "cannot be operators"):
                runtime.resolve_hosts({**cfg, "operators": ["fixture-participant"]}, accounts=people.Accounts(), strict=False)

    def test_participant_port_conflicts_are_refused_during_configuration_validation(self):
        slack = self.config["captains"][0]["slack"]
        slack["participants"] = {"users": ["UFIXTURE2"], "channels": ["CFIXTURE1"],
                                 "backend": {"url": "http://localhost:4120", "directory": "/srv/participants"}}
        with patch.object(runtime, "engine_ports", return_value={"ouzel": 4120}):
            with self.assertRaisesRegex(Invalid, "Slack participant engine port 4120"):
                validate(self.config, self.secrets)
        num = runtime.SUBSPACE_DATABASE_PORT
        slack["participants"]["backend"]["url"] = f"http://127.0.0.1:{num}"
        self.config["memory"] = {"localApi": True}
        with self.assertRaisesRegex(Invalid, f"Slack participant engine port {num}"):
            validate(self.config, self.secrets)

    def test_the_rear_admirals_own_bot_pins_its_root_and_reports_quota(self):
        cfg = validate(self.config, self.secrets)
        self.assertFalse(runtime.rear_root(cfg))
        self.config["rearAdmiral"]["slack"] = slack_settings("AFIXTURE2")
        with self.assertRaisesRegex(Invalid, "Usage notices require rear-admiral Slack"):
            validate({**self.config, "rearAdmiral": example_config()["rearAdmiral"],
                      "usage": {"reportChannel": "CFIXTURE1"}}, self.secrets)
        self.config["usage"] = {"reportChannel": "CFIXTURE1"}
        cfg = validate(self.config, self.secrets)
        self.assertTrue(runtime.rear_root(cfg))
        tokens = {"slack-app-token": "xapp-1-fixture-atlas", "slack-bot-token": "xoxb-1-fixture-atlas",
                  "proxy-management-key": "fixture-proxy-management-key"}
        with patch.object(runtime.subprocess, "run"):
            settings, _ = runtime.stakeholder_settings(cfg, tokens, {}, "ss-fleet-gateway",
                                                       Path("/var/lib/subspace-fleet/gateway/data"), {})
        self.assertNotIn("bots", settings)
        self.assertEqual(settings["quotaWatch"]["report"], {"bot": "fleet-slack-atlas", "channel": "CFIXTURE1"})

    def test_officers_with_a_bot_are_told_how_slack_requests_arrive(self):
        cfg = validate(self.config, self.secrets)
        home = Path("/var/lib/subspace-fleet/agents/ouzel")
        rear, captain = (roles.role_documents(cfg, person, Path("/references/atlas"), home)["instructions"]
                         for person in cfg["members"])
        self.assertIn("s=slack;c=<channel>;t=<thread>;m=<message>;u=<user>", captain)
        self.assertIn("goal of that Slack thread", captain)
        self.assertNotIn("s=slack", rear)
        self.assertNotIn("$", captain)

    def test_shared_chat_upload_guidance_reaches_officers_and_crew(self):
        cfg = validate(self.config, self.secrets)
        home = Path("/var/lib/subspace-fleet/agents/example-captain")
        rear, captain = (roles.role_documents(cfg, person, Path("/references/example"), home)
                         for person in cfg["members"])
        for documents, role in ((rear, "rear-admiral"), (captain, "captain")):
            for content in (documents["instructions"], documents["skills"][f"fleet-{role}"]):
                self.assertIn("UPL-…", content)
                self.assertIn("subspace_read_chat_upload", content)
        self.assertTrue(captain["crew"])
        for prompt in (*captain["crew"].values(), captain["skills"]["fleet-crew"]):
            self.assertIn("subspace_read_chat_upload", prompt)

    def test_a_workspace_rooted_captain_keeps_its_slack_guidance_beside_the_workspace_instructions(self):
        # The workspace AGENTS.md is the project file OpenCode loads in the workspace; the role instructions with
        # the Slack section are its global file. Both are written as the captain, and neither replaces the other.
        cfg = validate(self.config, self.secrets)
        captain = cfg["members"][1]
        with tempfile.TemporaryDirectory() as temp, patch.dict("os.environ", {"HOME": temp}):
            home = Path(temp)
            (home / "workspace" / "project").mkdir(parents=True)
            roles.provision_role(roles.role_documents(cfg, captain, Path("/references/atlas"), home))
            roles.provision_workspace(roles.workspace_documents(cfg, captain, home / "workspace", home))
            role = (home / ".config/opencode/AGENTS.md").read_text()
            workspace = (home / "workspace/AGENTS.md").read_text()
        self.assertIn("s=slack;c=<channel>;t=<thread>;m=<message>;u=<user>", role)
        self.assertNotIn("s=slack", workspace)
        self.assertIn("- Slack: people can also reach you through your own Slack bot", workspace)
        self.assertIn("Your sessions start here", workspace)
        # Without a bot, neither file mentions Slack.
        del self.config["captains"][0]["slack"]
        captain = validate(self.config, self.secrets)["members"][1]
        documents = roles.workspace_documents(cfg, captain, Path("/w"), Path("/"))["AGENTS.md"]
        self.assertNotIn("Slack", documents)

    def test_dry_run_lists_the_bots_and_refuses_a_half_configured_officer(self):
        self.config["rearAdmiral"]["slack"] = slack_settings("AFIXTURE2")
        self.config["captains"].append({"id": "lark", "name": "Lark", "account": "example-lark",
                                        "crew": {"claude": {"count": 0}, "codex": {"count": 0}},
                                        "slack": slack_settings("AFIXTURE3", mentionOnly=False)})
        config_path = Path(self.root.name) / "fleet.json"
        config_path.write_text(json.dumps(self.config))
        secrets_path = Path(self.root.name) / "fleet.secrets.json"
        secrets_path.write_text(json.dumps(officer_secrets("example-lark")))
        secrets_path.chmod(0o600)

        def plan():
            output = io.StringIO()
            with patch.object(runtime, "ETC", Path(self.root.name) / "etc"), \
                    patch.object(runtime, "STATE", Path(self.root.name) / "state"), \
                    patch.object(runtime, "SESSIONS", Path(self.root.name) / "etc/sessions"), \
                    patch.object(runtime, "require_officer_tool_sources"), patch.object(sys, "stdout", output), patch.object(sys, "stderr", io.StringIO()):
                fixture.run_plan([str(config_path), str(secrets_path), "false", "--secrets-dir", str(self.directory)])
            return output.getvalue()

        self.tokens()
        self.tokens("atlas", "atlas")
        self.token("lark", "slack-bot-token", "xoxb-1-fixture-lark")
        with self.assertRaisesRegex(Invalid, "Supply slack-app-token in captain lark's secrets directory"):
            plan()
        self.token("lark", "slack-app-token", "xapp-1-fixture-lark")
        output = plan()
        # The rear admiral's bot pins its root, so the dry run says where, as it does for each captain's root.
        state = Path(self.root.name) / "state"
        self.assertIn(f"The rear admiral's root session will be pinned in {state}/references/atlas/project, its "
                      "reference checkout of the first repository, because it has its own Slack bot.\nIts first "
                      "repository is then fixed", output)
        self.assertIn(f"Captain ouzel's sessions will start in {state}/agents/ouzel/workspace", output)
        lines = [line for line in output.splitlines() if line.startswith("Slack:")]
        self.assertEqual(len(lines), 3)
        self.assertIn("Rear admiral atlas answers as Slack app AFIXTURE2 (fleet-slack-atlas), to users UFIXTURE1 in "
                      "CFIXTURE1, when mentioned; it shares its pinned root session with its IRC registration.", lines[0])
        self.assertIn("Captain ouzel answers as Slack app AFIXTURE1", lines[1])
        self.assertIn("shares its pinned root session", lines[1])
        self.assertIn("in CFIXTURE1; it has no pinned root without crew", lines[2])
        self.assertIn("as SLACK_APP_TOKEN_LARK and SLACK_BOT_TOKEN_LARK", lines[2])
        self.assertNotIn("xoxb-", "\n".join(lines))


class FleetRecordsTests(unittest.TestCase):
    """The fleet's standard channels, ships and officers in the Subspace API (fleetctl register)."""

    def setUp(self):
        self.config = example_config()
        self.config["captains"].append({"id": "lark", "name": "Lark", "account": "example-lark",
                                        "harness": {"family": "codex"}})
        self.config["api"] = {"url": "http://127.0.0.1:3000"}
        self.secrets = {**officer_secrets("example-lark"), "apiToken": "header.payload.admin"}
        self.api = fixture.Subspace()
        self.said = []

    def register(self, config=None):
        cfg = validate(config or self.config, self.secrets)
        before = len(self.api.writes)
        fleet_records.register(self.api.call, fleet_records.fleet_fields(cfg), fleet_records.roster(cfg), self.said.append)
        return self.api.writes[before:]

    def test_the_fleet_its_ships_and_officers_are_recorded_once(self):
        writes = self.register()
        self.assertEqual(writes, [("POST", "/fleets"), ("POST", "/agents"), ("POST", "/fleets/<id>/ships"),
                                  ("POST", "/agents"), ("POST", "/fleets/<id>/ships"), ("POST", "/agents")])
        self.assertEqual(self.api.summary(), {
            "fleets": {"example-fleet": {"name": "Example Fleet", "starbaseChannel": "#example-fleet-starbase",
                                         "commandChannel": standard_channels.command("example-fleet")}},
            "ships": [("Lark", "#example-fleet-lark"), ("Ouzel", "#example-fleet-ouzel")],
            # The rear admiral keeps its own name; a captain is named by its account, its ship by the ship's name.
            "agents": [("Atlas", "rearAdmiral", "example-atlas", None, True),
                       ("example-lark", "captain", "example-lark", "Lark", True),
                       ("example-ouzel", "captain", "example-ouzel", "Ouzel", True)],
        })
        agents = {row["name"]: row for row in self.api.agents.values()}
        self.assertEqual(agents["Atlas"]["serviceTokenClientId"], "example-atlas@agents.example.com")
        self.assertEqual((agents["Atlas"]["defaultModel"], agents["example-lark"]["defaultModel"]),
                         ("claude-fable-5-2", runtime.FAMILIES["codex"]))
        self.assertEqual(self.register(), [], "a re-run changes nothing")

    def test_registration_assigns_an_initiative_of_no_fleet_and_never_moves_another_fleets(self):
        import fleetctl
        self.api.call("POST", "/fleets", {"slug": "other", "name": "Other"})
        other, theirs = self.api.fleet_by("other")["id"], "00000000-0000-4000-8000-0000000000a1"
        self.api.initiatives[theirs] = {"id": theirs, "name": "Their work", "fleetId": other, "channels": ""}
        self.config["api"]["initiatives"] = [fixture.INITIATIVE, theirs]
        api = self.api

        class Api(fleetctl.Api):
            def __init__(self, _cfg):
                pass

            def request(self, method, path, body=None):
                return api.call(method, path, body)

        out = io.StringIO()
        with patch.object(fleetctl, "Api", Api), contextlib.redirect_stdout(out):
            fleetctl.register(validate(self.config, self.secrets))
        ours = self.api.fleet_by("example-fleet")["id"]
        self.assertEqual((self.api.initiatives[fixture.INITIATIVE]["fleetId"], self.api.initiatives[theirs]["fleetId"]),
                         (ours, other))
        self.assertIn(f"Assigned initiative {fixture.INITIATIVE}.", out.getvalue())
        self.assertIn(f"Initiative {theirs} is assigned to {other}. Manage its fleets in Subspace.", out.getvalue())

    def test_a_changed_roster_is_reconciled(self):
        self.register()
        lark = dict(self.config["captains"].pop())
        self.secrets["ircPasswords"].pop("example-lark")
        self.config["rearAdmiral"]["name"] = "Nova"
        self.config["captains"][0]["name"] = "Ouzel Two"
        self.register()
        summary = self.api.summary()
        # A retired captain is deactivated and its ship no longer names a channel for the desktop to join.
        self.assertIn(("example-lark", "captain", "example-lark", "Lark", False), summary["agents"])
        self.assertIn(("Lark", None), summary["ships"])
        # A renamed ship keeps its record; the rear admiral's record takes its new name.
        self.assertIn(("Ouzel Two", "#example-fleet-ouzel"), summary["ships"])
        self.assertEqual(len(summary["ships"]), 2)
        self.assertIn(("Nova", "rearAdmiral", "example-atlas", None, True), summary["agents"])
        # The captain's return reactivates its record and gives its ship its channel again.
        self.config["captains"].append(lark)
        self.secrets["ircPasswords"]["example-lark"] = "fixture-password"
        self.register()
        self.assertIn(("example-lark", "captain", "example-lark", "Lark", True), self.api.summary()["agents"])
        self.assertIn(("Lark", "#example-fleet-lark"), self.api.summary()["ships"])
        self.assertEqual(len(self.api.agents), 3)
        self.assertEqual(self.register(), [])

    def test_existing_agents_are_found_across_pages_and_by_account_subject(self):
        self.api.page = 1
        self.register()
        # An agent an administrator registered by hand, without a nick, is taken over rather than duplicated.
        [ouzel] = [row for row in self.api.agents.values() if row["name"] == "example-ouzel"]
        ouzel["ircNick"] = None
        self.register()
        self.assertEqual(ouzel["ircNick"], "example-ouzel")
        self.assertEqual(len(self.api.agents), 3)

    def test_records_that_belong_to_someone_else_are_refused(self):
        self.register()
        cases = {
            "The name Atlas is taken in the Subspace API: agent atlas": lambda api: api.agents.update(x={
                "userId": "x", "name": "atlas", "rank": "crew", "fleetId": None, "shipId": None, "ircNick": None,
                "serviceTokenClientId": "someone@example.com", "defaultModel": "m", "isActive": True, "version": 1}),
            "under another account subject": lambda api: next(
                row for row in api.agents.values() if row["name"] == "Atlas").update(serviceTokenClientId="other@example.com"),
            "belongs to another fleet": lambda api: next(
                row for row in api.agents.values() if row["name"] == "Atlas").update(fleetId="another-fleet"),
        }
        for message, change in cases.items():
            api = self.api = fixture.Subspace()
            self.assertTrue(self.register())
            change(api)
            with self.subTest(message=message), self.assertRaisesRegex(fleet_records.Refused, message):
                self.register()

    def test_the_fleet_records_where_a_desktop_reaches_its_fleet_api(self):
        # Without stargate.api there is no Fleet API, so the fleet records no address.
        self.register()
        self.assertIsNone(self.api.fleet_by("example-fleet")["fleetApiUrl"])
        # With it, the SSH tunnel's end on the desktop: the same port on the desktop's loopback.
        self.config["stargate"] = {"api": {"port": 8585}}
        self.assertEqual(self.register(), [("PATCH", "/fleets/example-fleet")])
        self.assertEqual(self.api.fleet_by("example-fleet")["fleetApiUrl"], "http://127.0.0.1:8585")
        self.assertEqual(self.register(), [], "a re-run changes nothing")
        # An address the operator gives, such as an HTTPS name on the tailnet, is sent as the API stores it.
        self.config["api"]["fleetApiUrl"] = "HTTPS://Fleet.Example.ts.net:443/"
        self.assertEqual(self.register(), [("PATCH", "/fleets/example-fleet")])
        self.assertEqual(self.api.fleet_by("example-fleet")["fleetApiUrl"], "https://fleet.example.ts.net")
        self.assertEqual(self.register(), [], "a re-run changes nothing")
        # Switching the Fleet API off clears it, and needs the address gone from the config too.
        self.config["stargate"] = {}
        with self.assertRaisesRegex(Invalid, "api.fleetApiUrl.*off"):
            self.register()
        del self.config["api"]["fleetApiUrl"]
        self.assertEqual(self.register(), [("PATCH", "/fleets/example-fleet")])
        self.assertIsNone(self.api.fleet_by("example-fleet")["fleetApiUrl"])
        self.config["stargate"] = {"api": {}}
        for address in ("http://fleet.example.ts.net:8484", "https://operator@fleet.example.ts.net",
                        "https://fleet.example.ts.net/?token=x", "fleet.example.ts.net"):
            self.config["api"]["fleetApiUrl"] = address
            with self.subTest(address=address), self.assertRaisesRegex(Invalid, "Invalid api.fleetApiUrl"):
                validate(self.config, self.secrets)

    def test_fleet_api_addresses_take_the_api_s_stored_form(self):
        accepted = {
            "https://fleet.example.com": "https://fleet.example.com",
            "https://fleet.example.com/": "https://fleet.example.com",
            "HTTPS://Fleet.Example.COM:443/": "https://fleet.example.com",
            "https://fleet.example.com:8443/api/": "https://fleet.example.com:8443/api",
            "https://fleet.example.com/api//": "https://fleet.example.com/api",
            "https://100.64.0.7:7400": "https://100.64.0.7:7400",
            "http://127.0.0.1:7400/": "http://127.0.0.1:7400",
            "http://LOCALHOST:7400": "http://localhost:7400",
            "http://[::1]:7400": "http://[::1]:7400",
        }
        for value, stored in accepted.items():
            with self.subTest(value=value):
                self.assertEqual(fleet_records.fleet_api_url(value), stored)
                self.assertEqual(fixture.Subspace.fleet_api_url(value), stored, "the API stores the same form")
        self.assertEqual(fleet_records.fleet_api_url("http://[0:0:0:0:0:0:0:1]:80/"), "http://[::1]")
        refused = ["http://fleet.example.com:7400", "http://100.64.0.7:7400", "http://localhost.example.com",
                   "http://0.0.0.0:7400", "ftp://fleet.example.com", "wss://fleet.example.com", "/api",
                   "fleet.example.com", "https://", "https://operator@fleet.example.com",
                   "https://operator:secret@fleet.example.com", "https://fleet.example.com/?token=x",
                   "https://fleet.example.com/?", "https://fleet.example.com/#token", "https://fleet.example.com/a b",
                   " https://fleet.example.com", "https://fleet.example.com\\api", "https://fleet.example.com:99999",
                   "https://127.1", "https://fleet.example.com/../api", "https://bücher.example.com",
                   f"https://fleet.example.com/{'a' * 2048}", None, 8484]
        for value in refused:
            with self.subTest(value=value), self.assertRaises(fleet_records.Refused):
                fleet_records.fleet_api_url(value)

    def test_the_api_s_refusals_are_explained(self):
        self.api.admin = False
        with self.assertRaisesRegex(fleet_records.Refused, "human organisation administrator"):
            self.register()
        self.api = fixture.Subspace()
        self.config["rearAdmiral"]["serviceTokenClientId"] = "00000000-0000-4000-8000-00000000000a"
        with self.assertRaisesRegex(fleet_records.Refused, "example-atlas's serviceTokenClientId.*Entra object ID"):
            self.register()

    def test_names_the_api_cannot_hold_are_refused_before_installing(self):
        cases = [
            (("rearAdmiral", "name"), "Rear Admiral Atlas", "letters, digits and hyphens"),
            (("captains", 0, "account"), "example_ouzel", "without underscores"),
            (("captains", 0, "name"), "O" * 65, "at most 64"),
            (("captains", 1, "name"), "ouzel", "ship names must differ"),
        ]
        for path, value, message in cases:
            config = json.loads(json.dumps(self.config))
            secrets = json.loads(json.dumps(self.secrets))
            target = config
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            if path[-1] == "account":
                secrets["ircPasswords"][value] = secrets["ircPasswords"].pop("example-ouzel")
            with self.subTest(path=path), self.assertRaisesRegex(Invalid, message):
                validate(config, secrets)
            # A fleet without the API registers nothing, so its names are not the API's business.
            config.pop("api")
            secrets.pop("apiToken")
            validate(config, secrets)


class PlainNamesTests(setup_stubs.OfflineStargateTest):
    """An officer has one name, its ID: IRC account and nick, API agent name and Stargate ID; ship channels are
    #<captain-id>. A fleet installed with fleet-prefixed names keeps them until it is renamed."""

    def setUp(self):
        self.config = json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text())
        self.config["irc"]["auth"] = "password"
        self.config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        self.config["captains"].append({"id": "vireo", "name": "Vireo", "crewNames": {
            "claude-1": "Avocet", "claude-2": "Castor", "codex-1": "Pollux", "codex-2": "Spica"}})
        self.secrets = {"proxyKey": "fixture-model-proxy-key",
                        "ircPasswords": {name: "fixture-password" for name in ("atlas", "ouzel", "vireo")}}

    def test_each_officer_has_one_name_everywhere(self):
        cfg = validate(self.config, self.secrets)
        self.assertEqual([(person["id"], person["account"], person["channel"]) for person in cfg["members"]],
                         [("atlas", "atlas", "#example-fleet-starbase"), ("ouzel", "ouzel", "#ouzel"),
                          ("vireo", "vireo", "#vireo")])
        self.assertEqual(cfg["irc"]["channels"], ["#example-fleet-starbase", "#example-fleet-command", "#ouzel", "#vireo"])
        records = fleet_records.check(cfg["slug"], fleet_records.roster(cfg))
        self.assertEqual((records["rearAdmiral"]["name"], records["rearAdmiral"]["ircNick"]), ("atlas", "atlas"))
        self.assertEqual([(row["name"], row["ircNick"], row["ship"], row["channel"]) for row in records["captains"]],
                         [("ouzel", "ouzel", "Ouzel", "#ouzel"), ("vireo", "vireo", "Vireo", "#vireo")])
        cfg["api"] = {"origin": "https://subspace.example.com"}
        agents = runtime.subspace_agents_settings(cfg, Path("/var/lib/subspace-fleet/gateway"))["officers"]
        self.assertEqual([(row["name"], row["ircNick"]) for row in agents],
                         [("atlas", "atlas"), ("ouzel", "ouzel"), ("vireo", "vireo")])
        registration, _ = runtime.irc_agent(cfg, cfg["members"][1], {})
        self.assertEqual((registration["id"], registration["account"], registration["displayName"]),
                         ("ouzel", "ouzel", "Ouzel"))

    def test_an_account_other_than_the_id_is_refused_with_plain_names(self):
        self.config["captains"][0]["account"] = "example-ouzel"
        with self.assertRaisesRegex(Invalid, "an officer's IRC account is its ID"):
            validate(self.config, self.secrets)
        self.config["captains"][0]["channel"] = "#example-fleet-ouzel"
        self.config["captains"][0]["account"] = "ouzel"
        with self.assertRaisesRegex(Invalid, "must be #ouzel"):
            validate(self.config, self.secrets)
        # A ship channel may not be a standard fleet channel.
        self.config["captains"][0].pop("channel")
        self.config["slug"] = "ex"
        self.config["captains"][1] = {"id": "ex-command", "name": "Command"}
        with self.assertRaisesRegex(Invalid, "named like a standard fleet channel"):
            validate(self.config, {**self.secrets, "ircPasswords": {"atlas": "x" * 20, "ouzel": "x" * 20,
                                                                     "ex-command": "x" * 20}})

    def test_a_fleet_without_officer_names_keeps_its_prefixed_names(self):
        cfg = validate(*fixture_legacy())
        self.assertEqual(cfg["officerNames"], "prefixed")
        self.assertEqual([(person["account"], person["channel"]) for person in cfg["members"]],
                         [("example-atlas", "#example-fleet-starbase"), ("example-ouzel", "#example-fleet-ouzel")])
        records = fleet_records.roster(cfg)
        self.assertEqual((records["rearAdmiral"]["name"], records["captains"][0]["name"]), ("Atlas", "example-ouzel"))
        with self.assertRaisesRegex(Invalid, "officerNames"):
            validate({**fixture_legacy()[0], "officerNames": "fleet"}, fixture_legacy()[1])

    def test_crew_names_are_unique_in_the_fleet_and_never_an_officers(self):
        cfg = validate(self.config, self.secrets)
        crew = [(worker["id"], worker["name"], worker["slot"], worker["named"]) for worker in cfg["members"][1]["crew"]]
        self.assertEqual(crew, [("rigel", "Rigel", "claude-1", True), ("deneb", "Deneb", "claude-2", True),
                                ("mira", "Mira", "codex-1", True), ("sirius", "Sirius", "codex-2", True)])
        plan = "\n".join(runtime.names_plan(cfg))
        self.assertIn("Captain Ouzel: ouzel, channel #ouzel", plan)
        self.assertIn("crew: Rigel (Claude 1, claude-opus-5-6); Deneb (Claude 2, claude-opus-5-6)", plan)
        for names, message in (({"claude-1": "rigel"}, "same name as captain ouzel's Rigel"),
                               ({"claude-1": "Ouzel"}, "has an officer's name"),
                               ({"claude-1": "ATLAS"}, "has an officer's name")):
            config = json.loads(json.dumps(self.config))
            config["captains"][1]["crewNames"].update(names)
            with self.subTest(names), self.assertRaisesRegex(Invalid, message):
                validate(config, self.secrets)
        # Slots without names of their own keep their slot names on every ship, as installed fleets do.
        for captain in self.config["captains"]:
            captain.pop("crewNames")
        cfg = validate(self.config, self.secrets)
        self.assertEqual([worker["name"] for worker in cfg["members"][2]["crew"]],
                         ["Claude 1", "Claude 2", "Codex 1", "Codex 2"])
        self.assertIn("Claude 1 (Claude 1, claude-opus-5-6) [slot name]", "\n".join(runtime.names_plan(cfg)))

    def test_a_new_captains_crew_are_named_in_a_plain_fleet(self):
        self.config["captains"][1].pop("crewNames")
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            paths = [work / "fleet.json", work / "fleet.secrets.json"]
            for path, value in zip(paths, (self.config, self.secrets), strict=True):
                path.write_text(json.dumps(value))
                path.chmod(0o600)
            # On a new VM the installer stops before anything else, dry run or not.
            for verb in ("plan", "prepare"):
                with self.subTest(verb), setup_stubs.empty_host(work), \
                        patch.object(runtime, "SESSIONS", work / "none"), \
                        self.assertRaisesRegex(Invalid, "Crew vireo claude-1, vireo claude-2, vireo codex-1, vireo codex-2 "
                                               "have no name"):
                    runtime.main([verb, *selection_args(verb, work), *map(str, paths), "false"])
        cfg = validate(self.config, self.secrets)
        # A captain installed with repositories keeps its crew as they are; a fleet installed with fleet-prefixed
        # names keeps its slot names.
        runtime.check_new_crew_named(cfg, {"captains": [{"id": "ouzel"}, {"id": "vireo"}],
                                           "repositories": [{"id": "project"}]})
        with self.assertRaisesRegex(Invalid, "vireo claude-1"):
            runtime.check_new_crew_named(cfg, {"captains": [{"id": "ouzel"}, {"id": "vireo"}]})
        runtime.check_new_crew_named(validate(*fixture_legacy()), {})

    def test_an_installed_crew_member_keeps_its_id_under_a_new_name_only_where_stargate_allows(self):
        self.config["usageGuard"] = {"enabled": False}
        self.config["captains"][0]["crewNames"] = {"claude-1": "Rigel"}
        self.config["captains"][0]["crewIds"] = {"claude-1": "claude-1"}
        cfg = validate(self.config, self.secrets)
        worker = cfg["members"][1]["crew"][0]
        self.assertEqual((worker["id"], worker["name"], worker["agent"]), ("claude-1", "Rigel", "ouzel-crew-claude-1"))
        cfg["stargate"]["ref"] = "c" * 40
        with self.assertRaisesRegex(Invalid, "requires a crew member's name to match its ID"):
            require_feature(cfg, Path("/nonexistent"), "crew_names_free")
        with feature("crew_names_free", True):
            require_feature(cfg, Path("/nonexistent"), "crew_names_free")
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            paths = [work / "fleet.json", work / "fleet.secrets.json"]
            for path, value in zip(paths, (self.config, self.secrets), strict=True):
                path.write_text(json.dumps(value))
                path.chmod(0o600)
            ref = validate(self.config, self.secrets)["stargate"]["ref"]

            def plan():
                with patch.object(runtime, "ETC", work / "etc"), patch.object(runtime, "STATE", work / "state"), \
                        patch.object(runtime, "SESSIONS", work / "none"), patch.object(runtime, "APP", work / "app"), \
                        patch.object(runtime, "check_new_crew_named"), \
                        patch.object(runtime.stargate_source_tools, "stage_stargate", return_value=StagedStargate(
                            runtime.STARGATE_REPO, ref, work / "staged")), \
                        patch.object(runtime, "require_stargate_capabilities", side_effect=lambda cfg, source:
                                     require_feature(cfg, source, "crew_names_free")), contextlib.redirect_stdout(io.StringIO()):
                    fixture.run_plan([*map(str, paths), "false"])

            team = work / "staged/src/coordination/crew/team.ts"
            team.parent.mkdir(parents=True)
            team.write_text("throw new Error('Agent IDs must match assigned names')\n")
            with self.assertRaisesRegex(Invalid, "requires a crew member's name to match its ID"):
                plan()
            team.write_text("export {}\n")
            plan()
        self.config["captains"][0]["crewIds"] = {"claude-9": "x"}
        with self.assertRaisesRegex(Invalid, "crewIds may give only enabled crew slots"):
            validate(self.config, self.secrets)

    def test_installed_crew_keep_their_ids_under_names_unique_in_the_fleet(self):
        # Three ships whose crew were installed under their slot names, so that every ship has a claude-1, then
        # named by rename-officers --crew-names: each member keeps its installed ID (crewIds) under its new name.
        # It is the names that are unique in the fleet; an ID is unique only in its captain's crew.
        slots = ["claude-1", "claude-2", "codex-1", "codex-2"]
        crews = {"draco": ["Kestrel", "Heron", "Wren", "Finch"], "cygnus": ["Osprey", "Plover", "Linnet", "Swift"],
                 "pavo": ["Merlin", "Egret", "Robin", "Siskin"]}
        self.config["captains"] = [{"id": captain, "name": captain.title(),
                                    "crewNames": dict(zip(slots, names, strict=True)),
                                    "crewIds": {slot: slot for slot in slots}} for captain, names in crews.items()]
        secrets = {**self.secrets, "ircPasswords": {name: "fixture-password" for name in ("atlas", *crews)}}
        cfg = validate(self.config, secrets)
        for person, names in zip(cfg["members"][1:], crews.values(), strict=True):
            self.assertEqual([(worker["id"], worker["name"]) for worker in person["crew"]],
                             list(zip(slots, names, strict=True)))
            # What the fleet renders keys every crew member by its ID and shows its name: Stargate's team, the
            # worktrees, the native agents, the captain's roster and the crew member's own instructions.
            home = Path("/var/lib/subspace-fleet/agents") / person["id"]
            options = runtime.crew_options(cfg, person, home, 4097, "ses_fixture")
            team = options["team"]
            self.assertEqual([(member["id"], member["name"], member["agent"]) for member in team["crew"]],
                             [(slot, name, f"{person['id']}-crew-{slot}") for slot, name in zip(slots, names)])
            self.assertEqual(stargate_team_problems(team), [])
            clash = [dict(team["crew"][0], name="codex-1"), *team["crew"][1:]]
            self.assertEqual(stargate_team_problems({**team, "crew": clash}), ["codex-1"])
            self.assertEqual(options["worktrees"], {slot: f"{home}/worktrees/{slot}/project" for slot in slots})
            documents = roles.role_documents(cfg, person, None, home)
            self.assertIn(f"- {names[0]} (`claude-1`, Claude family, slot claude-1", documents["instructions"])
            self.assertEqual(sorted(documents["crew"]), slots)
            self.assertIn(names[0], documents["crew"]["claude-1"])
        self.assertIn("Captain Pavo: pavo, channel #pavo\n    crew: Merlin (Claude 1, claude-opus-5-6, ID claude-1); ",
                      "\n".join(runtime.names_plan(cfg)))
        # A name on two ships is refused, naming both, as is an officer's name.
        for captain, slot, name, message in (
                (2, "codex-2", "heron", "Crew member heron of captain pavo has the same name as captain draco's "
                                        "Heron, ignoring case"),
                (1, "claude-1", "Pavo", "Crew member Pavo of captain cygnus has an officer's name \\(pavo\\)")):
            config = json.loads(json.dumps(self.config))
            config["captains"][captain]["crewNames"][slot] = name
            with self.subTest(name), self.assertRaisesRegex(Invalid, message):
                validate(config, secrets)
        # In one captain's crew a name is no other member's name or ID, as Stargate's team requires.
        for name, message in (("Codex 1", "Codex 1 \\(claude-1\\) has the same name as the ID of Wren \\(codex-1\\)"),
                              ("heron", "Heron \\(claude-2\\) has the same name as heron \\(claude-1\\)"),
                              ("Draco", "Draco \\(claude-1\\) has the same name as captain draco's ID"),
                              ("All", "All \\(claude-1\\) has the same name as the alias all")):
            config = json.loads(json.dumps(self.config))
            config["captains"][0]["crewNames"]["claude-1"] = name
            with self.subTest(name), self.assertRaisesRegex(Invalid, f"Captain draco's crew member {message}"):
                validate(config, secrets)

    def test_records_accept_either_standard_ship_channel(self):
        cfg = validate(self.config, self.secrets)
        records = fleet_records.roster(cfg)
        records["captains"][0]["channel"] = "#vireo"
        with self.assertRaisesRegex(fleet_records.Refused, "standard ship channel: #ouzel"):
            fleet_records.check(cfg["slug"], records)

    def test_a_prefixed_fleet_is_renamed_in_place_in_the_api(self):
        legacy, secrets = fixture_legacy()
        legacy["api"] = {"url": "http://127.0.0.1:3000"}
        api = fixture.Subspace()
        cfg = validate(legacy, {**secrets, "apiToken": "header.payload.admin"})
        fleet_records.register(api.call, fleet_records.fleet_fields(cfg), fleet_records.roster(cfg), lambda _: None)
        ids = sorted(row["userId"] for row in api.agents.values())
        renames = [{"old": "example-atlas", "name": "atlas", "nick": "atlas", "channel": None},
                   {"old": "example-ouzel", "name": "ouzel", "nick": "ouzel",
                    "channel": ("#example-fleet-ouzel", "#ouzel")}]
        said = []
        self.assertEqual(fleet_records.rename(api.call, "example-fleet", renames, said.append), 3)
        self.assertEqual(api.summary()["agents"], [("atlas", "rearAdmiral", "atlas", None, True),
                                                   ("ouzel", "captain", "ouzel", "Ouzel", True)])
        self.assertEqual(api.summary()["ships"], [("Ouzel", "#ouzel")])
        self.assertEqual(sorted(row["userId"] for row in api.agents.values()), ids)
        # A re-run after a partial failure finds the renamed records and writes nothing.
        self.assertEqual(fleet_records.rename(api.call, "example-fleet", renames, said.append), 0)
        # A name another fleet's agent holds is refused, naming it.
        other = fleet_records.taken_names(
            [{"name": "vireo", "ircNick": "vireo", "fleet": "other-fleet", "isActive": True}], "example-fleet",
            [("vireo", "vireo", {"vireo"}), ("ouzel", "ouzel", {"ouzel"})])
        self.assertEqual(other, ["vireo is taken in the Subspace API: agent vireo of fleet other-fleet has it"])


def fixture_legacy():
    """The example as subspace-setup installed it before plain names, with its officers' passwords."""
    config = fixture.legacy_names(json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text()))
    config["irc"]["auth"] = "password"
    return config, officer_secrets()


class PeerMergeAuthorsTests(unittest.TestCase):
    def setUp(self):
        self.config = example_config()
        self.config["repositories"] = [
            {"id": repo, "url": f"https://github.com/example/{repo}.git"}
            for repo in ("project", "library", "other")
        ]
        self.config["captains"] += [{"id": name, "name": name.title(), "account": f"example-{name}"}
                                    for name in ("lark", "vireo")]
        for i, officer in enumerate([self.config["rearAdmiral"], *self.config["captains"]], start=1):
            officer["githubApp"] = {"appId": i, "installationId": i + 10, "botId": i + 20,
                                    "clientId": f"fixture-{i}", "botLogin": f"{officer['id'].title()}-app[bot]"}
        self.config["captains"][-1]["githubApp"]["contents"] = "read"
        self.policy = self.config["githubPolicy"] = {
            "captainMergeRepositories": ["example/project"],
            "captainMergeTargets": {"example/library": "integration"},
        }
        self.author = {"app": "remote-captain", "botUserId": 12345}

    def validate(self):
        return validate(self.config, officer_secrets("example-lark", "example-vireo"), check_files=False)

    def registry(self):
        cfg = self.validate()
        homes = {person["id"]: Path("/fixture") / person["id"] for person in cfg["members"]}
        with patch.object(runtime, "write") as write:
            runtime.configure_github_officer_tools(cfg, stargate_features(cfg), homes)
        return json.loads(write.call_args_list[0].args[1])

    def test_only_merge_enabled_captains_and_repos_get_remote_authors(self):
        before = self.registry()
        self.policy["peerMergeAuthors"] = {"EXAMPLE/PROJECT": [self.author], "example/library": [self.author]}
        after = self.registry()
        for captain in ("ss-ouzel", "ss-lark"):
            for repo in ("project", "library"):
                before[captain]["repos"][repo]["trustedRemoteAuthors"] = [self.author]
        self.assertEqual(after, before)

    def test_engineer_publication_is_separate_from_captain_merge_access(self):
        repo = "example/deployment"
        url = f"https://github.com/{repo}.git"
        self.config["repositories"].append({"id": "site", "url": url, "private": True})
        self.config["engineer"] = {
            "enabled": True, "account": "example-engineer", "deploymentRepository": url,
            "update": {"loadForgeApp": True, "forgeRepositories": [repo], "publicationFleet": "example"},
        }
        self.assertNotIn("mergeTarget", self.registry()["ss-ouzel"]["repos"]["site"])
        self.policy["captainMergeTargets"][repo] = "main"
        self.assertNotIn("trustedRemoteAuthors", self.registry()["ss-ouzel"]["repos"]["site"])
        author = {"app": "example-engineer", "botUserId": 45678}
        self.policy["peerMergeAuthors"] = {repo: [author]}
        registry = self.registry()
        repos = registry["ss-ouzel"]["repos"]
        self.assertEqual(repos["site"]["mergeTarget"], {"base": "main", "checkout": "/fixture/ouzel/workspace/site"})
        self.assertEqual(repos["site"]["trustedRemoteAuthors"], [author])
        self.assertNotIn("trustedRemoteAuthors", repos["project"])
        self.assertNotIn("mergeTarget", registry["ss-vireo"]["repos"]["site"])

    def test_missing_and_empty_settings_render_identically(self):
        before = self.registry()
        for empty in ({}, {"example/project": []}):
            with self.subTest(empty=empty):
                self.policy["peerMergeAuthors"] = empty
                self.assertEqual(self.registry(), before)
                self.assertNotIn("peerMergeAuthors", self.validate())

    def test_adapter_feature_needs_both_registry_field_and_policy_wiring(self):
        path = Path("plugins/opencode/github/local-app.ts")
        field = "trustedRemoteAuthors: Schema.optionalKey(Schema.Unknown)"
        wiring = "policy.trustedRemoteAuthors = {"
        for contents, supported in (("", False), (field, False), (wiring, False), (field + wiring, True)):
            with self.subTest(contents=contents):
                features = setup_stubs.real_features(Path("/fixture"), files=lambda _: [path],
                                                     read=lambda *_: {path: contents})
                self.assertEqual(features.has("peer_merge_authors"), supported)

    def test_invalid_remote_author_policies_are_refused(self):
        cases = [
            ({"example/*": [self.author]}, "must name configured GitHub repositories"),
            ({"example/other": [self.author]}, "enabled for captain merges"),
            ({"example/project": [], "EXAMPLE/PROJECT": []}, "each repository once"),
        ]
        lists = [
            ([self.author, {**self.author, "botUserId": 12346}], "unique"),
            ([self.author, {**self.author, "app": "other-captain"}], "unique"),
            ([{**self.author, "app": "remote-captain[bot]"}], "lowercase GitHub App slug"),
            ([{**self.author, "app": "Remote-Captain"}], "lowercase GitHub App slug"),
            ([{**self.author, "app": "ouzel-app"}], "local officer"),
            ([{**self.author, "app": "atlas-app"}], "local officer"),
            ([{**self.author, "botUserId": 21}], "local officer"),
            ([{**self.author, "botUserId": 22}], "local officer"),
            ([{**self.author, "extra": True}], "unknown field"),
            ([{"app": "remote-captain"}], "missing a required field"),
            ([{"app": f"remote-{i}", "botUserId": i + 1} for i in range(21)], "at most 20"),
        ]
        lists += [([{**self.author, "botUserId": value}], "positive safe integer")
                  for value in ("12345", 1.5, True, 0, -1, 2**53)]
        cases += [({"example/project": entries}, error) for entries, error in lists]
        for policy, error in cases:
            with self.subTest(policy=policy), self.assertRaisesRegex(Invalid, error):
                self.policy["peerMergeAuthors"] = policy
                self.validate()


class RepositoryAccessTests(setup_stubs.OfflineStargateTest):
    """A repository the installer would clone as public must be readable without credentials."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"},
                                  {"id": "library", "url": "https://github.com/example/library.git"}]
        (self.work / "fleet.json").write_text(json.dumps(config))
        (self.work / "fleet.json").chmod(0o600)
        (self.work / "fleet.secrets.json").write_text(json.dumps(officer_secrets()))
        (self.work / "fleet.secrets.json").chmod(0o600)

    def main(self, verb, readable, *options):
        output = io.StringIO()
        (self.work / "stage").mkdir(exist_ok=True)
        with setup_stubs.empty_host(self.work), \
                patch.object(runtime, "readable_without_credentials", side_effect=readable) as check, \
                patch.object(runtime, "require_officer_tool_sources"), contextlib.redirect_stdout(output):
            runtime.main([verb, *options, *selection_args(verb, self.work), str(self.work / "fleet.json"),
                          str(self.work / "fleet.secrets.json"), "false"])
        return output.getvalue(), [call.args[0] for call in check.call_args_list]

    def test_an_offline_plan_reaches_nothing_and_names_what_it_leaves_to_the_real_run(self):
        # The Engineer's pair plan has no network: an unprobed repository is unverified, not unreadable, Fleet Audit
        # on a remote IRC server is not probed, and Stargate comes only from the supplied checkout.
        config = json.loads((self.work / "fleet.json").read_text())
        config["irc"]["fleetAudit"] = True
        (self.work / "fleet.json").write_text(json.dumps(config))
        checkout = self.work / "stargate-checkout"
        checkout.mkdir()

        def imported(repo, ref, source, target):
            self.assertEqual(source, checkout)
            return setup_stubs.staged_files(runtime)(repo, ref, target)

        with patch.object(runtime.stargate_source_tools, "import_checkout", side_effect=imported), \
                patch.object(runtime, "check_remote_audit", side_effect=AssertionError("probed Fleet Audit")):
            text, probed = self.main("plan", AssertionError("probed a repository"), "--offline",
                                     "--stargate-checkout", str(checkout))
        self.assertEqual(probed, [])
        self.assertIn("Not verified offline: Fleet Audit's channel modes on irc.example.com. The real run checks "
                      "before it changes anything.", text)
        self.assertIn("Not verified offline: whether Git can read project, library without credentials. "
                      "The real run checks before it changes anything.", text)
        self.assertNotIn("Git cannot read", text)
        with self.assertRaisesRegex(Invalid, "An offline plan needs --stargate-checkout"):
            self.main("plan", AssertionError("probed a repository"), "--offline")
        import engineer_pair
        with self.assertRaisesRegex(Invalid, "cannot write --plan-result"):
            self.main("plan", AssertionError("probed a repository"), "--offline", "--stargate-checkout",
                      str(checkout), "--plan-result", str(self.work / "fleet.json"))
        self.assertEqual(json.loads((self.work / "fleet.json").read_text()), config)
        self.assertIn("--offline", map(str, engineer_pair._plan_command()))
        self.assertNotIn("--offline", map(str, engineer_pair._plan_command(offline=False)))

    def test_pair_fixture_defers_host_credentials_only_inside_an_isolated_offline_plan(self):
        import engineer_pair_stage
        checkout = self.work / "stargate-checkout"
        checkout.mkdir()
        config = json.loads((self.work / "fleet.json").read_text())
        config["sites"] = [{"name": "sessions", "hosts": ["sessions.example.com"], "address": "10.1.2.3",
                            "upstream": "agentsview", "certificate": "fleet.crt", "key": "fleet.key",
                            "allow": ["10.1.2.4/32"]}]
        (self.work / "fleet.json").write_text(json.dumps(config))
        args = ["--no-systemd", "--stargate-checkout", str(checkout)]
        marker = self.work / "pair"

        def imported(repo, ref, source, target):
            return setup_stubs.staged_files(runtime)(repo, ref, target)

        with patch.object(engineer_pair_stage, "PAIR_MARKER", marker), \
                patch.object(runtime.stargate_source_tools, "import_checkout", side_effect=imported), \
                patch.object(runtime, "host_inputs", side_effect=AssertionError("read host credentials")):
            with self.assertRaisesRegex(Invalid, "--fixture-host"):
                self.main("plan", None, *args, "--offline", "--fixture-host")
            marker.mkdir()
            with self.assertRaisesRegex(Invalid, "--fixture-host"):
                self.main("plan", None, *args, "--fixture-host")
            with self.assertRaisesRegex(Invalid, "--fixture-host"):
                self.main("plan", None, *args[1:], "--offline", "--fixture-host")
            with self.assertRaisesRegex(Invalid, "--fixture-host"):
                self.main("plan", None, *args, "--offline", "--fixture-host", "--secrets-dir", str(self.work))
            with patch.object(runtime.web, "check_listeners") as listeners, \
                    patch.object(runtime, "snapshot_file_inputs") as snapshot:
                with self.assertRaisesRegex(AssertionError, "read host credentials"):
                    self.main("plan", None, *args, "--offline")
                listeners.assert_called_once()
                snapshot.assert_called_once()
            text, probed = self.main("plan", None, *args, "--offline", "--fixture-host",
                                     "--installed", str(self.work / "fleet.json"))
            self.assertIn("Not verified in the pair sandbox", text)
            self.assertIn("sessions.example.com", text)
            self.assertEqual(probed, [])
            config["sites"][0]["address"] = "0.0.0.0"
            (self.work / "fleet.json").write_text(json.dumps(config))
            with self.assertRaisesRegex(Invalid, "every address"):
                self.main("plan", None, *args, "--offline", "--fixture-host")

    def test_a_plan_given_an_installed_fleet_validates_as_the_upgrade_from_it(self):
        # Sol P1: the Engineer's pair plan is the upgrade from the synthetic installed fleet it passes, never the
        # host's, so its validation sees the defaults the comparison saw.
        checkout = self.work / "stargate-checkout"
        checkout.mkdir()
        installed = self.work / "installed.json"
        snapshot = json.loads((self.work / "fleet.json").read_text())
        snapshot["irc"]["fleetAudit"] = False
        installed.write_text(json.dumps(snapshot))
        installed.chmod(0o600)
        seen = []
        real = runtime.validate

        def validate(config, private, *args, **kwargs):
            seen.append(kwargs.get("installed"))
            return real(config, private, *args, **kwargs)

        def imported(repo, ref, source, target):
            return setup_stubs.staged_files(runtime)(repo, ref, target)

        with patch.object(runtime.stargate_source_tools, "import_checkout", side_effect=imported), \
                patch.object(runtime, "validate", side_effect=validate):
            self.main("plan", AssertionError("probed a repository"), "--offline", "--stargate-checkout",
                      str(checkout), "--installed", str(installed))
        self.assertEqual(seen[0], snapshot)
        installed.unlink()
        with self.assertRaisesRegex(Invalid, "given with --installed does not exist"):
            self.main("plan", AssertionError("probed a repository"), "--offline", "--stargate-checkout",
                      str(checkout), "--installed", str(installed))

    def test_the_dry_run_and_the_real_run_both_stop_before_cloning_and_say_how_to_go_on(self):
        private = lambda url: "library" not in url  # noqa: E731
        for verb in ("plan", "prepare"):
            with self.subTest(verb), self.assertRaisesRegex(Invalid, "Git cannot read library without credentials") \
                    as refused:
                self.main(verb, private)
            message = str(refused.exception)
            self.assertIn("install without them now", message)
            self.assertIn("subspace-setup --repositories with the others, or '' for none", message)
            self.assertIn("'Add private repositories later'", message)
        self.assertFalse((self.work / "stage/fleet.json").exists())
        text, checked = self.main("plan", lambda url: True)
        self.assertEqual(checked, ["https://github.com/example/project.git", "https://github.com/example/library.git"])
        self.assertNotIn("Git cannot read", text)
        # On a remote IRC server the officers create the standard channels by joining: nothing to register first.
        self.assertIn("the officers create them by joining, so they need no registration", text)
        self.assertNotIn("Register them on the IRC server", text)
        # An installed repository is not checked again.
        (self.work / "etc").mkdir()
        (self.work / "etc/repository-sources.json").write_text(json.dumps(
            {"library": {"url": "https://github.com/example/library.git", "private": False}}))
        (self.work / "etc/repository-sources.json").chmod(0o600)
        _, checked = self.main("plan", private)
        self.assertEqual(checked, ["https://github.com/example/project.git"])

    def test_peer_merge_plan_requires_a_capable_adapter_and_names_the_apps(self):
        path = self.work / "fleet.json"
        config = json.loads(path.read_text())
        config["usageGuard"] = {"enabled": False}
        config["githubPolicy"] = {
            "captainMergeRepositories": ["example/project"],
            "peerMergeAuthors": {"example/project": [{"app": "remote-captain", "botUserId": 12345}]},
        }
        path.write_text(json.dumps(config))
        with patch.object(runtime, "require_stargate_capabilities", runtime.require_stargate_features):
            with feature("peer_merge_authors", False), self.assertRaisesRegex(Invalid, "trustedRemoteAuthors support"):
                self.main("plan", lambda url: True)
            with feature("peer_merge_authors", True):
                text, _ = self.main("plan", lambda url: True)
        self.assertIn("Trusted remote captain Apps for example/project: remote-captain.", text)

    RULE = ("Captain squash merges: a captain can merge only another captain's pull request, or one from a trusted "
            "App in githubPolicy.peerMergeAuthors. Stargate no longer checks for a human approval, so require reviews "
            "in GitHub's branch rules if a person must approve.")

    def test_the_plan_tells_the_operator_the_selected_stargate_s_merge_rule_once(self):
        path = self.work / "fleet.json"
        config = json.loads(path.read_text())
        config["usageGuard"] = {"enabled": False}
        config["repositories"].append({"id": "site", "url": "https://github.com/example/site.git"})
        config["githubPolicy"] = {"captainMergeRepositories": ["example/project"],
                                  "captainMergeTargets": {"example/site": "main"}}
        path.write_text(json.dumps(config))
        enabled = ["Captain squash merges enabled for example/project. Each captain needs a GitHub App with Contents "
                   "write.",
                   "Captain squash merges enabled for example/site into main. Each captain needs a GitHub App with "
                   "Contents write."]
        ignored = ("Captain squash merges for example/site into main are configured, but this Stargate ignores "
                   "captainMergeTargets, so captains cannot merge there.")
        cases = {  # name: (features, lines)
            "v0.58 (merge_target and peer_merge)": ({"merge_target": True, "peer_merge": True}, [*enabled, self.RULE]),
            "merge_target only": ({"merge_target": True, "peer_merge": False}, enabled),
            "v0.57 (neither)": ({"merge_target": False, "peer_merge": False}, [enabled[0], ignored]),
        }
        for name, (features, lines) in cases.items():
            with self.subTest(name), feature("merge_target", features["merge_target"]), \
                    feature("peer_merge", features["peer_merge"]):
                text, _ = self.main("plan", lambda url: True)
                self.assertEqual([line for line in text.splitlines() if line.startswith("Captain squash merges")],
                                 lines)

    def test_a_real_run_says_the_peer_merge_rule_once_the_stargate_is_known(self):
        """install_prepare, as install.sh install, upgrade and guided setup's prepare-stargate run it, prints the rule
        alone, only for a fleet whose captains merge and a selected Stargate with peer_merge; a restore doesn't."""
        merging = {"captainMergeRepositories": ["example/project"], "captainMergeTargets": {"example/site": "main"}}

        class Stop(Exception):
            pass

        def prepared(cfg, features, *, read_only=False, restore=None):
            options = SimpleNamespace(read_only=read_only, reapply=bool(restore), restore=restore,
                                      payload_manifest=Path("/payload.sha256"), stage=Path("/stage"))
            checked = SimpleNamespace(cfg=cfg, features=features, inputs=object(), config={}, private={})
            output = io.StringIO()
            with patch.object(runtime, "checked_install", return_value=checked), \
                    patch.object(runtime.engineer_admission, "close_on_failure",
                                 return_value=contextlib.nullcontext()), \
                    patch.object(runtime.stargate_source_tools, "file_digest", return_value="a" * 64), \
                    patch("install_restore.check", return_value={"stargate": {}}), \
                    patch.object(runtime, "write_prepare_stage", side_effect=Stop), \
                    contextlib.redirect_stdout(output), self.assertRaises(Stop):
                runtime.install_prepare(options)
            return output.getvalue().splitlines()

        none = {"captainMergeRepositories": [], "captainMergeTargets": {}}
        peers = stargate_with("merge_target", "peer_merge")
        cases = {  # name: (fleet, features, options, lines)
            "install.sh install or upgrade": (merging, peers, {}, [self.RULE]),
            "guided setup's prepare-stargate (read-only)": (merging, peers, {"read_only": True}, [self.RULE]),
            "a Stargate without peer_merge": (merging, stargate_with("merge_target"), {}, []),
            "a fleet without captain merges": (none, peers, {}, []),
            "a restore": (merging, peers, {"restore": Path("/restore.json")}, []),
        }
        for name, (fleet, features, options, lines) in cases.items():
            with self.subTest(name):
                self.assertEqual(prepared(fleet, features, **options), lines)

    def test_each_way_runs_one_step_that_says_the_rule(self):
        """Which runtime step each install.sh way runs: prepare says the rule (test above), plan says it (test
        before), and each way runs exactly one of them, or for a restore one that stays silent. A prepared apply
        follows its own prepare-stargate; guided setup runs either prepare-stargate or a dry run, never both."""
        def before(root):
            from install_restore_test import restore_file

            restore_file(root)
            (root / "input/baseline.json").write_text("{}\n")
            (root / "checkout").mkdir()
            (root / "prepared").mkdir()
            for name in ("fleet.json", "secrets.json"):
                (root / "prepared" / name).write_text("{}\n")

        fleet = ["--config", "<root>/input/fleet.json"]

        def finished(run):
            return run["code"] == 0 and run["stdout"].endswith("Fleet installation complete.\n")

        def published(run):
            # The fixture's prepared stage is not a full one: the run is followed until it publishes Stargate.
            return any(call[0] == "python3" and call[1].endswith("/runtime.py") and call[2:3] == ["publish-stargate"]
                       for call in run["calls"] if len(call) > 2)

        ways = {  # name: (arguments, the runtime steps that can print the rule, how far the run must get)
            "install": (["install", *fleet], [["prepare"]], finished),
            "upgrade": (["upgrade"], [["prepare"]], finished),
            "upgrade --reapply": (["upgrade", "--reapply"], [["prepare", "--reapply"]], finished),
            "install.sh --dry-run and guided setup's dry run": (
                ["upgrade", "--dry-run"], [["plan"]],
                lambda run: run["code"] == 0 and "Would install packages" in run["stdout"]),
            "guided setup's real run (prepare-stargate)": (
                ["prepare-stargate", "<root>/checkout", "<root>/out", *fleet, "--secrets",
                 "<root>/input/fleet.secrets.json", "--installed-baseline", "<root>/input/baseline.json"],
                [["prepare", "--read-only"]], lambda run: run["code"] == 0),
            "a prepared apply": (["apply-prepared", "<root>/prepared"], [], published),
            "a restore": (["upgrade", "--restore", "<root>/restore/restore.json"],
                          [["prepare", "--reapply", "--restore"]], finished),
        }
        for name, (arguments, steps, got_there) in ways.items():
            with self.subTest(name):
                run = install_trace.install_run(Path(__file__).resolve().parents[1], arguments=arguments,
                                                installed=True, before=before)
                found = [[call[2], *(option for option in ("--reapply", "--restore", "--read-only") if option in call)]
                         for call in run["calls"] if call[0] == "python3" and len(call) > 2
                         and call[1].endswith("/runtime.py") and call[2] in ("prepare", "plan")]
                self.assertEqual(found, steps)
                self.assertTrue(got_there(run), "the run stopped before it got past its rule step")

    def test_github_app_officer_wrapper_selects_shared_cli_and_keeps_checkout_policy(self):
        cfg = {
            "members": [{"id": "ouzel", "role": "captain", "delegatesCoding": True,
                         "githubApp": {"botLogin": "fixture[bot]"},
                         "mergeCheckouts": {"project": "example/actual-repo"}}],
            "repositories": {"project": {"url": "https://github.com/example/actual-repo.git"}},
            "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40},
        }
        home = self.work / "ouzel"
        with patch.object(runtime, "APP", self.work / "app"), patch.object(runtime, "ETC", self.work / "etc"), \
                patch.object(runtime, "write") as write:
            runtime.configure_github_officer_tools(cfg, stargate_features(cfg), {"ouzel": home})
        registry, command = [call.args for call in write.call_args_list]
        policy = json.loads(registry[1])["ss-ouzel"]
        self.assertFalse(policy["directPublication"])
        self.assertEqual(policy["repos"], {"project": {"owner": "example", "name": "actual-repo",
                                                     "mergeCheckout": str(home / "workspace/project")}})
        self.assertIn("scripts/github-officer.ts", command[1])
        self.assertIn("scripts/github-local-app.ts", command[1])
        self.assertEqual(command[2], 0o755)

        captain, = cfg["members"]
        del captain["mergeCheckouts"]
        captain["mergeTargets"] = {"project": "integration"}
        with patch.object(runtime, "APP", self.work / "app"), patch.object(runtime, "ETC", self.work / "etc"), \
                patch.object(runtime, "write") as write:
            runtime.configure_github_officer_tools(cfg, stargate_features(cfg), {"ouzel": home})
        registry = json.loads(write.call_args_list[0].args[1])
        self.assertEqual(registry["ss-ouzel"]["repos"]["project"], {
            "owner": "example", "name": "actual-repo",
            "mergeTarget": {"checkout": str(home / "workspace/project"), "base": "integration"},
        })

    def test_github_app_without_a_github_repository_has_no_officer_tool(self):
        config = example_config()
        config["repositories"] = [{"id": "project", "url": "https://git.example.test/team/project.git"}]
        cfg = validate(config, officer_secrets())
        captain = {
            **cfg["members"][1], "githubApp": {"botLogin": "fixture[bot]"},
            "harness": {"type": "claude-sdk", "family": "claude", "model": "fixture",
                        "effort": None, "permissions": None, "allowedTools": ["Read"]},
        }
        cfg["members"][1] = captain
        home = self.work / "ouzel"
        documents = roles.role_documents(cfg, captain, None, home)
        backend = runtime.claude_backend(cfg, stargate_features(cfg), captain, home / "workspace", documents)
        self.assertNotIn("github_officer", backend.get("mcpServers", {}))
        self.assertNotIn("GitHub repository operations", documents["instructions"])
        self.assertNotIn("subspace-github-officer", json.dumps(runtime.harness_permissions(cfg, stargate_features(cfg), captain)))
        with patch.object(runtime, "APP", self.work / "app"), patch.object(runtime, "ETC", self.work / "etc"), \
                patch.object(runtime, "write") as write:
            runtime.configure_github_officer_tools(cfg, stargate_features(cfg), {"ouzel": home})
        write.assert_not_called()

    def test_repository_refresh_policy_authorises_peer_before_minting_its_read_credential(self):
        policy = {"rearAdmiral": "atlas", "repositories": {
            "private": {"private": True, "url": "https://github.com/example/project.git"},
            "public": {"private": False, "url": "https://github.com/example/public.git"},
        }}
        with patch.object(runtime, "read_json", return_value=policy), \
                patch.object(runtime.pwd, "getpwnam", side_effect=lambda user: SimpleNamespace(
                    pw_uid=2001 if user == "ss-atlas" else 2006)), \
                patch("workspaces.private_credentials", return_value={"fixture": "bounded"}) as credentials:
            for tool, repo, uid in (("refresh_origin", "private", "2009"), ("shell", "private", "2001"),
                                    ("refresh_origin", "unconfigured", "2001")):
                with self.assertRaises(Invalid):
                    runtime.repository_refresh_policy(tool, repo, uid)
            read = runtime.repository_refresh_policy("read_origin_file", "private", "2001")
            public = runtime.repository_refresh_policy("refresh_origin", "public", "2001")
            credentials.assert_not_called()
            self.assertEqual(read["callerUid"], 2001)
            self.assertEqual(read["checkoutUid"], 2006)
            self.assertEqual(read["checkout"], f"{runtime.STATE}/references/atlas/private")
            self.assertEqual(read["gitRunner"], ["/usr/sbin/runuser", "-u", "ss-fleet-repos", "--"])
            self.assertEqual(public["expectedOrigin"], f"{runtime.STATE}/repositories/public.git")
            write = runtime.repository_refresh_policy("refresh_origin", "private", "2001")
            self.assertEqual(write["gitEnvironment"]["fixture"], "bounded")
            credentials.assert_called_once_with(runtime.APP / "lib/github_app.py",
                                               "https://github.com/example/project.git", "ss-atlas", timeout=18)

    def test_selected_officer_tools_are_checked_before_rendering(self):
        cfg = {
            "repositories": {"project": {"url": "https://git.example.test/team/project.git"}},
            "members": [{"githubApp": {"botLogin": "fixture[bot]"}}],
            "api": {"agentMcpUrl": "http://127.0.0.1:3001/mcp"},
            "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40},
        }
        with patch.object(runtime, "APP", self.work / "app"):
            source = stargate_path(cfg)
            scripts = source / "scripts"
            scripts.mkdir(parents=True)
            with self.assertRaisesRegex(Invalid, "lacks scripts/repo-refresh.ts"):
                officer_tools(cfg)
            (scripts / "repo-refresh.ts").touch()
            (scripts / "repo-refresh-host.ts").touch()
            with self.assertRaisesRegex(Invalid, "lacks scripts/officer-files.ts"):
                officer_tools(cfg)
            (scripts / "officer-files.ts").touch()
            (scripts / "officer-rest-files.ts").touch()
            (scripts / "markdown-preview.ts").touch()
            (scripts / "officer-stdio.ts").touch()
            contract = scripts / "officer-tools-contract.json"
            for capabilities in ({"files": 1, "refresh": 1, "preview": 1, "sandboxFiles": 1},
                                 {"files": 1, "refresh": 2, "preview": 1}):
                contract.write_text(json.dumps(capabilities))
                with self.assertRaisesRegex(Invalid, "incompatible officer tool interfaces"):
                    officer_tools(cfg)
            contract.write_text(json.dumps({"files": 1, "refresh": 2, "preview": 1, "sandboxFiles": 1}))
            officer_tools(cfg)
            cfg["repositories"]["project"]["url"] = "https://github.com/example/project.git"
            with self.assertRaisesRegex(Invalid, "lacks scripts/github-officer.ts"):
                officer_tools(cfg)

    def test_signed_crew_publication_requires_a_complete_installed_plugin(self):
        cfg = {
            "members": [{"signedPublicationRepos": {"project": "example/project"}}],
            "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40},
        }
        with patch.object(runtime, "APP", self.work / "app"):
            source = stargate_path(cfg) / "plugins/opencode/github"
            source.mkdir(parents=True)
            (source / "plugin.ts").write_text("createSignedCrewPlugin")
            (source / "local-app.ts").write_text("createCrewAdapter")
            with self.assertRaisesRegex(Invalid, "Signed crew publication requires a compatible Stargate"):
                officer_tools(cfg)

            (source / "package.json").write_text('{"name":"stargate-signed-github-publication"}')
            officer_tools(cfg)

            (source / "plugin.ts").write_text("publishCrewCommit")
            with self.assertRaisesRegex(Invalid, "Signed crew publication requires a compatible Stargate"):
                officer_tools(cfg)

    def test_no_officer_tools_needs_no_stargate_source(self):
        with patch.object(runtime.subprocess, "run") as git:
            officer_tools({})
            officer_tools({"members": [{"githubApp": {"botLogin": "fixture[bot]"}}]})
        git.assert_not_called()

    def test_issue_reply_dispatch_requires_the_selected_gateway_capability(self):
        cfg = {"irc": {"auditChannel": "#example-audit"}, "agentDispatch": {"enabled": True, "commentReplyWake": True},
               "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40}}
        with patch.object(runtime, "APP", self.work / "app"):
            contract = stargate_path(cfg) / "scripts/officer-tools-contract.json"
            contract.parent.mkdir(parents=True)
            contract.write_text("{}")
            with self.assertRaisesRegex(Invalid, "incompatible officer tool interfaces"):
                officer_tools(cfg)
            contract.write_text(json.dumps({"commentReplyDispatch": 1}))
            officer_tools(cfg)
            cfg["irc"]["auditChannel"] = None
            with self.assertRaisesRegex(Invalid, "incompatible officer tool interfaces"):
                officer_tools(cfg)
            contract.write_text(json.dumps({"commentReplyDispatch": 1, "commentReplyOptionalAudit": 1}))
            officer_tools(cfg)

    def test_explicit_http_previews_require_the_http_publisher_contract(self):
        cfg = {"mockupPreviews": {"enabled": True},
               "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40}}
        with patch.object(runtime, "APP", self.work / "app"):
            source = stargate_path(cfg)
            (source / "scripts").mkdir(parents=True)
            for path in runtime.mockups.SCRIPTS:
                (source / path).touch()
            contract = source / "scripts/officer-tools-contract.json"
            contract.write_text(json.dumps({"mockupPreviews": 1}))
            officer_tools(cfg)
            cfg["mockupPreviews"]["url"] = "https://previews.example.com"
            officer_tools(cfg)
            for origin in ("http://previews.example.com", "HTTP://PREVIEWS.EXAMPLE.COM"):
                cfg["mockupPreviews"]["url"] = origin
                with self.subTest(origin=origin), self.assertRaisesRegex(Invalid, "HTTPS origin or --preview-url tunnel"):
                    officer_tools(cfg)
            contract.write_text(json.dumps({"mockupPreviews": 1, "mockupPreviewsHttp": 1}))
            officer_tools(cfg)

    def test_enabled_teams_file_hosts_require_the_selected_gateway_capability(self):
        teams = {"attachmentFileHosts": ["contoso-my.sharepoint.com"]}
        cfg = {"integrations": {"teams": teams},
               "stargate": {"repo": "https://example.test/stargate.git", "ref": "a" * 40}}
        with patch.object(runtime, "APP", self.work / "app"):
            contract = stargate_path(cfg) / "scripts/officer-tools-contract.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(json.dumps({"files": 1, "sandboxFiles": 1}))
            with self.assertRaisesRegex(Invalid, "incompatible officer tool interfaces"):
                officer_tools(cfg)
            contract.write_text(json.dumps({"teamsAttachmentFiles": 1}))
            officer_tools(cfg)
            teams["attachmentFileHosts"] = []
            cfg.pop("stargate")
            officer_tools(cfg)

    def test_usage_guard_checks_the_published_pin_like_any_other_pin(self):
        cfg = {"usageGuard": {"enabled": True},
               "stargate": {"repo": runtime.STARGATE_REPO, "ref": runtime.STARGATE_REF}}
        with patch.object(runtime.subprocess, "run") as git:
            with self.assertRaisesRegex(runtime.Invalid, "Usage guard requires a newer Stargate"):
                require_feature(cfg, self.work, "usage_guard")
            git.assert_not_called()

    def test_the_check_asks_git_with_no_credentials_or_prompt(self):
        with patch.object(runtime.subprocess, "run", return_value=subprocess.CompletedProcess([], 128)) as run:
            self.assertFalse(readable_without_credentials("https://github.com/example/private.git"))
        command, environment = run.call_args.args[0], run.call_args.kwargs["env"]
        self.assertEqual(command, ["git", "-c", "credential.helper=", "ls-remote", "--heads", "--",
                                   "https://github.com/example/private.git"])
        self.assertEqual(environment["GIT_TERMINAL_PROMPT"], "0")
        with patch.object(runtime.subprocess, "run", side_effect=subprocess.TimeoutExpired("git", 30)):
            self.assertFalse(readable_without_credentials("https://github.com/example/slow.git"))


class OfficerModelTests(setup_stubs.OfflineStargateTest):
    """Captains default to Claude Opus 5.6 at xhigh effort and the rear admiral to Claude Fable 5.2 at high."""

    def config(self, harness=None):
        config = example_config()
        config["captains"].append({"id": "vireo", "name": "Vireo", "account": "example-vireo"})
        if harness is None:
            del config["harness"]
        else:
            config["harness"] = harness
        return config

    def harnesses(self, config):
        cfg = validate(config, officer_secrets("example-vireo"))
        return {person["id"]: (person["harness"]["family"], person["harness"]["model"], person["harness"]["effort"])
                for person in cfg["members"]}

    def test_each_role_has_its_default_and_the_example_names_it(self):
        defaults = {"atlas": ("claude", "claude-fable-5-2", "high"), "ouzel": ("claude", "claude-opus-5-6", "xhigh"),
                    "vireo": ("claude", "claude-opus-5-6", "xhigh")}
        self.assertEqual(self.harnesses(self.config()), defaults)
        self.assertEqual(self.harnesses(example_config() | {"captains": self.config()["captains"]}), defaults)
        cfg = validate(self.config(), officer_secrets("example-vireo"))
        self.assertEqual([runtime.harness_model(person["harness"]) for person in cfg["members"]],
                         ["claude-proxy/claude-fable-5-2#high", "claude-proxy/claude-opus-5-6#xhigh",
                          "claude-proxy/claude-opus-5-6#xhigh"])
        self.assertEqual(runtime.session_model(cfg["members"][1]["harness"]),
                         {"providerID": "claude-proxy", "id": "claude-opus-5-6", "variant": "xhigh"})
        self.assertEqual(runtime.models_line(cfg),
                         "Models: atlas on claude-fable-5-2 at high effort; ouzel and vireo on claude-opus-5-6 "
                         "at xhigh effort. The model proxy needs a claude account for them.")

    def test_the_fleet_then_the_role_then_the_officer_override_the_default(self):
        # A fleet-wide model, as fleets wrote before the role defaults, applies to both roles at the provider's
        # default effort: an effort belongs to the model it was set for.
        old = {"type": "opencode", "family": "codex", "model": "gpt-5.4"}
        self.assertEqual(set(self.harnesses(self.config(old)).values()), {("codex", "gpt-5.4", None)})
        roles = {"type": "opencode", "captain": {"family": "codex", "model": "gpt-6.2-sol", "effort": "high"},
                 "rearAdmiral": {"effort": "max"}}
        config = self.config(roles)
        config["captains"][1]["harness"] = {"model": "claude-sonnet-5-5", "family": "claude"}
        self.assertEqual(self.harnesses(config), {
            "atlas": ("claude", "claude-fable-5-2", "max"), "ouzel": ("codex", "gpt-6.2-sol", "high"),
            "vireo": ("claude", "claude-sonnet-5-5", None)})
        # The same model keeps its role's effort; a Claude Agent SDK captain takes it too.
        config["captains"][1].update(harness={"type": "claude-sdk", "model": "claude-opus-5-6"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        config["harness"] = {"type": "opencode"}
        self.assertEqual(self.harnesses(config)["vireo"], ("claude", "claude-opus-5-6", "xhigh"))

    def test_a_hand_written_model_goes_to_its_own_family_and_renders_as_before(self):
        # Before the role defaults every officer was Codex, so a harness that named only a model, as the old
        # default {"type":"opencode","model":"gpt-5.4"} did, ran it through openai-proxy. It still does, at the
        # provider's default effort, fleet-wide or on one officer.
        for harness in ({"type": "opencode", "model": "gpt-5.4"}, {"model": "gpt-6.2-sol"}):
            with self.subTest(harness):
                cfg = validate(self.config(harness), officer_secrets("example-vireo"))
                self.assertEqual({runtime.harness_model(person["harness"]) for person in cfg["members"]},
                                 {f"openai-proxy/{harness['model']}"})
                self.assertEqual({person["harness"]["effort"] for person in cfg["members"]}, {None})
        config = self.config()
        config["captains"][1]["harness"] = {"model": "gpt-6.2-sol"}
        config["rearAdmiral"]["harness"] = {"model": "claude-sonnet-5-5"}
        self.assertEqual(self.harnesses(config), {
            "atlas": ("claude", "claude-sonnet-5-5", None), "ouzel": ("claude", "claude-opus-5-6", "xhigh"),
            "vireo": ("codex", "gpt-6.2-sol", None)})
        # A harness that names only a family: codex runs its default as before; claude runs the role's Claude
        # default, which is what the role defaults to anyway, rather than claude-sonnet-5-5.
        self.assertEqual(set(self.harnesses(self.config({"family": "codex"})).values()), {("codex", "gpt-5.4", None)})
        self.assertEqual(self.harnesses(self.config({"family": "claude"}))["ouzel"], ("claude", "claude-opus-5-6", "xhigh"))
        # A model and a family that disagree are refused, whichever way round.
        for harness, family in (({"family": "claude", "model": "gpt-5.4"}, "claude"),
                                ({"family": "codex", "model": "claude-opus-5-5"}, "codex")):
            with self.subTest(harness), self.assertRaisesRegex(Invalid, f"does not belong to the {family} family"):
                self.harnesses(self.config(harness))

    def test_an_effort_the_harness_cannot_give_is_refused(self):
        cases = [
            ({"captain": {"family": "codex", "model": "gpt-5.4", "effort": "max"}},
             "'max' is not available for gpt-5.4 with the opencode harness, which offers low, medium, high, xhigh"),
            ({"captain": {"model": "claude-sonnet-4-6", "effort": "xhigh"}},
             "offers low, medium, high, max"),
            ({"captain": {"model": "claude-sonnet-4-5", "effort": "low"}}, "offers high, max"),
            # Dated IDs: the date is not a version, and the version-first spelling is read as such.
            ({"captain": {"model": "claude-3-7-sonnet-20250219", "effort": "xhigh"}}, "offers high, max"),
            ({"captain": {"model": "claude-opus-4-20250514", "effort": "xhigh"}}, "offers high, max"),
            ({"captain": {"model": "claude-sonnet-4-5-20250929", "effort": "medium"}}, "offers high, max"),
            ({"captain": {"model": "claude-opus-5-5#xhigh"}}, "give the model ID alone"),
            ({"captain": {"model": "claude-opus-5-5", "speed": "fast"}}, "harness.captain contains an unknown field"),
        ]
        for harness, message in cases:
            with self.subTest(harness), self.assertRaisesRegex(Invalid, re.escape(message)):
                self.harnesses(self.config({"type": "opencode", **harness}))
        self.assertEqual(self.harnesses(self.config({"captain": {"model": "claude-opus-4-5", "effort": "xhigh"}}))
                         ["ouzel"], ("claude", "claude-opus-4-5", "xhigh"))
        for model, effort in (("claude-opus-4-5-20251101", "xhigh"), ("claude-sonnet-4-5-20250929", "high"),
                              ("claude-opus-4-6", "max"), ("claude-opus-5-5", "max")):
            with self.subTest(model):
                self.assertEqual(self.harnesses(self.config({"captain": {"model": model, "effort": effort}}))["ouzel"],
                                 ("claude", model, effort))

    def test_open_code_references_round_trip_without_narrowing_officer_model_ids(self):
        for choice in ({"family": "codex", "model": "fixture/custom", "effort": None},
                       {"family": "codex", "model": "gpt-6.2-sol", "effort": "high"}):
            with self.subTest(choice=choice):
                self.assertEqual(runtime.parse_model_ref(runtime.model_ref(**choice), "fixture model"), choice)
                self.assertEqual(runtime.model_choice("opencode", **choice), tuple(choice.values()))
        with self.assertRaisesRegex(Invalid, "Reasoning effort '' is not available for the fixture model"):
            runtime.parse_model_ref("openai-proxy/gpt-6.2-sol#", "fixture model")

    def test_codex_extra_high_is_explicit_for_supported_models(self):
        for model in ("gpt-5.4", "gpt-6.2-sol"):
            with self.subTest(model):
                cfg = validate(self.config({"captain": {"model": model, "effort": "xhigh"}}),
                               officer_secrets("example-vireo"))
                self.assertEqual(cfg["members"][1]["harness"]["effort"], "xhigh")
                catalogue = runtime.model_provider(cfg, "codex", [model, "custom-review-model"])["models"]
                self.assertEqual(catalogue[model]["variants"],
                                 [{"id": effort, "settings": {"reasoningEffort": effort}}
                                  for effort in ("low", "medium", "high", "xhigh")])
                self.assertNotIn("variants", catalogue["custom-review-model"])

    def test_codex_sol_accepts_native_pdfs(self):
        cfg = validate(self.config(), officer_secrets("example-vireo"))
        catalogue = runtime.model_provider(cfg, "codex", ["gpt-6.2-sol", "gpt-5.4", "custom-model"])["models"]
        self.assertEqual(catalogue["gpt-6.2-sol"]["capabilities"]["input"], ["text", "image", "pdf"])
        self.assertEqual(catalogue["gpt-5.4"]["capabilities"]["input"], ["text", "image"])
        self.assertNotIn("capabilities", catalogue["custom-model"])

    def test_default_claude_officer_profiles_accept_native_pdfs(self):
        cfg = validate(self.config(), officer_secrets("example-vireo"))
        for member in cfg["members"]:
            harness = member["harness"]
            catalogue = runtime.model_provider(cfg, harness["family"], [harness["model"]])["models"]
            self.assertEqual(catalogue[harness["model"]]["capabilities"]["input"], ["text", "image", "pdf"])

    def test_newer_officer_models_declare_the_inputs_they_accept(self):
        cfg = validate(self.config(), officer_secrets("example-vireo"))
        for family, model, inputs in (("claude", "claude-opus-5-6", ["text", "image", "pdf"]),
                                      ("codex", "gpt-6.3-astra", ["text", "image"])):
            with self.subTest(model):
                entry = runtime.model_provider(cfg, family, [model])["models"][model]
                self.assertEqual(entry["capabilities"]["input"], inputs)

    def test_known_model_limits_set_the_expected_compaction_trigger(self):
        cfg = validate(self.config(), officer_secrets("example-vireo"))
        for family, models in (
            ("claude", {"claude-fable-5-2": (1_000_000, 750_000), "claude-opus-5-5": (1_000_000, 800_000),
                        "claude-opus-5-6": (1_000_000, 800_000)}),
            ("codex", {"gpt-6.2-sol": (1_050_000, 800_000)}),
        ):
            catalogue = runtime.model_provider(cfg, family, [*models, "custom-model"])["models"]
            for model, (context, compaction_threshold) in models.items():
                with self.subTest(model):
                    limit = catalogue[model]["limit"]
                    self.assertEqual(limit["context"], context)
                    window = min(limit["context"], limit["input"])
                    self.assertEqual(window - max(window * 15 // 100, 16_000), compaction_threshold)
            self.assertNotIn("limit", catalogue["custom-model"])

    def test_officers_whose_model_no_signed_in_account_serves_stop_both_runs(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        work = Path(temporary.name)
        (work / "fleet.json").write_text(json.dumps(self.config()))
        (work / "fleet.json").chmod(0o600)
        (work / "fleet.secrets.json").write_text(json.dumps(officer_secrets("example-vireo")))
        (work / "fleet.secrets.json").chmod(0o600)
        auth = work / "state/proxy/auth"

        def main(verb):
            output = io.StringIO()
            (work / "stage").mkdir(exist_ok=True)
            with setup_stubs.empty_host(work), contextlib.redirect_stdout(output):
                runtime.main([verb, *selection_args(verb, work), str(work / "fleet.json"),
                              str(work / "fleet.secrets.json"), "false"])
            return output.getvalue()

        # Before the first sign-in nothing is checked: the install comes first, then the sign-in.
        self.assertIn("The model proxy needs a claude account for them.", main("plan"))
        auth.mkdir(parents=True)
        (auth / "codex-someone@example.com-plus.json").write_text(json.dumps({"type": "codex", "access_token": "x"}))
        for verb in ("plan", "prepare"):
            with self.subTest(verb), self.assertRaises(Invalid) as refused:
                main(verb)
            message = str(refused.exception)
            self.assertIn("signed in to codex accounts only, which cannot serve claude-fable-5-2 (claude account) and "
                          "claude-opus-5-6 (claude account), the models of atlas, ouzel and vireo", message)
            self.assertIn("providers login claude", message)
            self.assertIn("--captain-model and --rear-admiral-model", message)
            self.assertNotIn("access_token", message)
        (auth / "claude-someone@example.com.json").write_text(json.dumps({"type": "claude"}))
        main("plan")
        # A model of another provider is the operator's to check.
        (auth / "claude-someone@example.com.json").unlink()
        config = self.config({"type": "opencode", "captain": {"family": "codex", "model": "kimi-k3"},
                              "rearAdmiral": {"family": "codex", "model": "gpt-5.4"}})
        (work / "fleet.json").write_text(json.dumps(config))
        self.assertIn("The model proxy needs a codex account for them.", main("plan"))


class IrcCertificateTests(setup_stubs.OfflineStargateTest):
    def test_the_remote_audit_identity_is_the_supplied_bundle_unless_rename_chooses_the_installed_one(self):
        irc = {"mode": "remote", "auth": "certificate", "host": "irc.example.com", "port": 6697,
               "auditChannel": "#fixture-audit"}
        cfg = {"irc": irc, "members": [{"id": "atlas", "account": "atlas"}]}
        checked = []

        def probe(*endpoint, client_pem):
            self.assertEqual(endpoint, ("irc.example.com", 6697, None, "#fixture-audit"))
            checked.append(Path(client_pem).read_text())

        with patch.object(runtime, "read_irc_bundle", return_value="current fixture certificate"), \
                patch.object(runtime.irc_accounts, "require_private_channel", side_effect=probe):
            runtime.check_remote_audit(cfg, runtime.audit_signer(cfg, {"atlas": "prepared fixture certificate"}, False))
            with self.assertRaisesRegex(runtime.Invalid, "Bind the rear admiral's IRC certificate"):
                runtime.audit_signer(cfg, {}, False)
            with patch.object(runtime, "installed_identity", return_value=cfg) as installed:
                runtime.check_remote_audit(cfg, runtime.audit_signer(cfg, {"atlas": "prepared fixture certificate"}, True))
            installed.assert_called_once_with(cfg)
        self.assertEqual(checked, ["prepared fixture certificate", "current fixture certificate"])

    def test_the_installed_audit_identity_needs_the_same_validated_server_and_officer(self):
        validated = runtime.validate(self.config, self.SECRETS, check_files=False)
        for change, accepted in ((lambda c: None, True), (lambda c: c["irc"].update(host="IRC.Example.com."), True),
                                 (lambda c: c["irc"].update(port=7000), False),
                                 (lambda c: c["rearAdmiral"].update(id="other"), False)):
            installed = json.loads(json.dumps(self.config))
            change(installed)
            with self.subTest(installed=installed), \
                    patch.object(runtime, "read_json", side_effect=[installed, self.SECRETS]):
                if accepted:
                    self.assertEqual(runtime.installed_identity(validated)["irc"]["host"], validated["irc"]["host"])
                else:
                    with self.assertRaisesRegex(Invalid, "another IRC server or as another officer"):
                        runtime.installed_identity(validated)

    """Officers sign in to a remote IRC server with a certificate each (SASL EXTERNAL) unless told otherwise."""

    SECRETS = {"proxyKey": "fixture-model-proxy-key"}

    def setUp(self):
        self.config = fixture.legacy_names(json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text()))
        self.config.update(mockupPreviews={"enabled": False}, impeccable=False)
        # The example names the default explicitly; these tests check the default itself.
        del self.config["irc"]["auth"]
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)

    def bundle(self, account="example-atlas"):
        return runtime.new_irc_bundle(account)

    def supply(self, agent_id, contents, mode=0o600):
        directory = self.work / "fleet.secrets" / agent_id
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        (self.work / "fleet.secrets").chmod(0o700)
        path = directory / runtime.IRC_CLIENT_PEM
        path.write_text(contents)
        path.chmod(mode)
        return path

    @staticmethod
    def split(bundle):
        """A generated bundle's certificate and its private key."""
        start = runtime.IRC_PEM_KEY.search(bundle).start()
        return bundle[:start], bundle[start:]

    def fingerprint(self, bundle):
        """Independently of the installer: SHA-256 over the first certificate's DER, as Ergo computes certfp."""
        first = bundle[:bundle.index("-----END CERTIFICATE-----") + len("-----END CERTIFICATE-----")]
        return hashlib.sha256(ssl.PEM_cert_to_DER_cert(first)).hexdigest()

    def test_a_remote_server_defaults_to_certificates_and_keeps_no_officer_password(self):
        cfg = validate(self.config, self.SECRETS)
        self.assertEqual(cfg["irc"]["auth"], "certificate")
        self.assertEqual(cfg["passwords"], {})
        officer_passwords = {"ircPasswords": {"example-ouzel": "fixture-password"}}
        with self.assertRaisesRegex(Invalid, "no IRC password for the rear admiral or a captain.*irc.auth to password"):
            validate(self.config, {**self.SECRETS, **officer_passwords})
        # Account names fold: a password under another spelling of an officer's account is still refused.
        with self.assertRaisesRegex(Invalid, "Remove their entries from ircPasswords"):
            validate(self.config, {**self.SECRETS, "ircPasswords": {"Example-Ouzel": "fixture-password"}})

    def test_the_example_files_are_an_installable_pair(self):
        # Quick start copies both files: remote IRC with certificates, so the secrets hold no officer password.
        root = Path(__file__).resolve().parents[1]
        cfg = validate(json.loads((root / "fleet.example.json").read_text()),
                       json.loads((root / "secrets.example.json").read_text()))
        self.assertEqual((cfg["irc"]["auth"], cfg["passwords"]), ("certificate", {}))
        # Every optional feature is off: no repositories (so no crew or pinned root), no Slack bot, no API.
        self.assertEqual((cfg["repositories"], cfg["api"], cfg["agentDispatch"]), ({}, None, None))
        self.assertFalse(any("slack" in person or "sessionRoot" in person or person["crew"]
                             for person in cfg["members"]))
        self.assertFalse(runtime.rear_root(cfg))

    def test_the_readmes_optional_settings_complete_the_example(self):
        root = Path(__file__).resolve().parents[1]
        readme = (root / "README.md").read_text()
        fragment = json.loads(re.search(r"### Optional settings\n.*?```json\n(.*?)```", readme, re.S).group(1))
        config = {**json.loads((root / "fleet.example.json").read_text()), **fragment}
        cfg = validate(config, json.loads((root / "secrets.example.json").read_text()))
        rear, ouzel = cfg["members"]
        self.assertEqual((rear["slack"]["appId"], ouzel["slack"]["appId"], ouzel["sessionRoot"]),
                         ("A0EXAMPLE01", "A0EXAMPLE02", "workspace"))
        self.assertEqual(cfg["repositoryNotes"]["project"]["tracker"],
                         "Example issues at https://tracker.example.com/project")
        self.assertEqual(cfg["irc"]["auth"], "certificate")
        self.assertTrue(runtime.rear_root(cfg))

    def test_passwords_remain_an_explicit_choice(self):
        self.config["irc"]["auth"] = "password"
        with self.assertRaisesRegex(Invalid, "Supply an IRC password"):
            validate(self.config, self.SECRETS)
        cfg = validate(self.config, officer_secrets())
        registration, environment = runtime.irc_agent(cfg, cfg["members"][1], {"directory": "/w"})
        self.assertEqual(registration["passwordEnv"], "IRC_OUZEL")
        self.assertNotIn("clientPemFile", registration)
        self.assertEqual(environment, {"IRC_OUZEL": "fixture-password"})
        self.assertEqual(runtime.irc_sign_in(cfg), ["Officers sign in to IRC with passwords (SASL PLAIN, irc.auth password)."])
        with self.assertRaisesRegex(Invalid, r"irc.auth \(certificate or password\)"):
            validate(dict(self.config, irc={**self.config["irc"], "auth": "external"}), officer_secrets())

    def test_the_managed_ergo_keeps_passwords(self):
        self.config["irc"] = {"mode": "local", "allowedAccounts": ["operator"],
                              "compose": {"operator": "ircop", "ref": "0" * 40}}
        secrets = {**officer_secrets(), "ircOperatorPassword": "fixture-operator-password"}
        self.assertEqual(validate(self.config, secrets)["irc"]["auth"], "password")
        self.config["irc"]["auth"] = "certificate"
        with self.assertRaisesRegex(Invalid, "need TLS"):
            validate(self.config, secrets)

    def test_the_gateway_registration_names_the_bundle_and_no_password(self):
        cfg = validate(self.config, self.SECRETS)
        for person in cfg["members"]:
            registration, environment = runtime.irc_agent(cfg, person, {"directory": "/w"})
            self.assertEqual(registration["clientPemFile"], f"{runtime.IRC_CERTS}/{person['id']}.pem")
            self.assertNotIn("passwordEnv", registration)
            self.assertEqual(environment, {})
            entry = runtime.irc_officer(cfg, stargate_features(cfg), person, registration)
            self.assertTrue(entry["server"]["tls"])
            runtime.check_sign_in(entry, entry["server"])
        # Stargate's rule: exactly one of the two, and a certificate only over TLS.
        both = {**registration, "passwordEnv": "IRC_OUZEL"}
        neither = {key: value for key, value in registration.items() if key != "clientPemFile"}
        for broken in (both, neither):
            with self.assertRaisesRegex(Invalid, "exactly one of a password and a client certificate"):
                runtime.check_sign_in(broken, {"tls": True})
        with self.assertRaisesRegex(Invalid, "needs TLS"):
            runtime.check_sign_in(registration, {"tls": False})

    def test_bundles_are_kept_and_owned_only_by_the_gateway_that_serves_the_officer(self):
        # Ouzel runs on the Claude Agent SDK, so its own Linux user runs its gateway.
        self.config["captains"][0].update(harness={"type": "claude-sdk", "family": "claude"},
                                          crew={"claude": {"count": 0}, "codex": {"count": 0}})
        cfg = validate(self.config, self.SECRETS)
        me = fixture.this_account()
        owners = {runtime.GATEWAY: me, "ss-ouzel": me}

        certs = self.work / "irc-certs"
        with patch.object(runtime, "IRC_CERTS", certs), patch.object(runtime, "STATE", self.work), \
                patch.object(runtime, "directory", lambda path, mode, *_: path.mkdir(mode=mode, exist_ok=True)), \
                patch.object(runtime.pwd, "getpwnam", side_effect=AssertionError("certificate ownership looked up passwd")):
            runtime.irc_certificates(cfg, owners)
            first = {path.name: path.read_text() for path in certs.iterdir()}
            self.assertEqual(set(first), {"atlas.pem", "ouzel.pem"})
            for name, bundle in first.items():
                info = (certs / name).stat()
                self.assertEqual((stat.S_IMODE(info.st_mode), info.st_uid), (0o600, os.getuid()))
                self.assertEqual(len(runtime.IRC_PEM_CERTIFICATE.findall(bundle)), 1)
                self.assertIsNotNone(runtime.IRC_PEM_KEY.search(bundle))
                self.assertNotIn("ENCRYPTED", bundle)
            # An upgrade keeps each officer's certificate, so its bound fingerprint stays valid.
            (self.work / "pending").unlink()
            runtime.irc_certificates(cfg, owners)
            self.assertEqual({path.name: path.read_text() for path in certs.iterdir()}, first)
            self.assertFalse((self.work / "pending").exists())
            # A bundle that is not a certificate and its key stops the render rather than reaching Stargate.
            (certs / "atlas.pem").write_text(self.split(first["ouzel.pem"])[0])
            with self.assertRaisesRegex(Invalid, "certificate and its unencrypted private key"):
                runtime.irc_certificates(cfg, owners)

    def test_an_operator_can_bring_existing_bundles(self):
        cfg = validate(self.config, self.SECRETS)
        supplied = self.bundle("example-ouzel")
        self.supply("ouzel", supplied)
        self.assertEqual(runtime.irc_bundles(cfg, self.work / "fleet.secrets"), {"ouzel": supplied})
        # Passwords need no bundle, so none is read.
        self.assertEqual(runtime.irc_bundles(validate(example_config(), officer_secrets()), self.work / "fleet.secrets"), {})
        # Only owner-only files, and only a certificate with its own key, as Stargate requires.
        self.supply("ouzel", supplied, 0o640)
        with self.assertRaisesRegex(Invalid, "owner-only"):
            runtime.irc_bundles(cfg, self.work / "fleet.secrets")
        other = self.bundle("example-atlas")
        certificate, _ = self.split(supplied)
        _, key = self.split(other)
        self.supply("ouzel", certificate + key)
        with self.assertRaisesRegex(Invalid, "does not match an unencrypted private key"):
            runtime.irc_bundles(cfg, self.work / "fleet.secrets")
        self.supply("ouzel", certificate)
        with self.assertRaisesRegex(Invalid, "certificate and its unencrypted private key"):
            runtime.irc_bundles(cfg, self.work / "fleet.secrets")

    def test_the_readmes_move_from_passwords_to_certificates_works_in_its_order(self):
        config, secrets = self.work / "fleet.json", self.work / "fleet.secrets.json"
        config.write_text(json.dumps(self.config))

        def dry_run():
            secrets.chmod(0o600)
            output = io.StringIO()
            with patch.object(runtime, "IRC_CERTS", self.work / "installed"), contextlib.redirect_stdout(output):
                fixture.run_plan([str(config), str(secrets), "false", "--secrets-dir", str(self.work / "fleet.secrets")])
            return output.getvalue()
        # An installed remote fleet's secrets still hold the officers' passwords: even the dry run is refused.
        secrets.write_text(json.dumps({**self.SECRETS, "ircPasswords": {
            "example-atlas": "fixture-password", "example-ouzel": "fixture-password"}}))
        with self.assertRaisesRegex(Invalid, "Remove their entries from ircPasswords"):
            dry_run()
        # 1. Remove them; 2. supply bundles; 3. the dry run prints each fingerprint to bind (4) before upgrading (5).
        secrets.write_text(json.dumps(self.SECRETS))
        bundles = {agent: self.bundle(f"example-{agent}") for agent in ("atlas", "ouzel")}
        for agent, bundle in bundles.items():
            self.supply(agent, bundle)
        text = dry_run()
        for agent, bundle in bundles.items():
            self.assertIn(f"/msg NickServ CERT ADD example-{agent} {self.fingerprint(bundle)} (supplied)", text)

    def test_dry_run_prints_fingerprints_for_binding_and_never_key_material(self):
        supplied = self.bundle("example-ouzel")
        self.supply("ouzel", supplied)
        config, secrets = self.work / "fleet.json", self.work / "fleet.secrets.json"
        config.write_text(json.dumps(self.config))
        secrets.write_text(json.dumps(self.SECRETS))
        secrets.chmod(0o600)
        output = io.StringIO()
        with patch.object(runtime, "IRC_CERTS", self.work / "installed"), contextlib.redirect_stdout(output):
            fixture.run_plan([str(config), str(secrets), "false", "--secrets-dir", str(self.work / "fleet.secrets")])
        text = output.getvalue()
        fingerprint = self.fingerprint(supplied)
        self.assertRegex(fingerprint, r"\A[0-9a-f]{64}\Z")
        self.assertIn(f"/msg NickServ CERT ADD example-ouzel {fingerprint} (supplied)", text)
        self.assertIn("example-atlas: a new certificate is generated on install", text)
        self.assertIn("bound to its account on irc.example.com", text)
        self.assertNotIn("PRIVATE KEY", text)
        key_body = self.split(supplied)[1].splitlines()[1]
        self.assertNotIn(key_body, text)
        # The install summary reads the installed bundles and prints the same form.
        cfg = validate(self.config, self.SECRETS)
        installed = self.work / "installed"
        installed.mkdir()
        for agent_id, bundle in (("atlas", self.bundle()), ("ouzel", supplied)):
            (installed / f"{agent_id}.pem").write_text(bundle)
        with patch.object(runtime, "IRC_CERTS", installed):
            lines = runtime.irc_sign_in(cfg)
        self.assertEqual(lines[1:], [
            f"  /msg NickServ CERT ADD example-atlas {self.fingerprint((installed / 'atlas.pem').read_text())}",
            f"  /msg NickServ CERT ADD example-ouzel {fingerprint}",
        ])

    def test_dispatch_carries_supplied_bundles_to_the_vm(self):
        import dispatch
        supplied = self.bundle("example-ouzel")
        self.supply("ouzel", supplied)
        (self.work / "fleet.json").write_text(json.dumps(self.config))
        (self.work / "fleet.secrets.json").write_text(json.dumps(self.SECRETS))
        (self.work / "fleet.secrets.json").chmod(0o600)
        payload = dispatch.bundle({"config": "fleet.json", "secrets": "fleet.secrets.json"}, self.work)
        with tarfile.open(fileobj=io.BytesIO(payload)) as archive:
            member = archive.getmember(f"fleet.secrets/ouzel/{runtime.IRC_CLIENT_PEM}")
            self.assertEqual(member.mode, 0o600)
            self.assertEqual(archive.extractfile(member).read().decode(), supplied)

    def test_dispatch_bundles_the_checked_bytes_even_if_the_source_changes(self):
        import dispatch
        package = self.work / "payload"
        copy_installer_payload(package)
        (self.work / "fleet.json").write_text(json.dumps(self.config))
        secrets = self.work / "fleet.secrets.json"
        secrets.write_text(json.dumps(self.SECRETS))
        secrets.chmod(0o600)
        source = package / "lib/web.py"
        before = source.read_bytes()

        def checked(base, *, optional):
            data = read_payload(base, optional=optional)
            source.write_bytes(b"not the bytes that were checked")
            return data

        with patch.object(dispatch, "PACKAGE", package), patch.object(dispatch, "read_payload", side_effect=checked):
            archive_bytes = dispatch.bundle({"config": "fleet.json", "secrets": "fleet.secrets.json"}, self.work)
        with tarfile.open(fileobj=io.BytesIO(archive_bytes)) as archive:
            self.assertEqual(archive.extractfile("lib/web.py").read(), before)


# A shell function that runs payload.py as root would, here with this account and the application directory's parent
# (its last argument's) standing in for root's own, so the snapshot's destination check passes on test directories.
RUN_PAYLOAD = r"""
run_payload() {
    command python3 -B -c 'from pathlib import Path; import os, sys
sys.path.insert(0, str(Path(sys.argv[1]).parent)); import payload
payload.installer_io.ROOT_UID = os.getuid(); payload.installer_io.ROOT_DIRECTORY = Path(sys.argv[-1]).parent
payload.main(sys.argv[2:])' "$@"
}
"""


class PayloadInstallTests(unittest.TestCase):
    """install.sh's own payload functions, run against a copy of the payload in a scratch directory."""

    def test_the_engineer_survey_starts_after_the_cutover_and_never_fails_the_install(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        start = script.index('\n    start_services\n    if "$no_systemd"; then')
        end = script.index("\n    fi\n", script.index("subspace-fleet-engineer-survey.service", start)) + 8
        for rc, enabled in ((0, True), (1, True), (0, False)):
            with self.subTest(rc=rc, enabled=enabled), tempfile.TemporaryDirectory() as folder:
                if enabled:
                    (Path(folder) / "engineer-enabled").touch()
                program = (f"set -euo pipefail\nscratch={folder} app={folder} inputs={folder} no_systemd=false\n"
                           "prune_secrets=false activated=false collector_retirement_failed=false\n"
                           "die() { echo \"$*\" >&2; exit 1; }; python3() { :; }; remove_unstaged_credentials() { :; }\n"
                           "start_services() { echo cutover; }\n"
                           f"systemctl() {{ echo \"systemctl $*\"; return {rc}; }}\n"
                           + script[start:end] + "echo installed\n")
                result = subprocess.run(["bash", "-c", program], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = ["cutover", *(["systemctl --no-block start subspace-fleet-engineer-survey.service"] if enabled else []),
                            "installed"]
                self.assertEqual(result.stdout.splitlines(), expected)
                self.assertEqual("the Chief Engineer survey did not start" in result.stderr, rc != 0)

    def test_update_cleanup_refuses_an_untrusted_systemctl(self):
        path = Path("/usr/bin/systemctl")
        with patch.object(runtime.engineer_install, "walk", return_value=(None, "untrusted owner")) as walk:
            with self.assertRaisesRegex(Invalid, "protected root-owned systemctl"):
                runtime.engineer_install.checked_cleanup_program(path)
        walk.assert_called_once_with(path, {0})

    def test_engineer_units_reconcile_after_sudo_even_if_the_fleet_check_fails(self):
        installer = Path(__file__).resolve().parents[1]
        script = (installer / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("unit_enablement_links", "loaded_units", "stop_loaded", "reload_unit_files",
                                         "reload_pending_units", "activate_units", "contains", "validate_unit_names",
                                         "retire_unit_files", "load_engineer_units", "start_engineer"))
        render = script.index('python3 "$app/lib/runtime.py" render ')
        check = script.index('python3 "$app/lib/runtime.py" check\n', render)
        activate = script[render:script.index('\n', check + 1)]
        # Exercise retirement even with a mount left by an enabled build. The shipped dormant build does not
        # emit that mount. The daily check, survey, update preparation and mount units have no [Install].
        # This test simulates systemd. The pair namespace deliberately maps the real systemctl's
        # owner to nobody, so provide the simulated cleanup command only while rendering its units.
        with (patch.object(runtime.engineer_install, "UPDATE_ENABLED", True),
              patch.object(runtime.engineer_install, "checked_cleanup_program", return_value=Path("/usr/bin/systemctl"))):
            files = runtime.engineer_install.unit_files(Path("/var/lib/subspace-fleet/engineer"),
                                                        Path("/etc/subspace-fleet/engineer.json"),
                                                        Path("/opt/subspace-fleet"), owner=(990, 990), memory_mib=4096, kernel="6.1")
        service, worker, daily, timer, follow, retry, survey, update, mount = units = list(files)
        self.maxDiff = None
        program = r"""
app=$1 etc=$1 state=$1 scratch=$1 no_systemd=$2; prune_secrets=false unit_files_reloaded=false
here=$3 python=$4 installer_lib=$3/lib inputs=$1
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
python3() {
    case $2 in
        units) "$python" -B "$@" ;;
        render) echo render; return "$render_status" ;;
        check) echo fleet-check; return 75 ;;
    esac
}
complete_queued_start() {
    if [[ -e $SYSTEMD.complete && ! -e $SYSTEMD.fired ]]; then
        mv -f -- "$SYSTEMD.complete" "$SYSTEMD.loaded"
        : > "$SYSTEMD.jobs"
    fi
}
systemctl() {  # PID 1's loaded units and queued jobs, kept apart from the files on disk.
    case $1 in
        list-units)
            [[ ! -e $SYSTEMD.fail ]] || { echo 'Failed to connect to bus' >&2; return 1; }
            shift 5
            for unit; do awk -v unit="${unit//\\/\\\\}" '$1 == unit' "$SYSTEMD.loaded"; done
            complete_queued_start
            return 0 ;;
        list-jobs)
            [[ ! -e $SYSTEMD.fail-jobs ]] || { echo 'Failed to connect to bus' >&2; return 1; }
            shift 4
            for unit; do grep -- " $unit " "$SYSTEMD.jobs" || true; done
            complete_queued_start
            return 0 ;;
        stop)  # A trigger that fires before it stops changes what PID 1 has loaded and queued.
            if [[ $* == *.timer* && -e $SYSTEMD.fired ]]; then
                mv -f -- "$SYSTEMD.fired" "$SYSTEMD.loaded"
                mv -f -- "$SYSTEMD.fired-jobs" "$SYSTEMD.jobs"
            fi ;;
        disable) [[ -f $state/pending-unit-reload ]] || return 33 ;;
        daemon-reload) [[ ! -e $SYSTEMD.fail-reload ]] || { echo daemon-reload; return 42; } ;;
    esac
    printf '%s\n' "$*"
}
""" + '{functions}\nload_engineer_units "$installer_lib"\n' + activate + '\n'
        active = [f"{unit} loaded active running" for unit in units]
        disable_all = [f"disable --no-reload -- {service} {worker} {daily} {timer} {follow} {retry} {survey} {update} {mount}", "daemon-reload"]
        retire_all = [f"stop -- {timer} {retry}", f"stop -- {daily} {follow} {worker} {survey} {update} {service} {mount}", *disable_all]
        retire_fired = [f"stop -- {timer}", f"stop -- {daily} {worker} {service}", *disable_all]
        scenarios = {
            "on: enabled and restarted": dict(
                on=True, loaded=active,
                expected=["render", f"enable --no-reload -- {service} {worker} {timer} {retry}", "daemon-reload",
                          f"restart -- {service} {worker} {timer} {retry}", "fleet-check"]),
            "on: a dormant render retires only an earlier update mount": dict(
                on=True, omit_mount=True, loaded=active, gone_after=[mount],
                expected=["render", f"stop -- {mount}", f"disable --no-reload -- {mount}",
                          f"enable --no-reload -- {service} {worker} {timer} {retry}", "daemon-reload",
                          f"restart -- {service} {worker} {timer} {retry}", "fleet-check"]),
            "on: a failed render changes nothing": dict(on=True, render_status=74, expected=["render"], code=74),
            "on, --no-systemd": dict(on=True, no_systemd=True, expected=["render", "fleet-check"], marker=True),
            # An upgrade from a pending install that failed before the marker existed, its units already on disk.
            "on: a pre-marker pending install still reloads": dict(
                on=True, loaded=active, pre_marker=True,
                expected=["render", f"enable --no-reload -- {service} {worker} {timer} {retry}", "daemon-reload",
                          f"restart -- {service} {worker} {timer} {retry}", "fleet-check"]),
            "off: retired, sockets and timers first": dict(
                loaded=active, retired_entry=True, expected=["render", *retire_all, "fleet-check"], gone_after=units),
            "off, --no-systemd offline: retirement waits for systemd": dict(
                no_systemd=True, retired_entry=True, expected=["render", "fleet-check"], link=True),
            # Its file gone, a dangling link keeps the timer loaded but inactive: never stopped, and the link goes.
            "off: a dangling link's inactive unit": dict(
                gone=[timer], link=True, loaded=[*active[:3], f"{timer} not-found inactive dead"],
                expected=["render", f"stop -- {daily} {worker} {service}",
                          f"disable --no-reload -- {service} {worker} {daily} {follow} {retry} {survey} {update} {mount}",
                          "daemon-reload", "fleet-check"], gone_after=units),
            # A VM that never had the Engineer, with a changed fleet unit (the install is pending) and a failing fleet
            # check: nothing reloads before the check, so the fleet's change is loaded only by start_services.
            "off, never installed: no reload before a failing fleet check": dict(
                gone=units, expected=["render", "fleet-check"], gone_after=units),
            "off: loaded with nothing on disk": dict(
                gone=units, loaded=[f"{service} not-found active running"],
                expected=["render", f"stop -- {service}", "fleet-check"], gone_after=units),
            "off: a failed query retires nothing": dict(fail=True, loaded=active, expected=["render"], code=1),
            "off: a failed job query retires nothing": dict(fail_jobs=True, loaded=active, expected=["render"], code=1),
            # The timer starts the daily check between the first query and its own stop, and a start of the service
            # is queued: the second query finds both.
            "off: a trigger fires during retirement": dict(
                loaded=[f"{service} loaded inactive dead", f"{daily} loaded inactive dead",
                        f"{timer} loaded active waiting"],
                fired=[f"{service} loaded inactive dead", f"{daily} loaded activating start", f"{worker} loaded active running",
                       f"{timer} loaded inactive dead"], fired_jobs=[f"7 {service} start waiting"],
                expected=["render", *retire_fired, "fleet-check"], gone_after=units),
            "off: a queued start completes between the second pair of reads": dict(
                loaded=[f"{service} loaded inactive dead", f"{daily} loaded inactive dead",
                        f"{timer} loaded active waiting"],
                fired=[f"{service} loaded inactive dead", f"{daily} loaded activating start", f"{worker} loaded active running",
                       f"{timer} loaded inactive dead"], fired_jobs=[f"7 {service} start waiting"],
                complete=[f"{service} loaded active running", f"{daily} loaded activating start", f"{worker} loaded active running"],
                expected=["render", *retire_fired, "fleet-check"], gone_after=units),
            "off: a failed reload leaves the obligation on disk": dict(
                loaded=active, fail_reload=True, expected=["render", *retire_all], code=42, gone_after=units, marker=True),
            # The retry after that failed reload: the Engineer's settings are still there, so its reload is finished
            # before they go.
            "off retry: the owed reload is finished before the settings go": dict(
                gone=units, retry_reload=True, expected=["render", "daemon-reload", "fleet-check"], gone_after=units),
            # A marker from an unrelated retirement, with no Engineer settings left: it waits for the fleet check.
            "off retry, no settings: an unrelated marker waits for the fleet check": dict(
                gone=units, old_marker=True, settings=False, expected=["render", "fleet-check"], gone_after=units,
                marker=True),
        }
        with tempfile.TemporaryDirectory() as folder:
            scratch = Path(folder)
            systemd = scratch / "systemd"
            runnable = program.replace("{functions}", functions.replace("/etc/systemd/system", str(systemd)))
            for name, scenario in scenarios.items():
                with self.subTest(name):
                    on, gone = scenario.get("on", False), scenario.get("gone", [])
                    (scratch / "pending").touch()
                    settings = scratch / "engineer.json"
                    settings.unlink(missing_ok=True)
                    if scenario.get("settings", True):
                        settings.write_text("{}")
                    marker = scratch / "pending-unit-reload"
                    if scenario.get("retry_reload"):
                        self.assertTrue(marker.exists(), "the failed reload left a persistent obligation")
                    elif scenario.get("old_marker"):
                        marker.touch()
                    else:
                        marker.unlink(missing_ok=True)
                    if on and not scenario.get("render_status") and not scenario.get("pre_marker"):
                        marker.touch()  # An earlier retirement left its reload obligation.
                    systemd.mkdir(exist_ok=True)
                    for unit in units:
                        (systemd / unit).write_text(files[unit])
                    for unit in gone:  # Its file already removed by an earlier run that stopped short.
                        (systemd / unit).unlink()
                    link = systemd / "timers.target.wants" / timer
                    link.parent.mkdir(exist_ok=True)
                    link.unlink(missing_ok=True)
                    if scenario.get("link"):
                        link.symlink_to(systemd / timer)
                    for suffix, rows in ((".loaded", scenario.get("loaded", [])), (".jobs", []),
                                         (".fired", scenario.get("fired")),
                                         (".fired-jobs", scenario.get("fired_jobs")),
                                         (".complete", scenario.get("complete"))):
                        path = Path(f"{systemd}{suffix}")
                        path.unlink(missing_ok=True)
                        if rows is not None:
                            path.write_text("".join(f"{row} fixture\n" for row in rows))
                    for flag in ("fail", "fail_jobs", "fail_reload"):
                        path = Path(f"{systemd}.{flag.replace('_', '-')}")
                        path.unlink(missing_ok=True)
                        if scenario.get(flag):
                            path.touch()
                    # Prepare's choice, whatever the inventory says: an interrupted first render can leave files
                    # without one, and an off render does not list them.
                    enabled = scratch / "engineer-enabled"
                    enabled.unlink(missing_ok=True)
                    if on:
                        enabled.touch()
                    roster = ["subspace-fleet-web.service", *([mount] if on and not scenario.get("omit_mount") else [])]
                    (scratch / "units").write_text("\n".join(roster) + "\n")
                    (scratch / "retired-units").write_text("".join(f"{unit}\n" for unit in units)
                                                           if scenario.get("retired_entry") else "")
                    result = subprocess.run(
                        ["bash", "-euc", runnable, "activate-test", scratch,
                         str(scenario.get("no_systemd", False)).lower(), installer, sys.executable],
                        capture_output=True, text=True,
                        env={**os.environ, "render_status": str(scenario.get("render_status", 0)),
                             "SYSTEMD": str(systemd)})
                    self.assertEqual(result.stdout.splitlines(), scenario["expected"], result.stderr)
                    self.assertEqual(result.returncode, scenario.get("code", 75), result.stderr)
                    if scenario.get("fail"):
                        self.assertIn("subspace-fleet: could not list the units systemd has loaded; "
                                      "retirement stopped before disabling or removing any unit.", result.stderr)
                    if scenario.get("fail_jobs"):
                        self.assertIn("subspace-fleet: could not list systemd jobs; retirement stopped", result.stderr)
                    gone_after = scenario.get("gone_after", gone)
                    self.assertEqual([(systemd / unit).exists() for unit in units],
                                     [unit not in gone_after for unit in units])
                    offline = scenario.get("no_systemd", False)
                    self.assertEqual(link.is_symlink(), offline and scenario.get("link", False))
                    self.assertEqual(marker.exists(), scenario.get("marker", False), result.stderr)
                    # The settings outlive the units: a turned-off Engineer's go only once retirement succeeds.
                    kept = on or offline or result.returncode != 75
                    self.assertEqual(settings.exists(), scenario.get("settings", True) and kept, name)

    def test_an_invalid_retirement_entry_stops_retirement_before_any_action(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("unit_enablement_links", "loaded_units", "stop_loaded", "reload_unit_files",
                                         "reload_pending_units", "activate_units", "validate_unit_names",
                                         "retire_unit_files", "contains", "start_services", "prepare_services", "submit_services"))
        program = r"""
etc=$1 state=$1 app=$1 no_systemd=false
engineer_unit_names=()
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
systemctl() { printf '%s\n' "$*" >> "$1.calls"; }
python3() { printf 'python3 %s\n' "$*" >> "$etc/calls"; }
""" + functions + "start_services\n"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            systemd = root / "systemd"
            systemd.mkdir()
            runnable = program.replace("/etc/systemd/system", str(systemd)).replace('"$1.calls"', f'"{root}/calls"')
            (systemd / "subspace-fleet-web.service").write_text("[Install]\nWantedBy=multi-user.target\n")
            (root / "units").write_text("subspace-fleet-web.service\n")
            for entry in ("ssh.service", "subspace-fleet-*.service", "../subspace-fleet-web.service"):
                with self.subTest(entry=entry):
                    (systemd / "subspace-fleet-old.service").write_text("[Unit]\n")
                    (root / "retired-units").write_text(f"subspace-fleet-old.service\n{entry}\n")
                    (root / "calls").unlink(missing_ok=True)
                    result = subprocess.run(["bash", "-euc", runnable, "retire-test", str(root)],
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("Invalid installed unit name; no unit was retired.", result.stderr)
                    self.assertFalse((root / "calls").exists(), "systemd was asked nothing and nothing ran")
                    self.assertTrue((systemd / "subspace-fleet-old.service").exists())
                    self.assertFalse((root / "pending-unit-reload").exists())

    def test_the_retirement_helper_validates_its_own_batch(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("unit_enablement_links", "loaded_units", "stop_loaded", "reload_unit_files",
                                         "validate_unit_names", "retire_unit_files"))
        program = r"""
state=$1 no_systemd=false unit_files_reloaded=false
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
systemctl() { printf '%s\n' "$*" >> "$state/calls"; }
""" + functions + 'retire_unit_files subspace-fleet-old.service subspace-fleet-other.timer "$2"\n'
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            systemd = root / "systemd"
            systemd.mkdir()
            runnable = program.replace("/etc/systemd/system", str(systemd))
            for entry in ("ssh.service", "subspace-fleet-*.service", "../subspace-fleet-old.service"):
                with self.subTest(entry=entry):
                    (systemd / "subspace-fleet-old.service").write_text("[Unit]\n")
                    result = subprocess.run(["bash", "-euc", runnable, "retire-test", str(root), entry],
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("Invalid installed unit name; no unit was retired.", result.stderr)
                    self.assertFalse((root / "calls").exists(), "systemd was asked nothing")
                    self.assertTrue((systemd / "subspace-fleet-old.service").exists())
                    self.assertFalse((root / "pending-unit-reload").exists())

    def test_missing_config_is_a_usage_error_before_the_lock_only_in_a_dry_run(self):
        script = Path(__file__).resolve().parents[1] / "install.sh"
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run(["bash", script, "upgrade", "--dry-run", "--config", Path(folder) / "missing.json"],
                                    capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Supply an existing fleet config with --config", result.stderr)

    @unittest.skipIf(os.geteuid() == 0, "the dry-run dispatch regression must not run as root")
    def test_dry_runs_leave_the_fleet_untouched(self):
        """Detect escape attempts, not sandbox them: hard-coded writes can still reach files writable by the test UID."""
        # Exercise the real shell dispatch with fixture-local paths. Stub Python at the subprocess boundary so
        # this test is about host-side effects, not plan validation or whether an upstream Git server is reachable.
        installer = Path(__file__).resolve().parents[1]
        cases = (("uninstall", [], "Would disable fleet services and remove installed programs and units."),
                 ("uninstall", ["--no-systemd"], "Would remove installed programs and units."),
                 ("install", [], "Would install packages"), ("upgrade", [], "Would install packages"))
        for action, flags, plan in cases:
            # Use the caller's temporary filesystem, but only pass our own scratch path to Bash.
            with self.subTest(action=action, flags=flags), tempfile.TemporaryDirectory(prefix="subspace-dryrun-") as folder:
                self.assertRegex(Path(folder).name, r"\Asubspace-dryrun-[a-z0-9_]+\Z")
                root = Path(folder)
                source = (installer / "install.sh").read_text()
                # Keep the caller's fixture-only PATH instead of the installer's real system search path.
                source, path_assignments = re.subn(r"^export PATH=.*$", "export PATH", source, flags=re.M)
                self.assertEqual(path_assignments, 1)
                host_paths = ("/etc/subspace-fleet", "/var/lib/subspace-fleet", "/opt/subspace-fleet", "/etc/sudoers.d",
                              "/etc/systemd/system", "/etc/needrestart", "/usr/local/bin", "/usr/local/sbin",
                              "/run/lock/subspace-fleet.lock",
                              "/usr/sbin/nft", "/usr/bin/sudo", "/usr/sbin/visudo",
                              "/etc/os-release", "/proc/1/comm")
                for path in host_paths:
                    source = source.replace(path, f"{root}{path}")
                # Check literal host executables before running, even on hosts without strace.
                statements = "\n".join(line for line in source.splitlines() if not line.lstrip().startswith("#"))
                absolute_commands = re.findall(r"(?<![\w/.-])/(?:usr/)?s?bin/[\w.+-]+", statements)
                self.assertEqual(absolute_commands, [], "literal host executables must be redirected into the fixture")
                script = root / "install.sh"
                script.write_text(source)
                (root / "lib").mkdir()
                shutil.copyfile(installer / "lib/engineer-admission.guard", root / "lib/engineer-admission.guard")
                files = {"etc/os-release": "ID=ubuntu\nVERSION_ID=24.04\n", "proc/1/comm": "fixture-init\n",
                         "etc/subspace-fleet/units": "subspace-fleet-web.service\n", "etc/subspace-fleet/engineer.json": "{}\n",
                         "etc/subspace-fleet/engineer-requests.json": "{}\n", "etc/sudoers.d/ss-fleet-engineer": "fixture rule\n",
                         "etc/systemd/system/subspace-fleet-web.service": "[Unit]\n", "usr/local/bin/subspace-fleetctl": "fixture launcher\n",
                         "fleet.json": "{}\n", "fleet.secrets.json": "{}\n",
                         "var/lib/subspace-fleet/pending": "", "opt/subspace-fleet/lib/runtime.py": "fixture program\n"}
                for path, text in files.items():
                    target = root / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(text)
                scratch = root / "scratch"
                scratch.mkdir()
                writable = {"HOME": str(root / "home")}
                writable.update({f"XDG_{kind}": str(root / kind.lower())
                                 for kind in ("CACHE_HOME", "CONFIG_HOME", "DATA_HOME", "STATE_HOME", "RUNTIME_DIR")})
                for path in writable.values():
                    Path(path).mkdir(mode=0o700)
                bin_, guarded = root / "bin", root / "guarded"
                bin_.mkdir()
                guarded.mkdir()
                allowed_execs = set()
                for directory, commands in ((bin_, ("bash", "dirname", "dpkg", "grep", "realpath")),
                                            (guarded, ("cp", "mkdir", "mktemp", "rm"))):
                    for name in commands:
                        executable = shutil.which(name, path=os.defpath)
                        self.assertIsNotNone(executable, f"dry-run fixture needs {name}")
                        (directory / name).symlink_to(executable)
                        allowed_execs.add(str(directory / name))
                missing = root / "missing-commands"
                missing.touch()
                environment = {"PATH": str(bin_), "LC_ALL": "C", "TMPDIR": str(scratch),
                               "FIXTURE": folder, "STUB_LOG": str(root / "calls"), "MISSING_COMMANDS": str(missing),
                               **writable}
                environment["BASH_FUNC_command_not_found_handle%%"] = (
                    '() { printf "%s\\n" "$1" >> "$MISSING_COMMANDS"; return 127; }')
                record = 'printf "%s\\n" "$FUNCNAME $*" >> "$STUB_LOG"; return 91'
                recorder = root / "record"
                recorder.write_text(f'#!{bin_}/bash\nprintf "%s %s\\n" "${{0##*/}}" "$*" >> "$STUB_LOG"\nexit 91\n')
                recorder.chmod(0o700)
                for name in ("systemctl", "nft", "sudo", "visudo", "apt-get", "sync", "flock", "useradd", "perl",
                             "python3", "cp", "mkdir", "mktemp", "rm"):
                    (bin_ / name).symlink_to(recorder)
                for path in (root / "usr/sbin/nft", root / "usr/bin/sudo", root / "usr/sbin/visudo"):
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.symlink_to(bin_ / path.name)
                # Only ordinary mktemp scratch creation and removal may reach the real commands.
                environment["BASH_FUNC_mktemp%%"] = (
                    '() { if [[ $# == 1 && $1 == -d && $TMPDIR == "$FIXTURE/scratch" ]]; then '
                    f'"$FIXTURE/guarded/mktemp" "$@"; else {record}; fi; }}')
                for name, options, path in (("rm", '-rf --', "$3"), ("mkdir", '-m 0700 --', "$4")):
                    count = len(options.split()) + 1
                    args = " ".join(f"${index}" for index in range(1, count))
                    environment[f"BASH_FUNC_{name}%%"] = (
                        f'() {{ if [[ $# == {count} && "{args}" == "{options}" ]] && '
                        f'[[ $(realpath -m -- "{path}") == "$TMPDIR"/* ]]; then "$FIXTURE/guarded/{name}" "$@"; '
                        f'else {record}; fi; }}')
                environment["BASH_FUNC_python3%%"] = r'''() {
    case "$1" in
        "$FIXTURE/lib/installer_io.py")
            if [[ $# == 4 && $2 == snapshot-input && $3 == "$FIXTURE/fleet.json" &&
                  $(realpath -m -- "$4") == "$TMPDIR"/*/input-fleet.json ]]; then
                "$FIXTURE/guarded/cp" -- "$3" "$4"
                return
            fi ;;
        "$FIXTURE/lib/payload.py")
            if [[ $# == 4 && $2 == --snapshot && $3 == "$TMPDIR"/* && $4 == "$FIXTURE/opt/subspace-fleet" ]]; then
                return 0
            fi ;;
        "$TMPDIR"/*/payload/subspace-installer/lib/runtime.py)
            if [[ $2 == plan ]]; then printf '%s\n' 'Fixture plan'; return 0; fi ;;
    esac
    ''' + record + "\n}"

                def tree():
                    return {path.relative_to(root): (path.lstat().st_mode, path.read_bytes() if path.is_file() else None)
                            for path in root.rglob("*")}

                before = tree()
                args = flags if action == "uninstall" else ["--config", root / "fleet.json"]
                command = [bin_ / "bash", "--noprofile", "--norc", script, action, "--dry-run", *args]
                tracer = shutil.which("strace", path=os.defpath)
                trace = root / "exec.trace"
                if tracer:
                    command = [tracer, "-f", "-qq", "-e", "trace=execve,execveat", "-o", trace, "--", *command]
                result = subprocess.run(command, env=environment, capture_output=True, text=True, timeout=20)
                if tracer:
                    paths = re.findall(r'\bexecve(?:at)?\((?:[^",\n]+, )?"([^"\n]*)"', trace.read_text())
                    trace.unlink()
                    self.assertTrue(paths, result.stderr)
                    self.assertEqual(set(paths) - allowed_execs, set(), "executables must come from the fixture")
                self.assertEqual(missing.read_text(), "", "unexpected command lookup, even if its status was ignored")
                self.assertEqual(tree(), before, "no mutating calls, state changes or scratch left behind")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(plan, result.stdout)
                if action != "uninstall":
                    self.assertIn("Fixture plan", result.stdout)

    def test_missing_admission_program_revokes_only_after_acquiring_the_install_lock(self):
        import fcntl
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        lock_and_load = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                                for name in ("safe_lock", "acquire_install_lock", "request_files_present",
                                             "revoke_request_grant",
                                             "prepare_request_grant"))
        program = ('here=$1 etc=$1 config=$1/source.json action=install dry_run=false wait_for_install_lock=false\n'
                   'export TMPDIR=$1\n'
                   'request_grant=$etc/engineer-requests.json\n'
                   'request_guard=$etc/engineer-requests.json.publishing\n'
                   'die() { printf "%s\\n" "$*" >&2; exit 1; }\n'
                   + lock_and_load
                   + '\nacquire_install_lock "$1/install.lock"\nprepare_request_grant || exit\necho unexpected >&2; exit 9\n')
        with tempfile.TemporaryDirectory() as folder, (Path(folder) / "install.lock").open("w") as lock:
            lib = Path(folder) / "lib"
            lib.mkdir()
            shutil.copyfile(Path(runtime.__file__).with_name("staged-input.bytes"), lib / "staged-input.bytes")
            (Path(folder) / "source.json").write_text("{}\n")
            grant = Path(folder) / "engineer-requests.json"
            guard = runtime.engineer_grant.guard_path(grant)
            old = '{"0":"root","1700":"maintainer"}\n'
            grant.write_text(old)
            run = ["bash", "-euc", program, "installer-test", folder]
            fcntl.flock(lock, fcntl.LOCK_EX)
            busy = subprocess.run(run, capture_output=True, text=True, timeout=5)
            self.assertEqual(busy.returncode, 75, busy.stderr)
            self.assertEqual(grant.read_text(), old)
            self.assertFalse(guard.exists())
            fcntl.flock(lock, fcntl.LOCK_UN)
            failed = subprocess.run(run, capture_output=True, text=True, timeout=5)
            self.assertEqual(failed.returncode, 2, failed.stderr)
            self.assertIn("non-root requests are closed", failed.stderr)
            self.assertEqual(grant.read_text(), old)
            self.assertTrue(guard.exists())

    def test_exit_75_is_reserved_for_installer_lock_contention(self):
        import fcntl
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        cleanup = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^}}\n", script).group(0)
                          for name in ("clean_scratch", "finish_install"))
        acquire = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^}}\n", script).group(0)
                          for name in ("safe_lock", "acquire_install_lock"))
        self.assertIn("\n    acquire_install_lock /run/lock/subspace-fleet.lock\n", script)
        program = ('scratch= impeccable_stage= installer_lock_busy=false invocations= services_submitted=false '
                   'activated=false cleanup_incomplete=false wait_for_install_lock=false\n'
                   + cleanup + "trap finish_install EXIT\n" + acquire + 'acquire_install_lock "$1"\nexit 75\n')
        with tempfile.TemporaryDirectory() as folder, (Path(folder) / "lock").open("w") as lock:
            run = ["bash", "-euc", program, "installer-test", lock.name]
            self.assertEqual(subprocess.run(run, capture_output=True).returncode, 1)
            fcntl.flock(lock, fcntl.LOCK_EX)
            held = subprocess.run(run, capture_output=True, text=True)
            self.assertEqual(held.returncode, 75)
            self.assertIn("installer lock held", held.stderr)

    def test_a_change_to_install_sh_or_the_pins_rewrites_the_manifest_without_restarting_the_fleet(self):
        package = Path(__file__).resolve().parents[1]
        script = (package / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) {{\n.*?^}}\n", script).group(0)
                            for name in ("payload_snapshot", "replace_file", "file_metadata", "install_file", "install_payload_files",
                                         "install_payload_manifest"))
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            here, app, state, scratch = (root / name for name in ("here", "app", "state", "scratch"))
            for directory in (app / "lib", state, scratch):
                directory.mkdir(parents=True)
            copy_installer_payload(here)
            skill = "agent-skills/opencode/subspace-tracker/SKILL.md"
            fixture_python = RUN_PAYLOAD + '''
python3() {
    if [[ $1 == */payload.py ]]; then run_payload "$@"; else command python3 "$@"; fi
}
'''
            program = (f"set -euo pipefail\nhere={here}\napp={app}\nstate={state}\nscratch={scratch}\n"
                       f'{fixture_python}{functions}'
                       'manifest=$scratch/installer-payload.sha256\n'
                       'payload_snapshot\n'
                       'install_payload_files\ninstall_payload_manifest\n')
            manifest = app / "lib/installer-payload.sha256"

            def install():
                subprocess.run(["bash", "-c", program], check=True, capture_output=True, text=True)

            # Bytecode from before the publication (a service's, beside a source it replaces) never survives it.
            stale = [app / "lib/__pycache__/runtime.cpython-313.pyc", app / "src/example/__pycache__/x.cpython-313.pyc"]
            for path in stale:
                path.parent.mkdir(parents=True)
                path.write_bytes(b"stale bytecode")
            linked = app / "lib/nested/__pycache__"
            linked.parent.mkdir()
            linked.symlink_to(stale[1].parent, target_is_directory=True)
            install()
            self.assertFalse(any((app / "lib").rglob("__pycache__")))
            self.assertFalse(linked.is_symlink())
            self.assertEqual(stale[1].read_bytes(), b"stale bytecode", "a source checkout's cache is outside the sweep")
            self.assertTrue((state / "pending").exists())
            self.assertIn(f"# absent ../{skill}\n", manifest.read_text())
            self.assertIn("lib/payload.list", manifest.read_text())
            # The manifest checks the payload it was made from, as a repair checks a bootstrap against it.
            subprocess.run(["sha256sum", "--check", "--status", str(manifest)], cwd=here, check=True)
            self.assertEqual((app / "lib/runtime.py").read_bytes(), (here / "lib/runtime.py").read_bytes())
            self.assertTrue((app / "lib/payload.py").exists())
            self.assertFalse((app / "lib/payload.list").exists())
            subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, '.'); import runtime, fleetctl"],
                           cwd=app / "lib", check=True, capture_output=True, text=True)
            for changed in ("install.sh", "lib/releases.tsv"):
                with self.subTest(changed=changed):
                    (state / "pending").unlink(missing_ok=True)
                    before = manifest.read_text()
                    with (here / changed).open("a") as stream:
                        stream.write("# a change that restarts nothing\n")
                    install()
                    self.assertNotEqual(manifest.read_text(), before)
                    self.assertFalse((state / "pending").exists())
            installed_runtime = app / "lib/runtime.py"
            installed_runtime.chmod(0o644)
            with installed_runtime.open("rb") as old_file:
                install()
                self.assertNotEqual(installed_runtime.stat().st_ino, os.fstat(old_file.fileno()).st_ino)
            self.assertEqual(stat.S_IMODE(installed_runtime.stat().st_mode), 0o755)
            self.assertTrue((state / "pending").exists())
            with (here / "lib/runtime.py").open("a") as stream:
                stream.write("# a change to an installed program\n")
            install()
            self.assertTrue((state / "pending").exists())
            (root / skill).parent.mkdir(parents=True)
            (root / skill).write_text("Fixture API skill\n")
            install()
            self.assertIn(f"../{skill}", manifest.read_text())
            self.assertNotIn(f"# absent ../{skill}", manifest.read_text())
            self.assertEqual((app / "lib/agent-skills/subspace-tracker/SKILL.md").read_text(), "Fixture API skill\n")
            # fleetctl imports validate directly: no runtime command has set up the skill lookup.
            fleet = {**example_config(), "api": {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}}
            subprocess.run([sys.executable, "-I", "-B", "-c", """
import json, sys
from pathlib import Path
sys.path.insert(0, '.')
import installer_io
installer_io.APP = Path.cwd().parent  # The fixture's installed prefix, not its incoming tree.
import fleetctl
cfg = fleetctl.validate(json.loads(sys.argv[1]), json.loads(sys.argv[2]))
assert cfg['api']['agentMcpUrl'] == 'http://127.0.0.1:3001/mcp'
""", json.dumps(fleet), json.dumps(api_secrets())], cwd=app / "lib", check=True, capture_output=True, text=True)
            subprocess.run(["sha256sum", "--check", "--status", str(manifest)], cwd=here, check=True)
            (root / skill).unlink()
            before = manifest.read_text()
            check = subprocess.run(["bash", "-c", program.replace("\ninstall_payload_files\n", "\n")],
                                   capture_output=True, text=True)
            self.assertNotEqual(check.returncode, 0)
            self.assertIn("Installed payload differs from the candidate manifest: lib/agent-skills/", check.stderr)
            self.assertEqual(manifest.read_text(), before)
            install()
            self.assertFalse((app / "lib/agent-skills/subspace-tracker/SKILL.md").exists())
            self.assertIn(f"# absent ../{skill}\n", manifest.read_text())
            before = manifest.read_bytes()
            old_live = (app / "lib/web.py").read_bytes()
            with (here / "lib/web.py").open("a") as stream:
                stream.write("# checked update to the live file\n")
            checked_web = (here / "lib/web.py").read_bytes()
            self.assertNotEqual(checked_web, old_live)
            with (here / "lib/releases.tsv").open("a") as stream:
                stream.write("# distinguish the candidate from the published manifest\n")
            raced = program.replace('install_payload_files\n',
                                    'sed -i \'/^lib\\/web.py /d\' "$here/lib/payload.list"\n'
                                    'printf "# changed after manifest generation\\n" >> "$here/lib/web.py"\n'
                                    'install_payload_files\n')
            result = subprocess.run(["bash", "-c", raced], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotEqual(manifest.read_bytes(), before)
            self.assertNotEqual((here / "lib/web.py").read_bytes(), checked_web)
            self.assertEqual((app / "lib/web.py").read_bytes(), checked_web, "only the checked bytes went live")
            self.assertIn(f"{hashlib.sha256(checked_web).hexdigest()}  lib/web.py", manifest.read_text())

    def test_plan_and_prepare_validate_the_staged_tree_so_a_raced_skill_is_refused_before_any_change(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) {{\n.*?^}}\n", script).group(0)
                            for name in ("payload_snapshot", "replace_file", "file_metadata", "install_file"))
        prepare = re.search(r"(?ms)^prepare_inputs\(\) \{\n.*?^\}\n", script).group(0)
        fragment = prepare + 'payload_snapshot\nruntime=${installer_lib:?}/runtime.py\nprepare_inputs "$scratch"\n'
        self.assertIn('python3 "$runtime" "${plan[@]}"', script, "the dry run's plan too")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            here, app, etc, state, scratch = (root / name for name in ("here", "app", "etc", "state", "scratch"))
            for directory in (app / "lib/agent-skills/subspace-tracker", etc, state, scratch):
                directory.mkdir(parents=True)
            copy_installer_payload(here)
            skill = root / "agent-skills/opencode/subspace-tracker/SKILL.md"
            installed_skill = app / "lib/agent-skills/subspace-tracker/SKILL.md"
            installed_skill.write_text("Installed API skill\n")
            (etc / "fleet.json").write_text('{"installed": true}\n')
            config, secrets = root / "fleet.json", root / "fleet.secrets.json"
            fleet = {**example_config(), "api": {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}}
            config.write_text(json.dumps(fleet))
            secrets.write_text(json.dumps(api_secrets()))
            # prepare is the staged runtime's validation of the candidate; the skill appears in the checkout after
            # the snapshot, as a racing update would add it.
            program = functions + RUN_PAYLOAD + r'''
here=$1 app=$2 etc=$3 state=$4 scratch=$5 config=$6 secrets=$7 skill=$8 app_secrets= prune_secrets=false reapply=false action=install
installer_lib=
stargate_options=()
defer_demo_overlay_user=false irc_checkout= installed_baseline=
die() { printf '%s\n' "$*" >&2; exit 1; }
ensure_packages() { :; }
prepare_engineer_sudo() { :; }
revoke_engineer_sudo() { :; }
load_engineer_units() { :; }
validate_unit_names() { :; }
python3() {
    if [[ $1 == "${installer_lib:-}/runtime.py" && $2 == prepare ]]; then
        printf 'prepare from %s\n' "$1"
        command python3 -B -c 'import json, sys
sys.path.insert(0, sys.argv[1])
import runtime
try:
    runtime.validate(json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), check_files=False)
except runtime.Invalid as error:
    sys.exit(f"subspace-fleet: {error}")' "${1%/runtime.py}" "$7" "$8"
    else
        run_payload "$@"  # The snapshot, after which the checkout gains the skill.
        mkdir -p -- "$(dirname -- "$skill")" && printf 'Raced API skill\n' > "$skill"
    fi
}
''' + fragment
            result = subprocess.run(["bash", "-euc", program, "staged-test", here, app, etc, state, scratch, config,
                                     secrets, skill], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(f"prepare from {scratch}/payload/subspace-installer/lib/runtime.py", result.stdout)
            self.assertIn(runtime.API_SKILL_MISSING, result.stderr, "the staged tree has no skill to validate")
            self.assertTrue(skill.is_file(), "though the checkout gained one after the snapshot")
            self.assertEqual((etc / "fleet.json").read_text(), '{"installed": true}\n', "the installed config stays")
            self.assertEqual(installed_skill.read_text(), "Installed API skill\n", "and so does the installed skill")

    def test_the_payload_plan_refuses_one_installed_path_twice_and_stages_each_source_once(self):
        with tempfile.TemporaryDirectory() as folder:
            base, tree = Path(folder) / "subspace-installer", Path(folder) / "stage/subspace-installer"
            copy_installer_payload(base)
            listing = base / "lib/payload.list"
            original = listing.read_text()
            # One managed path twice, the generated manifest's included, is refused before anything is staged.
            for row, path in (("lib/web.py lib/runtime.py 0644", "lib/runtime.py"),
                              (f"lib/web.py lib/{payload.MANIFEST} 0644", f"lib/{payload.MANIFEST}")):
                with self.subTest(row=row):
                    listing.write_text(original + row + "\n")
                    with self.assertRaisesRegex(ValueError, f"installs more than one entry at {re.escape(path)}"):
                        payload.snapshot(base, tree=tree)
                    self.assertFalse(tree.parent.exists(), "refused before anything is staged")
            # A path that is not already normalised, or leaves its tree, is refused as it is read: a sibling source
            # may start with one ../ alone.
            for row in ("lib/web.py lib/./runtime.py 0644", "lib/web.py lib/../runtime.py 0644",
                        "lib/web.py ../runtime.py 0644", "lib/web.py /opt/runtime.py 0644", "lib//web.py lib/x.py 0644",
                        "../../web.py lib/x.py 0644", "/etc/hostname lib/x.py 0644"):
                with self.subTest(row=row), self.assertRaisesRegex(ValueError, "not normalised or leaves its tree"):
                    payload.parse(row + "\n")
            self.assertEqual(payload.parse("../agent-skills/x.md lib/x.md 0644\n"),
                             [("../agent-skills/x.md", "lib/x.md", "0644", False)])
            listing.write_text(original + "lib/web.py lib/web-copy.py 0644\n")
            with patch.object(Path, "write_bytes", autospec=True, side_effect=Path.write_bytes) as write:
                rows, manifest = payload.snapshot(base, tree=tree)
            staged = [call.args[0] for call in write.call_args_list]
            self.assertEqual(staged.count(tree / "lib/web.py"), 1)
            self.assertEqual(len(staged), len(set(staged)), "each distinct source once")
            self.assertEqual(manifest.count("  lib/web.py\n"), 1)
            self.assertEqual([row[1] for row in rows if row[0] == "lib/web.py"], ["lib/web.py", "lib/web-copy.py"])
            # A managed file where a directory is needed: an installer directory, or the parent of another managed
            # path, the generated manifest's included.
            shutil.rmtree(tree.parent)
            for row, path in (("lib/web.py bin 0644", "bin"), (f"lib/web.py lib/{payload.MANIFEST}/child 0644",
                                                                 f"lib/{payload.MANIFEST}"),
                              ("lib/web.py lib/runtime.py/child 0644", "lib/runtime.py")):
                with self.subTest(row=row):
                    listing.write_text(original + row + "\n")
                    with self.assertRaisesRegex(ValueError, f"a file where it needs a directory: {re.escape(path)}"):
                        payload.snapshot(base, tree=tree)
                    self.assertFalse(tree.parent.exists(), "refused before anything is staged")
            # One open reads each source: an optional one's absence is that open's, and a FIFO is refused unread.
            listing.write_text(original)
            with patch.object(Path, "is_file", side_effect=AssertionError("a separate existence check")):
                rows, _ = payload.snapshot(base, tree=tree)
            self.assertIn(("../agent-skills/opencode/subspace-tracker/SKILL.md",
                           "lib/agent-skills/subspace-tracker/SKILL.md", "0644", "absent"), rows)
            (base / "lib/web.py").unlink()
            os.mkfifo(base / "lib/web.py")
            with self.assertRaisesRegex(ValueError, "not a regular file: .*lib/web.py"):
                payload.snapshot(base, tree=tree)

    def test_after_the_snapshot_every_helper_runs_from_the_staged_payload(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) {{\n.*?^}}\n", script).group(0)
                            for name in ("payload_snapshot", "replace_file", "file_metadata", "load_engineer_units",
                                         "prepare_engineer_sudo", "install_payload_manifest"))
        self.assertIn('prepare_engineer_sudo "${installer_lib:?}"', script)
        self.assertIn('\n    prepare_engineer_sudo "$here/lib"  #', script, "guided setup's action takes no snapshot")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            here, app, scratch = (root / name for name in ("here", "app", "scratch"))
            for directory in (app / "lib", scratch):
                directory.mkdir(parents=True)
            copy_installer_payload(here)
            # The checkout changes after the snapshot: another Engineer unit inventory, and helpers that must not run.
            program = functions + RUN_PAYLOAD + r'''
here=$1 app=$2 scratch=$3 calls=$3/../calls
installer_lib=
die() { printf '%s\n' "$*" >&2; exit 1; }
apt_get() { :; }
python3() {
    printf '%s %s\n' "$1" "$2" >> "$calls"
    case $2 in
        --snapshot) run_payload "$@" ;;
        units) command python3 -B "$@" ;;
    esac
}
payload_snapshot
printf 'UNITS = (*UNITS, "subspace-fleet-raced.service")\n' >> "$here/lib/engineer_model.py"
for helper in engineer_install payload; do
    printf 'raise SystemExit("the checkout helper ran")\n' | cat - "$here/lib/$helper.py" > "$here/lib/$helper.new"
    mv -- "$here/lib/$helper.new" "$here/lib/$helper.py"
done
load_engineer_units "${installer_lib:?}"
printf 'unit %s\n' "${engineer_unit_names[@]}"
prepare_engineer_sudo "${installer_lib:?}"
install_payload_manifest
'''
            result = subprocess.run(["bash", "-euc", program, "staged-helpers", here, app, scratch],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            units = [line.split()[1] for line in result.stdout.splitlines() if line.startswith("unit ")]
            self.assertEqual(units, list(runtime.engineer_install.INSTALLED_UNITS),
                             "activation uses the staged inventory")
            staged = scratch / "payload/subspace-installer/lib"
            calls = [line.split() for line in (root / "calls").read_text().splitlines()]
            self.assertEqual(calls, [[f"{here}/lib/payload.py", "--snapshot"],
                                     [f"{staged}/engineer_install.py", "units"],
                                     [f"{staged}/engineer_install.py", "check-sudo"],
                                     [f"{staged}/payload.py", "--verify-installed"]])

    def test_the_reload_obligation_is_written_before_enable_and_survives_an_interruption(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}\n", script).group(0)
                            for name in ("unit_enablement_links", "reload_unit_files", "reload_pending_units",
                                         "activate_units"))
        program = r"""
state=$1 systemd=$2 mode=$3 no_systemd=false unit_files_reloaded=false
systemctl() {
    printf '%s\n' "$*" >> "$state/calls"
    if [[ $1 == enable ]]; then
        [[ $mode == unchanged ]] || ln -sf "$systemd/subspace-fleet-example.service" "$systemd/multi-user.target.wants/"
        # Killed once enable has changed the links, before anything after it runs.
        [[ $mode != interrupted ]] || kill -KILL $$
    fi
}
""" + functions + "activate_units true subspace-fleet-example.service\n"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            state, systemd = root / "state", root / "systemd"
            runnable = program.replace("/etc/systemd/system", str(systemd))
            for mode, existing, reloads, marker in (("interrupted", False, None, True), ("changed", False, True, False),
                                                    ("unchanged", False, False, False),
                                                    ("unchanged", True, True, False)):
                with self.subTest(mode=mode, existing=existing):
                    shutil.rmtree(root, ignore_errors=True)
                    (systemd / "multi-user.target.wants").mkdir(parents=True)
                    state.mkdir()
                    (systemd / "subspace-fleet-example.service").write_text("[Install]\n")
                    if existing:
                        (state / "pending-unit-reload").touch()  # An earlier step's obligation: never dropped here.
                    result = subprocess.run(["bash", "-euc", runnable, "activate-test", state, systemd, mode],
                                            capture_output=True, text=True)
                    calls = (state / "calls").read_text().splitlines()
                    self.assertEqual((state / "pending-unit-reload").exists(), marker, result.stderr)
                    if reloads is None:
                        self.assertEqual(result.returncode, -9)
                        self.assertEqual(calls, ["enable --no-reload -- subspace-fleet-example.service"])
                        continue
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual("daemon-reload" in calls, reloads, calls)

    def test_manifest_verification_refuses_matching_bytes_with_the_wrong_owner(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            stage, app = root / "stage", root / "app"
            stage.mkdir()
            app.mkdir()
            installed = app / "fixture"
            installed.write_text("unchanged\n")
            installed.chmod(0o644)
            (stage / payload.ROWS).write_text("fixture fixture 0644 present\n")
            digest = hashlib.sha256(installed.read_bytes()).hexdigest()
            (stage / payload.MANIFEST).write_text(f"{payload.MANIFEST_HEADER}\n{digest}  fixture\n")
            lstat = Path.lstat

            def wrong_owner(path):
                info = lstat(path)
                if path == installed:
                    return SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid + 1)
                return info

            with patch.multiple(payload.installer_io, ROOT_UID=os.getuid(), ROOT_DIRECTORY=root):
                payload.verify_installed(stage, app)
                with patch.object(Path, "lstat", wrong_owner), self.assertRaisesRegex(ValueError, "manifest: fixture"):
                    payload.verify_installed(stage, app)
                app.chmod(0o775)
                with self.assertRaisesRegex(ValueError, "Installer payload directory is not protected"):
                    payload.verify_installed(stage, app)

    def test_manifest_verification_of_a_contradictory_stage_fails_as_it_always_has(self):
        """Stage rows and a manifest that disagree, which install.sh cannot write: the directory is checked first,
        as on the merge base, so an unprotected or missing one is reported as such."""
        unprotected = (ValueError, "Installer payload directory is not protected")
        for row, mode, missing, expected in (
                ("fixture fixture 0644 present", 0o775, False, unprotected),
                ("fixture lib/fixture 0644 present", 0o755, True, (FileNotFoundError, "")),
                ("fixture fixture 0644 absent", 0o775, False, unprotected),
                ("fixture fixture 0644 absent", 0o755, False, (ValueError, "differs from the candidate manifest: fixture"))):
            with self.subTest(row=row, mode=oct(mode), missing=missing), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                stage, app = root / "stage", root / "app"
                stage.mkdir()
                app.mkdir()
                (stage / payload.ROWS).write_text(row + "\n")
                (stage / payload.MANIFEST).write_text(f"{payload.MANIFEST_HEADER}\n")  # Neither hash nor absence.
                app.chmod(mode)
                with patch.multiple(payload.installer_io, ROOT_UID=os.getuid(), ROOT_DIRECTORY=root), \
                        self.assertRaisesRegex(*expected):
                    payload.verify_installed(stage, app)

    def test_every_directory_install_sh_makes_under_app_is_one_the_destination_check_covers(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        made = {name for line in script.splitlines() if re.search(r"\binstall -d\b", line)
                for name in re.findall(r'"\$app/([A-Za-z0-9_.-]+)"', line)}
        self.assertTrue(made)
        self.assertLessEqual(made, set(payload.INSTALLER_DIRECTORIES))

    def test_the_destination_check_defers_only_what_a_dry_run_cannot_read(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            stage, app = root / "stage", root / "app"
            stage.mkdir()
            (app / "lib").mkdir(parents=True)
            app.chmod(0o755)
            (app / "lib").chmod(0o755)
            rows = [("lib/runtime.py", "lib/runtime.py", "0755", "present"),
                    ("lib/extra.js", "lib/extra.js", "0644", "absent")]

            def check():
                payload.check_destination(rows, app)
            with patch.multiple(payload.installer_io, ROOT_UID=os.getuid(), ROOT_DIRECTORY=root):
                check()
                (app / "lib").chmod(0o775)
                with self.assertRaisesRegex(ValueError, "Installer payload directory is not protected: .*/lib"):
                    check()
                (app / "lib").chmod(0o755)
                # A directory install.sh makes outside the payload list, here bin, that is a regular file instead.
                (app / "bin").write_text("not a directory\n")
                with self.assertRaisesRegex(ValueError, "Installer payload directory is not protected: .*/bin"):
                    check()
                (app / "bin").unlink()
                # A real directory at any managed file path, absent ones and the manifest included, is refused; a
                # symlink there is replaced or removed without being followed.
                for name in ("runtime.py", "extra.js", payload.MANIFEST):
                    with self.subTest(directory=name):
                        (app / "lib" / name).mkdir()
                        with self.assertRaisesRegex(ValueError, f"A directory is in the way .*/lib/{re.escape(name)}"):
                            check()
                        (app / "lib" / name).rmdir()
                        (app / "lib" / name).symlink_to(root, target_is_directory=True)
                        check()
                        (app / "lib" / name).unlink()
                (app / "lib").chmod(0o775)
                denied = PermissionError(13, "Permission denied", str(app / "lib"))
                with (patch.object(payload, "snapshot", return_value=(rows, "manifest\n")),
                      patch.object(payload, "check_destination", side_effect=denied)):
                    arguments = ["--snapshot", str(stage), str(app)]
                    output = io.StringIO()
                    with patch.object(payload.installer_io.os, "geteuid", return_value=1000), \
                            contextlib.redirect_stdout(output):
                        payload.main(arguments)
                    self.assertIn(f"Cannot check the installer payload destination: cannot read {app / 'lib'}.",
                                  output.getvalue())
                    with patch.object(payload.installer_io.os, "geteuid", return_value=0), \
                            self.assertRaisesRegex(SystemExit, "Cannot check the installer payload destination"):
                        payload.main(arguments)

    def test_release_install_uses_the_table_hashed_into_the_candidate_manifest(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        functions = "".join(re.search(rf"(?ms)^{name}\(\) {{\n.*?^}}\n", script).group(0)
                            for name in ("payload_snapshot", "install_releases", "fetch_release_archive", "extract_release"))
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            here, app, scratch = (root / name for name in ("here", "app", "scratch"))
            copy_installer_payload(here)
            (app / "bin").mkdir(parents=True)
            scratch.mkdir()
            release = here / "lib/releases.tsv"
            checksum = hashlib.sha256(b"fixture binary\n").hexdigest()
            table = f"fixture arm64 1.0.0 example/tool binary {checksum} -\n"
            release.write_text(table)
            manifest = scratch / payload.MANIFEST
            program = functions + RUN_PAYLOAD + '''
python3() { if [[ $1 == */payload.py ]]; then run_payload "$@"; else command python3 "$@"; fi; }
here=$1 app=$2 scratch=$3 manifest=$4 arch=arm64
curl() { printf '%s\\n' "$4" >&2; printf 'fixture binary\\n' > "${@: -1}"; }
install_file() { install -m "$3" -- "$1" "$2"; }
payload_snapshot
sed -i s/1.0.0/2.0.0/ "$here/lib/releases.tsv"
install_releases "$scratch"
'''
            result = subprocess.run(["bash", "-euc", program, "release-test", here, app, scratch, manifest],
                                    capture_output=True, text=True, check=True)
            self.assertIn("/releases/download/v1.0.0/binary", result.stderr)
            self.assertIn("Installed fixture 1.0.0", result.stdout)
            self.assertEqual((app / "bin/fixture").read_bytes(), b"fixture binary\n")
            self.assertIn(f"{hashlib.sha256(table.encode()).hexdigest()}  lib/releases.tsv\n", manifest.read_text())
            self.assertIn("2.0.0", release.read_text())

    def test_an_incomplete_payload_stops_before_plan_prepare_or_fleet_writes(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        real = script.index("\npayload_snapshot\n")
        self.assertLess(script.index("Install python3 to validate a dry run"), real)
        self.assertIn('python3 "$runtime" "${plan[@]}"', script)
        # Both runs check the destination in one place: the snapshot itself.
        self.assertIn('python3 "$here/lib/payload.py" --snapshot "$scratch" "$app"\n', script)
        self.assertNotIn("--check-destination", script)
        self.assertLess(script.index("ensure_packages python3\n"), real)
        dispatch = script[real:]
        for later in ("dry_plan", "prepare_stargate", "install_fleet"):
            self.assertIn(later, dispatch)
        self.assertIn('runtime=${installer_lib:?}/runtime.py', dispatch)
        with tempfile.TemporaryDirectory() as directory:
            copy = Path(directory) / "subspace-installer"
            fresh_host_installer(copy)
            (copy / "lib/web.py").unlink()
            fleet = Path(directory) / "fleet.json"
            fleet.write_text(json.dumps(example_config()))
            result = subprocess.run(["bash", str(copy / "install.sh"), "--config", str(fleet), "--dry-run"],
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("payload is incomplete: lib/web.py missing", result.stderr)
            self.assertEqual(result.stdout, "")
            with self.assertRaisesRegex(ValueError, "lib/web.py missing"):
                read_payload(copy, optional=False)

    def test_dry_run_never_writes_bytecode_into_the_payload_even_on_refusal(self):
        with tempfile.TemporaryDirectory() as directory:
            copy = Path(directory) / "subspace-installer"
            fresh_host_installer(copy)
            (copy / "lib/runtime.py").write_text("import os, payload\nraise SystemExit(int(os.environ['FIXTURE_EXIT']))\n")
            fleet = Path(directory) / "fleet.json"
            fleet.write_text("{}")

            def snapshot():
                return {path.relative_to(copy): path.read_bytes() for path in copy.rglob("*") if path.is_file()}

            before = snapshot()
            for status in (0, 65):
                with self.subTest(status=status):
                    result = subprocess.run(["bash", str(copy / "install.sh"), "--config", str(fleet), "--dry-run"],
                                            env={**os.environ, "FIXTURE_EXIT": str(status)}, capture_output=True, text=True)
                    self.assertEqual(result.returncode, status, result.stderr)
                    self.assertEqual(snapshot(), before)

    def test_installer_imports_ignore_a_prepopulated_alternate_bytecode_cache(self):
        package = Path(__file__).resolve().parents[1]
        script = (package / "install.sh").read_text()
        snapshot = re.search(r"(?ms)^snapshot_inputs\(\) \{\n.*?^\}\n", script).group(0)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            env = {**os.environ, "TMPDIR": folder, "PYTHONPYCACHEPREFIX": str(root / "old-cache")}
            module = root / "fixture_import.py"
            module.write_text('value = "stale"\n')
            stamp = module.stat().st_mtime_ns
            subprocess.run([sys.executable, "-c", "import py_compile, sys; py_compile.compile(sys.argv[1])", module],
                           env=env, check=True)
            module.write_text('value = "fresh"\n')
            os.utime(module, ns=(stamp, stamp))
            probe = "import fixture_import; print(fixture_import.value)"
            inherited = subprocess.run([sys.executable, "-B", "-c", probe], cwd=root, env=env, capture_output=True,
                                       text=True, check=True)
            self.assertEqual(inherited.stdout.strip(), "stale", "the alternate cache really contains usable bytecode")
            program = snapshot + '''
config=
snapshot_inputs
[[ $PYTHONPYCACHEPREFIX == "$scratch/pycache" && -d $PYTHONPYCACHEPREFIX ]]
"$1" -c "$2"
test -z "$(find "$PYTHONPYCACHEPREFIX" -type f -print -quit)"
'''
            isolated = subprocess.run(["bash", "-euc", program, "fixture", sys.executable, probe], cwd=root, env=env,
                                      capture_output=True, text=True, check=True)
            self.assertEqual(isolated.stdout.strip(), "fresh")

    def test_dry_run_on_a_host_without_python_names_the_missing_prerequisite(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            bin_ = root / "bin"
            bin_.mkdir()
            for name in ("dirname", "realpath", "dpkg", "mktemp", "cp", "rm"):
                (bin_ / name).symlink_to(shutil.which(name))
            # The installer normally pins PATH; substitute only that line to emulate a minimal host.
            fixture = root / "install.sh"
            fixture.write_text(re.sub(r"^export PATH=.*$", "export PATH", script, count=1, flags=re.M))
            (root / "lib").mkdir()
            for name in ("engineer-admission.guard", "staged-input.bytes"):
                shutil.copyfile(Path(runtime.__file__).with_name(name), root / "lib" / name)
            config = root / "fleet.json"
            config.write_text("{}")
            result = subprocess.run([shutil.which("bash"), fixture, "--config", config, "--dry-run"],
                                    env={**os.environ, "PATH": str(bin_)}, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(result.stderr, "subspace-fleet: Install python3 to validate a dry run.\n")

    def test_missing_python_is_bootstrapped_before_the_live_no_systemd_guard(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        start = script.index('\nsystemd_running() {')
        stop = script.index("\ncheck_systemd_mode\n", start)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pid = root / "pid1"
            pid.write_text("systemd\n")
            config = root / "fleet.json"
            config.write_text('{"engineer":{"enabled":false}}')
            stubs = r'''
action=upgrade dry_run=$1 config=$2 no_systemd=true here=fixture installed=false
die() { echo "$*" >&2; exit 1; }
ensure_packages() { [[ $1 == python3 ]] || return 1; echo bootstrap; installed=true; }
command() { [[ $* == '-v python3' ]] && "$installed"; }
python3() { "$installed" && [[ $2 == allow-no-systemd && $3 == "$config" ]] && echo guard; }
acquire_install_lock() { :; }
resolve_inputs() { :; }
snapshot_inputs() { echo snapshot; }
prepare_request_grant() { echo narrow; }
'''
            body = stubs + script[start:stop].replace("/proc/1/comm", str(pid)) + "\ncheck_systemd_mode\n"
            actual = subprocess.run(["bash", "-euc", body, "fixture", "false", config], capture_output=True, text=True)
            self.assertEqual(actual.returncode, 0, actual.stderr)
            self.assertEqual(actual.stdout.splitlines(), ["snapshot", "narrow", "bootstrap", "guard"])
            plan = subprocess.run(["bash", "-euc", body, "fixture", "true", config], capture_output=True, text=True)
            self.assertEqual(plan.returncode, 1, plan.stderr)
            self.assertEqual(plan.stdout, "")
            self.assertIn("Install python3 to validate a dry run", plan.stderr)
            # Without systemd as PID 1 or --no-systemd, Bash refuses before python3 is installed: no apt call.
            pid.write_text("init\n")
            refused = subprocess.run(["bash", "-euc", body.replace("no_systemd=true", "no_systemd=false"), "fixture",
                                      "false", config], capture_output=True, text=True)
            self.assertEqual(refused.returncode, 1, refused.stderr)
            self.assertEqual(refused.stdout, "", "no bootstrap")
            self.assertEqual(refused.stderr, "Use --no-systemd when PID 1 is not systemd.\n")

    def test_sudo_tools_are_restored_and_the_policy_checked_before_fleet_writes(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        block = re.search(r"(?ms)^prepare_engineer_sudo\(\) \{\n.*?^}\n", script).group(0)
        lock = script.index(f'acquire_install_lock {installer_io.INSTALL_LOCK}\n')
        self.assertLess(lock, script.index('\n    prepare_engineer_sudo "$here/lib"'))
        self.assertLess(script.index('prepare_engineer_sudo "${installer_lib:?}"'),
                        script.index('install_file "$inputs/installed-fleet.json"'))
        with tempfile.TemporaryDirectory() as folder:
            scratch = Path(folder)
            sudo, visudo = (scratch / name for name in ("sudo", "visudo"))
            program = ('here=$scratch\napt_get() { printf "%s|" "$@"; echo; }\n'
                       'python3() { printf "%s\\n" "${@: -1}"; return "$check_rc"; }\n'
                       + block.replace('/usr/bin/sudo', '"$scratch/sudo"').replace('/usr/sbin/visudo', '"$scratch/visudo"')
                       + 'prepare_engineer_sudo "$scratch"\nprintf "publish fleet inputs\\n"\n')
            apt = "update|-qq|\n-o|Dpkg::Options::=--force-confold|install|--reinstall|-y|--no-install-recommends|sudo|\n"
            for sudo_present, visudo_present in ((True, True), (False, True), (True, False), (False, False)):
                with self.subTest(sudo=sudo_present, visudo=visudo_present):
                    for executable, present in ((sudo, sudo_present), (visudo, visudo_present)):
                        if present:
                            executable.touch(mode=0o755)
                        else:
                            executable.unlink(missing_ok=True)
                    result = subprocess.run(["bash", "-euc", program], env={**os.environ, "scratch": folder, "check_rc": "0"},
                                            capture_output=True, text=True, check=True)
                    package = "" if sudo_present and visudo_present else apt
                    self.assertEqual(result.stdout, package + "check-sudo\npublish fleet inputs\n")
            # A retained policy that fails the inclusion proof stops the standalone run before anything is published.
            result = subprocess.run(["bash", "-euc", program], env={**os.environ, "scratch": folder, "check_rc": "65"},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 65)
            self.assertEqual(result.stdout, apt + "check-sudo\n")

    def test_ensure_packages_installs_only_missing_packages(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        function = re.search(r"(?ms)^ensure_packages\(\) {\n.*?^}\n", script).group(0)
        program = ('package_installed() { [[ $1 == present ]]; }\napt_get() { printf "%s|" "$@"; echo; }\n' + function
                   + 'ensure_packages present sudo\nensure_packages present\n'
                   + 'ensure_packages curl\n')
        result = subprocess.run(["bash", "-euc", program], capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.splitlines(), [
            "update|-qq|", "install|-y|--no-install-recommends|sudo|",
            "update|-qq|", "install|-y|--no-install-recommends|curl|"])

    def test_bad_payload_commands_fail_without_listing_rows(self):
        script = Path(__file__).resolve().parents[1] / "lib/payload.py"
        commands = ((), ("--unknown",), ("--snapshot",), ("--snapshot", "stage"),
                    ("--snapshot", "stage", "app", "extra"),
                    ("--check-destination", "stage"), ("--verify-installed", "stage", "app", "extra"))
        for args in commands:
            with self.subTest(args=args):
                result = subprocess.run([sys.executable, "-B", script, *args], capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("Usage: payload.py", result.stderr)

    def test_payload_entries_read_the_list_as_install_sh_does(self):
        package = Path(__file__).resolve().parents[1]
        self.assertIn('python3 "$here/lib/payload.py" --snapshot "$scratch" "$app"',
                      (package / "install.sh").read_text())
        text = ("# A comment\r\n\nlib/payload.list - -\nlib/a.py lib/a.py 0755\ninstall.sh - -\n"
                "../skill/SKILL.md lib/SKILL.md 0644 optional\n")
        with tempfile.TemporaryDirectory() as folder:
            here = Path(folder) / "installer"
            (here / "lib").mkdir(parents=True)
            for name in ("payload.py", "payload_manifest.py", "installer_io.py", "fleet_validate.py"):
                (here / "lib" / name).write_bytes((package / "lib" / name).read_bytes())
            for name in ("lib/a.py", "install.sh"):
                (here / name).write_text("fixture\n")
            listing = here / "lib/payload.list"

            stage = here / "stage"
            stage.mkdir()

            def read_rows(text):
                listing.write_bytes(text.encode())
                return subprocess.run(["bash", "-c", RUN_PAYLOAD + 'run_payload "$@"', "payload",
                                       str(here / "lib/payload.py"), "--snapshot", stage, here.parent / "app"],
                                      capture_output=True, text=True)

            def rows_of(result):
                self.assertEqual(result.returncode, 0, result.stderr)
                return [tuple(line.split()) for line in (stage / "payload.rows").read_text().splitlines()]

            # The staged plan keeps the optional destination, even when it must not be installed.
            required = [("lib/payload.list", "-", "-"), ("lib/a.py", "lib/a.py", "0755"), ("install.sh", "-", "-")]
            expected = [(*row, "present") for row in required]
            optional = ("../skill/SKILL.md", "lib/SKILL.md", "0644")
            self.assertEqual(rows_of(read_rows(text)), [*expected, (*optional, "absent")])
            self.assertIsNone(read_payload(here, optional=True)[optional[0]])
            (here.parent / "skill").mkdir()
            (here.parent / "skill/SKILL.md").write_text("Fixture skill\n")
            present = [*required, optional]
            self.assertEqual(rows_of(read_rows(text)), [*expected, (*optional, "present")])
            self.assertEqual(list(read_payload(here, optional=True)), [row[0] for row in present])
            self.assertEqual(list(read_payload(here, optional=False)), [row[0] for row in required])
            for line in ("lib/a.py lib/a.py", "lib/a.py lib/a.py 0700", "lib/a.py - 0755", "lib/a.py lib/a.py - extra",
                         "lib/a.py lib/a.py 0644 maybe", "lib/a.py lib/a.py 0644 optional extra", "  # comment"):
                with self.subTest(line=line):
                    result = read_rows(line + "\n")
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("line 1: expected", result.stderr)


if __name__ == "__main__":
    unittest.main()
