"""Check that the Cargo map in scripts/check-push.py names what the Cargo
manifests build outside each project. It reads the manifests through
subspace-ios/scripts/ci-paths.py, so it needs Python 3.11 (tomllib)."""

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path, PurePosixPath
import os
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = spec_from_file_location(name, path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


HOOK = load("check_push", ROOT / "scripts" / "check-push.py")
CI_PATHS = load("ci_paths", ROOT / "subspace-ios" / "scripts" / "ci-paths.py")


def outside_paths(root, project, env=None):
    """The path dependencies and [patch] paths of a project's manifests that lie outside it."""
    listed = subprocess.run(["git", "ls-files", "--", project], cwd=root, env=env, capture_output=True,
                            text=True, check=True).stdout.split()
    paths = set()
    for manifest in (PurePosixPath(path) for path in listed if path.endswith("Cargo.toml")):
        toml = CI_PATHS.read_toml(root, manifest)
        if "package" in toml:
            paths |= set(CI_PATHS.path_dependencies(root, manifest.parent, True))
        paths |= {CI_PATHS.normal(manifest.parent / spec["path"]) for table in toml.get("patch", {}).values()
                  for spec in table.values() if isinstance(spec, dict) and "path" in spec}
    return sorted(str(path) for path in paths if path.parts[0] != project)


class CargoInputs(unittest.TestCase):
    def assert_covers(self, project, outside):
        listed = HOOK.CARGO_DEPENDENCIES[project]
        for path in outside:
            self.assertTrue(HOOK.within(path, listed), f"{path} is missing from {project}'s Cargo inputs")
        for prefix in listed:
            self.assertTrue(any(HOOK.within(path, {prefix}) for path in outside), f"{prefix} is not built by {project}")

    def test_the_ios_inputs_are_the_cores_inputs_outside_the_project(self):
        self.assert_covers("subspace-ios", [str(path) for path in CI_PATHS.core_inputs(ROOT)
                                            if path.parts[0] != "subspace-ios"])

    def test_the_desktop_inputs_are_its_path_dependencies_and_patches_outside_the_project(self):
        self.assertTrue(outside_paths(ROOT, "subspace-desktop"))
        self.assert_covers("subspace-desktop", outside_paths(ROOT, "subspace-desktop"))

    def test_path_dependencies_and_a_workspace_patch_outside_the_project_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "desktop/app").mkdir(parents=True)
            (root / "desktop/Cargo.toml").write_text('[workspace]\n[patch.crates-io]\nx = { path = "../vendor/x" }\n')
            (root / "desktop/app/Cargo.toml").write_text('[package]\nname = "app"\n[dependencies]\n'
                                                       'lib = { path = "../../lib" }\nown = { path = "../own" }\n')
            # A commit hook's Git variables must not reach this repository.
            env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
            subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True)
            subprocess.run(["git", "add", "-A"], cwd=root, env=env, check=True)
            self.assertEqual(outside_paths(root, "desktop", env), ["lib", "vendor/x"])


if __name__ == "__main__":
    unittest.main()
