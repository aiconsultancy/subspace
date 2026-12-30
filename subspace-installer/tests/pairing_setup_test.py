"""A new fleet on a private network, set up for workstation pairing (vm/pairing_setup.py): which fleets, the owner
and organisation, provisioning as root, the owner's first invite and the dry run's advice."""

import contextlib
import io
import json
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import fleet_setup  # noqa: E402
import runtime  # noqa: E402
import setup_stubs  # noqa: E402
import setup_test  # noqa: E402
# setup_test's module set-up: no test reaches the network or the host.
from setup_test import plan_only, setUpModule  # noqa: E402, F401

PAIRED_CHOICE = "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"
RENAMED_CHOICE = "fleet2.example.com,eth0,10.20.1.4,10.21.0.0/24"
GRANT = "senr1." + "G" * 64
INVITE = "spair1." + "I" * 64
INITIATIVE = "00000000-0000-4000-8000-0000000000b1"
MISTYPED = "00000000-0000-4000-8000-00000000dead"
API_SOURCE = Path(__file__).resolve().parents[2] / "subspace-api"
PAIRED_IRC = {"host": "fleet.example.com", "port": 6697, "tls": True}
# Given {spec, env} on standard input: checks env, the api.env setup renders, with the API's own provisioning
# configuration on a throwaway SQLite database (argv[2]), then provisions spec there as auth:provision-fleet does as
# root, and prints its result with the grant cut short.
PROVISION_PROBE = """
import { Effect, Schema } from "effect";
import { runCommand } from "API/src/db/command";
import { migrateSqlite } from "API/src/db/sqlite-migrations";
import { FleetProvisionSpec, provisionFleet, provisioningConfiguration } from "API/src/provisioning";
const { spec, env } = JSON.parse(await Bun.stdin.text());
const path = process.argv[2];
const configuration = provisioningConfiguration({ ...env, DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path });
await Effect.runPromise(migrateSqlite(path, "API/drizzle-sqlite"));
const decoded = Schema.decodeUnknownSync(FleetProvisionSpec, { onExcessProperty: "error" })(spec);
const result = await runCommand(provisionFleet(decoded, configuration.reserved), configuration.database);
console.log(JSON.stringify({ ...result, grant: { ...result.grant, token: result.grant.token.slice(0, 6) } }));
"""

# Given an api.env's settings on standard input: whether the API's own config() starts with them.
CONFIG_PROBE = """
import { config } from "API/src/config";
const env = JSON.parse(await Bun.stdin.text());
try { config(env); console.log(JSON.stringify(null)); }
catch (error) { console.log(JSON.stringify(String((error as Error).message))); }
"""
# Where a paired fleet goes next (api.env's settings for it), and which IRC hook setup then gives the API.
LEFT_PAIRING = (
    ("workos", {"AUTH_PROVIDERS": "workos", "WORKOS_CLIENT_ID": "client_EXAMPLE"}),
    ("entra", {"AUTH_PROVIDERS": "entra", "ENTRA_TENANT_ID": "00000000-0000-4000-8000-0000000000e1",
               "ENTRA_CLIENT_ID": "00000000-0000-4000-8000-0000000000e2",
               "ENTRA_AUDIENCE": "00000000-0000-4000-8000-0000000000e3"}),
    ("dev", {"AUTH_PROVIDERS": "dev", "ENABLE_DEV_AUTH": "true", "NODE_ENV": "development"}),
    ("pairing,workos", {"AUTH_PROVIDERS": "pairing,workos", "WORKOS_CLIENT_ID": "client_EXAMPLE"}),
)


def bun_probe(test, source, stdin, *args):
    with tempfile.TemporaryDirectory() as folder:
        probe = Path(folder) / "probe.ts"
        probe.write_text(source.replace("API/", f"{API_SOURCE}/"))
        result = subprocess.run(["bun", "run", str(probe), *(arg.replace("FOLDER", folder) for arg in args)],
                                input=json.dumps(stdin), capture_output=True, text=True, cwd=API_SOURCE, timeout=120)
    test.assertEqual(result.returncode, 0, result.stderr[-2000:])
    return json.loads(result.stdout.splitlines()[-1])


BUN = unittest.skipUnless(shutil.which("bun") and (API_SOURCE / "node_modules/effect").is_dir(),
                          "needs Bun and the API's installed packages")


class Terminal(io.StringIO):
    def isatty(self):
        return True


