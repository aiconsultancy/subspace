"""Officer route selection and the corresponding Engineer probes."""

import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_probes as probes  # noqa: E402
from engineer_fixtures import FleetVM  # noqa: E402
from engineer_model import APP, OfficerRoute, SUDO  # noqa: E402


class OfficerRouteTest(unittest.TestCase):
    def test_officer_route_and_probe_agree_for_each_configuration(self):
        vm = FleetVM(Path("/example"))
        vm.gateway_up, vm.gateway_setting_broken = True, False
        probe = probes.Probes(lambda *args, **kwargs: vm.run(*SUDO, *args, **kwargs))
        cases = (({}, None, None),
                 ({"enrolment": True}, OfficerRoute.ENROLMENT, str(APP / "bin/subspace-request")),
                 ({"agentUrl": "http://127.0.0.1:3001"}, OfficerRoute.AGENT_URL, "/usr/bin/curl"))
        for api, route, command in cases:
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
                    self.assertIs(result.route, route)
                    call, = vm.commands
                    self.assertEqual(call[:6], (*SUDO, "/usr/sbin/runuser", "-u", "ss-example-officer", "--"))
                    self.assertIn(command, call[6:])


if __name__ == "__main__":
    unittest.main()
