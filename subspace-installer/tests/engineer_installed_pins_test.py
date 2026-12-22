"""Local deployment materialisation, separate from the fetched survey."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_scope_verify import InstalledDeployment, Request  # noqa: E402
from engineer_installed_pins import collect, install  # noqa: E402

REPO = "https://github.com/example/fleet"
REQUEST = Request(check=1, run=2, requested=100)
INPUT = {name: {"repository": f"example/{name}", "commit": char * 40, "release": ""}
         for name, char in (("subspace", "a"), ("stargate", "b"))}
OBSERVED = {name: ("https://github.com/" + pin["repository"], pin["commit"]) for name, pin in INPUT.items()}


class InstalledPins(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name).resolve() / "installed-deployment.json"

    def read(self, observed=OBSERVED):
        return collect(REQUEST, observed, path=self.path, owners={0, os.getuid()}, clock=lambda: 120)

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_only_the_local_materialisation_counts(self):
        self.assertIsNone(self.read())
        install(REPO + ".git", "c" * 40, json.dumps(INPUT), OBSERVED, path=self.path)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        expected = InstalledDeployment(REQUEST, REPO, "c" * 40, 120)
        self.assertEqual(self.read(), expected)
        for different in (("https://github.com/other/subspace", "a" * 40), (OBSERVED["subspace"][0], "d" * 40)):
            observed = {**OBSERVED, "subspace": different}
            self.assertIsNone(self.read(observed))
            with self.assertRaises(ValueError):
                install(REPO, "e" * 40, json.dumps(INPUT), observed, path=self.path)
            self.assertEqual(self.read(), expected)
        install(REPO, "e" * 40, json.dumps(INPUT), OBSERVED, path=self.path)
        self.assertEqual(self.read(), expected._replace(commit="e" * 40))

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_reject_untrusted_or_malformed_local_files(self):
        install(REPO, "c" * 40, json.dumps(INPUT), OBSERVED, path=self.path)
        valid = self.path.read_text()
        self.path.chmod(0o666)
        self.assertIsNone(self.read())
        other = self.path.with_name("survey")
        self.path.rename(other)
        other.chmod(0o600)
        self.path.symlink_to(other)
        self.assertIsNone(self.read())
        self.path.unlink()
        for data in ("{}", "null", "{", valid.replace('"commit":', '"commit":null,"commit":'),
                     valid.replace("c" * 40, "main"), valid.replace("example/subspace", "other/subspace")):
            self.path.write_text(data)
            self.assertIsNone(self.read())

    def test_wrong_input_never_writes(self):
        for entries in ({}, {**INPUT, "extra": {}}, {**INPUT, "subspace": {}}, {**INPUT, "stargate": None}):
            with self.assertRaises(ValueError):
                install(REPO, "c" * 40, json.dumps(entries), OBSERVED, path=self.path)
            self.assertFalse(self.path.exists())


if __name__ == "__main__":
    unittest.main()
