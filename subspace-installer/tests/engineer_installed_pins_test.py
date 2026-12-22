"""Local deployment materialisation, separate from the fetched survey."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_installed_pins import LocalPins, capture, install, read, restore  # noqa: E402

REPO = "https://github.com/example/fleet"
INPUT = {name: {"repository": f"example/{name}", "commit": char * 40, "release": ""}
         for name, char in (("subspace", "a"), ("stargate", "b"))}
OBSERVED = {name: ("https://github.com/" + pin["repository"], pin["commit"]) for name, pin in INPUT.items()}


class InstalledPins(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name).resolve() / "installed-deployment.json"

    def read(self):
        return read(path=self.path, owners={0, os.getuid()})

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_only_the_local_materialisation_counts(self):
        self.assertIsNone(self.read())
        install(REPO + ".git", "c" * 40, json.dumps(INPUT), OBSERVED, path=self.path)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)
        expected = LocalPins(REPO, "c" * 40, OBSERVED)
        self.assertEqual(self.read(), expected)
        for different in (("https://github.com/other/subspace", "a" * 40), (OBSERVED["subspace"][0], "d" * 40)):
            observed = {**OBSERVED, "subspace": different}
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
                     valid.replace("c" * 40, "main"), valid.replace("example/subspace", "nonexistent")):
            self.path.write_text(data)
            self.assertIsNone(self.read())

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_restore_only_the_expected_revision_or_absence(self):
        params = dict(path=self.path, owners={0, os.getuid()})
        self.assertIsNone(capture(**params))
        install(REPO, "a" * 40, json.dumps(INPUT), OBSERVED, path=self.path)
        before = capture(**params)
        new = {**INPUT, "subspace": {**INPUT["subspace"], "commit": "f" * 40}}
        observed = {**OBSERVED, "subspace": (OBSERVED["subspace"][0], "f" * 40)}
        install(REPO, "b" * 40, json.dumps(new), observed, path=self.path)
        applied = capture(**params)
        for previous, target, actual in (
                (before, applied, observed),
                (before._replace(repository=REPO + "2"), applied, OBSERVED),
                (None, applied._replace(commit="d" * 40), OBSERVED),
                (None, applied._replace(repository=REPO + "2"), OBSERVED)):
            with self.assertRaises(ValueError):
                restore(REPO, previous, target, actual, **params)
            self.assertEqual(self.read(), applied)
        for _ in range(2):
            restore(REPO + ".git", before, applied, OBSERVED, **params)
            self.assertEqual(self.read(), before)
        with patch("engineer_installed_pins.sync_directory", side_effect=OSError), self.assertRaises(OSError):
            restore(REPO, None, before, OBSERVED, **params)
        self.assertFalse(self.path.exists())
        with patch("engineer_installed_pins.sync_directory") as sync:
            restore(REPO, None, before, OBSERVED, **params)
            sync.assert_called_once_with(self.path.parent)
        with self.assertRaises(ValueError):
            restore(REPO, before, applied, OBSERVED, **params)

    @unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
    def test_never_capture_a_broken_receipt_as_absent(self):
        owners = {0, os.getuid()}
        with self.assertRaises(ValueError):
            capture(path=self.path / "missing", owners=owners)
        self.path.parent.chmod(0o1777)
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)
        self.path.parent.chmod(0o700)
        self.path.write_text("invalid")
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)
        self.path.unlink()
        self.path.symlink_to("missing")
        with self.assertRaises(ValueError):
            capture(path=self.path, owners=owners)

    def test_wrong_input_never_writes(self):
        for repo, commit in (("https://example.com/a/b", "c" * 40), ("bad", "c" * 40), (REPO, "main")):
            with self.assertRaises(ValueError):
                install(repo, commit, json.dumps(INPUT), OBSERVED, path=self.path)
        for entries in ({}, {**INPUT, "extra": {}}, {**INPUT, "subspace": {}}, {**INPUT, "stargate": None}):
            with self.assertRaises(ValueError):
                install(REPO, "c" * 40, json.dumps(entries), OBSERVED, path=self.path)
            self.assertFalse(self.path.exists())


if __name__ == "__main__":
    unittest.main()
