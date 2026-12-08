#!/usr/bin/env python3
from pathlib import Path
from importlib.util import module_from_spec, spec_from_file_location
import tempfile
import unittest

SCRIPTS = Path(__file__).parent


def load_checker(name: str, filename: str):
    spec = spec_from_file_location(name, SCRIPTS / filename)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {filename}")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check_links = load_checker("check_doc_links", "check-doc-links.py").check_links
check_layout = load_checker("check_layout", "check-layout.py").check_layout
select_simulator = load_checker(
    "simulator_destination", "simulator-destination.py"
).destination_for_devices


AREAS = ["App", "Core", "Pairing", "Network", "Issues", "Channels", "Settings"]


def make_tree(root: Path) -> None:
    (root / "TestPlans").mkdir()
    (root / "TestPlans" / "tiers.json").write_text(
        '{"Unit":{"areas":[' + ",".join(f'"{area}"' for area in AREAS[1:]) +
        '],"plan":"Unit.xctestplan"},"Smoke":{"areas":["App"],"plan":"Smoke.xctestplan"}}'
    )
    (root / "README.md").write_text("# Sample\n")
    (root / "AGENTS.md").write_text("# Rules\n")
    (root / "docs").mkdir()
    (root / "docs" / "area.md").write_text("# Area\n")
    source = root / "Subspace"
    for area in AREAS:
        folder = source / area
        folder.mkdir(parents=True)
        (folder / "AGENTS.md").write_text(f"# {area}\n")
    (source / "App" / "Example.swift").write_text("struct Example {}\n")


class ProjectChecks(unittest.TestCase):
    def test_valid_tree_passes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            self.assertEqual(check_layout(root), [])
            self.assertEqual(check_links(root), [])

    def test_oversized_swift_file_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "App" / "Large.swift").write_text("line\n" * 1200)
            self.assertTrue(any("limit 1,200" in error for error in check_layout(root)))

    def test_missing_subsystem_guidance_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "Channels" / "AGENTS.md").unlink()
            self.assertTrue(any("missing AGENTS.md" in error for error in check_layout(root)))

    def test_swift_file_at_subspace_root_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "Loose.swift").write_text("struct Loose {}\n")
            self.assertTrue(any("outside a subsystem folder" in error for error in check_layout(root)))

    def test_broken_documentation_link_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "README.md").write_text("[missing](absent.md)\n")
            self.assertTrue(any("missing absent.md" in error for error in check_links(root)))

    def test_broken_nested_documentation_link_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            nested = root / "docs" / "guides" / "mobile"
            nested.mkdir(parents=True)
            (nested / "network.md").write_text("[missing](absent.md)\n")
            self.assertTrue(any(
                "docs/guides/mobile/network.md: missing absent.md" in error
                for error in check_links(root)
            ))

    def test_tier_and_subsystem_must_match(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            tiers = root / "TestPlans" / "tiers.json"
            tiers.write_text(tiers.read_text().replace(',"Settings"', ""))
            self.assertTrue(any("missing from TestPlans/tiers.json" in error for error in check_layout(root)))

    def test_simulator_selection_chooses_newest_iphone(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
                    {"name": "iPhone 16", "udid": "older", "isAvailable": True},
                    {"name": "Apple Watch Series 10", "udid": "watch", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "newer", "isAvailable": True},
                    {"name": "iPad Pro", "udid": "tablet", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch Series 10", "udid": "watch-runtime", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(select_simulator(devices), "platform=iOS Simulator,id=newer")

    def test_simulator_override_rejects_watchos_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "phone", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch", "udid": "watch-uuid", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(ValueError, "watch-uuid.*available iOS simulator"):
            select_simulator(devices, "watch-uuid")

    def test_simulator_override_accepts_available_ios_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "phone-uuid", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, "phone-uuid"),
            "platform=iOS Simulator,id=phone-uuid",
        )

    def test_simulator_selection_fails_without_ios_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch", "udid": "watch-uuid", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(ValueError, "No available iPhone iOS simulator"):
            select_simulator(devices)


if __name__ == "__main__":
    unittest.main()
