#!/usr/bin/env python3
from pathlib import Path
from importlib.util import module_from_spec, spec_from_file_location
import sys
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

    def test_tier_and_subsystem_must_match(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            tiers = root / "TestPlans" / "tiers.json"
            tiers.write_text(tiers.read_text().replace(',"Settings"', ""))
            self.assertTrue(any("missing from TestPlans/tiers.json" in error for error in check_layout(root)))


if __name__ == "__main__":
    unittest.main()
