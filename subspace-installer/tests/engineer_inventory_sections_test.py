"""Offline tests for the shared fleet section rules the source inventory reads: its decoders against their producers,
the gateway launch's parsers against its builders, and the fleet decoders against the installer itself."""

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_declare as declare  # noqa: E402
import fleet_sections  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_inventory_fixture import InventoryTestCase, Runner, inventory, url  # noqa: E402


class SectionDecoderTests(InventoryTestCase):
    """The inventory's section decoders follow the producers' rules."""

    def test_declarations_follow_their_producers_rules(self):
        fx = self.fx
        for stargate, refusal in (({"repo": None, "ref": fx.st2}, "Invalid Stargate source Git URL."),
                                  ({"repo": "git@example.com:team/stargate.git", "ref": fx.st2},
                                   "Invalid Stargate source Git URL."),
                                  ({"ref": None}, "Invalid Stargate source full commit SHA.")):
            with self.subTest(stargate=stargate):
                report = inventory(fx.config(fleet=fx.fleet({"stargate": stargate})), Runner(),
                                   fetch_upstream=False)["components"]["stargate"]
                self.assertTrue(any(line.startswith("unknown: installed fleet.json pin for stargate refused: " + refusal)
                                    for line in report["evidence"]), report["evidence"])
        omitted = inventory(fx.config(fleet=fx.fleet({"stargate": {"ref": fx.st2}})), Runner(),
                            fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(omitted["desiredPin"]["repo"], url(fx.stargate_oss), "an omitted repo is the default")
        builtin = inventory(fx.config(fleet=fx.fleet({"stargate": {}})), Runner(),
                            fetch_upstream=False)["components"]["stargate"]
        self.assertIn(f"unknown: installed fleet.json names no stargate ref: {declare.BUILTIN}", builtin["evidence"])
        irc = inventory(fx.config(fleet=fx.fleet({"irc": fx.local_irc(None)})), Runner(),
                        fetch_upstream=False)["components"]["irc"]
        self.assertIn("unknown: installed fleet.json pin for irc refused: Invalid IRC source full commit SHA.",
                      irc["evidence"])

    def test_decoders_agree_with_the_producers(self):
        fx = self.fx
        fleet = fx.document({"stargate": {"repo": "HTTPS://Git.Example.com/team/stargate.git", "ref": fx.st2}})
        self.assertEqual(declare.stargate_fleet("installed fleet.json", "installed", declare.decode_fleet(fleet)).repo,
                         "https://git.example.com/team/stargate.git", "runtime.py lowers the scheme and host")
        # A repository without a ref is unresolved: it deploys and declares the component, but no pin is usable. With
        # no repository either, the section is unavailable and declares nothing.
        names_repo = fx.document({"stargate": {"repo": "https://git.example.com/team/stargate.git"}})
        named = declare.stargate_fleet("installed fleet.json", "installed", declare.decode_fleet(names_repo))
        bare = declare.stargate_fleet("installed fleet.json", "installed", declare.decode_fleet(fx.document({"stargate": {}})))
        self.assertEqual([(s, s.deploys, s.declares, s.usable) for s in (named.state, bare.state)],
                         [(declare.State.UNRESOLVED, True, True, False),
                          (declare.State.UNAVAILABLE, False, False, False)])
        self.assertEqual(named.describe("stargate"), "installed fleet.json names "
                                                     "https://git.example.com/team/stargate.git but no stargate ref: "
                                                     f"{declare.BUILTIN}")
        for answer in ({"repo": "https://git.example.com/team/stargate.git"},
                       {"repo": "https://git.example.com/team/stargate.git", "ref": "latest"}, None, "latest",
                       {"repo": "git@example.com:team/stargate.git", "ref": fx.st2}, {"ref": "main"}):
            with self.subTest(answer=answer):
                made = declare.stargate_answer({"stargate": answer})
                with self.assertRaises(fleet_sections.Invalid) as setup:  # guided setup's own selection
                    fleet_sections.select_stargate_source(None, None, answer)
                self.assertEqual((made.state, made.why), ("refused", str(setup.exception)))
        self.assertEqual(declare.stargate_answer({"stargateRef": "main"}).why,
                         "Invalid Stargate source full commit SHA.")
        self.assertEqual(declare.stargate_answer({"stargate": {"ref": "latest"}}).state,
                         "unpinned", "the public repository's latest release")
        remote = fx.document({"irc": {**fx.remote_irc(), "compose": fx.compose()}})
        self.assertEqual(declare.irc_fleet("installed fleet.json", "installed", declare.decode_fleet(remote)).why,
                         "IRC compose settings require local mode.")
        gone = declare.irc_fleet("installed fleet.json", "installed",
                                 declare.decode_fleet(fx.document({})))
        self.assertEqual((gone.state, gone.describe("irc")),
                         (declare.State.NOT_DEPLOYED, "installed fleet.json says irc is not deployed here"))

    def test_each_fleet_document_is_decoded_once_and_its_refusal_reaches_both_components(self):
        fx = self.fx
        fleet = fx.fleet({"officerNames": "fancy", "stargate": {"ref": fx.st2}})
        (fx.inputs / "fleet.json").write_text(json.dumps(fx.document({"api": None})))
        with patch.object(declare, "fleet_context", wraps=declare.fleet_context) as decode:
            reports = inventory(fx.config(fleet=fleet), Runner(), fetch_upstream=False)["components"]
        self.assertEqual(decode.call_count, 2)
        for name in ("irc", "stargate"):
            evidence = reports[name]["evidence"]
            for source in ("installed fleet.json", "setup inputs fleet.json"):
                self.assertEqual(sum(line.startswith(f"unknown: {source} pin for {name} refused:")
                                     for line in evidence), 1)
            self.assertIsNone(reports[name]["desiredPin"])


class LaunchContractTests(unittest.TestCase):
    """fleet_sections' parsers read back exactly what its builders make, and nothing else."""

    def test_installer_unit_lists_decode_only_lf_and_accept_every_rendered_unit_type(self):
        names = ("example.service", "example.timer", "example.socket")
        encoded = fleet_sections.encode_unit_list(names)
        self.assertEqual(fleet_sections.decode_unit_list(encoded), (names, 0))
        mixed = encoded + "example.service\r\nexample.timer\u2028example.socket\n\n"
        self.assertEqual(fleet_sections.decode_unit_list(mixed), (names, 3))

    def test_the_gateway_unit_pattern_names_exactly_what_the_builder_makes(self):
        units = [fleet_sections.gateway_unit(), fleet_sections.gateway_unit(shared=True),
                 fleet_sections.gateway_unit("vireo")]
        self.assertEqual(units, ["subspace-fleet-gateway.service", "subspace-fleet-gateway-opencode.service",
                                 "subspace-fleet-gateway-agent-vireo.service"])
        self.assertTrue(all(fleet_sections.GATEWAY_UNIT.fullmatch(unit) for unit in units))
        for unit in ("subspace-fleet-gateway-agent-.service", "subspace-fleet-gateway-agent-Vireo.service",
                     f"subspace-fleet-gateway-agent-{'a' * 21}.service", "subspace-fleet-dashboard.service"):
            self.assertIsNone(fleet_sections.GATEWAY_UNIT.fullmatch(unit), unit)

    def test_each_parser_inverts_its_builder(self):
        app, sha = Path("/opt/example"), "a" * 40
        checkout = fleet_sections.source_checkout(app, "stargate-x", sha)
        self.assertEqual(checkout.parent, fleet_sections.sources_root(app))
        for path in (checkout, f"{checkout}/", f"{checkout}/src/main.ts"):
            self.assertEqual(fleet_sections.parse_source_checkout(app, path),
                             fleet_sections.SourceCheckout("stargate-x", sha, str(checkout)))
        for path in (f"{checkout}x", f"/opt/other/src/stargate-{sha}", f"{app}/src/stargate-{sha[:-1]}",
                     f"{app}/src/stargate-{'A' * 40}", f"{app}/src/-{sha}"):
            self.assertIsNone(fleet_sections.parse_source_checkout(app, path), path)
        unit = fleet_sections.gateway_unit_argv(app, "/etc/example/gateway.json")
        self.assertEqual(fleet_sections.parse_gateway_unit_argv(app, unit), "/etc/example/gateway.json")
        for argv in (unit[:3], [*unit, "x"], fleet_sections.gateway_unit_argv(app, "gateway.json"),
                     fleet_sections.gateway_unit_argv("/opt/other", "/etc/example/gateway.json")):
            self.assertIsNone(fleet_sections.parse_gateway_unit_argv(app, argv), argv)
        launch = fleet_sections.gateway_argv(app, f"{checkout}/src/main.ts", ("start",), "/etc/example/stargate.json")
        self.assertEqual(launch[0], f"{app}/{fleet_sections.GATEWAY_BUN}")
        self.assertEqual(fleet_sections.parse_gateway_argv(launch[1:]),
                         (f"{checkout}/src/main.ts", ("start",), "/etc/example/stargate.json"))
        self.assertEqual(fleet_sections.parse_gateway_argv(launch[1:2] + launch[3:])[1], (), "no verb")
        for operands in (launch[1:3], [*launch[1:-2], "-c", launch[-1]], [*launch[1:], "x"]):
            self.assertIsNone(fleet_sections.parse_gateway_argv(operands), operands)


class ProducerParityTests(unittest.TestCase):
    """The fleet decoders against the installer itself, with its own default remotes: no fixture producers."""

    def test_the_fleet_decoders_refuse_what_the_installer_refuses(self):
        import runtime
        from fixture import example_config, officer_secrets
        local = {"mode": "local", "allowedAccounts": ["operator"], "auth": "password",
                 "compose": {"operator": "ircop", "ref": "1" * 40}}
        remote = {"mode": "remote", "host": "irc.example.com", "allowedAccounts": ["operator"], "auth": "password"}
        cases = [({"irc": local}, True), ({"irc": {**local, "compose": {"ref": "1" * 40}}}, False),
                 ({"irc": remote}, True),
                 ({"irc": {key: value for key, value in remote.items() if key != "host"}}, False),
                 ({"irc": {key: value for key, value in local.items() if key != "allowedAccounts"}}, False),
                 ({"irc": {**local, "allowedAccounts": [], "permissionSource": "subspace"}}, False),
                 ({"irc": {**local, "compose": {**local["compose"], "history": None}}}, False),
                 ({"irc": {**local, "compose": {**local["compose"], "history": {"database": "mysql"}}}}, False),
                 ({"irc": {**local, "compose": {**local["compose"], "history": {"database": "sqlite"}}}}, True),
                 ({"irc": {**local, "compose": {**local["compose"], "repository": "x"}}}, False),
                 ({"irc": {**local, "chanels": []}}, False), ({"stargate": {"ref": "2" * 40}}, True),
                 ({"stargate": {"repository": "https://git.example.com/s.git", "ref": "2" * 40}}, False),
                 ({"stargate": {"ref": "2" * 40, "api": {"port": 8484}}}, True)]
        cases += [({"irc": {**local, "compose": {**local["compose"], key: value}}}, False)
                  for key, value in (("operator", None), ("operator", "Not An Account"), ("repo", None),
                                     ("ref", []), ("channels", [None]), ("tlsPort", True), ("tlsBind", "bad ip"))]
        cases += [({"stargate": {"ref": "2" * 40, "api": api}}, False)
                  for api in (None, {"port": 0}, {"port": True}, {"corsOrigins": "https://example.com"})]
        # A malformed remote declaration is refused, never taken for remote IRC that is not deployed here: its own
        # fields, and the fleet context it is checked against.
        # Present sections of any other shape go to the same validators; so does the API section the irc section is
        # checked against.
        cases += [({"irc": value}, False) for value in (None, [], "remote")]
        cases += [({"stargate": value}, False) for value in (None, [], "latest")]
        cases += [({"api": None, "irc": remote}, False), ({"api": {"enrolment": True}, "irc": remote}, False),
                  ({"api": {"url": "https://api.example.com", "enrolment": True, "agentUrl": "http://127.0.0.1:3001"},
                    "irc": remote}, False),
                  ({"api": {"url": "https://api.example.com", "enrolment": True},
                    "irc": {**remote, "allowedAccounts": [], "permissionSource": "subspace"}}, True)]
        cases += [({"irc": {**remote, "fleetAudit": "yes"}}, False), ({"officerNames": "fancy", "irc": remote}, False),
                  ({"api": {"url": "https://api.example.com", "enrolment": "yes"}, "irc": remote}, False),
                  ({"api": ["https://api.example.com"], "irc": remote}, False),
                  # The whole api section is parsed once, for both: a field irc never reads still refuses it.
                  ({"api": {"url": "https://api.example.com", "enrolment": True, "initiatives": "bad"},
                    "irc": remote}, False),
                  ({"irc": {**remote, "permissionSource": "subspace", "allowedAccounts": []}}, False),
                  ({"irc": {**remote, "tls": False}}, False), ({"irc": {**remote, "fleetAudit": False}}, True)]
        # A readable fleet.json without its irc section is refused by every decoder, as the installer refuses it.
        # ("omit" names the section left out; it is not itself a field.)
        cases += [({"irc": {}, "omit": "irc"}, False), ({"stargate": {"ref": "2" * 40}, "omit": "irc"}, False)]
        for change, accepted in cases:
            with self.subTest(change=change):
                local_irc = isinstance(change.get("irc"), dict) and change["irc"].get("mode") == "local"
                secrets = {**officer_secrets(), **({"ircOperatorPassword": "fixture"} if local_irc else {})}
                fleet = {**example_config(), **change}
                fleet.pop(fleet.pop("omit", "omit"), None)
                try:
                    runtime.validate(fleet, secrets, check_files=False)
                    installer = None
                except ValueError as error:
                    installer = str(error)
                decoder = declare.irc_fleet if "irc" in change else declare.stargate_fleet
                try:
                    decoded = declare.decode_fleet(fleet)
                except ValueError as error:
                    self.assertFalse(accepted)
                    self.assertEqual(str(error), installer)
                    continue
                made = decoder("installed fleet.json", "installed", decoded)
                self.assertEqual((installer is None, made.state is not declare.State.REFUSED), (accepted, accepted),
                                 made)
                if not accepted:
                    self.assertEqual(made.why, installer, "the installer's own message")


if __name__ == "__main__":
    unittest.main()
