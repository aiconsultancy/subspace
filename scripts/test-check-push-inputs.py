"""Check the Cargo map in scripts/check-push.py against the Cargo manifests:
for iOS, what the mobile core builds outside the project; for the desktop,
the paths outside the project that its manifests point to. It reads the
manifests through subspace-ios/scripts/ci-paths.py, so it needs Python 3.11
(tomllib)."""

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path, PurePosixPath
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


def outside_paths(root, project, manifests):
    """The path dependencies and [patch] paths of these manifests that lie outside the project. A
    workspace root without [package] has no dependency tables of its own, so only its patches count."""
    paths = {path for manifest in manifests for path in CI_PATHS.path_dependencies(root, manifest.parent, True)}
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
        listed = subprocess.run(["git", "ls-files", "-z", "--", "subspace-desktop"], cwd=ROOT,
                                capture_output=True, check=True).stdout.decode().split("\0")
        manifests = [PurePosixPath(path) for path in listed if PurePosixPath(path).name == "Cargo.toml"]
        outside = outside_paths(ROOT, "subspace-desktop", manifests)
        self.assertTrue(outside)
        self.assert_covers("subspace-desktop", outside)

    def test_path_dependencies_and_a_workspace_patch_outside_the_project_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "desktop/app").mkdir(parents=True)
            (root / "desktop/Cargo.toml").write_text('[workspace]\n[patch.crates-io]\nx = { path = "../vendor/x" }\n')
            (root / "desktop/app/Cargo.toml").write_text('[package]\nname = "app"\n[dependencies]\n'
                                                       'lib = { path = "../../lib" }\nown = { path = "../own" }\n'
                                                       '[dev-dependencies]\nfixture = { path = "../../fixture" }\n')
            manifests = [PurePosixPath("desktop/Cargo.toml"), PurePosixPath("desktop/app/Cargo.toml")]
            self.assertEqual(outside_paths(root, "desktop", manifests[:1]), ["vendor/x"])
            self.assertEqual(outside_paths(root, "desktop", manifests), ["fixture", "lib", "vendor/x"])


if __name__ == "__main__":
    unittest.main()
