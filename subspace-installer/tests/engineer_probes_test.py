"""Officer route selection and the corresponding Engineer probes."""

import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_probes as probes  # noqa: E402
from engineer_fakes import FleetVM  # noqa: E402
from engineer_model import APP, SUDO  # noqa: E402


class TargetsTest(unittest.TestCase):
    def test_a_planned_restart_s_boot_unit_is_never_repaired(self):
        """It waits for the installer locks, which a repair would hold while waiting for it."""
        self.assertEqual(probes.targets(["subspace-fleet-resume.service", "subspace-fleet-proxy.service"]),
                         ("subspace-fleet-proxy.service",))


class OfficerRouteTest(unittest.TestCase):
    def test_officer_route_and_probe_agree_for_each_configuration(self):
        vm = FleetVM(Path("/example"))
        vm.gateway_up, vm.gateway_setting_broken = True, False
        probe = probes.Probes(vm.run, lambda *args, **kwargs: vm.run(*SUDO, *args, **kwargs))
        cases = (({}, None), ({"enrolment": True}, str(APP / "bin/subspace-request")),
                 ({"agentUrl": "http://127.0.0.1:3001"}, "/usr/bin/curl"))
        for api, command in cases:
            with self.subTest(api=api):
                vm.settings["api"] = {**api, "url": "https://api.example.com/api"} if api else {}
                installed = probes.fleet_input(json.dumps(vm.settings))
                vm.commands.clear()
                result = probe.officer(installed) if probes.officer_applies(installed) else None
                if command is None:
                    self.assertIsNone(result)
                    self.assertEqual(vm.commands, [])
                else:
                    self.assertTrue(result.ok)
                    call, = vm.commands
                    self.assertEqual(call[:6], (*SUDO, "/usr/sbin/runuser", "-u", "ss-example-officer", "--"))
                    self.assertIn(command, tuple(map(str, call[6:])))


if __name__ == "__main__":
    unittest.main()
