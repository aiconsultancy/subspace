"""Offline tests for lib/engineer_config.py: the installed engineer.json shape and how it is read."""

import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer  # noqa: E402
from engineer_config import check as check_shared, check_inventory as validate, read_inventory_config  # noqa: E402
from engineer_config import inventory_component, inventory_components  # noqa: E402
from engineer_model import SELF  # noqa: E402
from fleet_validate import Invalid  # noqa: E402

SHA = "a" * 40


def daemon_config(**changes):
    """engineer.json as the installer writes it for the daemon, with changes merged in."""
    config = {"fleet": "example-fleet", "stateDir": "/var/lib/example", "fleetConfig": "/etc/example/fleet.json",
              "checkIntervalSeconds": 300, "units": ["subspace-fleet-gateway.service"],
              "components": {"subspace": {"checkout": "/opt/example", "ref": None}},
              "irc": {"host": "irc.example.com", "port": 6697, "tls": True, "account": "example-engineer",
                      "channel": "#example-fleet", "password": "synthetic-password"}}
    return {**config, **changes}


class EngineerConfigTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.path = self.root / "engineer.json"

    def daemon_accepts(self, config):
        """Whether the daemon's engineer.load_config accepts config."""
        self.path.write_text(json.dumps(config))
        try:
            engineer.load_config(self.path)
        except Invalid:
            return False
        return True

    def inventory_accepts(self, config):
        try:
            validate(config)
        except Invalid:
            return False
        return True

    def test_the_inventory_and_the_daemon_agree_on_the_keys_both_read(self):
        components = {"subspace": {"checkout": "/opt/example", "ref": SHA}}
        cases = {
            "the installer's shape": daemon_config(),
            "a pinned component": daemon_config(components=components),
            "an unknown key": daemon_config(model="example/model", requestAccounts=[]),
            "a bad unit": daemon_config(units=["subspace-fleet-gateway.service", "../escape", 7]),
            "the Engineer's own units": daemon_config(units=["subspace-fleet-gateway.service", *sorted(SELF)]),
            "a stateDir through ..": daemon_config(stateDir="/var/lib/../example"),
            "a relative stateDir": daemon_config(stateDir="var/lib/example"),
            "a missing fleetConfig": {key: value for key, value in daemon_config().items() if key != "fleetConfig"},
            "no subspace": daemon_config(components={"stargate": {"ref": None}}),
        }
        for label, config in cases.items():
            with self.subTest(label):
                self.assertEqual(self.inventory_accepts(config), self.daemon_accepts(config))
        for component in (None, {"ref": "main"}, {"checkout": "/opt/example"}, {"repo": "https://example.com/repo"},
                          *({"checkout": path, "ref": None} for path in ("opt", "/", "/opt/../etc"))):
            config = daemon_config(components={"subspace": component})
            self.assertTrue(self.inventory_accepts(config))
            self.assertFalse(self.daemon_accepts(config))
        self.assertTrue(self.daemon_accepts(cases["a bad unit"]))
        self.assertEqual(engineer.load_config(self.path).skipped_units, ("../escape", "<invalid unit name>"))
        self.assertTrue(self.daemon_accepts(cases["the Engineer's own units"]))
        self.assertEqual(engineer.load_config(self.path).units, ("subspace-fleet-gateway.service",))
        absent = {key: value for key, value in daemon_config().items() if key != "units"}
        for config in (absent, daemon_config(units={})):
            self.assertTrue(self.inventory_accepts(config))
            self.assertFalse(self.daemon_accepts(config))
        # A key only the inventory reads is the inventory's alone: a typo there never stops the repair loop.
        for label, config in {
            "a component name that is not plain": daemon_config(components={"subspace": {"ref": None},
                                                                            "InternalTool": {"ref": None}}),
            "a relative deploymentRepository": daemon_config(deploymentRepository="deploy"),
        }.items():
            with self.subTest(label):
                self.assertEqual((self.inventory_accepts(config), self.daemon_accepts(config)), (False, True))

    def test_a_bad_component_name_is_never_repeated(self):
        # The inventory refuses the file; the daemon reads only its ref, which it names by position.
        with self.assertRaisesRegex(Invalid, "^components names a component whose name is not valid$"):
            validate(daemon_config(components={"subspace": {"ref": None}, "Bad Name!\n": {"ref": None}}))
        named = daemon_config(components={"subspace": {"ref": None}, "Bad Name!\n": {"ref": None}})
        self.assertIs(check_shared(named), named)
        with self.assertRaisesRegex(Invalid, r"^components\[1\]\.ref must be a full lowercase commit SHA or null$"):
            check_shared(daemon_config(components={"subspace": {"ref": None}, "Bad Name!\n": {"ref": "not a sha"}}))

    def test_inventory_keys_are_checked(self):
        for changes, message in (({"trustedOwners": "root"}, "trustedOwners"),
                                 ({"deploymentRepository": "deploy"}, "deploymentRepository"),
                                 ({"components": []}, "components must be an object")):
            with self.subTest(message), self.assertRaisesRegex(Invalid, message):
                validate(daemon_config(**changes))
        with self.assertRaisesRegex(Invalid, "must be a JSON object"):
            validate([])

    def test_bad_inventory_fields_refuse_the_entry_but_not_the_document_or_daemon(self):
        for value, reason in (({"containers": "irc"}, "containers must be a list of strings"),
                              ({"oss": []}, "oss must be a string or null"),
                              ({"oss": " "}, "oss must be a remote or null, not blank"),
                              ({"checkout": "/opt/../docs"}, "checkout must not contain '..'")):
            spec = {"ref": None, **value}
            config = daemon_config(components={"subspace": {"ref": None}, "docs": spec})
            self.assertTrue(self.inventory_accepts(config))
            self.assertTrue(self.daemon_accepts(config))
            entry = inventory_component("docs", spec)
            self.assertEqual((entry.spec, entry.why), ({}, f"components.docs.{reason}"))

    def test_the_daemon_requires_an_absolute_checkout_for_every_supplied_component(self):
        config = daemon_config(components={"subspace": {"ref": None}, "docs": {"ref": None, "checkout": "relative"}})
        with self.assertRaisesRegex(Invalid, r"^components\.docs\.checkout must be an absolute path$"):
            check_shared(config)
        config["components"]["docs"]["checkout"] = "/opt/../docs"
        self.assertIs(check_shared(config), config, "only the inventory imposes stricter non-Subspace paths")

    def test_trusted_owners_are_account_names_before_any_lookup(self):
        validate(daemon_config(trustedOwners=["root", "ss-ouzel", "no-such-account"]))  # Looked up later, noted.
        for name in ("not a name", "root\n", "Root", "../root", "\udcff", "-root", "a" * 33):
            with self.subTest(name=name), self.assertRaisesRegex(Invalid, r"^trustedOwners\[1\] must be an account "
                                                                         r"name$"):
                validate(daemon_config(trustedOwners=["root", name]))

    def test_a_container_name_docker_would_not_accept_is_refused_unrepeated(self):
        for name in ("irc\0x", "irc\nx", "-irc", "", "a" * 256, "irc x"):
            with self.subTest(name=name):
                entry = inventory_component("irc", {"containers": ["ok", name]})
                self.assertEqual((entry.spec, entry.why), ({}, "components.irc.containers names a container whose "
                                                               "name is not valid"))
        self.assertIsNone(inventory_component("irc", {"containers": ["subspace-fleet-irc-ergo-1"]}).why)

    def test_a_container_named_twice_is_refused(self):
        entry = inventory_component("irc", {"containers": ["irc-a", "irc-b", "irc-a"]})
        self.assertEqual(entry.why, "components.irc.containers names a container twice, which would count as two observations")
        entries = inventory_components({"subspace": {"containers": ["shared", "api"]}, "irc": {"containers": ["shared"]},
                                        "stargate": {"containers": ["gate"]}})
        for name in ("subspace", "irc"):
            self.assertEqual(entries[name], (
                {}, f"components.{name}.containers names a container assigned to another component"))
        self.assertEqual(entries["stargate"].spec, {"containers": ["gate"]}, "a collision refuses only its claimants")
        entries = inventory_components({"subspace": {"ref": "wrong", "containers": ["shared"]},
                                        "irc": {"containers": ["shared"]}})
        self.assertEqual(entries["subspace"].spec, {})
        self.assertEqual(entries["irc"].spec["containers"], ["shared"])

    def test_inventory_refuses_parent_traversal_in_every_configured_path(self):
        for key in ("stateDir", "fleetConfig", "deploymentRepository", "setupInputs"):
            with self.subTest(key=key), self.assertRaisesRegex(Invalid, rf"{key} must not contain"):
                validate(daemon_config(**{key: "/opt/example/../source"}))
        entry = inventory_component("stargate", {"checkout": "/opt/link/../source"})
        self.assertEqual(entry.why, "components.stargate.checkout must not contain '..'")

    def test_engineer_json_is_read_through_the_trust_check(self):
        self.path.write_text(json.dumps(daemon_config(trustedOwners=["nobody"])))
        self.path.chmod(0o600)
        self.assertEqual(read_inventory_config(self.path)["trustedOwners"], ["nobody"])
        self.path.chmod(0o666)
        with self.assertRaisesRegex(Invalid, "writable by its group or by others"):
            read_inventory_config(self.path)
        link = self.root / "linked.json"
        self.path.chmod(0o600)
        link.symlink_to(self.path)
        with self.assertRaisesRegex(Invalid, "symbolic link"):
            read_inventory_config(link)
        with self.assertRaisesRegex(Invalid, "does not exist"):
            read_inventory_config(self.root / "absent.json")
        self.path.write_text("{")
        with self.assertRaisesRegex(Invalid, "is unreadable: not JSON"):
            read_inventory_config(self.path)
        # Nested too deeply to decode, though under the size limit: a controlled refusal, never a crash.
        self.path.write_text("[" * 100_000 + "]" * 100_000)
        for read in (read_inventory_config, engineer.load_config):
            with self.subTest(read=read.__module__), self.assertRaisesRegex(Invalid, "is unreadable: not JSON"):
                read(self.path)

    def test_a_configured_path_the_filesystem_cannot_encode_is_refused_by_name(self):
        """A lone surrogate, escaped in engineer.json's JSON, is no path: refused by field, before any file is read."""
        import engineer_inventory
        for key, config in (("stateDir", daemon_config(stateDir="/var/lib/example\ud800")),
                            ("setupInputs", daemon_config(setupInputs="/root/fleet\udfff"))):
            with self.subTest(key=key):
                self.path.write_text(json.dumps(config))  # json.dumps escapes the surrogate as \ud800.
                self.path.chmod(0o600)
                self.assertIn("\\ud", self.path.read_text())
                with self.assertRaisesRegex(SystemExit, f"engineer-inventory: {key} must be a path the filesystem "
                                                        "can encode"):
                    engineer_inventory.main(["--config", str(self.path), "--no-fetch"])


if __name__ == "__main__":
    unittest.main()
