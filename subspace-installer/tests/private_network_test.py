"""Offline existing-network setup, TLS, lockdown and audit checks."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

VM = Path(__file__).resolve().parents[1] / "vm"
sys.path.insert(0, str(VM))
sys.path.insert(0, str(VM.parent / "lib"))
from engineer_model import ENGINEER_USER  # noqa: E402
import fleet_setup  # noqa: E402
from engineer_install import SUDOERS_D as ENGINEER_SUDOERS_D  # noqa: E402
import network  # noqa: E402
import private_network  # noqa: E402
import runtime  # noqa: E402
from private_network import IngressPlan, Network, PrivateNetworkError, check_certificate  # noqa: E402

import setup_stubs  # noqa: E402


def setUpModule():
    # Setup reaches no network here: no pinned Stargate commit is fetched and no Stargate source is checked, which
    # setup_test covers; the privacy audit runs through each test's command stub.
    setup_stubs.install(fleet_setup, "latest_stargate", "privacy_audit")


CHOICE = "fleet.example.com,eth0,10.20.1.4,10.21.0.0/24"
V6 = "fleet.example.com,example0,fd00:20::4,fd00:21::/64"
SSO = {"NODE_ENV": "production", "ENABLE_DEV_AUTH": "false", "AUTH_PROVIDERS": "workos", "AGENT_PORT": ""}
OWN = "https://fleet.example.com"  # CHOICE's own HTTPS origin
# Private ingress's two refusals, whole: the general conditions, and pairing's audience, never showing the value
# found.
GENERAL = (r"^Private ingress requires WorkOS, Entra or pairing in production, with development sign-in and the "
           r"header-only agent listener off\. Configure the API before enabling it\.$")
AUDIENCE = (r"^With pairing, private ingress requires DEVICE_TOKEN_AUDIENCE to be https://fleet\.example\.com\. "
            r"Configure the API before enabling it\.$")
# (changes to SSO, the refusal expected, or None to serve that API), for CHOICE's network.
SIGN_IN = (
    ({}, None), ({"AUTH_PROVIDERS": "entra"}, None), ({"AUTH_PROVIDERS": "workos,entra"}, None),
    ({"AUTH_PROVIDERS": "workos", "DEVICE_TOKEN_AUDIENCE": "https://other.example.com"}, None),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": OWN}, None),
    ({"AUTH_PROVIDERS": "entra,pairing", "DEVICE_TOKEN_AUDIENCE": OWN}, None),
    ({"AUTH_PROVIDERS": " workos , entra , pairing ", "DEVICE_TOKEN_AUDIENCE": f" {OWN} "}, None),
    # The API's own rule: AGENT_TOKEN_AUDIENCE is the device token audience while DEVICE_TOKEN_AUDIENCE is unset.
    ({"AUTH_PROVIDERS": "pairing", "AGENT_TOKEN_AUDIENCE": OWN}, None),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": " ", "AGENT_TOKEN_AUDIENCE": OWN}, None),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": "https://other.example.com",
      "AGENT_TOKEN_AUDIENCE": OWN}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing"}, AUDIENCE), ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": ""}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": "https://other.example.com"}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": "https://fleet.example.com:8443"}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": "http://fleet.example.com"}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": f"{OWN}/"}, AUDIENCE),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": "https://FLEET.example.com"}, AUDIENCE),
    ({"AUTH_PROVIDERS": "dev,pairing", "DEVICE_TOKEN_AUDIENCE": OWN}, GENERAL), ({"AUTH_PROVIDERS": "dev"}, GENERAL),
    ({"AUTH_PROVIDERS": "dev,pairing"}, GENERAL),  # the general conditions come first
    ({"AUTH_PROVIDERS": "workos,dev"}, GENERAL), ({"AUTH_PROVIDERS": ""}, GENERAL),
    ({"AUTH_PROVIDERS": " , "}, GENERAL),
    ({"AUTH_PROVIDERS": "workos,"}, GENERAL), ({"AUTH_PROVIDERS": None}, GENERAL),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": OWN, "AGENT_PORT": "3001"}, GENERAL),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": OWN, "ENABLE_DEV_AUTH": "true"}, GENERAL),
    ({"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": OWN, "NODE_ENV": "development"}, GENERAL),
    ({"AGENT_PORT": "3001"}, GENERAL), ({"ENABLE_DEV_AUTH": "true"}, GENERAL), ({"NODE_ENV": "development"}, GENERAL),
)


def sign_in_settings(changes):
    return {key: value for key, value in {**SSO, **changes}.items() if value is not None}


# Each caller passes the network it serves: an API paired for CHOICE's name is served there and refused for another.
PAIRED = {"AUTH_PROVIDERS": "pairing", "DEVICE_TOKEN_AUDIENCE": OWN}
CALLERS = ((CHOICE, None), ("other.example.com,eth0,10.20.1.4,10.21.0.0/24",
                             AUDIENCE.replace(r"fleet\.example\.com", r"other\.example\.com")))


# api.env as an operator may write it: (DEVICE_TOKEN_AUDIENCE lines, the refusal expected or None). Compose gives the
# API the unquoted value, without the comment, and an empty one falls back to AGENT_TOKEN_AUDIENCE.
WRITTEN = (
    ([f'DEVICE_TOKEN_AUDIENCE="{OWN}"'], None), ([f"DEVICE_TOKEN_AUDIENCE='{OWN}'"], None),
    ([f"DEVICE_TOKEN_AUDIENCE={OWN} # private name"], None),
    (['DEVICE_TOKEN_AUDIENCE=""', f"AGENT_TOKEN_AUDIENCE={OWN}"], None),
    (['DEVICE_TOKEN_AUDIENCE="https://other.example.com"'], AUDIENCE),
)


class SetupTests(setup_stubs.OfflineStargateTest):
    def test_network_is_opt_in_and_kept_until_replaced_or_disabled(self):
        args = fleet_setup.parse_args(["--non-interactive", "--name", "Example Fleet",
                                       "--rear-admiral", "Atlas", "--captains", "Ouzel", "--access", "cloudflare"])
        with tempfile.TemporaryDirectory() as inputs, patch.object(fleet_setup, "INPUTS", Path(inputs)):
            answers = fleet_setup.gather(args, {})
            self.assertIsNone(Network.parse(answers.get("privateNetwork")))
            args.private_network = CHOICE
            answers = fleet_setup.gather(args, answers)
            fleet_setup.save_answers(answers)
            args.private_network = None
            saved = fleet_setup.read_json(Path(inputs) / "answers.json")
            rerun = fleet_setup.gather(args, saved)
            self.assertEqual(rerun["privateNetwork"], CHOICE)
            self.assertEqual(rerun["access"], "cloudflare")
            args.private_network = "off"
            self.assertIsNone(Network.parse(fleet_setup.gather(args, rerun)["privateNetwork"]))

    def test_invalid_targets_fail_instead_of_widening_the_scope(self):
        for value in (
            CHOICE.replace("10.20.1.4", "0.0.0.0"), CHOICE.replace("10.20.1.4", "127.0.0.1"),
            CHOICE.replace("10.20.1.4", "203.0.113.4"), CHOICE.replace("eth0", "lo"),
            CHOICE.replace("10.21.0.0/24", "0.0.0.0/0"), CHOICE.replace("10.21.0.0/24", "10.0.0.0/7"),
            CHOICE.replace("10.21.0.0/24", "fd00::/8"), CHOICE.replace("eth0", 'a"b'),
            CHOICE.replace("10.21.0.0/24", "10.20.1.0/24"), V6.replace("fd00:21", "fd00:20"),
            CHOICE.replace("fleet.example.com", "a.localhost"), CHOICE.replace("fleet.example.com", "10.20.1.4"),
        ):
            with self.subTest(value=value), self.assertRaises(PrivateNetworkError):
                Network.parse(value)

    def test_only_the_proxy_user_may_relay_to_the_existing_api_port(self):
        answers = {"api": True, "operator": "operator", "privateNetwork": CHOICE, "agentDispatch": False}
        with tempfile.TemporaryDirectory() as inputs, patch.object(fleet_setup, "INPUTS", Path(inputs)), \
                patch.object(fleet_setup, "metadata_users", return_value=[]), \
                patch.object(fleet_setup.pwd, "getpwnam", side_effect=KeyError):
            mode = fleet_setup.api_mode(answers)
            args = fleet_setup.isolation_args(answers, [], (False, mode is not None and mode.listener),
                                             IngressPlan(Network.parse(CHOICE), 3000, "", ""), api_site=False)
        self.assertIn("3000:subspace-ingress", args)
        self.assertNotIn("443", args)
        self.assertNotIn("6697", args)
        self.assertIn("5432", args)

    def test_preflight_will_not_proxy_the_default_dev_backend_even_on_a_dry_run(self):
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": []}
        with tempfile.TemporaryDirectory() as inputs, patch.object(fleet_setup, "INPUTS", Path(inputs)), \
                patch.object(fleet_setup, "FLEET_ETC", Path(inputs) / "installed"):
            with self.assertRaisesRegex(PrivateNetworkError, "development sign-in"):
                fleet_setup.planned_private_ingress(Network.parse(CHOICE), answers)
            with self.assertRaisesRegex(fleet_setup.SetupError, "lockdown enabled"):
                fleet_setup.planned_private_ingress(Network.parse(CHOICE), {**answers, "lockdown": False})

    def test_sign_in_rule(self):
        for changes, refusal in SIGN_IN:
            with self.subTest(changes=changes):
                if refusal is None:
                    private_network.require_production_sign_in(sign_in_settings(changes), Network.parse(CHOICE))
                else:
                    with self.assertRaisesRegex(PrivateNetworkError, refusal):
                        private_network.require_production_sign_in(sign_in_settings(changes), Network.parse(CHOICE))

    def test_startup_checks_the_actual_running_api_not_the_desired_env_file(self):
        for choice, refusal in CALLERS:
            with self.subTest(choice=choice), ExitStack() as stack:
                stack.enter_context(patch("private_network.command", side_effect=[
                    "mock-id", json.dumps([f"{key}={value}" for key, value in sign_in_settings(PAIRED).items()]),
                ]))
                for name in ("account_receipt", "account_entries"):
                    stack.enter_context(patch.object(private_network, name, return_value=()))
                stack.enter_context(patch.object(private_network, "owns_account", return_value=True))
                stack.enter_context(patch.object(Network, "audit_firewall"))
                if refusal is None:
                    private_network.verify(choice)
                else:
                    with self.assertRaisesRegex(PrivateNetworkError, refusal):
                        private_network.verify(choice)

    def test_plan_reads_the_audience_as_compose_gives_it_to_the_api(self):
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": []}
        for lines, refusal in WRITTEN:
            with self.subTest(lines=lines), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                inputs = Path(directory) / "inputs"
                inputs.mkdir()
                text = "".join(f"{line}\n" for line in ["NODE_ENV=production", "ENABLE_DEV_AUTH=false",
                                                         "AUTH_PROVIDERS=pairing", *lines])
                (inputs / "api.env").write_text(text)
                stack.enter_context(patch.object(fleet_setup, "INPUTS", inputs))
                stack.enter_context(patch.object(fleet_setup, "FLEET_ETC", Path(directory) / "installed"))
                prepare = stack.enter_context(patch.object(IngressPlan, "prepare"))
                stack.enter_context(patch.object(fleet_setup, "say"))
                if refusal is None:
                    fleet_setup.planned_private_ingress(Network.parse(CHOICE), answers)
                    prepare.assert_called_once()
                    # api_up writes the operator's own text back, quotes and comment included.
                    mode = fleet_setup.api_mode(answers)
                    rendered = fleet_setup.render_api_env(mode.environment, signed=mode.signed,
                                                          original=mode.original, pin_port=mode.pin_port)
                    for line in lines:
                        self.assertIn(f"\n{line}\n", f"\n{rendered}")
                else:
                    with self.assertRaisesRegex(PrivateNetworkError, refusal):
                        fleet_setup.planned_private_ingress(Network.parse(CHOICE), answers)
                    prepare.assert_not_called()

    def test_plan_serves_only_an_api_with_production_sign_in_for_this_name(self):
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": []}
        for choice, refusal in CALLERS:
            with self.subTest(choice=choice), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                stack.enter_context(patch.object(fleet_setup, "INPUTS", Path(directory) / "inputs"))
                stack.enter_context(patch.object(fleet_setup, "FLEET_ETC", Path(directory) / "installed"))
                stack.enter_context(patch.object(fleet_setup, "api_environment",
                                                 return_value=(sign_in_settings(PAIRED), False)))
                prepare = stack.enter_context(patch.object(IngressPlan, "prepare"))
                stack.enter_context(patch.object(fleet_setup, "say"))
                if refusal is None:
                    fleet_setup.planned_private_ingress(Network.parse(choice), answers)
                    prepare.assert_called_once()
                else:
                    with self.assertRaisesRegex(PrivateNetworkError, refusal):
                        fleet_setup.planned_private_ingress(Network.parse(choice), answers)
                    prepare.assert_not_called()

    def test_plan_requires_explicit_acknowledgement_for_an_installed_local_api_block(self):
        answers = {"api": True, "irc": "local", "lockdown": True, "agentDispatch": False, "allowPorts": []}
        network = Network.parse(CHOICE)
        flag = "--accept-officer-tracker-access-loss"
        for document, api in (("inputs", {"url": "http://127.0.0.1:3000", "agentUrl": "http://127.0.0.1:3001"}),
                              ("installed", {"url": "http://127.0.0.1:3000", "enrolment": True})):
            with self.subTest(document=document), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root = Path(directory)
                inputs, installed = root / "inputs", root / "installed"
                fleet_setup.write_json(root / document / "fleet.json", {"api": api})
                binary = root / "haproxy"
                binary.touch()
                stack.enter_context(patch.object(fleet_setup, "INPUTS", inputs))
                stack.enter_context(patch.object(fleet_setup, "FLEET_ETC", installed))
                stack.enter_context(patch.object(private_network, "HAPROXY", binary))
                stack.enter_context(patch.object(fleet_setup, "api_environment", return_value=(SSO, False)))
                interface = stack.enter_context(patch.object(Network, "check_interface"))
                stack.enter_context(patch.object(fleet_setup, "secret_file", side_effect=["chain", "key"]))
                stack.enter_context(patch.object(private_network, "check_certificate"))
                run = stack.enter_context(patch.object(fleet_setup, "run"))
                say = stack.enter_context(patch.object(fleet_setup, "say"))
                with self.assertRaisesRegex(fleet_setup.SetupError, f"tracker access.*{flag}"):
                    fleet_setup.planned_private_ingress(network, answers)
                interface.assert_not_called()
                args = fleet_setup.parse_args([flag])
                ingress = fleet_setup.planned_private_ingress(
                    network, answers, accept_officer_tracker_access_loss=args.accept_officer_tracker_access_loss,
                )
                self.assertIn("mode tcp", ingress.config)
                self.assertEqual(ingress.bundle, "chain\nkey\n")
                run.assert_called_once()
                self.assertIn("signed enrolment", say.call_args_list[0].args[0])

    def test_guard_stops_the_proxy_when_firewall_or_api_verification_fails(self):
        for failures in ("allow-list missing", "unsafe API sign-in"):
            with self.subTest(failures=failures), patch.object(private_network, "verify",
                    side_effect=PrivateNetworkError(failures)), patch.object(private_network, "command") as command:
                with self.assertRaisesRegex(PrivateNetworkError, failures):
                    private_network.main(["verify", CHOICE])
                command.assert_not_called()
                with self.assertRaisesRegex(PrivateNetworkError, failures):
                    private_network.main(["verify", CHOICE, "--stop-on-failure"])
                command.assert_called_once_with("systemctl", "stop", "--no-block", private_network.UNIT.name)
        with patch.object(private_network, "verify"), patch.object(private_network, "command") as command:
            private_network.main(["verify", CHOICE, "--stop-on-failure"])
            command.assert_not_called()

    def test_a_blocked_retirement_warns_and_setup_still_reaches_its_audit_and_sync(self):
        """Off stops the proxy and isolates before retiring the account, so only an unrelated failure stops the run
        before the host can confirm its lockdown. The warning is printed before the rollback window opens."""
        member = (None, SimpleNamespace(gr_gid=902, gr_mem=["example"]))
        account = SimpleNamespace(pw_uid=901, pw_gid=902, pw_gecos=private_network.ACCOUNT[0],
                                  pw_dir=private_network.ACCOUNT[1], pw_shell=private_network.ACCOUNT[2])
        cases = {
            "a clean retirement": ((account, SimpleNamespace(gr_gid=902, gr_mem=[])), {"userdel": "", "groupdel": ""},
                                   ""),
            "a group with a member": (member, {}, lambda: private_network.members_blocked(member[1])),
            "a failing userdel": ((account, SimpleNamespace(gr_gid=902, gr_mem=[])), {"userdel": 6},
                                  lambda: private_network.retirement_blocked("userdel failed with exit code 6")),
            "a failing groupdel": ((None, SimpleNamespace(gr_gid=902, gr_mem=[])), {"groupdel": 8},
                                   lambda: private_network.retirement_blocked(
                                       "groupdel failed with exit code 8, for example because the group is still "
                                       "another account's primary group")),
            "an unreadable receipt": (PermissionError(13, "Permission denied"), {}, None),
            "another private network error": (PrivateNetworkError("unexpected"), {}, None),
        }
        for name, (entries, status, warning) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                root = Path(directory)
                for path in ("INPUTS", "REFERENCES", "AGENT_HOMES"):
                    stack.enter_context(patch.object(fleet_setup, path, root / path.lower()))
                receipt = root / "private-ingress-account"
                receipt.write_text("901:902\n")
                stack.enter_context(patch.object(private_network, "ACCOUNT_RECEIPT", receipt))
                # A receipt setup cannot read at all, or any other failure, still stops the run.
                failing = "account_receipt" if isinstance(entries, PermissionError) else "account_entries"
                lookup = {"side_effect": entries} if isinstance(entries, Exception) else {"return_value": entries}
                stack.enter_context(patch.object(private_network, failing, **lookup))
                order, said = [], []
                # Setup calls remove() itself, and remove() has its own command runner and unlinks the proxy's
                # units, configuration and TLS bundle: never reach the host's.
                stack.enter_context(patch.object(private_network, "remove",
                                                 side_effect=lambda **_: order.append("remove")))
                stack.enter_context(patch.object(private_network, "command", side_effect=AssertionError))

                def run(*command, **_options):
                    order.append(" ".join(str(part).rsplit("/", 1)[-1] for part in command[:2] if part != "--"))
                    if command[1:2] == ("applied-id",):
                        return "0123456789abcdef"
                    return status.get(command[0], "")

                def summary(*_):
                    order.append("summary")
                    return {"SUBSPACE_CHANNELS": "#starbase #command #ouzel", "SUBSPACE_FLEET_NAME": "Example Fleet",
                            "SUBSPACE_FLEET_SLUG": "example-fleet", "SUBSPACE_PORTS": "6667"}
                stack.enter_context(setup_stubs.effective_uid(fleet_setup, 0))
                stack.enter_context(setup_stubs.host_commands(fleet_setup, side_effect=run))
                stack.enter_context(setup_stubs.patch_installer(fleet_setup, side_effect=setup_stubs.write_empty_plan))
                for target, attribute, value in (
                        (fleet_setup.pwd, "getpwnam", {}),
                        (fleet_setup, "say", {"side_effect": said.append}), (fleet_setup, "print", {"create": True}),
                        (fleet_setup.runtime, "provision_selected_accounts", {}),
                        (fleet_setup, "check_outbound", {}),
                        (fleet_setup, "irc_source", {"return_value": "a" * 40}),
                        (fleet_setup, "installed_features", {}),
                        (fleet_setup, "summary", {"side_effect": summary})):
                    stack.enter_context(patch.object(target, attribute, **value))
                argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--rear-admiral",
                        "Atlas", "--captains", "Ouzel", "--crew-claude", "0", "--crew-codex", "0", "--inputs",
                        str(root / "inputs"), "--stargate-ref", fleet_setup.runtime.STARGATE_REF, "--no-demo",
                        "--no-api", "--irc-auth", "password"]
                args = fleet_setup.parse_args(argv)
                if warning is None:
                    # After the apply: post-activation (exit 76), which nothing undoes, caused by the failure.
                    with self.assertRaises(fleet_setup.PostActivationError) as stopped:
                        fleet_setup.setup(args)
                    self.assertIs(stopped.exception.__cause__, entries)
                else:
                    fleet_setup.setup(args)
                if warning == "":
                    self.assertFalse(receipt.exists())
                else:
                    self.assertEqual(receipt.read_text(), "901:902\n")
                # Off disables the proxy, once its check has passed, before it records off or replaces isolation.
                self.assertEqual(order[:2], ["lockdown.sh revoke-metadata", "remove"])
                self.assertIn("lockdown.sh isolate", order)
                if warning is None:
                    self.assertNotIn("lockdown.sh apply", order)
                    continue
                self.assertEqual(order[order.index("summary"):],
                                 ["summary", "runtime.py memory-summary", "providers.sh status",
                                  "lockdown.sh apply", "lockdown.sh applied-id", "audit.sh", "sync"])
                self.assertIn("fleet Example Fleet (example-fleet) is set up.", said)
                if warning == "":
                    self.assertEqual([line for line in said if "retiring" in line or "None" in line], [])
                    self.assertFalse(said[-1].startswith("WARNING"), said[-1])
                    continue
                warning = str(warning())
                self.assertEqual([line for line in said if warning in line], [f"WARNING: {warning}"] * 2)
                self.assertEqual(said[-1], f"WARNING: {warning}")
                self.assertIn(f"{receipt}, proves", warning)
                self.assertIn("See Recovering the proxy account in docs/private-access.md.", warning)


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        stack = ExitStack()
        self.addCleanup(stack.close)
        for name in ("UNIT", "GUARD", "TIMER", "CONFIG", "TLS", "ACCOUNT_RECEIPT"):
            path = getattr(private_network, name)
            stack.enter_context(patch.object(private_network, name, root / path.parent.name / path.name))
        self.paths = [getattr(private_network, name) for name in ("UNIT", "GUARD", "TIMER", "CONFIG", "TLS")]

    def test_apply_writes_config_credentials_and_units_before_arming_timer_then_starting_proxy(self):
        def run(*_args):
            self.assertTrue(all(path.is_file() for path in self.paths))

        with patch.object(fleet_setup, "run", side_effect=run) as start:
            IngressPlan(Network.parse(CHOICE), 3000, "config", "tls").enable(
                "change-id", write_private=fleet_setup.write_private, run=start)
        self.assertEqual([call.args[1:] for call in start.call_args_list], [
            ("daemon-reload",), ("enable", "--now", private_network.TIMER.name),
            ("start-private-ingress", "change-id"),
        ])
        self.assertEqual(start.call_args.args[0], VM / "lockdown.sh")

    def test_off_stops_timer_checker_and_proxy_before_removal(self):
        for path in self.paths:
            path.parent.mkdir(exist_ok=True)
            path.touch()

        def systemctl(*args):
            self.assertTrue(all(path.exists() == (args[1] != "daemon-reload") for path in self.paths))

        with patch.object(private_network, "command", side_effect=systemctl) as stop:
            private_network.remove()
        self.assertEqual([call.args[1:] for call in stop.call_args_list], [
            ("disable", "--now", private_network.TIMER.name), ("stop", private_network.GUARD.name),
            ("disable", "--now", private_network.UNIT.name), ("daemon-reload",),
        ])
        self.assertFalse(private_network.CONFIG.parent.exists())

    def test_uninstall_keeps_the_receipt_while_the_uid_may_still_be_exempt(self):
        private_network.ACCOUNT_RECEIPT.parent.mkdir()
        private_network.ACCOUNT_RECEIPT.write_text("901:902\n")
        for path in self.paths:
            path.parent.mkdir(exist_ok=True)
            path.touch()
        with patch.object(private_network, "account_entries") as lookup:
            private_network.main(["remove", "--no-systemd"])
        lookup.assert_not_called()
        self.assertTrue(all(not path.exists() for path in self.paths))
        self.assertEqual(private_network.ACCOUNT_RECEIPT.read_text(), "901:902\n")

    def test_removing_an_unconfigured_proxy_does_not_touch_systemd_or_the_filesystem(self):
        with patch.object(private_network, "command") as systemctl, patch.object(Path, "rmdir") as rmdir, \
                patch.object(Path, "unlink") as unlink:
            private_network.remove()
        systemctl.assert_not_called()
        rmdir.assert_not_called()
        unlink.assert_not_called()


class AccountTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.receipt = Path(directory.name) / "private-ingress-account"
        self.account = SimpleNamespace(pw_uid=901, pw_gid=902, pw_gecos="Subspace private ingress",
                                       pw_dir="/nonexistent", pw_shell="/usr/sbin/nologin")
        self.group = SimpleNamespace(gr_gid=902, gr_mem=[])
        self.entries = (None, None)
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(private_network, "ACCOUNT_RECEIPT", self.receipt))
        for module, lookup, index in ((private_network.pwd, "getpwnam", 0), (private_network.grp, "getgrnam", 1)):
            stack.enter_context(patch.object(module, lookup, side_effect=lambda _, i=index: self.lookup(i)))
        stack.enter_context(patch.object(private_network, "disable"))
        self.run = stack.enter_context(patch.object(fleet_setup, "run", side_effect=self.change_account))
        self.ingress = IngressPlan(Network.parse(CHOICE), 3000, "", "")

    def lookup(self, index):
        if self.entries[index] is None:
            raise KeyError(private_network.USER)
        return self.entries[index]

    def change_account(self, command, *_, **__):
        if command == "useradd":
            self.entries = (self.account, self.group)
        elif command == "userdel":
            self.entries = (None, self.group)  # USERGROUPS_ENAB=no
        elif command == "groupdel":
            self.entries = (None, None)
        else:
            self.fail(f"Unexpected command: {command}")

    def quiesce(self):
        self.ingress.quiesce(write_private=fleet_setup.write_private, run=self.run)

    def test_refuses_a_login_an_identical_unrecorded_account_and_a_group_on_its_own(self):
        login = SimpleNamespace(pw_uid=1001, pw_gid=902, pw_gecos="Example User",
                                pw_dir="/home/example", pw_shell="/bin/bash")
        for entries in ((login, self.group), (self.account, self.group), (None, self.group)):
            self.entries = entries
            with self.subTest(entries=entries), self.assertRaisesRegex(PrivateNetworkError, "will not adopt"):
                self.quiesce()
        self.run.assert_not_called()
        self.assertFalse(self.receipt.exists())

    def test_creates_and_reuses_only_the_recorded_account_and_group(self):
        self.quiesce()
        self.assertEqual(self.receipt.read_text(), "901:902\n")
        self.assertEqual(self.receipt.stat().st_mode & 0o777, 0o600)
        self.run.assert_called_once_with("useradd", "--system", "--user-group", "--no-create-home", "--comment",
                                         self.account.pw_gecos, "--home-dir", self.account.pw_dir, "--shell",
                                         self.account.pw_shell, "--", private_network.USER)
        self.run.reset_mock()
        self.quiesce()
        self.run.assert_not_called()

    def test_off_retires_only_the_recorded_account_and_group(self):
        private_network.retire_account(run=self.run)
        self.entries = (self.account, self.group)  # Identical, but unrecorded: not setup's to remove.
        private_network.retire_account(run=self.run)
        self.run.assert_not_called()
        self.receipt.write_text("901:902\n")
        private_network.retire_account(run=self.run)
        self.assertEqual([call.args for call in self.run.call_args_list],
                         [("userdel", "--", private_network.USER), ("groupdel", "--", private_network.USER)])
        self.assertEqual(self.entries, (None, None))
        self.assertFalse(self.receipt.exists())

    def test_off_finishes_a_retirement_that_stopped_part_way_and_setup_can_enable_again(self):
        for step in ("userdel", "groupdel", "receipt"):
            with self.subTest(step=step):
                self.entries = (None, None)
                self.receipt.unlink(missing_ok=True)
                self.quiesce()

                def stop(command, *args, **options):
                    self.change_account(command, *args, **options)
                    if command == step:
                        raise KeyboardInterrupt

                with patch.object(fleet_setup, "run", side_effect=stop) as interrupted, \
                        patch.object(Path, "unlink", side_effect=KeyboardInterrupt), \
                        self.assertRaises(KeyboardInterrupt):
                    private_network.retire_account(run=interrupted)
                self.assertTrue(self.receipt.exists())
                self.run.reset_mock()
                private_network.retire_account(run=self.run)
                self.assertEqual([call.args[0] for call in self.run.call_args_list],
                                 {"userdel": ["groupdel"], "groupdel": [], "receipt": []}[step])
                self.assertEqual(self.entries, (None, None))
                self.assertFalse(self.receipt.exists())
                self.run.reset_mock()
                self.quiesce()
                self.assertEqual([call.args[0] for call in self.run.call_args_list], ["useradd"])
                self.assertEqual(self.receipt.read_text(), "901:902\n")

    def altered(self):
        """Partial or altered account states that no receipt can prove setup created as they are."""
        account, group = self.account, self.group
        login = SimpleNamespace(**{**vars(account), "pw_gecos": "Example User", "pw_shell": "/bin/bash"})
        return {
            "account without its group": ((account, None), "901:902\n"),
            "group with a member": ((account, SimpleNamespace(gr_gid=902, gr_mem=["example"])), "901:902\n"),
            "another profile": ((login, group), "901:902\n"),
            "another UID": ((account, group), "903:902\n"),
            "another GID": ((account, group), "901:903\n"),
            "another primary group": ((SimpleNamespace(**{**vars(account), "pw_gid": 903}), group), "901:902\n"),
        }

    def test_setup_and_the_guard_refuse_every_partial_or_altered_state(self):
        states = {
            **self.altered(),
            "group without its account": ((None, self.group), "901:902\n"),
            "receipt without either": ((None, None), "901:902\n"),
            # Receipts setup never writes, which off reports as unreadable.
            "root's UID": ((SimpleNamespace(**{**vars(self.account), "pw_uid": 0}), self.group), "0:902\n"),
            "root's GID": ((SimpleNamespace(**{**vars(self.account), "pw_gid": 0}),
                            SimpleNamespace(gr_gid=0, gr_mem=[])), "901:0\n"),
            "unrecorded account without a group": ((self.account, None), None),
        }
        for name, (entries, receipt) in states.items():
            with self.subTest(name), patch.object(Network, "audit_firewall") as firewall:
                self.entries = entries
                self.receipt.unlink(missing_ok=True)
                if receipt:
                    self.receipt.write_text(receipt)
                with self.assertRaisesRegex(PrivateNetworkError, "will not adopt"):
                    self.quiesce()
                with self.assertRaisesRegex(PrivateNetworkError, str(private_network.ACCOUNT_RECEIPT)):
                    private_network.verify(CHOICE)
                firewall.assert_not_called()
                self.run.assert_not_called()
                self.assertEqual(private_network.account_receipt(), receipt)

    def test_useradd_must_leave_exactly_the_expected_account(self):
        self.account.pw_shell = "/bin/bash"
        with self.assertRaisesRegex(PrivateNetworkError, "will not adopt"):
            self.quiesce()
        self.assertFalse(self.receipt.exists())

    def test_off_reports_and_keeps_every_state_it_cannot_prove(self):
        states = {
            **self.altered(),
            "group of another GID": ((None, SimpleNamespace(gr_gid=903, gr_mem=[])), "901:902\n"),
            "group with a member, without its account": ((None, SimpleNamespace(gr_gid=902, gr_mem=["example"])),
                                                          "901:902\n"),
        }
        for name, (entries, receipt) in states.items():
            with self.subTest(name):
                self.entries = entries
                self.receipt.write_text(receipt)
                with self.assertRaisesRegex(PrivateNetworkError, rf"Cannot finish retiring.*{self.receipt}"):
                    private_network.retire_account(run=self.run)
                self.run.assert_not_called()
                self.assertEqual(self.entries, entries)
                self.assertEqual(self.receipt.read_text(), receipt)

    def test_off_keeps_a_group_that_gains_a_member_once_the_account_is_gone(self):
        self.quiesce()
        self.run.reset_mock()
        self.run.side_effect = lambda command, *_, **__: setattr(
            self, "entries", (None, SimpleNamespace(gr_gid=902, gr_mem=["example"])))
        with self.assertRaisesRegex(PrivateNetworkError, "lists example as members.*gpasswd -d MEMBER"):
            private_network.retire_account(run=self.run)
        self.assertEqual([call.args[0] for call in self.run.call_args_list], ["userdel"])
        self.assertTrue(self.receipt.exists())

    def test_off_names_the_members_that_keep_a_recorded_group(self):
        self.quiesce()
        self.run.reset_mock()
        joined = SimpleNamespace(gr_gid=902, gr_mem=["example", "other"])
        for entries in ((self.account, joined), (None, joined)):
            with self.subTest(account=entries[0] is not None):
                self.entries = entries
                with self.assertRaisesRegex(private_network.RetirementBlocked,
                                            "lists example, other as members. Remove each with 'gpasswd -d MEMBER "
                                            "subspace-ingress' and rerun"):
                    private_network.retire_account(run=self.run)
                self.run.assert_not_called()
                self.assertTrue(self.receipt.exists())
        # Removing members would not make another profile match, so it is not offered.
        self.entries = (SimpleNamespace(**{**vars(self.account), "pw_shell": "/bin/bash"}), joined)
        with self.assertRaisesRegex(private_network.RetirementBlocked, "does not match the receipt") as other:
            private_network.retire_account(run=self.run)
        self.assertNotIn("gpasswd", str(other.exception))
        # Without its members the group matches again: off retires it.
        self.entries = (self.account, self.group)
        private_network.retire_account(run=self.run)
        self.assertEqual(self.entries, (None, None))
        self.assertFalse(self.receipt.exists())

    def test_a_failing_userdel_or_groupdel_blocks_retirement_and_keeps_the_receipt(self):
        for step in ("userdel", "groupdel"):
            with self.subTest(step=step):
                self.entries = (None, None)
                self.receipt.unlink(missing_ok=True)
                self.quiesce()

                def refuse(command, *args, **options):
                    self.assertEqual(options, {"check": False})
                    if command == step:
                        return 8
                    return self.change_account(command, *args)
                with patch.object(fleet_setup, "run", side_effect=refuse) as run, \
                        self.assertRaisesRegex(private_network.RetirementBlocked, f"{step} failed with exit code 8"):
                    private_network.retire_account(run=run)
                self.assertEqual(private_network.account_receipt(), "901:902\n")

    def test_a_malformed_receipt_is_never_read_as_ownership_and_says_how_to_recover(self):
        for entries in ((None, None), (self.account, self.group)):
            for receipt in ("901:902", "0:902\n", "garbage\n", "\udcff901:902\n".encode("utf-8", "surrogateescape")):
                with self.subTest(entries=entries, receipt=receipt):
                    self.entries = entries
                    (self.receipt.write_bytes if isinstance(receipt, bytes) else self.receipt.write_text)(receipt)
                    with self.assertRaises(private_network.RetirementBlocked) as off:
                        private_network.retire_account(run=self.run)
                    with self.assertRaises(PrivateNetworkError) as enable:
                        self.quiesce()
                    with self.assertRaises(PrivateNetworkError) as guard:
                        private_network.verify(CHOICE)
                    self.run.assert_not_called()
                    self.assertTrue(self.receipt.exists())
                    self.assertEqual(self.entries, entries)
                    for error in (off, enable, guard):
                        self.assertRegex(str(error.exception), rf"Cannot read the receipt {self.receipt}, .* "
                                         "Check 'getent passwd subspace-ingress' and 'getent group subspace-ingress'.*"
                                         r"move the receipt out of the active path, for example to /root/"
                                         r"private-ingress-account\.bad")
                        self.assertNotIn("run off again", str(error.exception))
                    self.assertIn("Lockdown no longer exempts the proxy's UID.", str(off.exception))
                    for error in (enable, guard):
                        self.assertIn("Rerun setup with --private-network off first", str(error.exception))
                        self.assertNotIsInstance(error.exception, private_network.RetirementBlocked)

    def test_guard_refuses_a_replaced_account_before_checking_firewall_or_api(self):
        self.quiesce()
        self.receipt.write_text("903:902\n")
        with patch.object(Network, "audit_firewall") as firewall, patch.object(private_network, "check_running_api") as api:
            with self.assertRaisesRegex(PrivateNetworkError, "Cannot verify ownership"):
                private_network.verify(CHOICE)
            firewall.assert_not_called()
            api.assert_not_called()


class RenderTests(unittest.TestCase):
    def test_metadata_policy_retains_revocations_on_failure(self):
        source = (VM / "lockdown.sh").read_text().split("\ncase ${1:-} in")[0]
        functions = source[source.index("unique_list()"):]
        kernel = os.environ.get("SUBSPACE_KERNEL_TEST") == "1"
        program = r"""
