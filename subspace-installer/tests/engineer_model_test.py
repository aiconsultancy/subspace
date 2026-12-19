#!/usr/bin/env python3
"""The Engineer's shared types (lib/engineer_model.py): the last pass's status record and the officer request route."""

import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))
sys.path.insert(0, str(HERE))
import engineer  # noqa: E402
import engineer_probes as probes  # noqa: E402
from engineer_fixtures import FleetVM  # noqa: E402
from engineer_model import GATEWAY, LastPass, OfficerRoute  # noqa: E402


class LastPassTest(unittest.TestCase):
    def test_completed_and_deferred_status_round_trip(self):
        completed = LastPass(100, {GATEWAY: True}, ())
        deferred = LastPass(100, deferred="installer lock held", held_since=90)
        self.assertEqual(completed.to_status(), {"at": 100, "checks": {GATEWAY: True}, "faults": []})
        self.assertEqual(deferred.to_status(), {"at": 100, "deferred": "installer lock held", "heldSince": 90})
        for last in (completed, deferred):
            self.assertEqual(LastPass.from_status(last.to_status()), last)
        self.assertTrue(completed.healthy(GATEWAY, 100))
        self.assertFalse(completed.healthy(GATEWAY, 101))
        self.assertFalse(deferred.healthy(GATEWAY, 100))

    def test_malformed_status_does_not_prove_health(self):
        for status in (None, {}, {"at": True}, {"at": 100, "checks": {GATEWAY: 1}},
                       {"at": 100, "faults": {}}, {"at": 100, "deferred": None}, {"at": 100, "heldSince": "90"}):
            with self.subTest(status=status):
                self.assertIsNone(LastPass.from_status(status))


class OfficerRouteTest(unittest.TestCase):
    def test_officer_route_and_probe_agree_for_each_configuration(self):
        vm = FleetVM(Path("/example"))
        vm.gateway_up, vm.gateway_setting_broken = True, False
        probe = probes.Probes(vm.run, lambda *args, **kwargs: vm.run(*engineer.SUDO, *args, **kwargs))
        for api, route, command in (({}, None, None),
                                    ({"enrolment": True}, OfficerRoute.ENROLMENT, "/usr/sbin/runuser"),
                                    ({"agentUrl": "http://127.0.0.1:3001"}, OfficerRoute.AGENT_URL, "/usr/bin/curl")):
            with self.subTest(route=route):
                vm.settings["api"] = {**api, "url": "https://api.example.com/api"} if api else {}
                installed = probes.fleet_input(json.dumps(vm.settings))
                self.assertIs(probes.officer_route(installed), route)
                vm.commands.clear()
                result = probe.officer(installed)
                if command is None:
                    self.assertIsNone(result)
                    self.assertEqual(vm.commands, [])
                else:
                    self.assertTrue(result.ok)
                    call, = vm.commands
                    self.assertIn(command, call)

    def test_routes_are_named_for_the_harness_log(self):
        self.assertEqual((OfficerRoute.ENROLMENT.value, OfficerRoute.AGENT_URL.value),
                         ("signed enrolment", "the agent URL"))


if __name__ == "__main__":
    unittest.main()
