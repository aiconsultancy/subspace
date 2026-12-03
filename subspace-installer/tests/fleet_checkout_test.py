import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import fleet_checkout
from toolchains import Invalid


class FleetCheckoutTests(unittest.TestCase):
    def test_api_additions_keep_the_operator_default_and_aliases(self):
        project = {"private": False, "url": "https://github.com/example/example.site.git"}
        mirror = {"private": False, "url": "https://github.com/example/docs.git"}
        current = fleet_checkout.saved_registry({"local-site": project}, {"docs": mirror})
        self.assertEqual(list(current), ["local-site", "docs"])
        self.assertEqual(list(fleet_checkout.additions(current, ["example/example.site", "example/service"])),
                         [("service", "https://github.com/example/service.git")])
        self.assertEqual(list(fleet_checkout.additions(current, [])), [])
        self.assertIn("docs", current)

    def test_duplicate_names_have_stable_distinct_project_ids(self):
        current = {"project": {"private": False, "url": "https://github.com/example/project.git"}}
        (repo_id, url), = fleet_checkout.additions(current, ["other/project", "other/project"])
        self.assertRegex(repo_id, r"repo-[a-f0-9]{12}")
        self.assertEqual(url, "https://github.com/other/project.git")
        for invalid in ("https://example.com/anything", "example/.."):
            with self.assertRaises(Invalid):
                list(fleet_checkout.additions(current, [invalid]))

    def test_auto_checkout_requires_an_explicit_existing_default(self):
        with self.assertRaisesRegex(Invalid, "first locally configured repository"):
            fleet_checkout.settings({"defaultRepository": "later", "calendar": "daily"},
                                    {"existing": {}, "later": {}}, True, True)

    def test_activity_gate_requires_a_complete_idle_fleet(self):
        overview = {"admiral": {"activity": "idle"}, "ships": [
            {"id": "test-ship", "captain": {"activity": "idle"}},
        ]}
        crew = {"available": True, "crewMembers": [{"contexts": [{"activity": "idle"}]}]}
        self.assertTrue(fleet_checkout.idle(overview, lambda _: crew, ["test-ship"]))
        self.assertFalse(fleet_checkout.idle(overview, lambda _: crew, ["test-ship", "missing"]))
        crew["crew"] = {"partial": True}
        self.assertFalse(fleet_checkout.idle(overview, lambda _: crew, ["test-ship"]))


if __name__ == "__main__":
    unittest.main()