state=$1; isolation=$state/isolation.nft; kernel_rules=$state/live.nft
kernel=$2; scenario=$3; self=$4; live_missing=$5; gateway_unit=subspace-fleet-gateway.service
die() { echo "$*" >&2; exit 1; }
say() { :; }
""" + functions + r"""
lock_state() { :; }
install_boot_unit() { [[ $scenario != *boot-unit || ! -e $state/cutover ]]; }
sync() { :; }
id() {
    case $3 in operator) echo 1000 ;; ss-atlas) echo 900 ;; ss-fleet-gateway) echo 901 ;; reader) echo 902 ;; esac
}
running_service_uid() {
    if [[ -e $state/rerun && ! -e $state/stopped ]]; then echo "$old_uid"; fi
}
systemctl() {
    [[ $* == "stop $gateway_unit" && ! -e $state/checked ]] || die 'Unexpected gateway operation.'
    touch "$state/stopped"
}
mv() {
    if ! "$kernel" && [[ $1 == -fT ]]; then shift; set -- -f "$@"; fi
    command mv "$@"
}
nft() {
    if [[ $1 == list ]]; then
        if "$kernel"; then command nft "$@"; elif [[ -s $kernel_rules ]]; then echo 'table inet subspace_isolation'; fi
        return
    fi
    if [[ $1 == -nn ]]; then
        if "$kernel"; then command nft "$@"; else cat "$kernel_rules"; fi
        return
    fi
    if [[ $1 == -j ]]; then
        if "$kernel"; then
            command nft "$@" || return
        elif [[ $2 != -c ]]; then
            python3 "$state/nft-fixture.py" "$2" "$kernel_rules" "${3:-}" || return
        fi
        if "$kernel" && [[ $2 == -f ]]; then
            command nft -nn list table inet subspace_isolation > "$kernel_rules"
        fi
        return
    fi
    if [[ ${!#} != "$state/isolation.recovery.nft" && -e $state/rerun ]]; then
        [[ -e $state/stopped ]] || die 'Gateway must be stopped before checking or loading the rules.'
    fi
    if [[ ${!#} == "$state/isolation.recovery.nft" ]]; then
        if [[ $1 == -c ]]; then
            touch "$state/recovery-checked"
        else
            [[ -e $state/recovery-checked ]] || die 'Expected to validate the recovery policy before loading it.'
        fi
    elif [[ -e $state/cutover ]]; then
        if [[ $1 == -c ]]; then
            cmp -s "$isolation" "$state/original" || die 'Boot policy changed before validation.'
            touch "$state/checked"
            if [[ $scenario == switch-validation ]]; then return 1; fi
        else
            [[ $2 == "$isolation" && -e $state/checked ]] || die 'Expected to load the checked, saved policy.'
            if [[ $scenario == switch-load && ! -e $state/rejected ]]; then
                check_metadata "$2" 900 blocked
                check_metadata "$2" 901 exempt
                touch "$state/rejected"
                return 1
            fi
        fi
    fi
    if "$kernel"; then
        command nft "$@" || return
        if [[ $1 == -f ]]; then
            command nft -nn list table inet subspace_isolation > "$kernel_rules" || return
        fi
    elif [[ $1 == -f ]]; then
        cp "$2" "$kernel_rules"
    fi
}
check_metadata() {
    local rules matches
    rules=$(awk '$1 ~ /^ip6?$/ && $2 == "daddr" && /skuid != .* reject/' "$1")
    [[ $(wc -l <<<"$rules") -eq 11 ]] || die "Expected all IPv4 and IPv6 metadata rules in $1."
    matches=$(grep -cw "$2" <<<"$rules" || true)
    if [[ $3 == exempt && $matches == 11 || $3 == blocked && $matches == 0 ]]; then return; fi
    die "Expected UID $2 to be $3 for IPv4 and IPv6 in $1: $rules"
}
options=(--operator operator --protect-metadata --metadata-user reader)
if [[ $scenario == switch-install || $scenario == switch-boot-unit ]]; then
    old_uid=901; old_user=ss-fleet-gateway; new=(--metadata-user ss-atlas)
elif [[ $scenario == switch-* ]]; then
    old_uid=900; old_user=ss-atlas; new=(--metadata-user ss-fleet-gateway)
else
    old_uid=901; old_user=ss-fleet-gateway; new=()
fi
isolate "$state" "${options[@]}" --metadata-user "$old_user" --operator-only-port 3001
check_metadata "$kernel_rules" "$old_uid" exempt
if [[ $scenario == live-drift ]]; then
    sed 's/, 902//g' "$isolation" > "$state/without-reader.nft"
    nft -f "$state/without-reader.nft"
    check_metadata "$kernel_rules" 902 blocked
fi
cp "$isolation" "$state/original"
touch "$state/rerun"

if [[ $scenario == clear-provision || $scenario == live-drift ||
      $scenario == switch-install || $scenario == switch-boot-unit ]]; then
    snapshot=$state/revocations.nft
    update_metadata revoke "$state" "$snapshot" "${options[@]}" ${new[@]+"${new[@]}"}
    for file in "$isolation" "$kernel_rules"; do
        check_metadata "$file" 900 blocked
        check_metadata "$file" 901 blocked
        if [[ $scenario == live-drift ]]; then
            check_metadata "$file" 902 blocked
        else
            check_metadata "$file" 902 exempt
        fi
        grep -q 'dport.*3001' "$file"
    done
    # Provisioning can fail here, before the complete policy has granted any new access.
    if [[ $scenario == clear-provision || $scenario == live-drift ]]; then exit 0; fi
    cp "$isolation" "$state/original"
fi

# Run in a separate shell with errexit enabled, as the command runs on the VM.
if "$live_missing"; then
    if "$kernel"; then command nft delete table inet subspace_isolation; fi
    rm "$kernel_rules"
fi
touch "$state/cutover"
set +e
(set -e; isolate "$state" "${options[@]}" ${new[@]+"${new[@]}"} --operator-only-port 3000)
result=$?
set -e
if [[ $scenario == switch-install || $scenario == switch-boot-unit ]]; then
    if [[ $scenario == switch-install ]]; then
        [[ $result == 0 ]] || die 'The policy must apply before the fleet installer fails.'
        check_metadata "$isolation" 900 exempt
        check_metadata "$kernel_rules" 900 exempt
    else
        [[ $result != 0 ]] || die 'Expected boot-unit setup to fail.'
        check_metadata "$isolation" 900 blocked
        check_metadata "$kernel_rules" 900 blocked
    fi
    rm "$state/cutover"
    update_metadata restore "$state" "$snapshot"
else
    [[ $result != 0 && -e $state/stopped ]] || die 'Expected a failed install with the gateway stopped.'
fi
if [[ $scenario == switch-load ]]; then
    [[ -e $state/rejected ]] || die 'Expected the new live load to be rejected.'
fi
if "$live_missing" && ! "$kernel"; then
    cmp -s "$isolation" "$kernel_rules" || die 'Expected the same restricted policy on disk and in the live table.'
fi
for file in "$isolation" "$kernel_rules"; do
    check_metadata "$file" 900 blocked
    check_metadata "$file" 901 blocked
    check_metadata "$file" 902 exempt
    if [[ $scenario == switch-install ]]; then
        grep -q 'dport.*3000' "$file"
    else
        grep -q 'dport.*3001' "$file"
    fi
done
"""
        failures = ("switch-load", "switch-validation", "boot-unit")
        scenarios = [(scenario, False) for scenario in (*failures, "clear-provision", "switch-install",
                                                        "switch-boot-unit", "live-drift")]
        scenarios.extend((scenario, True) for scenario in failures)
        for scenario, live_missing in scenarios:
            with self.subTest(scenario=scenario, live_missing=live_missing), tempfile.TemporaryDirectory() as root:
                (Path(root) / "nft-fixture.py").write_text(r"""
import json
from pathlib import Path
import re
import sys

action, live, source = sys.argv[1:]
live = Path(live)
rule = re.compile(r"(ip6? daddr (\S+) meta skuid != )([0-9]+|\{[0-9, ]+\})( reject.*)")
if action == "list":
    entries = []
    for line in live.read_text().splitlines():
        match = rule.search(line)
        if match:
            ids = [int(uid) for uid in re.findall(r"\d+", match[3])]
            right = {"set": ids} if len(ids) > 1 else ids[0]
            entries.append({"rule": {"line": line, "expr": [
                {"match": {"left": {"payload": {"field": "daddr"}}, "op": "==", "right": match[2]}},
                {"match": {"left": {"meta": {"key": "skuid"}}, "op": "!=", "right": right}},
                {"reject": None},
            ]}})
        else:
            entries.append({"line": line})
    print(json.dumps({"nftables": entries}))
else:
    lines = []
    for entry in json.loads(Path(source).read_text())["nftables"]:
        if "rule" in entry:
            line = entry["rule"]["line"]
            right = entry["rule"]["expr"][1]["match"]["right"]
            uids = "{ " + ", ".join(map(str, right["set"])) + " }" if isinstance(right, dict) else str(right)
            lines.append(rule.sub(lambda match: match[1] + uids + match[4], line))
        elif "line" in entry:
            lines.append(entry["line"])
    live.write_text("\n".join(lines) + "\n")
""")
                command = ["bash", "-eu", "-c", program, "bash", root, str(kernel).lower(), scenario,
                           str(VM / "lockdown.sh"), str(live_missing).lower()]
                if kernel:
                    command = ["unshare", "--net", *command]
                result = subprocess.run(command, capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                if live_missing:
                    error = {
                        "switch-load": "Could not load agent isolation.",
                        "switch-validation": "The generated agent isolation rules are invalid",
                        "boot-unit": "Could not install the boot unit.",
                    }[scenario]
                    self.assertIn(error, result.stderr)

    def test_lockdown_accepts_distinct_private_ports_in_either_order(self):
        source = (VM / "lockdown.sh").read_text()
        parse = re.search(r"^parse_private_ingress\(\) \{.*?^\}$", source, re.M | re.S).group()
        program = 'die() { exit 1; };\n' + parse + '\nparse_private_ingress "$1"'
        target = Network.parse(CHOICE).firewall_target.rsplit(",", 2)[0]
        for ports, allowed in (("443,6697", True), ("65535,1", True), ("443,443", False),
                               ("65536,443", False), ("443,65536", False), ("0,443", False), ("443,0", False)):
            with self.subTest(ports=ports):
                result = subprocess.run(["bash", "-ec", program, "bash", f"{target},{ports}"])
                self.assertEqual(result.returncode, int(not allowed))
        # The checker accepts the rule whichever order nft lists the set in, and nothing else.
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                     for name in ("private_ingress_rules", "input_prefix", "check_private_ingress")]
        checker = "\n".join([
            'die() { echo "$*" >&2; exit 1; }', 'live_chain() { printf "%s\\n" "${chains[$1]}"; }',
            *re.findall(r"^input_(?:hook|policy)=.*$", source, re.M), parse, *functions,
            'declare -A chains=([private_ingress]=$2 [input]=$3)', 'check_private_ingress "$1"'])
        allow_list = 'iifname "eth0" ip saddr 10.21.0.0/24 accept\ndrop'
        for ports, listed, allowed in (("443,6697", "443, 6697", True), ("6697,443", "443, 6697", True),
                                       ("6697,443", "6697, 443", True), ("443,6697", "6697, 443", True),
                                       ("6697,443", "443, 6698", False), ("6697,443", "443, 6697, 22", False),
                                       ("6697,443", "443", False)):
            inbound = ("type filter hook input priority filter - 10; policy drop;\niif \"lo\" accept\n"
                       f"ct state invalid drop\nip daddr 10.20.1.4 tcp dport {{ {listed} }} jump private_ingress\n"
                       "ct state established,related accept")
            with self.subTest(ports=ports, listed=listed):
                result = subprocess.run(["bash", "-ec", checker, "bash", f"{target},{ports}", allow_list, inbound],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, int(not allowed), result.stderr)
                if not allowed:
                    self.assertIn("does not apply", result.stderr)

    def test_proxy_uses_one_bound_interface_and_cidr_for_both_tls_listeners(self):
        config = Network.parse(V6).proxy_config(3000, 6667)
        self.assertIn('bind [fd00:20::4]:443 interface example0 ssl crt ', config)
        self.assertIn('bind [fd00:20::4]:6697 interface example0 ssl crt ', config)
        self.assertEqual(config.count("tcp-request connection reject unless { src fd00:21::/64 }"), 2)
        self.assertIn("server loopback 127.0.0.1:3000", config)
        self.assertIn("server loopback 127.0.0.1:6667", config)
        self.assertNotIn("5432", config)
        self.assertIn("global\n    log stdout format raw local0", config)
        self.assertIn("log global\n    option tcplog", config)

    def test_systemd_renders_isolation_startup_check_and_periodic_guard(self):
        network = Network.parse(CHOICE)
        service = private_network.unit_text(network)
        for directive in ("ExecStartPre=+", f"verify {CHOICE}\n", "CAP_NET_RAW", "PrivateDevices=yes",
                          "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes",
                          "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6", "SystemCallFilter=@system-service"):
            self.assertIn(directive, service)
        guard = private_network.guard_text(network)
        self.assertIn(f"is-active --quiet {private_network.UNIT.name}", guard)
        self.assertIn(f"verify {CHOICE} --stop-on-failure", guard)
        self.assertEqual(private_network.TIMER.with_suffix(".service"), private_network.GUARD)
        self.assertIn("OnActiveSec=60s\nOnUnitActiveSec=60s", private_network.timer_text())

    def test_lockdown_stops_the_proxy_before_rolling_back_firewall_rules(self):
        source = (VM / "lockdown.sh").read_text()
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                     for name in ("stop_private_ingress", "rollback")]
        private_rules = "    chain private_ingress {\n        drop\n    }\n"
        for pending, confirmed, action, firewall in (
                (True, private_rules, "stop", "restore rules"),
                (True, "    chain input {\n    }\n", "disable --now", "restore rules"),
                (True, None, "disable --now", "remove rules"),
                (False, private_rules, "disable --now", "remove rules")):
            with self.subTest(pending=pending, confirmed=confirmed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / private_network.UNIT.name).touch()
                if pending:
                    (root / "pending.nft").write_text(private_rules)
                if confirmed is not None:
                    (root / "rules.nft").write_text(confirmed)
                result = subprocess.run(["bash", "-euc", "\n".join([
                    "state=$1; pending=$state/pending.nft; rules=$state/rules.nft; recovering=$state/recovering",
                    f"private_ingress_unit={private_network.UNIT.name}",
                    'sshd_conf=$state/sshd.conf; backup=$state/backup; isolation=$state/isolation; boot_unit=$state/boot',
                    ': > "$isolation"',
                    'rollback_unit=test-rollback; active_rollback_unit() { echo "$rollback_unit"; }',
                    'lock_state() { :; }; finish_confirmation() { :; }; cancel_rollback() { :; }; stop_rollback_timer() { :; }; sync() { :; }',
                    'say() { :; }; in_recovery() { return 1; }; restore_pending() { rm -- "$pending"; }',
                    'systemctl() { echo "$*"; }; nft() { echo "restore rules"; }; delete_table() { echo "remove rules"; }',
                    'finish_recovery() { if [[ -f $rules ]]; then nft -f "$rules"; else delete_table subspace_lockdown; fi; }',
                    *(function.replace("/etc/systemd/system/", '$state/') for function in functions),
                    f"rollback {'--from-timer' if pending else ''}",
                ]), "bash", str(root)], capture_output=True, check=True, text=True)
                self.assertEqual(result.stdout.splitlines(), [f"{action} {private_network.UNIT.name}", firewall])

    def test_only_a_completed_recovery_is_a_verified_rollback(self):
        # A failed record sync, rules reload or sshd validation cannot certify rollback. A retry must first finish
        # recovery, before a fresh apply can touch anything.
        source = (VM / "lockdown.sh").read_text()
        self.assertIn("RuntimeDirectory=sshd\nRuntimeDirectoryMode=0755\nRuntimeDirectoryPreserve=yes", source)
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group() for name in
                     ("stop_private_ingress", "restore_pending", "finish_recovery", "rollback", "boot", "apply",
                      "confirmed_id", "awaiting_confirmation")]
        functions.append(re.search(r"^in_recovery\(\).*?$", source, re.M).group())
        functions.append(re.search(r"^confirm_id\(\) \(.*?^\)$", source, re.M | re.S).group())
        ident = "fedcba9876543210"
        body = r'''
state=$1 pending=$1/pending.nft rules=$1/rules.nft backup=$1/backup recovering=$1/recovering isolation=$1/isolation
sshd_conf=$1/sshd.conf private_ingress_unit=fixture.service rollback_unit=fixture
lock_state() { :; }; finish_confirmation() { :; }; cancel_rollback() { touch "$state/timer-stopped"; }; say() { :; }
active_rollback_unit() { echo fixture; }; ensure_nft() { :; }
die() { echo "$*" >&2; exit 1; }; reload_sshd() { :; }
sync() { [[ ! -e $state/fail-sync ]]; }
systemctl() { [[ $1 != is-active || ! -e $state/timer-stopped ]]; }
sshd() { [[ $1 == -t && ! -e $state/fail-sshd ]]; }
nft() { [[ $1 != -f || ! -e $state/fail-rules ]]; }
parse() { touch "$state/apply-entered"; die 'fixture stops after the recovery gate'; }
'''
        def attempt(failure, root):
            (root / "rules.nft").write_text("# lockdown-id 0123456789abcdef\nold rules\n")
            (root / "pending.nft").write_text("new rules\n")
            (root / "pending.id").write_text(ident + "\n")
            (root / "sshd.conf").write_text("new settings\n")
            (root / "backup").write_text("old settings\n")
            if failure == "create":
                # Refuse the record rather than following an entry that is not a regular file.
                (root / "recovering").mkdir()
            else:
                (root / f"fail-{failure}").touch()

            def run(*commands):
                return subprocess.run(["bash", "-euc", "\n".join([body, *functions, *commands]), "fixture", root],
                                      capture_output=True, text=True, timeout=5)

            self.assertNotEqual(run("rollback").returncode, 0)
            expected = "new settings\n" if failure in {"create", "sync"} else "old settings\n"
            self.assertEqual((root / "sshd.conf").read_text(), expected)
            self.assertTrue((root / "recovering").exists())
            result = run(f"confirm_id {ident}")
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("still in progress", result.stderr)
            if failure == "rules":
                refused = run('apply "$state"')
                self.assertEqual(refused.returncode, 1, refused.stderr)
                self.assertIn("sudo subspace-setup lockdown rollback", refused.stderr)
                self.assertFalse((root / "apply-entered").exists())
                self.assertFalse((root / "pending.nft").exists())
            if failure == "create":
                (root / "recovering").rmdir()
                self.assertEqual(run(f"confirm_id {ident}").returncode, 1, "the failed rollback stopped its timer")
            else:
                (root / f"fail-{failure}").unlink()
            if failure == "rules":
                self.assertIn("fixture stops after the recovery gate", run('apply "$state"').stderr)
                self.assertTrue((root / "apply-entered").is_file())
            else:
                self.assertEqual(run("boot" if failure == "sshd" else "rollback").returncode, 0)
            self.assertFalse((root / "recovering").exists())
            self.assertEqual(run(f"confirm_id {ident}").returncode, 42, "now a verified rollback")

        for failure in ("create", "sync", "sshd", "rules"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                attempt(failure, Path(directory))

    def test_boot_loads_confirmed_firewall_before_recovery_record_sync_can_fail(self):
        source = (VM / "lockdown.sh").read_text()
        helpers = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                   for name in ("boot", "restore_pending")]
        body = r'''
state=$1; rules=$state/rules.nft; pending=$state/pending.nft; backup=$state/backup; isolation=$state/isolation
recovering=$state/recovering; sshd_conf=$state/sshd.conf
lock_state() { :; }; finish_confirmation() { :; }
nft() { [[ $1 == -f && $2 == "$rules" ]] || exit 99; printf 'loaded confirmed rules\n' >> "$state/order"; }
sync() { printf 'sync recovery record\n' >> "$state/order"; return 1; }
die() { echo "$*" >&2; exit 1; }
'''
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, value in (("rules.nft", "confirmed rules"), ("pending.nft", "pending rules"),
                                ("backup", "confirmed SSH settings"), ("sshd.conf", "pending SSH settings")):
                (root / name).write_text(value)
            boot = subprocess.run(["bash", "-euc", "\n".join([body, *helpers, "boot"]), "fixture", root],
                                  capture_output=True, text=True, timeout=5)
            self.assertEqual(boot.returncode, 1, boot.stderr)
            self.assertIn("Could not durably record lockdown recovery", boot.stderr)
            self.assertEqual((root / "order").read_text(), "loaded confirmed rules\nsync recovery record\n")
            self.assertEqual((root / "sshd.conf").read_text(), "pending SSH settings")
            self.assertTrue((root / "recovering").exists())

    def test_boot_loads_isolation_and_runs_recovery_when_confirmed_rules_fail(self):
        source = (VM / "lockdown.sh").read_text()
        boot = re.search(r"^boot\(\) \{.*?^\}$", source, re.M | re.S).group()
        program = r'''
rules=$1/rules; pending=$1/pending; isolation=$1/isolation
lock_state() { :; }
nft() { [[ $1 == -f ]] || exit 99; echo "load ${2##*/}"; [[ $2 != "$rules" ]]; }
finish_confirmation() { echo 'finish confirmation'; }
restore_pending() { echo 'restore pending'; }
finish_recovery() { echo 'finish recovery'; }
'''
        with tempfile.TemporaryDirectory() as directory:
            for name in ("rules", "pending", "isolation"):
                (Path(directory) / name).touch()
            result = subprocess.run(["bash", "-euc", "\n".join((program, boot, "boot")), "fixture", directory],
                                    capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["load isolation", "load rules", "finish confirmation",
                                                     "restore pending", "finish recovery"])

    def test_an_interrupted_rollback_retry_keeps_at_least_one_armed_timer(self):
        source = (VM / "lockdown.sh").read_text()
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                     for name in ("active_rollback_unit", "arm_rollback")]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old = root / "fixture.timer"
            old.touch()
            body = r'''
state=$1 rollback_unit=fixture stable=/unused
systemd-run() {
    [[ $2 == --unit ]] || return 1
    touch "$state/$3.timer"
}
cancel_rollback() {
    if [[ $1 == "$rollback_unit" ]]; then
        [[ -f $state/$rollback_unit-next.timer ]] || exit 27
        kill -KILL "$BASHPID"
    fi
    rm -f -- "$state/$1.timer"
}
'''
            result = subprocess.run(["bash", "-euc", "\n".join([body, *functions, "arm_rollback 180"]),
                                     "bash", root], capture_output=True, timeout=5)
            self.assertEqual(result.returncode, -9, result.stderr)
            self.assertTrue(old.exists())
            self.assertTrue((root / "fixture-next.timer").exists())
            self.assertEqual((root / "rollback-unit").read_text(), "fixture-next\n")

    def test_lockdown_starts_ingress_under_the_state_lock_only_for_the_current_change(self):
        source = (VM / "lockdown.sh").read_text()
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                     for name in ("lock_state", "awaiting_confirmation", "confirmed_id", "start_private_ingress")]
        for pending, confirmed, timed_out in (("new", "old", False), (None, "new", False),
                                              (None, "old", False), ("later", "new", False),
                                              ("new", "old", True)):
            with self.subTest(pending=pending, confirmed=confirmed, timed_out=timed_out), \
                    tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "applied.id").write_text("new\n")  # Still present after rollback.
                (root / "rules.id").write_text(f"{confirmed}\n")
                if pending:
                    (root / "pending.id").write_text(f"{pending}\n")
                    (root / "pending.nft").touch()
                result = subprocess.run(["bash", "-euc", "\n".join([
                    'state=$1; pending=$state/pending.nft; rules=$state/rules.nft; recovering=$state/recovering',
                    'locked=false; timed_out=$2',
                    f"private_ingress_unit={private_network.UNIT.name}",
                    'die() { echo "$*" >&2; exit 1; }',
                    'timeout() { [[ $1 == --foreground && ! -e /proc/$BASHPID/fd/9 ]] || exit 98; shift 4; "$@"; }',
                    'systemctl() { if flock -n "$state/lock" true; then exit 99; fi; echo "$*"; '
                    'if [[ $timed_out == yes && $1 == enable ]]; then return 124; fi; }',
                    *functions,
                    'start_private_ingress "$(<"$state/applied.id")"',
                ]), "bash", str(root), "yes" if timed_out else "no"], capture_output=True, text=True)
                if (pending or confirmed) != "new":
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("rolled back or was replaced", result.stderr)
                    self.assertEqual(result.stdout, "")
                else:
                    self.assertEqual(result.returncode, int(timed_out), result.stderr)
                    expected = [f"enable --now {private_network.UNIT.name}"]
                    if timed_out:
                        expected.append(f"disable --now --no-block {private_network.UNIT.name}")
                        self.assertIn("Could not start private ingress", result.stderr)
                    self.assertEqual(result.stdout.splitlines(), expected)

    def test_confirmation_commit_survives_kill_before_or_after_the_single_rename(self):
        source = (VM / "lockdown.sh").read_text()
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group() for name in
                     ("confirmed_id", "awaiting_confirmation", "finish_confirmation", "confirm")]
        functions.append(re.search(r"^confirm_id\(\) \(.*?^\)$", source, re.M | re.S).group())
        ident = "fedcba9876543210"
        for interrupted in ("before", "after", "sync-error"):
            with self.subTest(interrupted=interrupted), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "rules.nft").write_text("old rules\n")
                (root / "rules.id").write_text("0123456789abcdef\n")
                (root / "pending.nft").write_text("new rules\n")
                (root / "pending.id").write_text(ident + "\n")
                (root / "backup").touch()
                body = r'''
state=$1 pending=$1/pending.nft rules=$1/rules.nft backup=$1/backup recovering=$1/recovering interruption=$2
lock_state() { :; }; systemctl() { :; }; nft() { :; }; say() { :; }; die() { echo "$*" >&2; exit 1; }
in_recovery() { return 1; }; active_rollback_unit() { echo fixture; }
cancel_rollback() { :; }
sync() { if [[ $interruption == sync-error && $pending -ef $rules ]]; then return 42; fi; }
mv() {
    if [[ ${*: -1} == "$rules" && $interruption == before ]]; then kill -KILL "$BASHPID"; fi
    command mv "$@"
    if [[ ${*: -1} == "$rules" && $interruption == after ]]; then kill -KILL "$BASHPID"; fi
}
'''
                command = "\n".join([body, *functions, 'confirm_id "$3"'])
                result = subprocess.run(["bash", "-euc", command, "fixture", root, interrupted, ident],
                                        capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 1 if interrupted == "sync-error" else 137, result.stderr)
                self.assertTrue((root / "backup").is_file())
                self.assertTrue((root / "pending.nft").is_file())
                rules = (root / "rules.nft").read_text()
                self.assertEqual(rules, "old rules\n" if interrupted == "before" else f"# lockdown-id {ident}\nnew rules\n")
                result = subprocess.run(["bash", "-euc", command, "fixture", root, "retry", ident],
                                        capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((root / "rules.nft").read_text(), f"# lockdown-id {ident}\nnew rules\n")
                self.assertFalse((root / "pending.nft").exists())
                self.assertFalse((root / "backup").exists())
                result = subprocess.run(["bash", "-euc", command, "fixture", root, "retry", "0123456789abcdef"],
                                        capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 42, result.stderr)

    def test_lockdown_route_is_exact_and_checked_before_the_old_allows(self):
        source = (VM / "lockdown.sh").read_text()
        helper = re.search(r"^unique_list\(\).*?$", source, re.M).group()
        assignments = re.findall(r"^input_(?:hook|policy)=.*$", source, re.M)
        functions = [re.search(rf"^{name}\(\) \{{.*?^\}}$", source, re.M | re.S).group()
                     for name in ("parse_private_ingress", "private_ingress_rules", "input_prefix", "render_lockdown")]
        for choice, family in ((CHOICE, "ip"), (V6, "ip6"),
                               (CHOICE.replace("/24", "/32"), "ip"), (V6.replace("/64", "/128"), "ip6"), (None, "")):
            with self.subTest(choice=choice), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                path = root / "rules.nft"
                network = Network.parse(choice)
                target = network.firewall_target if network else ""
                subprocess.run(["bash", "-ec", "\n".join([
                    helper, *assignments, *functions, "ssh_ports=(22) allow=() v4=() v6=() operators=(operator)",
                    "tailscale=false cloudflare=false", f"parse_private_ingress '{target}'" if network else "private_ip=''",
                    'render_lockdown "$1" "$2"',
                ]), "bash", str(path), str(path.with_suffix(".ssh"))], check=True)
                rules = path.read_text()
                if network is None:
                    self.assertNotIn("private_ingress", rules)
                else:
                    rule = f'{family} daddr {network.address} tcp dport {{ 443, 6697 }} jump private_ingress'
                    self.assertLess(rules.index(rule), rules.index("ct state established,related accept"))
                    self.assertLess(rules.index(rule), rules.index("tcp dport { 22 } accept"))
                    self.assertIn(f'iifname "{network.interface}" {family} saddr {network.clients} accept\n        drop', rules)
                    chain, inbound = rules.split("table inet subspace_lockdown {", 1)[1].split("    chain input", 1)
                    inbound = "chain input" + inbound
                    if network.clients.num_addresses == 1:
                        chain = chain.replace(str(network.clients), str(network.clients.network_address))
                    # Exercise the actual read-only dispatch with fixture nft output, not live VMs.
                    nft = root / "nft"
                    nft.write_text('#!/bin/bash\n[[ $* == "list chain inet subspace_lockdown $5" ]] || exit 2\n'
                                   'cat -- "$FIXTURE/$5"\n')
                    nft.chmod(0o755)
                    checker = source.replace("export PATH=", f'export PATH="{root}":', 1)
                    checker = checker.replace("(( EUID == 0 )) || die 'Run as root.'", "")
                    script = root / "lockdown.sh"
                    script.write_text(checker)

                    def check():
                        return subprocess.run(["bash", str(script), "check-private-ingress", target],
                                              text=True, capture_output=True, env={**os.environ, "FIXTURE": directory})

                    (root / "private_ingress").write_text(chain)
                    for incoming, error in ((inbound, None), ("", "does not apply"),
                                            (inbound.replace(rule, ""), "does not apply"),
                                            (inbound.replace(rule, f"accept\n        {rule}"), "does not apply"),
                                            (inbound.replace("policy drop", "policy accept"), "does not apply")):
                        (root / "input").write_text(incoming)
                        result = check()
                        self.assertEqual(result.returncode, int(error is not None), result.stderr)
                        if error:
                            self.assertIn(error, result.stderr)
                    (root / "private_ingress").write_text(chain.replace("        drop", "        accept\n        drop"))
                    result = check()
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("allow-list", result.stderr)
                    with patch("private_network.command") as command:
                        network.audit_firewall()
                        self.assertEqual(command.call_args.args[1:], ("check-private-ingress", target))

    @unittest.skipUnless(shutil.which("openssl"), "OpenSSL needed for TLS fixtures")
    def test_tls_preflight_checks_dns_name_and_matching_key(self):
        with tempfile.TemporaryDirectory() as scratch:
            cert, key, other_key = (Path(scratch) / name for name in ("cert.pem", "key.pem", "other.pem"))
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=fleet.example.com", "-addext", "subjectAltName=DNS:fleet.example.com",
                            "-out", cert, "-keyout", key], check=True, capture_output=True)
            subprocess.run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256",
                            "-out", other_key], check=True, capture_output=True)
            check_certificate(Network.parse(CHOICE), cert, key)
            with self.assertRaises(PrivateNetworkError):
                check_certificate(Network.parse(CHOICE.replace("fleet.", "other.")), cert, key)
            with self.assertRaisesRegex(PrivateNetworkError, "do not match"):
                check_certificate(Network.parse(CHOICE), cert, other_key)


class AuditTests(unittest.TestCase):
    def audit(self, sockets, published="", *, choice=CHOICE, guard=True, near_expiry=False, web_listeners=None,
              isolation="", key_vault=False, fleet_output=None, fleet_policy=None, sudoers=None, engineer=False,
              sudo_applies=True, engineer_enabled=None, engineer_unit=True, sudo_includes=True,
              sudoers_symlink=False, sudoers_fifo=False, registered_uid=990, engineer_group_member=None,
              answers_mode=0o600):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            mock = bin_dir / "fixture"
            mock.write_text('''#!/bin/bash
case ${0##*/} in
    ss) printf '%s\\n' "$AUDIT_SOCKETS" ;;
    jq) if [[ $* == *answers.json* ]]; then printf '%s\\n' "$AUDIT_CHOICE"; else exec /usr/bin/jq "$@"; fi ;;
    nft) case "$*" in
             *'chain inet subspace_lockdown prerouting') echo 'tcp dport 9443 ip saddr != { 10.0.0.0/8 } drop' ;;
             *'table inet subspace_lockdown') echo 'policy drop' ;;
             '-n list table inet subspace_isolation') printf '%s\\n' "$AUDIT_ISOLATION" ;;
             *'table inet subspace_fleet') printf '%s\\n' "$AUDIT_FLEET_OUTPUT" ;;
             *'chain inet subspace_fleet private_egress')
                 printf '%s\\n' 'type filter hook output' 'meta skuid { 701, 702 } jump officer_destinations' ;;
             *'chain inet subspace_fleet officer_destinations')
                 printf '%s\\n' 'ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } reject' \\
                     'ip6 daddr { fc00::/7, fe80::/10 } reject' ;;
             *) exit 1 ;;
         esac ;;
    id) case "$*" in '-u -- ss-atlas') echo 701 ;; '-u -- ss-ouzel') echo 702 ;; *) exec /usr/bin/id "$@" ;; esac ;;
    python3) if [[ $3 == listeners ]]; then exec /usr/bin/python3 "$AUDIT_HELPER" listeners "$4";
             elif [[ $2 == */engineer_install.py ]]; then exec "$AUDIT_PYTHON" -B "$AUDIT_ENGINEER_HELPER" "${@:3}";
             elif [[ $3 == metadata-uids ]]; then exec "$AUDIT_PYTHON" "$@";
             else test "$AUDIT_GUARD" = yes; fi ;;
    getent) if [[ $* == 'passwd 0' ]]; then echo 'root:x:0:0:root:/root:/bin/bash'; else exit 2; fi ;;
    openssl) test "$AUDIT_NEAR_EXPIRY" = no ;;
    docker) case $1 in
                ps) echo mock-id ;;
                inspect) printf '%s\\n' "$AUDIT_PUBLISHED" ;;
            esac ;;
    systemctl) if [[ $* == 'show --property=FragmentPath --value subspace-fleet-engineer.service' ]]; then
                   printf '%s\n' "$AUDIT_ENGINEER_UNIT"; fi ;;
    ip) exit 0 ;;
    curl|sshd) exit 1 ;;
    runuser) [[ $* == '-u ss-fleet-engineer -- sudo -n /bin/true' ]] && test "$AUDIT_SUDO" = yes ;;
esac
''')
            mock.chmod(0o755)
            for command in ("ss", "jq", "nft", "id", "python3", "getent", "docker", "ip", "systemctl", "curl",
                            "sshd", "openssl", "runuser"):
                (bin_dir / command).symlink_to("fixture")
            answers = root / "answers.json"
            answers.touch(mode=0o600)
            answers.chmod(answers_mode)
            if key_vault:
                answers.write_text('{"keyVault": "https://vault.example.com"}')
            (root / "subspace-private-network").mkdir()
            (root / "subspace-private-network/tls.pem").touch(mode=0o600)
            fleet = root / "subspace-fleet"
            fleet.mkdir()
            if web_listeners is not None:
                (fleet / "web-listeners").write_text(web_listeners)
            if fleet_output is not None:
                (fleet / "fleet.json").write_text('{"rearAdmiral":{"id":"atlas"},"captains":[{"id":"ouzel"}]}')
                (fleet / "units").write_text("subspace-fleet-engine-atlas.service\nsubspace-fleet-engine-ouzel.service\n")
                for member, port in (("atlas", 4096), ("ouzel", 4097), ("retired", 4098)):
                    (fleet / f"engine-{member}.json").write_text(json.dumps({"port": port}))
            if fleet_policy is not None:
                (fleet / "firewall.nft").write_text(fleet_policy)
            if engineer:
                with (fleet / "units").open("a") as units:
                    units.write("subspace-fleet-engineer.service\n")
                path = fleet / "fleet.json"
                config = json.loads(path.read_text()) if path.exists() else {}
                config["engineer"] = {"enabled": True if engineer_enabled is None else engineer_enabled}
                path.write_text(json.dumps(config))
            (root / "sudoers.d").mkdir()
            (root / "sudoers").write_text(f"@includedir {root / 'sudoers.d'}\n" if sudo_includes else "")
            unit_file = root / "subspace-fleet-engineer.service"
            if engineer and engineer_unit:
                unit_file.touch()
            helper = root / "engineer_install.py"
            if engineer:
                lib = VM.parent / "lib"
                state = root / "state"
                (state / "identity").mkdir(parents=True)
                if registered_uid is not None:
                    (state / "identity/ss-fleet-engineer").write_text(f"{registered_uid}\n")
                helper.write_text(f"""import os
from pathlib import Path
import sys
from types import SimpleNamespace
sys.path.insert(0, {str(lib)!r})
import engineer_install as engineer
state = Path({str(state)!r})
engineer.installer_io.ROOT_UID, engineer.installer_io.ROOT_GID = os.getuid(), os.getgid()
engineer.installer_io.ROOT_DIRECTORY = state.parent
account = SimpleNamespace(pw_name=engineer.USER, pw_uid=990, pw_gid=990, pw_dir=str(state / "engineer"))
group = SimpleNamespace(gr_gid=990, gr_mem={[engineer_group_member] if engineer_group_member else []!r})
engineer.pwd.getpwnam = lambda name: account
engineer.pwd.getpwall = lambda: [account]
engineer.grp.getgrnam = lambda name: group
engineer.grp.getgrall = lambda: [group]
engineer.parsed_policy = lambda sudoers: {{str(Path(sys.argv[3]) / engineer.USER)}} if {sudo_includes!r} else set()
if sys.argv[1:] == ["probe"]:
    def probe(*command, timeout):
        assert command == ("/usr/bin/setsid", "-w", "/usr/bin/timeout", "--signal=KILL",
                           f"{{engineer.PROBE_TIMEOUT}}s", engineer.RUNUSER, "-u", engineer.USER, "--",
                           *engineer.SUDO, engineer.PROBE), command
        return SimpleNamespace(returncode=0 if os.environ["AUDIT_SUDO"] == "yes" else 1)
    engineer.run = probe
engineer.main(sys.argv[1:], state=state)
""")
            for name, text in (sudoers or {}).items():
                (root / "sudoers.d" / name).write_text(text)
                (root / "sudoers.d" / name).chmod(0o440)
            if sudoers_fifo:
                path = root / "sudoers.d/ss-fleet-engineer"
                os.mkfifo(path)
                path.chmod(0o440)
            if sudoers_symlink:
                directory = root / "sudoers.d"
                target = directory.rename(root / "real-sudoers.d")
                directory.symlink_to(target, target_is_directory=True)
            program = (VM / "audit.sh").read_text().replace("export PATH=", f'export PATH="{bin_dir}":', 1)
            program = re.sub(r"^here=.*$", 'here="$AUDIT_VM"', program, flags=re.M)
            program = re.sub(r"^\(\( EUID == 0 \)\).*$", "", program, flags=re.M)
            # Use only fixtures, never live host files or firewall. The fixture owns its answers, not root: compared
            # by UID, as audit.sh compares root's, so a check user with no passwd entry owns them too.
            check = '[[ $owner != 0 ]]'
            self.assertEqual(program.count(check), 1, "audit.sh compares the owner's UID with root's")
            program = program.replace('/root/fleet', str(root)).replace(check, f'[[ $owner != {os.getuid()} ]]')
            for path in ("/etc/subspace-lockdown", "/etc/subspace-fleet", "/etc/subspace-private-network", "/root/irc"):
                program = program.replace(path, str(root / Path(path).name))
            script = root / "audit.sh"
            script.write_text(program)
            return subprocess.run(["bash", str(script)], text=True, capture_output=True, timeout=20, env={
                **os.environ, "AUDIT_CHOICE": choice, "AUDIT_GUARD": "yes" if guard else "no",
                "AUDIT_HELPER": str(VM / "private_network.py"),
                "AUDIT_VM": str(VM), "AUDIT_PYTHON": sys.executable, "AUDIT_ISOLATION": isolation,
                "AUDIT_SOCKETS": sockets, "AUDIT_PUBLISHED": published or "{}",
                "AUDIT_NEAR_EXPIRY": "yes" if near_expiry else "no",
                "AUDIT_FLEET_OUTPUT": fleet_output or "", "AUDIT_SUDO": "yes" if sudo_applies else "no",
                "AUDIT_ENGINEER_UNIT": str(unit_file), "AUDIT_SUDOERS": str(root / "sudoers"),
                "AUDIT_SUDOERS_D": str(root / "sudoers.d"),
                "AUDIT_ENGINEER_HELPER": str(helper),
            })

    def test_secret_files_are_checked_by_owner_uid_and_mode(self):
        # The fixture's answers belong to the test's UID, which stands in for root's; it may have no passwd entry.
        self.assertNotIn("must be root-owned and private", self.audit("", choice="").stdout)
        exposed = self.audit("", choice="", answers_mode=0o644).stdout
        self.assertIn(f"answers.json is owned by UID {os.getuid()} with mode 644; it must be root-owned and private.",
                      exposed)

    def test_only_the_chief_engineers_own_sudoers_rule_is_expected(self):
        rule = "ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL\n"
        self.assertEqual(rule, runtime.engineer_install.SUDO_RULE)
        # install.sh revokes, and the audit checks, the drop-in the installer writes.
        drop_in = str(ENGINEER_SUDOERS_D / ENGINEER_USER)
        install = (VM.parent / "install.sh").read_text()
        self.assertEqual(re.search(r"^engineer_rule=(\S+)$", install, re.M).group(1), drop_in)
        audit = (VM / "audit.sh").read_text()
        directory = re.search(r"^sudoers_d=\$\{AUDIT_SUDOERS_D:-(\S+)\}$", audit, re.M).group(1)
        self.assertEqual(f"{directory}/ss-fleet-engineer", drop_in)
        # The audit runs the installer's own effective-access probe, as it runs identity and inspect.
        self.assertIn('python3 -B "$here/../lib/engineer_install.py" probe', audit)
        self.assertNotIn("setsid", audit)
        result = self.audit("", choice="", sudoers={"ss-fleet-engineer": rule}, engineer=True)
        self.assertRegex(result.stdout, r"PASS  \S+/ss-fleet-engineer is the installer's rule, in the policy \S+ "
                                        r"includes\.")
        self.assertIn("PASS  ss-fleet-engineer runs a command through sudo without a password (sudo -n /bin/true).",
                      result.stdout)
        self.assertIn("PASS  The Chief Engineer has an installed systemd service file.", result.stdout)
        self.assertNotIn("left over", result.stdout)
        # Without the drop-in there is nothing to report.
        result = self.audit("", choice="", sudoers={"90-cloud-init-users": "ubuntu ALL=(ALL) NOPASSWD: ALL\n"})
        self.assertNotIn("passwordless sudo", result.stdout)
        result = self.audit("", choice="", engineer=True, sudo_applies=False)
        self.assertRegex(result.stdout, r"FAIL  The Chief Engineer sudo rule is missing: \S+/ss-fleet-engineer\.")
        self.assertIn("FAIL  ss-fleet-engineer cannot run sudo -n /bin/true without a password or a terminal",
                      result.stdout)
        # A changed rule, even by a trailing byte, fails, as does one sudo does not apply.
        for text in ("ss-ouzel ALL=(ALL) NOPASSWD: ALL\n", rule + "\n", rule.rstrip("\n")):
            with self.subTest(text=text):
                result = self.audit("", choice="", sudoers={"ss-fleet-engineer": text}, engineer=True)
                self.assertRegex(result.stdout, r"FAIL  \S+/ss-fleet-engineer differs from the installer's rule\.")
        # A later rule that wants a password for the Engineer: its own file is intact, but the probe fails.
        override = {"ss-fleet-engineer": rule, "zz-override": "ss-fleet-engineer ALL=(ALL) PASSWD: ALL\n"}
        result = self.audit("", choice="", sudoers=override, engineer=True, sudo_applies=False)
        self.assertRegex(result.stdout, r"PASS  \S+/ss-fleet-engineer is the installer's rule")
        self.assertIn("FAIL  ss-fleet-engineer cannot run sudo -n /bin/true without a password or a terminal",
                      result.stdout)
        result = self.audit("", choice="", sudoers={"ss-fleet-engineer": rule}, engineer=True, sudo_includes=False)
        self.assertRegex(result.stdout, r"FAIL  The Chief Engineer needs \S+/sudoers to include \S+/sudoers\.d")
        result = self.audit("", choice="", sudoers={"ss-fleet-engineer": rule}, engineer=True, engineer_unit=False)
        self.assertIn("FAIL  The Chief Engineer systemd service file is missing.", result.stdout)
        # A rule left behind after the Engineer is turned off or uninstalled fails; an interrupted write warns.
        result = self.audit("", choice="", sudoers={"ss-fleet-engineer": rule, ".ss-fleet-engineer.x1y2": rule})
        self.assertRegex(result.stdout, r"FAIL  \S+/ss-fleet-engineer grants passwordless sudo, but the Chief Engineer is off or uninstalled\.")
        self.assertRegex(result.stdout, r"WARN  \S+/\.ss-fleet-engineer\.x1y2 is left over")
        self.assertEqual(result.returncode, 1)
        # A stale unit list must not mask a disabled Engineer in the fleet definition.
        result = self.audit("", choice="", sudoers={"ss-fleet-engineer": rule}, engineer=True, engineer_enabled=False)
        self.assertRegex(result.stdout, r"FAIL  \S+/ss-fleet-engineer grants passwordless sudo, but the Chief Engineer is off or uninstalled\.")

    def test_audit_rejects_symlinked_directory_and_fifo_but_still_probes_effective_policy(self):
        rule = {"ss-fleet-engineer": runtime.engineer_install.SUDO_RULE}
        linked = self.audit("", choice="", engineer=True, sudoers=rule, sudoers_symlink=True)
        self.assertRegex(linked.stdout, r"FAIL  The Chief Engineer needs the directory \S+/sudoers\.d")
        fifo = self.audit("", choice="", engineer=True, sudoers_fifo=True)
        self.assertRegex(fifo.stdout, r"FAIL  \S+/ss-fleet-engineer differs from the installer's rule")
        for result in (linked, fifo):
            self.assertIn("PASS  ss-fleet-engineer runs a command through sudo without a password", result.stdout)

    def test_audit_refuses_an_unregistered_engineer_even_with_exact_and_effective_sudo(self):
        rule = {"ss-fleet-engineer": runtime.engineer_install.SUDO_RULE}
        for uid in (991, None):
            with self.subTest(uid=uid):
                result = self.audit("", choice="", engineer=True, sudoers=rule, registered_uid=uid)
                self.assertIn("FAIL  Linux user ss-fleet-engineer is outside this fleet", result.stdout)
                self.assertRegex(result.stdout, r"PASS  \S+/ss-fleet-engineer is the installer's rule")
                self.assertIn("PASS  ss-fleet-engineer runs a command through sudo without a password", result.stdout)
                self.assertEqual(result.returncode, 1)

    def test_audit_refuses_an_engineer_group_with_another_member(self):
        rule = {"ss-fleet-engineer": runtime.engineer_install.SUDO_RULE}
        result = self.audit("", choice="", engineer=True, sudoers=rule, engineer_group_member="fixture-other")
        self.assertIn("FAIL  Linux group ss-fleet-engineer must be dedicated to the Chief Engineer.", result.stdout)
        self.assertEqual(result.returncode, 1)

    def test_uninstall_removes_the_engineers_sudo_rule_before_the_programs(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        revoke = re.search(r"^revoke_engineer_sudo\(\) \{.*?^\}$", script, re.M | re.S).group(0)
        function = re.search(r"^uninstall\(\) \{.*?^\}$", script, re.M | re.S).group(0)
        retire = "".join(re.search(rf"^{name}\(\) \{{.*?^\}}$", script, re.M | re.S).group(0) + "\n"
                         for name in ("unit_enablement_links", "loaded_units", "stop_loaded", "validate_unit_names",
                                      "load_engineer_units", "reload_pending_units", "retire_unit_files", "contains"))
        self.assertLess(function.index("revoke_engineer_sudo"), function.index('rm -rf -- "$app"'))
        for no_systemd in ("false", "true"):
            with self.subTest(no_systemd=no_systemd), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                for name in ("app", "etc", "state", "sudoers.d", "bin", "systemd"):
                    (root / name).mkdir()
                (root / "bin" / "python3").write_text(
                    '#!/bin/sh\nif [ "$2" = units ]; then exec "$FIXTURE_PYTHON" -B "$@"; fi\nexit 0\n')
                (root / "bin" / "python3").chmod(0o755)
                daily = root / "systemd" / "subspace-fleet-engineer-daily.service"
                for path in (root / "sudoers.d" / "ss-fleet-engineer", root / "etc" / "engineer.json",
                             root / "sudoers.d" / "90-other", daily):
                    path.write_text("fixture\n")
                # With systemd, its jobs cannot be listed: retirement stops before any unit changes.
                program = "\n".join([f"app={root / 'app'} etc={root / 'etc'} state={root / 'state'} here={VM.parent}",
                                      f"installer_lib={VM.parent / 'lib'}",
                                      "request_grant=$etc/engineer-requests.json request_guard=$etc/engineer-requests.json.publishing",
                                      "revoke_request_grant() { :; }",
                                      f"no_systemd={no_systemd}", "systemctl() { return 1; }",
                                      f"engineer_rule={root / 'sudoers.d/ss-fleet-engineer'}", revoke,
                                      retire.replace("/etc/systemd/system", str(root / "systemd")),
                                      function.replace("/usr/local/bin", str(root / "bin"))
                                      .replace("/etc/systemd/system", str(root / "systemd")),
                                      "uninstall"])
                result = subprocess.run(["bash", "-euc", program], capture_output=True,
                                        env={**os.environ, "PATH": f"{root / 'bin'}:{os.environ['PATH']}",
                                             "FIXTURE_PYTHON": sys.executable})
                files = sorted(path.name for path in root.rglob("*") if path.is_file())
                if no_systemd == "true":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(files, ["90-other", "python3"], "offline uninstall owes no reload")
                else:
                    # The sudo rule is revoked first; the settings stay with the units that still read them.
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(files, ["90-other", "engineer.json", "python3",
                                             "subspace-fleet-engineer-daily.service"])

    def test_installer_revokes_an_existing_rule_if_its_guard_cannot_run(self):
        script = (VM.parent / "install.sh").read_text()
        anchor = script.index("engineer_rule=")
        early_guard = script[anchor:script.index('\nunit_enablement_links()', anchor)]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            directory = root / "sudoers.d"
            directory.mkdir()
            rule = directory / "ss-fleet-engineer"
            (root / "lib").mkdir()
            guard = root / "lib/engineer_install.py"
            program = early_guard.replace("/etc/sudoers.d", str(directory))
            for content in (None, "def broken(\n", "# A successful guard.\n"):
                with self.subTest(content=content):
                    rule.write_text(runtime.engineer_install.SUDO_RULE)
                    if content is not None:
                        guard.write_text(content)
                    result = subprocess.run(["bash", "-euc", 'die() { echo "$*" >&2; exit 1; }; here=$1; '
                                             'installer_lib=$1/lib; action=install; dry_run=false\n'
                                             + program + '\necho later >&2; exit 1', "guard-fixture", root],
                                            capture_output=True, text=True, timeout=5)
                    self.assertEqual(result.returncode, 1)
                    if content is not None and content.startswith("#"):
                        self.assertIn("later", result.stderr)
                        self.assertTrue(rule.exists())
                    else:
                        self.assertIn("The rule was revoked", result.stderr)
                        self.assertNotIn("later", result.stderr)
                        self.assertFalse(rule.exists())

    def test_install_with_engineer_off_revokes_sudo_even_if_the_next_step_fails(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        revoke = re.search(r"^revoke_engineer_sudo\(\) \{.*?^\}$", script, re.M | re.S).group(0)
        validate = re.search(r"^validate_unit_names\(\) \{.*?^\}$", script, re.M | re.S).group(0)
        prepare = script.index('    ensure_base_packages\n', script.index('\ninstall_fleet() {'))
        later = script.index('install -d -m 0755 "$app"', prepare)
        fragment = 'apply_fixture() {\n' + script[prepare:script.index("\n", later)] + '\n}\napply_fixture'
        with tempfile.TemporaryDirectory() as folder:
            rule = Path(folder) / "ss-fleet-engineer"
            rule.write_text("fixture rule\n")
            program = "\n".join((f"engineer_rule={rule}", revoke, validate,
                                 'die() { printf "%s\\n" "$*" >&2; exit 1; }',
                                 'ensure_base_packages() { :; }; prepare_inputs() { :; }',
                                 'python3() { [[ $2 == publish-stargate || $2 == credential-families ]]; }',
                                 'load_engineer_units() { [[ ! -e $engineer_rule ]]; engineer_unit_names=(subspace-fleet-engineer.service); }',
                                 'install() { printf "fixture install failure\\n" >&2; return 71; }',
                                 'installer_lib=fixture config=fixture secrets=fixture app_secrets=',
                                 'prune_secrets=false no_systemd=true prepared_install= runtime=fixture',
                                 f'scratch="{folder}" manifest=fixture app=fixture state=fixture', fragment))
            result = subprocess.run(["bash", "-euc", program], text=True, capture_output=True)
            self.assertEqual(result.returncode, 71, result.stderr)
            self.assertIn("fixture install failure", result.stderr)
            self.assertFalse(rule.exists())
            rule.mkdir()
            result = subprocess.run(["bash", "-euc", program], text=True, capture_output=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(f"{rule} is a directory, not the Chief Engineer's rule.", result.stderr)
            self.assertTrue(rule.is_dir())

    def test_metadata_requires_the_live_jump_and_every_endpoint_rule(self):
        isolation = network.isolation_rules([], metadata_users=[])
        # nft lists an inet default reject in its shorter form.
        isolation = isolation.split("table inet subspace_isolation {", 1)[1]
        isolation = "table inet subspace_isolation {" + isolation.replace(" with icmpx port-unreachable", "")
        passed = "PASS  Only these users can reach the cloud metadata service: root."
        result = self.audit("", choice="", isolation=isolation, key_vault=True)
        self.assertIn(passed, result.stdout)
        for missing in ("jump metadata_destinations", "ip daddr 100.100.100.200", "ip6 daddr fd00:ec2::254"):
            with self.subTest(missing=missing):
                partial = "\n".join(line for line in isolation.splitlines() if missing not in line)
                result = self.audit("", choice="", isolation=partial, key_vault=True)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("FAIL  Cloud metadata protection is missing or incomplete.", result.stdout)
                self.assertNotIn(passed, result.stdout)
        partial = isolation.replace("fd00:ec2::254 meta skuid != 0", "fd00:ec2::254 meta skuid != { 0, 64502 }")
        result = self.audit("", choice="", isolation=partial)
        self.assertIn("WARN  Cloud metadata protection is missing or incomplete.", result.stdout)
        self.assertNotIn(passed, result.stdout)

    def test_fleet_firewall_audit_matches_the_generated_output_chain_in_order(self):
        hook = "type filter hook output priority filter; policy accept;"
        uid_sets = ((4096, "0, 701, 710, 711"), (4097, "0, 702, 710"))
        rules = [f'oifname "lo" {address} tcp dport {port} meta skuid != {{ {uids} }} reject with tcp reset'
                 for port, uids in uid_sets for address in ("ip daddr 127.0.0.1", "ip6 daddr ::1")]
        service_rule = 'oifname "lo" tcp dport 8070 meta skuid != { 0 } reject with tcp reset'

        def chain(selected, *, annotation=""):
            return "\n".join(["table inet subspace_fleet {", f"\tchain output {{{annotation}",
                              *("\t\t" + line for line in [hook, *selected]), "\t}", "}", ""])

        policy = chain([service_rule, *rules])

        def audit_rules(live_rules, generated=policy):
            return self.audit("", choice="", fleet_output=chain([service_rule, *live_rules]), fleet_policy=generated)

        decorated = [
            rule.replace("0, 701, 710, 711", "711,710, 701,0").replace("0, 702, 710", "710,702,0")
            .replace(" reject", "\t counter packets 12 bytes 720 reject") + f" # handle {index}"
            for index, rule in enumerate(rules, start=3)
        ]
        live = chain([service_rule.replace("{ 0 }", "0"), *decorated], annotation=" # handle 1")
        live = live.replace(hook, hook.replace("; ", " ;\t") + "\n \t")
        for listing in (policy, live):
            complete = self.audit("", choice="", fleet_output=listing, fleet_policy=policy)
            self.assertEqual(complete.returncode, 0, complete.stdout + complete.stderr)
            self.assertIn("output chain matches the generated policy", complete.stdout)

        dormant = policy.replace("\tchain output", "\tflags dormant\n\n\tchain output", 1)
        result = self.audit("", choice="", fleet_output=dormant, fleet_policy=policy)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("firewall table is dormant", result.stdout)
        self.assertNotIn("output chain matches the generated policy", result.stdout)

        for change, live_rules in (
            ("early accept", ['oifname "lo" tcp dport 4096 accept', *rules]),
            ("reordered chain", [rules[1], rules[0], *rules[2:]]),
        ):
            with self.subTest(change=change):
                result = audit_rules(live_rules)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("output chain differs from the generated policy", result.stdout)

        for index, rule in enumerate(rules):
            for change, replacement in (("missing rule", ""),
                                        ("extra UID", rule.replace(" }", ", 799 }")),
                                        ("missing gateway", rule.replace(", 710", "")),
                                        ("wrong officer", re.sub(r"70[12]", "799", rule))):
                with self.subTest(rule=rule, change=change):
                    result = audit_rules([*rules[:index], replacement, *rules[index + 1:]])
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn("output chain differs from the generated policy", result.stdout)

        for index in (0, 1):
            with self.subTest(family=rules[index]):
                incomplete = [*rules[:index], *rules[index + 1:]]
                result = audit_rules(incomplete, generated=chain([service_rule, *incomplete]))
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("Loopback firewall rule for subspace-fleet-engine-atlas.service", result.stdout)

        missing_policy = audit_rules(rules, generated=None)
        self.assertEqual(missing_policy.returncode, 1, missing_policy.stdout + missing_policy.stderr)
        self.assertIn("generated fleet firewall policy", missing_policy.stdout)

    def test_recorded_listener_pair_passes_and_an_unexpected_listener_or_publish_fails(self):
        allowed = ('tcp LISTEN 0 20 10.20.1.4:443 0.0.0.0:* users:(("haproxy",pid=123,fd=6))\n'
                   'tcp LISTEN 0 20 10.20.1.4:6697 0.0.0.0:* users:(("haproxy",pid=123,fd=7))\n'
                   'tcp LISTEN 0 20 127.0.0.1:3000 0.0.0.0:* users:(("docker-proxy",pid=456,fd=4))\n')
        okay = self.audit(allowed, '{"3000/tcp":[{"HostIp":"127.0.0.1","HostPort":"3000"}]}', near_expiry=True)
        self.assertEqual(okay.returncode, 0, okay.stdout + okay.stderr)
        self.assertIn("WARN  The private ingress TLS certificate expires within 30 days", okay.stdout)
        fixtures = [
            (allowed + 'tcp LISTEN 0 20 10.20.1.4:8443 *:* users:(("rogue",pid=9,fd=4))', "", True),
            (allowed.replace("10.20.1.4:443", "0.0.0.0:443"), "", True),
            (allowed.replace("10.20.1.4:443", "10.20.1.5:443"), "", True),
            (allowed.replace('"haproxy"', '"other"'), "", True),
            (allowed, '{"5432/tcp":[{"HostIp":"10.20.1.4","HostPort":"5432"}]}', True),
            (allowed, '{"5432/tcp":[{"HostIp":"10.20.1.4","HostPort":"9443"}]}', True),
            (allowed, '{"3001/tcp":[{"HostIp":"::","HostPort":"3001"}]}', True),
            (allowed, '{"3000/tcp":[{"HostIp":"","HostPort":"3000"}]}', True),
            (allowed, '{"9000/tcp":[{"HostPort":"9443"}]}', True),
            (allowed, "", False),
        ]
        for sockets, published, guard in fixtures:
            with self.subTest(sockets=sockets, published=published, guard=guard):
                result = self.audit(sockets, published, guard=guard)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("FAIL", result.stdout)

    def test_tunnel_and_explicit_site_listener_layouts_keep_working(self):
        socket = 'tcp LISTEN 0 20 10.20.1.4:9443 0.0.0.0:* users:(("example-site",pid=123,fd=6))'
        for sockets in ("", socket):
            with self.subTest(sockets=sockets):
                result = self.audit(sockets, choice="")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_web_server_passes_only_on_its_recorded_private_site_listeners(self):
        sockets = ('tcp LISTEN 0 4096 10.20.2.4:443 0.0.0.0:* users:(("caddy",pid=7,fd=8))\n'
                   'tcp LISTEN 0 4096 [fd00:20::4]:8443 [::]:* users:(("caddy",pid=7,fd=9))\n'
                   'tcp LISTEN 0 4096 127.0.0.1:18444 0.0.0.0:* users:(("caddy",pid=7,fd=10))')
        result = self.audit(sockets, choice="", web_listeners="10.20.2.4 443\nfd00:20::4 8443\n127.0.0.1 18444\n")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # An overlay site's loopback listener is reported too.
        self.assertIn("PASS  The web server listens for an overlay site on loopback address 127.0.0.1:18444.",
                      result.stdout)
        self.assertIn("PASS  The web server listens for its sites on private address 10.20.2.4:443.", result.stdout)
        self.assertIn("PASS  The web server listens for its sites on private address [fd00:20::4]:8443.", result.stdout)
        unrecorded = self.audit(sockets, choice="", web_listeners="10.20.2.4 443\n")
        self.assertEqual(unrecorded.returncode, 1)
        self.assertIn("FAIL  caddy has an unexpected non-loopback listener (tcp [fd00:20::4]:8443).", unrecorded.stdout)
        public = self.audit('tcp LISTEN 0 4096 203.0.113.4:443 0.0.0.0:* users:(("caddy",pid=7,fd=8))',
                            choice="", web_listeners="203.0.113.4 443\n")
        self.assertEqual(public.returncode, 1)
        self.assertIn("FAIL  The web server listens for its sites on non-private address 203.0.113.4:443.", public.stdout)
        # A recorded listener nothing holds fails, even with every other listener as expected.
        missing = self.audit(sockets, choice="", web_listeners="10.20.2.4 443\nfd00:20::4 8443\n127.0.0.1 18444\n"
                             "10.20.2.4 9443\n")
        self.assertEqual(missing.returncode, 1, missing.stdout)
        self.assertIn("FAIL  The web server does not listen on its recorded site address 10.20.2.4 port 9443.",
                      missing.stdout)
        self.assertNotIn("listens on its recorded site address 10.20.2.4 port 443", missing.stdout)

    def test_ipv6_interface_suffix_is_not_part_of_the_listener_address(self):
        sockets = '\n'.join(f'tcp LISTEN 0 20 [fd00:20::4]%example0:{port} [::]:* users:(("haproxy",pid=1,fd=6))'
                            for port in (443, 6697))
        for choice in (V6, V6.replace("fd00:20::4", "FD00:0020:0:0:0:0:0:0004")):
            with self.subTest(choice=choice):
                result = self.audit(sockets, choice=choice)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