class PairingSetupTests(setup_stubs.OfflineStargateTest):
    """A new fleet on a private network, set up for workstation pairing: no development sign-in, officers with
    signed access, the fleet provisioned as root with auth:provision-fleet and the owner's first invite printed
    once, to a terminal."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        fleet_setup.INPUTS = Path(self.directory.name) / "inputs"
        fleet_setup.INPUTS.mkdir(mode=0o700)
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral",
                     "Atlas", "--captains", "Ouzel", "--inputs", str(fleet_setup.INPUTS), "--stargate-ref", "c" * 40,
                     "--irc-auth", "password", "--no-agent-dispatch", "--admin-email", "aubrey@example.com"]

    def gather(self, *extra, saved=None, argv=None):
        with patch.object(fleet_setup.pwd, "getpwnam"):
            return fleet_setup.gather(fleet_setup.parse_args([*(argv or self.argv), *extra]), saved or {})

    def api_env(self, text):
        (fleet_setup.INPUTS / "api.env").write_text(text)

    def saved(self):
        return fleet_setup.read_json(fleet_setup.INPUTS / "answers.json")

    def test_only_a_new_fleet_on_a_private_network_without_a_chosen_sign_in_is_paired(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertEqual(answers["signIn"], "pairing")
        mode = fleet_setup.api_mode(answers)
        self.assertEqual((mode.registration, mode.signed, mode.listener), ("root", True, False))
        self.assertEqual({key: mode.environment.get(key) for key in (
            "AUTH_PROVIDERS", "ENABLE_DEV_AUTH", "NODE_ENV", "DEVICE_TOKEN_AUDIENCE", "AGENT_TOKEN_AUDIENCE",
            "AGENT_PORT")}, {"AUTH_PROVIDERS": "pairing", "ENABLE_DEV_AUTH": "false", "NODE_ENV": "production",
                             "DEVICE_TOKEN_AUDIENCE": "https://fleet.example.com",
                             "AGENT_TOKEN_AUDIENCE": "http://127.0.0.1:3000", "AGENT_PORT": ""})
        self.assertEqual(fleet_setup.planned_api_block(answers, mode),
                         {"url": "http://127.0.0.1:3000", "initiatives": [], "enrolment": True})
        hook = fleet_setup.planned_irc_hook(answers, mode)
        self.assertEqual((hook["IRC_AUTH_ORGANISATION"], hook["IRC_AUTH_SERVERS"]),
                         ("pairing:local", "127.0.0.1:6667,127.0.0.1:6697,fleet.example.com:6697"))
        # A rerun keeps the record; one with --agent-listener is refused, as production sign-in has none.
        rerun = self.gather(saved=answers)
        self.assertEqual(rerun["signIn"], "pairing")
        with self.assertRaisesRegex(fleet_setup.SetupError, "--agent-listener requires development sign-in"):
            fleet_setup.api_mode({**rerun, "agentListener": True})
        # An api.env without AUTH_PROVIDERS chooses no sign-in: its other settings stay the operator's.
        self.api_env("SENTRY_DSN=https://key@sentry.example.com/1\n")
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertEqual(answers["signIn"], "pairing")
        self.assertEqual(fleet_setup.api_mode(answers).environment["SENTRY_DSN"], "https://key@sentry.example.com/1")

    def test_other_fleets_keep_their_sign_in(self):
        development = {"AUTH_PROVIDERS": "dev", "ENABLE_DEV_AUTH": "true", "NODE_ENV": "development"}
        # Without a private network, development sign-in, as before.
        answers = self.gather()
        self.assertNotIn("signIn", answers)
        mode = fleet_setup.api_mode(answers)
        self.assertEqual(mode.registration, "development")
        self.assertEqual({key: mode.environment[key] for key in development}, development)
        self.assertEqual(fleet_setup.planned_irc_hook(answers, mode)["IRC_AUTH_ORGANISATION"], "dev:local")
        self.assertIsNone(fleet_setup.paired_irc_address({**answers, "privateNetwork": PAIRED_CHOICE}))
        # An existing fleet that adds a private network: no record, nothing changes.
        rerun = self.gather("--private-network", PAIRED_CHOICE, saved=answers)
        self.assertNotIn("signIn", rerun)
        # A new fleet whose api.env names its own sign-in, pairing included, keeps exactly today's behaviour.
        for providers in ("workos", "workos,pairing", "pairing"):
            with self.subTest(providers=providers):
                self.api_env(f"AUTH_PROVIDERS={providers}\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n"
                             "WORKOS_CLIENT_ID=client_EXAMPLE\nAGENT_TOKEN_AUDIENCE=https://fleet.example.com\n")
                answers = self.gather("--private-network", PAIRED_CHOICE)
                self.assertNotIn("signIn", answers)
                mode = fleet_setup.api_mode(answers)
                self.assertEqual((mode.registration, mode.signed), ("operator", False))
                self.assertEqual(mode.environment["AGENT_TOKEN_AUDIENCE"], "https://fleet.example.com")
                self.assertNotIn("DEVICE_TOKEN_AUDIENCE", mode.environment)
                self.assertIsNone(fleet_setup.planned_api_block(answers, mode))
                self.assertEqual(fleet_setup.planned_irc_hook(answers, mode), {})
        # A paired fleet whose api.env later names another provider too is no longer setup's to provision.
        self.api_env("AUTH_PROVIDERS=pairing,workos\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n"
                     "WORKOS_CLIENT_ID=client_EXAMPLE\n")
        self.assertEqual(fleet_setup.api_mode({**rerun, "signIn": "pairing"}).registration, "operator")

    def test_an_existing_postgresql_is_not_paired_and_says_why(self):
        network = fleet_setup.private_network.Network.parse(PAIRED_CHOICE)
        self.assertIsNone(fleet_setup.pairing_setup.not_paired({"api": True}, network, False, dict))
        url = fleet_setup.INPUTS.parent / "database-url"
        url.write_text("postgresql://subspace@db.example.com/subspace\n")
        # The documented command with --database-url-file: --admin-name says why this fleet is not paired.
        for extra, why in ((("--database-url-file", str(url)), "it uses an existing PostgreSQL, to which setup adds "
                            "no organisation or person: for private access, configure production sign-in in api.env "
                            "first"), ((), "it has no private network"), (("--no-api",), "it has no Subspace API")):
            with self.subTest(why=why), self.assertRaisesRegex(
                    fleet_setup.SetupError, "^--admin-name names the owner of a fleet set up for workstation "
                    f"pairing, which setup does not set this one up for: {why}"):
                self.gather(*(("--private-network", PAIRED_CHOICE) if extra != () else ()), *extra,
                            "--admin-name", "Aubrey Example")
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": [],
                   "organisation": "local", "databaseUrlFile": str(url), "privateNetwork": PAIRED_CHOICE}
        with patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare, \
                self.assertRaisesRegex(fleet_setup.SetupError, "adds no organisation or person to an existing"):
            fleet_setup.planned_private_ingress(network, answers)
        prepare.assert_not_called()

    def test_a_paired_fleet_never_moves_to_an_existing_postgresql(self):
        url = fleet_setup.INPUTS.parent / "database-url"
        url.write_text("postgresql://subspace@db.example.com/subspace\n")
        # The first run saves its answers and fails before the API starts; the rerun asks for an existing
        # PostgreSQL. Refused before anything changes, as on the first run: setup provisions none there.
        _, error, specs, _ = self.run_setup(fail="api_up")
        self.assertEqual((error, specs, self.saved()["signIn"]), ("failed", [], "pairing"))
        _, error, specs, _ = self.run_setup("--database-url-file", str(url))
        self.assertEqual(error, "This fleet is set up for workstation pairing, but it uses an existing PostgreSQL, "
                         "to which setup adds no organisation or person: for private access, configure production "
                         "sign-in in api.env first (docs/private-access.md).")
        self.assertEqual((specs, self.api_started), ([], False))
        self.assertNotIn("databaseUrlFile", self.saved())

    def test_a_new_fleet_reads_api_env_only_to_choose_pairing(self):
        # A leftover api.env that a new fleet without an API never uses does not stop it.
        self.api_env("not an assignment\n")
        self.assertIs(self.gather("--no-api", "--private-network", PAIRED_CHOICE)["api"], False)
        self.assertNotIn("signIn", self.gather("--no-api", "--private-network", PAIRED_CHOICE))
        self.assertNotIn("signIn", self.gather())
        with self.assertRaisesRegex(fleet_setup.SetupError, "Invalid api.env assignment"):
            self.gather("--private-network", PAIRED_CHOICE)

    def test_a_paired_fleets_owner_is_asked_for_and_fixed_once_provisioned(self):
        argv = [arg for arg in self.argv if arg not in ("--admin-email", "aubrey@example.com")]
        with self.assertRaisesRegex(fleet_setup.SetupError, "pass --admin-email with the owner's own address"):
            self.gather("--private-network", PAIRED_CHOICE, argv=argv)
        # Without a private network the placeholder is development sign-in's, as before.
        self.assertEqual(self.gather(argv=argv)["adminEmail"], "developer@example.com")
        # The name's default is the address's: derived, never saved, so a corrected address corrects it.
        derived = self.gather("--private-network", PAIRED_CHOICE)
        self.assertNotIn("adminName", derived)
        self.assertEqual(fleet_setup.pairing_setup.owner(derived)["name"], "aubrey")
        corrected = self.gather("--admin-email", "tamsin@example.org", saved=derived)
        self.assertEqual(fleet_setup.pairing_setup.owner(corrected), {"name": "tamsin", "email": "tamsin@example.org"})
        named = self.gather("--private-network", PAIRED_CHOICE, "--admin-name", "Aubrey Example")
        self.assertEqual(fleet_setup.pairing_setup.owner(named), {"name": "Aubrey Example",
                                                                 "email": "aubrey@example.com"})
        for name in (" Aubrey", "A\tB", "x" * 121):
            with self.subTest(name=name), self.assertRaisesRegex(fleet_setup.SetupError, "--admin-name must be"):
                self.gather("--private-network", PAIRED_CHOICE, "--admin-name", name)
        with self.assertRaisesRegex(fleet_setup.SetupError, "--admin-name names the owner of a fleet set up for "
                                    "workstation pairing, which setup does not set this one up for: it has no "
                                    "private network"):
            self.gather("--admin-name", "Aubrey Example")
        with self.assertRaisesRegex(fleet_setup.SetupError, "this one up for: it was not set up for it on its first"):
            self.gather("--admin-name", "Aubrey Example", saved={**self.gather(), "slug": "example-fleet"})
        # Reruns keep the owner, and accept the same flags.
        self.assertEqual(self.gather(saved=named)["adminName"], "Aubrey Example")
        self.assertEqual(self.gather("--admin-name", "Aubrey Example", saved=named)["adminName"], "Aubrey Example")
        # Until a run has provisioned the fleet, its owner and organisation can be corrected, though never to the
        # placeholder.
        corrected = self.gather("--admin-email", "aubrey@example.org", "--organisation", "acme",
                                "--admin-name", "Aubrey Ex", saved=named)
        self.assertEqual((fleet_setup.pairing_setup.owner(corrected), corrected["organisation"]),
                         ({"name": "Aubrey Ex", "email": "aubrey@example.org"}, "acme"))
        with self.assertRaisesRegex(fleet_setup.SetupError, "pass --admin-email with the owner's own address"):
            self.gather("--admin-email", "developer@example.com", saved=named)
        # Once provisioned, they are fixed to what the provisioning record says: every change is named in one
        # refusal, whatever the answers say.
        provisioned = {**named, "provisioned": {
            "organisation": "local", "owner": {"name": "Aubrey Example", "email": "aubrey@example.com"},
            "officers": ["atlas", "ouzel"], "inviteSettled": True}}
        self.assertEqual(self.gather("--admin-name", "Aubrey Example", "--organisation", "local",
                                     saved=provisioned)["adminName"], "Aubrey Example")
        for extra, flags in ((("--organisation", "acme"), "--organisation"),
                             (("--admin-email", "aubrey@example.org", "--admin-name", "Aubrey Ex"),
                              "--admin-email, --admin-name")):
            with self.subTest(extra=extra), self.assertRaisesRegex(
                    fleet_setup.SetupError, "^This fleet is provisioned in organisation local with owner Aubrey "
                    rf"Example <aubrey@example.com>, which setup cannot change: .* Leave out {flags}, or"):
                self.gather(*extra, saved=provisioned)
        # Answers saved by a run that failed before its provisioning was recorded do not move the record.
        with self.assertRaisesRegex(fleet_setup.SetupError, "Leave out --organisation, or"):
            self.gather(saved={**provisioned, "organisation": "elsewhere"})

    def test_a_paired_fleet_has_no_demo(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertIs(answers["demo"], False)
        self.assertIs(self.gather("--no-demo", saved=answers)["demo"], False)
        with self.assertRaisesRegex(fleet_setup.SetupError, "Demo data needs development sign-in.*leave out --demo"):
            self.gather("--private-network", PAIRED_CHOICE, "--demo")
        with self.assertRaisesRegex(fleet_setup.SetupError, "leave out --demo"):
            self.gather("--demo", saved=answers)
        # Other new fleets keep the demo's default.
        self.assertIs(self.gather()["demo"], True)

    def run_setup(self, *extra, network=PAIRED_CHOICE, provision=None, fail=None):
        """A real run with the API, the installer and the VM's commands stubbed, up to its summary, or until fail, a
        function setup calls, fails. Returns what it said and wrote to standard output, its error, the
        specifications provisioning was given and the installed configurations the installer checked."""
        specs, said, output, checked = [], [], io.StringIO(), []

        def compose(*args, capture=False, input_text=None, **_):
            if "auth:provision-fleet" in args:
                specs.append(json.loads(input_text))
                if provision is not None:
                    return provision(specs[-1])
                return json.dumps({"organisationId": INITIATIVE, "ownerId": INITIATIVE, "ownerCreated": True,
                                   "fleetId": INITIATIVE, "initiativeId": INITIATIVE, "officers": [], "projects": [],
                                   "grant": {"id": INITIATIVE, "token": GRANT, "expiresAt": "2026-12-30T16:00:00Z",
                                             "maxUses": 2}})
            return ""

        def installer(path, **kwargs):
            checked.append(json.loads(path.read_text()))
            plan_only(path, **kwargs)
        ingress = Mock(isolation_args=[], network=fleet_setup.private_network.Network.parse(network))
        with contextlib.ExitStack() as stack:
            for target, name, kwargs in (
                    (fleet_setup.pwd, "getpwnam", {}), (runtime, "directory", {}), (runtime, "account", {}),
                    (fleet_setup.private_network.IngressPlan, "prepare", {"return_value": ingress}),
                    (fleet_setup.private_network, "remove", {}),
                    (fleet_setup, "history_database", {"return_value": None}),
                    (fleet_setup, "compose", {"side_effect": compose}),
                    (fleet_setup, "api_token", {"side_effect": AssertionError("no development token")}),
                    (fleet_setup, "api_call", {"side_effect": AssertionError("no development token")}),
                    (fleet_setup, "say", {"side_effect": said.append}),
                    (fleet_setup, "summary", {"side_effect": fleet_setup.PostActivationError("stop here")})):
                stack.enter_context(patch.object(target, name, **kwargs))
            api_up = stack.enter_context(patch.object(fleet_setup, "api_up", return_value=True))
            seed = stack.enter_context(patch.object(fleet_setup, "seed_demo"))
            stack.enter_context(setup_stubs.effective_uid(fleet_setup, 0))
            stack.enter_context(setup_stubs.patch_installer(fleet_setup, side_effect=installer))
            stack.enter_context(setup_stubs.host_commands(fleet_setup))
            if fail:
                stack.enter_context(patch.object(fleet_setup, fail, side_effect=fleet_setup.SetupError("failed")))
            stack.enter_context(contextlib.redirect_stdout(output))
            stopped = stack.enter_context(self.assertRaises(fleet_setup.SetupError))
            fleet_setup.setup(fleet_setup.parse_args([*self.argv, "--private-network", network, *extra]))
        seed.assert_not_called()
        self.api_started = api_up.called and fail != "api_up"
        return "\n".join(said) + output.getvalue(), str(stopped.exception), specs, checked

    def files_holding(self, secret):
        return sorted(str(path.relative_to(fleet_setup.INPUTS)) for path in fleet_setup.INPUTS.rglob("*")
                      if path.is_file() and secret in path.read_text(errors="replace"))

    def test_a_new_paired_fleet_is_provisioned_as_root_without_development_sign_in(self):
        said, error, specs, checked = self.run_setup("--admin-name", "Aubrey Example")
        self.assertEqual(error, "stop here")
        self.assertEqual(specs, [{
            "organisation": "local",
            "owner": {"name": "Aubrey Example", "email": "aubrey@example.com"},
            "fleet": {"slug": "example-fleet", "name": "Example Fleet", "ircHost": "fleet.example.com", "ircPort": 6697,
                      "ircTls": True, "ircWebsocketUrl": None, "vmHost": None, "fleetApiUrl": None,
                      "starbaseChannel": "#example-fleet-starbase", "commandChannel": "#example-fleet-command"},
            "rearAdmiral": {"name": "atlas", "ircNick": "atlas", "model": "claude-fable-5-2"},
            "captains": [{"name": "ouzel", "ircNick": "ouzel", "model": "claude-opus-5-6", "ship": "Ouzel",
                          "channel": "#ouzel"}],
        }])
        answers = self.saved()
        self.assertEqual((answers["signIn"], answers["initiativeId"], answers["demo"]), ("pairing", INITIATIVE, False))
        # The record is the specification's, as sent; the invite is settled only at the end of a successful run.
        self.assertEqual(answers["provisioned"], {
            "organisation": "local", "owner": {"name": "Aubrey Example", "email": "aubrey@example.com"},
            "officers": ["atlas", "ouzel"], "inviteSettled": False})
        installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
        self.assertEqual(installed["api"], {"url": "http://127.0.0.1:3000", "initiatives": [INITIATIVE],
                                            "enrolment": True})
        self.assertEqual(installed["irc"]["compose"]["channels"], [])  # No demo channels.
        # Workstations reach IRC at the private name; the installer checked the fleet with it, officers on loopback.
        self.assertEqual([config["irc"]["advertise"] for config in checked], [PAIRED_IRC] * len(checked))
        self.assertEqual({config["irc"].get("port", 6667) for config in checked}, {6667})
        self.assertNotIn("apiToken", fleet_setup.read_json(fleet_setup.INPUTS / "fleet.secrets.json"))
        # The grant is in its own file only: never said, printed or in any other file.
        self.assertNotIn(GRANT, said)
        self.assertEqual(self.files_holding(GRANT), [f"fleet.secrets/{runtime.ENROLMENT_TOKEN}"])
        self.assertEqual(stat.S_IMODE((fleet_setup.INPUTS / "fleet.secrets" / runtime.ENROLMENT_TOKEN).stat().st_mode),
                         0o600)
        # The summary tells install.sh the fleet pairs, and that it has no demo.
        with patch.object(fleet_setup.pwd, "getpwnam"):
            members = fleet_setup.roster(answers, *fleet_setup.check_answers(answers))
        values = fleet_setup.summary(answers, members, False, installed, "root")
        self.assertEqual((values["SUBSPACE_SIGN_IN"], values["SUBSPACE_DEMO"]), ("pairing", "0"))
        # Every paired fleet, its private network on or off, and no other.
        self.assertEqual((values["SUBSPACE_IRC_ADVERTISE_HOST"], values["SUBSPACE_IRC_ADVERTISE_PORT"]),
                         ("fleet.example.com", "6697"))
        # The pairing step for every paired fleet; Desktop's IRC address only while the private network is on. Other
        # fleets' summaries have neither, exactly as before.
        plain = fleet_setup.summary(answers, members, False, installed, "development")
        self.assertFalse({"SUBSPACE_SIGN_IN", "SUBSPACE_IRC_ADVERTISE_HOST", "SUBSPACE_IRC_ADVERTISE_PORT"} & set(plain))
        for registration, network, added in (("root", "off", {"SUBSPACE_SIGN_IN": "pairing"}),
                                             ("operator", PAIRED_CHOICE, {}), (None, PAIRED_CHOICE, {})):
            values = fleet_setup.summary({**answers, "privateNetwork": network}, members, False, installed, registration)
            self.assertEqual(values, {**plain, **added}, (registration, network))
        # A rerun, with the same flags and no --accept-officer-tracker-access-loss: asked nothing, warned of nothing,
        # and the recorded initiative passed on, adopted only when --initiative names it.
        said, error, specs, _ = self.run_setup("--admin-name", "Aubrey Example", "--initiative", INITIATIVE)
        self.assertEqual(error, "stop here")
        self.assertNotIn("tracker access", said)
        self.assertEqual(specs[0]["initiative"], {"id": INITIATIVE, "adopt": True})
        # A settled invite stays settled when the fleet is provisioned again.
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", {
            **self.saved(), "provisioned": {**self.saved()["provisioned"], "inviteSettled": True}})
        said, error, specs, _ = self.run_setup()
        self.assertEqual(specs[0]["initiative"], {"id": INITIATIVE})
        self.assertEqual(specs[0]["owner"]["name"], "Aubrey Example")
        self.assertIs(self.saved()["provisioned"]["inviteSettled"], True)

    def test_the_same_command_runs_again_after_a_failure_on_either_side_of_provisioning(self):
        command = ("--admin-name", "Aubrey Example", "--organisation", "acme")
        # Before provisioning: the API did not start. Nothing is provisioned, and the same command runs again.
        _, error, specs, _ = self.run_setup(*command, fail="api_up")
        self.assertEqual((error, specs), ("failed", []))
        self.assertNotIn("provisioned", self.saved())
        _, error, specs, _ = self.run_setup(*command, fail="installer_apply")
        # After it: the installer failed. The fleet is provisioned, and the same command runs again.
        self.assertEqual(error, "failed")
        self.assertEqual([spec["owner"] for spec in specs], [{"name": "Aubrey Example", "email": "aubrey@example.com"}])
        self.assertEqual(self.saved()["provisioned"]["organisation"], "acme")
        _, error, specs, _ = self.run_setup(*command)
        self.assertEqual(error, "stop here")
        self.assertEqual((specs[0]["organisation"], specs[0]["initiative"]), ("acme", {"id": INITIATIVE}))
        # A different owner or organisation now stops the run before anything changes.
        _, error, specs, _ = self.run_setup("--admin-name", "Aubrey Example", "--organisation", "other")
        self.assertRegex(error, "^This fleet is provisioned in organisation acme .* Leave out --organisation, or")
        self.assertEqual((specs, self.api_started), ([], False))
        self.assertEqual(self.saved()["organisation"], "acme")

    def test_only_a_paired_fleets_irc_hook_has_the_private_name(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        environment = fleet_setup.api_mode(answers).environment
        hook = fleet_setup.desired_irc_hook(answers, environment, "root")
        self.assertEqual((hook["IRC_AUTH_ORGANISATION"], hook["IRC_AUTH_SERVERS"].split(",")[-1]),
                         ("pairing:local", "fleet.example.com:6697"))
        # The same answers and settings, registered another way: neither the private name nor pairing's organisation.
        development = {**environment, **fleet_setup.DEV_AUTH}
        for registration, settings in (("development", development), ("operator", environment),
                                       ("operator", development)):
            with self.subTest(registration=registration, providers=settings["AUTH_PROVIDERS"]):
                hook = fleet_setup.desired_irc_hook(answers, settings, registration)
                self.assertNotIn("fleet.example.com", hook.get("IRC_AUTH_SERVERS", ""))
                self.assertFalse(hook.get("IRC_AUTH_ORGANISATION", "").startswith("pairing:"))

    def left_pairing(self, network=PAIRED_CHOICE, operators=None):
        """For each of LEFT_PAIRING, from an api.env a paired run rendered (or one with operators' own hook): the
        rerun's IRC hook and the API's settings with it, as api_up writes them."""
        (fleet_setup.INPUTS / "api.env").unlink(missing_ok=True)  # A new fleet, which setup pairs.
        answers = self.gather("--private-network", PAIRED_CHOICE)
        self.assertEqual(answers["signIn"], "pairing")
        first = fleet_setup.api_mode(answers)
        rendered = {**first.environment, **(operators or fleet_setup.planned_irc_hook(answers, first))}
        for name, settings in LEFT_PAIRING:
            self.api_env(fleet_setup.render_api_env({**rendered, **settings}, signed=first.signed,
                                                    original=first.original, pin_port=first.pin_port))
            rerun = self.gather("--private-network", network, saved=answers)
            mode = fleet_setup.api_mode(rerun)
            hook = fleet_setup.planned_irc_hook(rerun, mode)
            environment = {key: value for key, value in mode.environment.items()
                           if key not in fleet_setup.API_IRC_HOOK_SETTINGS}
            yield name, hook, {**environment, **hook}

    def test_leaving_pairing_drops_setups_own_irc_hook(self):
        paired = {"IRC_CREDENTIAL_SECRET_FILE": "/run/subspace-managed-irc/credential-secret",
                  "IRC_AUTH_HOOK_TOKEN_FILE": "/run/subspace-managed-irc/hook-token",
                  "IRC_AUTH_ORGANISATION": "pairing:local",
                  "IRC_AUTH_SERVERS": "127.0.0.1:6667,127.0.0.1:6697,fleet.example.com:6697"}
        development = {**paired, "IRC_AUTH_ORGANISATION": "dev:local",
                       "IRC_AUTH_SERVERS": "127.0.0.1:6667,127.0.0.1:6697"}
        # Setup's own hook goes with a provider the API no longer offers; development sign-in gets setup's own.
        # Under pairing and WorkOS, pairing's hook is still valid and stays.
        expected = {"workos": {}, "entra": {}, "dev": development, "pairing,workos": paired}
        self.assertEqual(dict((name, hook) for name, hook, _ in self.left_pairing()), expected)
        # One written for an older private name is setup's too.
        hooks = dict((name, hook) for name, hook, _ in self.left_pairing(network=RENAMED_CHOICE))
        self.assertEqual((hooks["workos"], hooks["entra"]), ({}, {}))
        # An operator's own hook is never touched, even with the paths the private access guide gives.
        operators = {**paired, "IRC_AUTH_ORGANISATION": "workos:org_EXAMPLE",
                     "IRC_AUTH_SERVERS": "fleet.example.com:6697"}
        for name, hook, _ in self.left_pairing(operators=operators):
            self.assertEqual(hook, operators, name)
        # Nor one for another pairing organisation, or with files of the operator's own.
        for operators in ({**paired, "IRC_AUTH_ORGANISATION": "pairing:elsewhere"},
                          {**paired, "IRC_CREDENTIAL_SECRET_FILE": "/etc/example/credential-secret",
                           "IRC_AUTH_HOOK_TOKEN_FILE": "/etc/example/hook-token"}):
            for name, hook, _ in self.left_pairing(operators=operators):
                self.assertEqual(hook, operators, name)

    def test_a_paired_fleet_on_a_remote_irc_server_has_no_hook(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        mode = fleet_setup.api_mode(answers)
        self.api_env(fleet_setup.render_api_env({**mode.environment, **fleet_setup.planned_irc_hook(answers, mode)},
                                                signed=mode.signed, original=mode.original, pin_port=mode.pin_port))
        remote = {**answers, "irc": "remote", "ircHost": "irc.example.com", "privateNetwork": "off"}
        mode = fleet_setup.api_mode(remote)
        self.assertEqual(mode.registration, "root")
        self.assertEqual(fleet_setup.planned_irc_hook(remote, mode), {})

    def test_an_operators_documented_irc_hook_survives_a_rerun(self):
        # The block docs/private-access.md gives, on a WorkOS fleet and on one that set up pairing by hand, with the
        # organisation plain, quoted and as a Compose expression: the rerun returns it and writes it back as it was.
        block = ("IRC_CREDENTIAL_SECRET_FILE=/run/subspace-managed-irc/credential-secret\n"
                 "IRC_AUTH_HOOK_TOKEN_FILE=/run/subspace-managed-irc/hook-token\n"
                 "IRC_AUTH_ORGANISATION={organisation}\nIRC_AUTH_SERVERS=fleet.example.com:6697\n")
        fleets = (("AUTH_PROVIDERS=workos\nWORKOS_CLIENT_ID=client_EXAMPLE\n", "workos:org_EXAMPLE"),
                  ("AUTH_PROVIDERS=pairing\nDEVICE_TOKEN_AUDIENCE=https://fleet.example.com\n", "pairing:local"),
                  ("AUTH_PROVIDERS=workos\nWORKOS_CLIENT_ID=client_EXAMPLE\n", "pairing:local"))
        for providers, organisation in fleets:
            for written in (organisation, f'"{organisation}"', "${IRC_ORG}"):
                with self.subTest(providers=providers.split("\n")[0], organisation=written), \
                        patch.dict(fleet_setup.os.environ, {"IRC_ORG": organisation}):
                    text = ("ENABLE_DEV_AUTH=false\nNODE_ENV=production\n" + providers
                            + block.format(organisation=written))
                    self.api_env(text)
                    answers = self.gather("--private-network", PAIRED_CHOICE, saved=self.gather())
                    self.assertNotIn("signIn", answers)
                    mode = fleet_setup.api_mode(answers)
                    hook = fleet_setup.planned_irc_hook(answers, mode)
                    self.assertEqual(hook["IRC_AUTH_ORGANISATION"], written)
                    # api.env as api_up writes it: the hook settings replaced by the returned ones.
                    merged = {key: value for key, value in mode.environment.items()
                              if key not in fleet_setup.API_IRC_HOOK_SETTINGS}
                    rendered = fleet_setup.render_api_env({**merged, **hook}, signed=mode.signed,
                                                          original=mode.original, pin_port=mode.pin_port)
                    self.assertEqual([line for line in rendered.splitlines() if line.startswith("IRC_")],
                                     block.format(organisation=written).splitlines())

    @BUN
    def test_the_api_starts_after_leaving_pairing(self):
        with tempfile.TemporaryDirectory() as folder:
            for name, hook, environment in self.left_pairing():
                with self.subTest(name=name):
                    for setting, file in fleet_setup.IRC_HOOK_FILES.items():
                        # The mounted files, as irc_hook_files writes them.
                        (Path(folder) / file).write_text(("a" if "secret" in file else "b") * 48)
                        if setting in environment:
                            environment[setting] = str(Path(folder) / file)
                    self.assertIsNone(bun_probe(self, CONFIG_PROBE, {
                        **{key: str(value) for key, value in environment.items()},
                        "DATABASE_BACKEND": "sqlite", "SQLITE_DATABASE_PATH": f"{folder}/tracker.sqlite"}))

    def test_the_api_and_the_fleets_record_follow_a_new_private_name(self):
        answers = self.gather("--private-network", PAIRED_CHOICE)
        mode = fleet_setup.api_mode(answers)
        # api.env as api_up writes it, with the audience and IRC hook for the first name.
        environment = {**mode.environment, **fleet_setup.planned_irc_hook(answers, mode)}
        self.api_env(fleet_setup.render_api_env(environment, signed=mode.signed, original=mode.original,
                                                pin_port=mode.pin_port))
        renamed = self.gather("--private-network", RENAMED_CHOICE, saved=answers)
        mode = fleet_setup.api_mode(renamed)
        self.assertEqual(mode.environment["DEVICE_TOKEN_AUDIENCE"], "https://fleet2.example.com")
        self.assertEqual(fleet_setup.planned_irc_hook(renamed, mode)["IRC_AUTH_SERVERS"],
                         "127.0.0.1:6667,127.0.0.1:6697,fleet2.example.com:6697")
        self.assertEqual(fleet_setup.paired_irc_address(renamed)["host"], "fleet2.example.com")
        network = fleet_setup.private_network.Network.parse(RENAMED_CHOICE)
        with patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare, \
                patch.object(fleet_setup, "say"):
            fleet_setup.planned_private_ingress(network, renamed)
        prepare.assert_called_once()
        # With the network off, the audience stays as it is, and workstations have no private name.
        off = self.gather("--private-network", "off", saved=answers)
        mode = fleet_setup.api_mode(off)
        self.assertEqual(mode.environment["DEVICE_TOKEN_AUDIENCE"], "https://fleet.example.com")
        self.assertEqual(fleet_setup.planned_irc_hook(off, mode)["IRC_AUTH_SERVERS"], "127.0.0.1:6667,127.0.0.1:6697")
        self.assertIsNone(fleet_setup.paired_irc_address(off))
        # End to end: the fleet's record and the installed configuration follow the new name.
        (fleet_setup.INPUTS / "api.env").unlink()
        self.run_setup()
        _, error, specs, checked = self.run_setup(network=RENAMED_CHOICE)
        self.assertEqual(error, "stop here")
        self.assertEqual(specs[0]["fleet"]["ircHost"], "fleet2.example.com")
        self.assertEqual({config["irc"]["advertise"]["host"] for config in checked}, {"fleet2.example.com"})

    def test_a_refused_first_provisioning_fixes_nothing(self):
        def refused(_spec):
            raise fleet_setup.SetupError("docker compose failed with exit code 1.")
        # The first provisioning is refused: nothing is recorded as provisioned, so the owner and organisation can
        # still be corrected.
        _, error, specs, _ = self.run_setup(provision=refused)
        self.assertEqual((error, len(specs)), (fleet_setup.pairing_setup.REFUSED, 1))
        self.assertNotIn("provisioned", self.saved())
        _, error, specs, _ = self.run_setup("--admin-email", "tamsin@example.org", "--admin-name", "Tamsin Pryor",
                                            "--organisation", "acme")
        self.assertEqual(error, "stop here")
        self.assertEqual((specs[0]["organisation"], specs[0]["owner"]),
                         ("acme", {"name": "Tamsin Pryor", "email": "tamsin@example.org"}))
        self.assertEqual((self.saved()["provisioned"]["organisation"], self.saved()["provisioned"]["owner"]),
                         ("acme", {"name": "Tamsin Pryor", "email": "tamsin@example.org"}))

    def test_a_refused_provisioning_keeps_the_recorded_initiative(self):
        self.run_setup()

        def refused(_spec):
            raise fleet_setup.SetupError("docker compose failed with exit code 1.")
        # A mistyped (or archived, or moved) initiative: refused, and the fleet keeps the one it had.
        said, error, specs, _ = self.run_setup("--initiative", MISTYPED, provision=refused)
        self.assertEqual(error, fleet_setup.pairing_setup.REFUSED)
        self.assertIn("--initiative ''", error)
        self.assertIn("Private access stays off until a run succeeds: until then, reach the fleet over SSH.", error)
        self.assertIn("If it says an officer is deactivated or has another rank, an administrator has to change the "
                      "record: first run setup again with the previous roster, which brings private access back. If it "
                      "says a name is taken, choose another for that officer.", error)
        self.assertEqual(specs[0]["initiative"], {"id": MISTYPED, "adopt": True})
        self.assertEqual(self.saved()["initiativeId"], INITIATIVE)
        said, error, specs, _ = self.run_setup()
        self.assertEqual((error, specs[0]["initiative"]), ("stop here", {"id": INITIATIVE}))

    def test_an_unreadable_provisioning_never_shows_its_output(self):
        for output in ("not json", json.dumps({"grant": {"token": GRANT}}),
                       json.dumps({"grant": {"token": "senr1.short"}, "initiativeId": INITIATIVE})):
            with self.subTest(output=output[:20]):
                said, error, _, _ = self.run_setup(provision=lambda spec, output=output: output)
                self.assertEqual(error, fleet_setup.pairing_setup.UNREADABLE)
                self.assertNotIn(GRANT, said)
                self.assertEqual(self.files_holding(GRANT), [])
                # Recorded before its output was read: the API has provisioned the fleet.
                self.assertEqual(self.saved()["provisioned"]["officers"], ["atlas", "ouzel"])

    def test_a_paired_fleets_agent_dispatch_goes_through_signed_access(self):
        # A captain with crew and a repository, which an offer's answer needs; dispatch on, decision DMs off and on.
        self.argv[self.argv.index("--no-agent-dispatch")] = "--agent-dispatch"
        self.argv += ["--repositories", "https://github.com/example/project.git", "--crew-claude", "1",
                      "--crew-codex", "0", "--crew-names", "Ouzel=Rigel"]
        for dms in ("--no-decision-outcome-dms", "--decision-outcome-dms"):
            for network in (PAIRED_CHOICE, "off"):
                with self.subTest(dms=dms, network=network):
                    said, error, specs, checked = self.run_setup(dms, network=network)
                    self.assertEqual(error, "stop here")
                    self.assertEqual(len(specs), 1)
                    # Never a development token: the rear admiral's gateway signs as its enrolled identity.
                    self.assertEqual({config["agentDispatch"]["enabled"] for config in checked}, {True})
                    for path in ("fleet.secrets.json", "fleet.json"):
                        self.assertNotIn("rearAdmiralApiToken", (fleet_setup.INPUTS / path).read_text())
                    installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
                    self.assertTrue(installed["agentDispatch"]["enabled"])
                    self.assertIs(installed["agentDispatch"].get("decisionOutcomeDms", False),
                                  dms == "--decision-outcome-dms")
                    self.assertTrue(installed["api"]["enrolment"])

    def test_a_paired_fleet_is_provisioned_with_an_incident_dispatch_watch(self):
        # The fleet's records leave out the watch, which needs agent dispatch, as they leave out dispatch itself.
        watches = fleet_setup.INPUTS.parent / "watches.json"
        watches.write_text(json.dumps([{"id": "web", "mode": "dispatch", "service": "web", "environment": "production",
                    "source": {"type": "module", "path": "/opt/example/monitor.ts"},
                    "subspace": {"projectId": "00000000-0000-4000-8000-0000000000b1", "tracker": "web-failures"}}]))
        self.argv[self.argv.index("--no-agent-dispatch")] = "--agent-dispatch"
        self.argv += ["--repositories", "https://github.com/example/project.git", "--crew-claude", "1",
                      "--crew-codex", "0", "--crew-names", "Ouzel=Rigel", "--ready-for-agents-offers",
                      "--incident-monitoring-config", str(watches)]
        for network in (PAIRED_CHOICE, "off"):
            with self.subTest(network=network):
                _, error, specs, checked = self.run_setup(network=network)
                self.assertEqual((error, len(specs)), ("stop here", 1))
                installed = fleet_setup.read_json(fleet_setup.INPUTS / "fleet.json")
                self.assertEqual([watch["mode"] for watch in installed["incidentMonitoring"]], ["dispatch"])
                self.assertEqual({cfg["incidentMonitoring"][0]["mode"] for cfg in checked}, {"dispatch"})

    def test_other_fleets_on_a_private_network_still_refuse_dispatch(self):
        # Pairing set up by hand, WorkOS, and a paired fleet whose api.env now names another provider too: only a
        # fleet setup provisions as root has dispatch with private ingress, so the others are refused as before.
        network = fleet_setup.private_network.Network.parse(PAIRED_CHOICE)
        base = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": True, "allowPorts": [],
                "organisation": "local", "privateNetwork": PAIRED_CHOICE}
        production = "ENABLE_DEV_AUTH=false\nNODE_ENV=production\nDEVICE_TOKEN_AUDIENCE=https://fleet.example.com\n"
        development = "AUTH_PROVIDERS=dev\nENABLE_DEV_AUTH=true\nNODE_ENV=development\n"
        for answers, text in (({}, production + "AUTH_PROVIDERS=pairing\n"),
                              ({}, production + "AUTH_PROVIDERS=workos\nWORKOS_CLIENT_ID=client_EXAMPLE\n"),
                              ({"signIn": "pairing"},
                               production + "AUTH_PROVIDERS=pairing,workos\nWORKOS_CLIENT_ID=client_EXAMPLE\n"),
                              # Development sign-in, on a fleet setup never paired and on one it paired once.
                              ({}, development), ({"signIn": "pairing"}, development),
                              # A fleet setup did not pair is refused before its api.env is read, as always.
                              ({}, "not an assignment\n")):
            with self.subTest(text=text, answers=answers), \
                    patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare:
                self.api_env(text)
                with self.assertRaisesRegex(fleet_setup.SetupError, "^Guided agent dispatch still uses development "
                                            "sign-in; pass --no-agent-dispatch.$"):
                    fleet_setup.planned_private_ingress(network, {**base, **answers})
                prepare.assert_not_called()
        # A paired fleet's own passes.
        self.api_env("ENABLE_DEV_AUTH=false\nNODE_ENV=production\nAUTH_PROVIDERS=pairing\n")
        with patch.object(fleet_setup.private_network.IngressPlan, "prepare") as prepare, patch.object(fleet_setup, "say"):
            fleet_setup.planned_private_ingress(network, {**base, "signIn": "pairing"})
        prepare.assert_called_once()

    def test_a_removed_officer_is_named(self):
        captains = self.argv.index("Ouzel")
        # A roster that was never provisioned names no one.
        self.argv[captains] = "Ouzel,Wren"
        self.run_setup(fail="api_up")
        self.argv[captains] = "Ouzel,Vireo"
        said, _, _, _ = self.run_setup()
        self.assertNotIn("left the roster", said)
        # Taken out, with a run that failed before provisioning in between: named all the same, once.
        self.argv[captains] = "Ouzel"
        _, error, specs, _ = self.run_setup(fail="api_up")
        self.assertEqual((error, specs), ("failed", []))
        said, error, specs, _ = self.run_setup()
        self.assertEqual(error, "stop here")
        self.assertIn("WARNING: vireo left the roster, but their agent records in the Subspace API stay active until "
                      "an administrator deactivates them.", said)
        said, _, _, _ = self.run_setup()
        self.assertNotIn("left the roster", said)

    def finish(self, registration="root", invite_output=None, settled=False, terminal=True, argv=(),
               stdin=True):
        answers = {"api": True, "toolchains": "none", "lockdown": True, "operator": "operator", "agentDispatch": False,
                   "irc": "local", "localDemo": False, "adminEmail": "aubrey@example.org", "organisation": "acme",
                   "allowPorts": [], "sshFrom": [], "access": "ssh", "signIn": "pairing", "admin": "admiral",
                   "privateNetwork": PAIRED_CHOICE, "provisioned": {
                       "organisation": "acme", "owner": {"name": "aubrey", "email": "aubrey@example.com"},
                       "officers": ["atlas"], "inviteSettled": settled}}
        values = {"SUBSPACE_CHANNELS": "#starbase #command #ship", "SUBSPACE_FLEET_NAME": "Example Fleet",
                  "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": ""}
        host, calls, output = Mock(), [], Terminal() if terminal else io.StringIO()
        host.apply_lockdown.return_value = "0123456789abcdef"
        (fleet_setup.INPUTS / "answers.json").unlink(missing_ok=True)

        def compose(*args, **_):
            calls.append(args)
            if isinstance(invite_output, Exception):
                raise invite_output
            return invite_output if invite_output is not None else (
                "Created organisation pairing:acme.\nFound owner aubrey, member x.\n"
                "Single-use pairing invite, valid until 2026-12-30T17:00:00.000Z. Give it only to the owner:\n"
                f"{INVITE}")
        with patch.object(fleet_setup, "ownership_check"), patch.object(fleet_setup, "run"), \
                patch.object(fleet_setup.private_network, "retire_account"), \
                patch.object(fleet_setup, "summary", return_value=values), \
                patch.object(fleet_setup, "compose", side_effect=compose), \
                patch.object(fleet_setup, "say") as say, patch.object(sys, "stdout", output), \
                patch.object(sys, "stdin", Terminal() if stdin else io.StringIO()):
            fleet_setup.finish_setup(fleet_setup.Applied(
                fleet_setup.parse_args(list(argv)), answers, [], {}, None, None, {"url": "x"}, "", False, {}, host,
                registration))
        said = [entry.args[0] for entry in say.call_args_list]
        kept = [str(entry) for entry in host.mock_calls] + [
            path.read_text() for path in fleet_setup.INPUTS.rglob("*") if path.is_file()]
        return said, output.getvalue(), calls, kept

    def test_the_owner_invite_is_printed_once_to_a_terminal_and_kept_nowhere(self):
        said, printed, calls, kept = self.finish()
        self.assertEqual(calls, [("exec", "-u", "0", "-T", "api", "bun", "run", "--silent", "auth:owner", "acme")])
        self.assertEqual(printed.count(INVITE), 1)
        self.assertTrue(printed.endswith(f"{INVITE}\n"))
        self.assertFalse(any(INVITE in line for line in said + kept))
        self.assertIn("the owner's invite, for aubrey@example.com", said[-1])  # The provisioned owner.
        self.assertIn("agent dispatch is off; 'subspace-setup --agent-dispatch' switches it on.", said)
        self.assertNotIn("Found owner", printed)  # Only the code, never the rest of auth:owner's output.
        # Officers take orders from --admin's account, which the closing lines say how to reach.
        self.assertIn("officers take orders only from the IRC account admiral, not the one the Subspace API gives the "
                      "owner: sign in as admiral at fleet.example.com, port 6697 with TLS, with the password "
                      "'sudo subspace-setup secret irc-admin' prints.", said)
        self.assertIs(self.saved()["provisioned"]["inviteSettled"], True)

        def command(line):
            return shlex.split(line.rpartition("in a terminal: " if "in a terminal" in line else "on this VM: ")[2])
        # Once settled, a rerun makes none, and gives this fleet's exact command, which makes no organisation.
        said, printed, calls, _ = self.finish(settled=True)
        self.assertEqual((calls, printed.strip()), ([], ""))
        self.assertIn("setup makes the owner's first invite only on its first successful run", said[-1])
        self.assertFalse((fleet_setup.INPUTS / "answers.json").exists())
        exact = command(said[-1])
        self.assertEqual(exact[0], "sudo")
        self.assertEqual(exact[-3:], ["--silent", "auth:owner", "acme"])
        self.assertTrue({"--project-name", "subspace-api", "exec", "-u", "0"} <= set(exact))
        self.assertFalse({"--name", "--email"} & set(exact))
        # Not interactive, as for a coding agent: no terminal for the code, none for its input, or a terminal with
        # --non-interactive, which ./install.sh --yes passes. No invite is made or printed, and the step is settled
        # all the same, so a later run in a terminal makes none nobody asked for.
        for unattended in ({"terminal": False}, {"stdin": False}, {"argv": ["--non-interactive"]}):
            with self.subTest(**unattended):
                said, printed, calls, _ = self.finish(**unattended)
                self.assertEqual((calls, printed.strip()), ([], ""))
                self.assertIn("it prints one only when run interactively, in a terminal", said[-1])
                self.assertEqual(command(said[-1]), exact)
                self.assertIs(self.saved()["provisioned"]["inviteSettled"], True)
        # A fleet that is not paired: neither.
        said, printed, calls, _ = self.finish("development")
        self.assertEqual((calls, printed.strip()), ([], ""))
        self.assertFalse(any("invite" in line for line in said))
        self.assertIn("agent dispatch is off; 'subspace-setup --agent-dispatch' switches it on.", said)
        self.assertFalse(any("take orders" in line for line in said))
        # An unreadable answer, or a failed command, in a terminal: a warning, setup goes on to its lockdown, and its
        # closing line gives neither an earlier run nor the terminal as the reason.
        for output in (f"Refused.\n{INVITE[:-1]}", fleet_setup.SetupError("docker compose failed with exit code 1.")):
            with self.subTest(output=str(output)[:20]):
                said, printed, calls, _ = self.finish(invite_output=output)
                self.assertEqual(printed.strip(), "")
                self.assertTrue({"WARNING: The local API did not return an owner invite.",
                                 "WARNING: docker compose failed with exit code 1."} & set(said))
                self.assertTrue(said[-1].startswith("For the owner's first invite, save one straight to Subspace "
                                                    "Desktop's device-invite"), said[-1])
                self.assertEqual(command(said[-1]), exact)
                self.assertIs(self.saved()["provisioned"]["inviteSettled"], True)

    def test_commands_for_development_sign_in_stop_clearly_on_a_paired_fleet(self):
        fleet_setup.write_json(fleet_setup.INPUTS / "answers.json", {"api": True, "signIn": "pairing", "slug": "x",
                                                                    "officerNames": "plain"})
        self.api_env("AUTH_PROVIDERS=pairing\nENABLE_DEV_AUTH=false\nNODE_ENV=production\n")
        with patch.object(fleet_setup, "compose", side_effect=AssertionError("no development token")):
            for command in (["token"], ["demo"], ["register-fleet", "-"]):
                with self.subTest(command=command), self.assertRaisesRegex(
                        fleet_setup.SetupError, "does not offer development sign-in|no longer offers development"):
                    with patch.object(sys, "stdin", io.StringIO("{}")):
                        fleet_setup.main(command)
        # A paired fleet's officers have plain names already, so rename-officers has nothing to do.
        with patch.object(fleet_setup, "installed_plan", return_value=[]), \
                patch.object(fleet_setup, "say") as say:
            fleet_setup.rename(fleet_setup.rename_parser().parse_args(["--dry-run"]), None)
        self.assertEqual(say.call_args_list[0].args[0], "this fleet's officers already have plain names.")

    def test_setup_assigns_a_paired_fleets_initiative(self):
        # The dry run checks with the run's own registration: a new paired fleet's, whatever api.env says yet.
        self.api_env("SENTRY_DSN=https://key@sentry.example.com/1\n")
        checked = []

        def check(*args, **_):
            checked.append(args[3])
            raise fleet_setup.SetupError("checked")
        with patch.object(fleet_setup, "ownership_check", side_effect=check):
            _, error, _, _ = self.run_setup("--dry-run", "--initiative", INITIATIVE)
        self.assertEqual((error, checked), ("checked", ["root"]))
        # ownership_lines is given it, and no request for an administrator follows a paired fleet's adoption.
        said, given = [], []
        with patch.object(fleet_setup, "agent_reader", return_value=(None, "no reader")), \
                patch.object(fleet_setup, "say", side_effect=said.append):
            for registration in ("root", "development", "operator"):
                said.clear()
                fleet_setup.ownership_check({"api": True, "slug": "example-fleet", "initiativeId": INITIATIVE}, [], {},
                                            registration, adopt=True)
                given.append(any("Ask an administrator" in line for line in said))
        self.assertEqual(given, [False, False, True])
        with patch.object(fleet_setup, "agent_reader", return_value=(lambda path: {}, None)), \
                patch.object(fleet_setup, "ownership_lines",
                             side_effect=lambda *_, **kw: given.append(kw["registration"]) or []):
            fleet_setup.ownership_check({"api": True, "initiativeId": INITIATIVE}, [], {}, "root", adopt=True)
        self.assertEqual(given[-1], "root")

    def test_the_dry_run_says_another_fleets_initiative_stops_a_paired_fleets_real_run(self):
        ownership = setup_test.TrackerOwnershipTests
        given, _ = ownership.api(ownership, [ownership.project(ownership, "OWN", "example/project", ownership.OWN)])

        def get(path):  # As the API answers: an initiative's effective fleets include those it inherits.
            row = given(path)
            return {**row, "effectiveFleetIds": [ownership.LOCAL]} if path.endswith(ownership.CHILD) else row
        stop = ("a real run stops before changing any tracker record, with private access off; pass --initiative '' "
                "to have setup find or create one.")
        # Another fleet's: the run stops; only --initiative adds this fleet to it, beside the other.
        lines = fleet_setup.ownership_lines(get, ["example/project"], ownership.WORKSPACE, registration="root")
        self.assertEqual(lines[0], f"WARNING: the fleet's initiative Local workspace ({ownership.WORKSPACE}) belongs "
                         f"to fleet Local fleet (local), so {stop} To add this fleet to it, pass --initiative "
                         f"{ownership.WORKSPACE}.")
        lines = fleet_setup.ownership_lines(get, ["example/project"], ownership.WORKSPACE, registration="root",
                                            adopt=True)
        self.assertEqual(lines[0], f"setup assigns the fleet's initiative Local workspace ({ownership.WORKSPACE}) to "
                         "this fleet.")
        # One that only inherits another fleet's: the API goes by its ancestors too, so the run stops, and the
        # warning names the fleet it inherits.
        lines = fleet_setup.ownership_lines(get, ["example/project"], ownership.CHILD, registration="root")
        self.assertEqual(lines[0], f"WARNING: the fleet's initiative Gateway work ({ownership.CHILD}) belongs to fleet "
                         f"Local fleet (local), so {stop} To add this fleet to it, pass --initiative {ownership.CHILD}.")
        lines = fleet_setup.ownership_lines(get, ["example/project"], ownership.CHILD, registration="root",
                                            adopt=True)
        self.assertEqual(lines[0], f"setup assigns the fleet's initiative Gateway work ({ownership.CHILD}) to this "
                         "fleet.")

    @BUN
    def test_the_api_provisions_the_specification_setup_sends_with_the_settings_it_renders(self):
        _, _, specs, _ = self.run_setup()
        environment = fleet_setup.api_mode(self.saved()).environment
        with tempfile.TemporaryDirectory() as folder:
            def provision(spec):
                return bun_probe(self, PROVISION_PROBE, {"spec": spec, "env": environment}, f"{folder}/tracker.sqlite")
            first = provision(specs[0])
            self.assertTrue(first["ownerCreated"])
            self.assertEqual([officer["name"] for officer in first["officers"]], ["atlas", "ouzel"])
            # A rerun finds the same owner, fleet, officers and initiative.
            again = provision({**specs[0], "initiative": {"id": first["initiativeId"]}})
            self.assertFalse(again["ownerCreated"])
            self.assertEqual({key: again[key] for key in ("ownerId", "fleetId", "initiativeId", "officers")},
                             {key: first[key] for key in ("ownerId", "fleetId", "initiativeId", "officers")})


if __name__ == "__main__":
    unittest.main()
