#!/usr/bin/env python3
from pathlib import Path
from importlib.util import module_from_spec, spec_from_file_location
import tempfile
import unittest
import shutil
import subprocess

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
    def test_core_stamp_rejects_missing_and_changed_inputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo_root = Path(temporary)
            root = repo_root / "subspace-ios"
            shared = repo_root / "shared"
            vectors = repo_root / "subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json"
            for folder in (
                "scripts",
                "core/src",
                "Generated/Swift",
                "Generated/SubspaceCore.xcframework",
            ):
                (root / folder).mkdir(parents=True, exist_ok=True)
            (shared / "src").mkdir(parents=True, exist_ok=True)
            vectors.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(SCRIPTS / "core-stamp.py", root / "scripts/core-stamp.py")
            (shared / "Cargo.toml").write_text(
                '[package]\nname = "shared"\nversion = "0.1.0"\nedition = "2024"\n'
            )
            (shared / "src/lib.rs").write_text("pub fn helper() {}\n")
            (root / "core/Cargo.toml").write_text(
                '[package]\nname = "sample"\nversion = "0.1.0"\nedition = "2024"\n\n'
                '[dependencies]\nshared = { path = "../../shared" }\n\n[workspace]\n'
            )
            (root / "core/Cargo.lock").write_text(
                'version = 4\n\n[[package]]\nname = "sample"\nversion = "0.1.0"\n'
                'dependencies = [\n "shared",\n]\n\n[[package]]\nname = "shared"\n'
                'version = "0.1.0"\n'
            )
            (root / "core/src/lib.rs").write_text("pub fn entry() { shared::helper(); }\n")
            for name in (
                "core/uniffi-bindgen.rs",
                "Project.swift",
                "scripts/build-core.sh",
                "Generated/Swift/subspace_mobile_core.swift",
            ):
                (root / name).write_text("original")
            vectors.write_text("{}\n")

            command = ["python3", str(root / "scripts/core-stamp.py")]
            missing = subprocess.run(command + ["check"], capture_output=True, text=True)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("Run `make core`", missing.stderr)

            subprocess.run(command + ["write"], check=True)
            self.assertEqual(subprocess.run(command + ["check"]).returncode, 0)

            for target in (
                root / "core/src/lib.rs",
                shared / "src/lib.rs",
                vectors,
            ):
                previous = target.read_text()
                target.write_text(previous + "// changed\n")
                stale = subprocess.run(command + ["check"], capture_output=True, text=True)
                self.assertNotEqual(stale.returncode, 0)
                self.assertIn("Run `make core`", stale.stderr)
                target.write_text(previous)
                self.assertEqual(subprocess.run(command + ["check"]).returncode, 0)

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
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=newer",
        )

    def test_simulator_selection_ranks_runtime_before_generation(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
                    {"name": "iPhone 18", "udid": "newer-generation", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "newer-runtime", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=newer-runtime",
        )

    def test_simulator_selection_skips_below_deployment_target(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-17-7": [
                    {"name": "iPhone 20", "udid": "below-minimum", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "eligible", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=eligible",
        )

    def test_simulator_selection_skips_runtime_newer_than_sdk(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                    {"name": "iPhone 99", "udid": "newer-than-sdk", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "sdk-supported", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=sdk-supported",
        )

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
        with self.assertRaisesRegex(ValueError, "watch-uuid.*not an iOS simulator runtime"):
            select_simulator(devices, "watch-uuid", sdk_version="26.5")

    def test_simulator_override_rejects_runtime_below_deployment_target(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-17-7": [
                    {"name": "iPhone 17", "udid": "below-target", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(
            ValueError,
            "below-target.*runtime 17.7 is below deployment target 18.0",
        ):
            select_simulator(devices, "below-target", sdk_version="26.5")

    def test_simulator_override_accepts_available_ios_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "phone-uuid", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, "phone-uuid", sdk_version="26.5"),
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
            select_simulator(devices, sdk_version="26.5")


if __name__ == "__main__":
    unittest.main()
