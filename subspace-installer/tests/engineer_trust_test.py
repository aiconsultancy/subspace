#!/usr/bin/env python3
"""The shared trust walk's parent rules (engineer_trust.walk): a sticky ancestor such as /tmp is accepted, but with
require_parent a writable (even sticky) immediate parent is refused, the root directory included when it is that
parent."""

import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_trust  # noqa: E402
from engineer_trust import read_trusted  # noqa: E402

ROOT = os.stat("/")
TRUSTED = {0, ROOT.st_uid, os.getuid()}


@unittest.skipUnless(hasattr(os, "O_PATH"), "Linux descriptor-based trust checks")
class ParentRules(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name).resolve()
        self.folder.chmod(0o755)

    def test_a_sticky_immediate_parent_is_refused_only_when_the_parent_is_required(self):
        parent = self.folder / "shared"
        parent.mkdir()
        parent.chmod(0o1777)
        absent = parent / "receipt.json"
        self.assertEqual(read_trusted(absent, TRUSTED), (None, None), "a sticky ancestor: absent")
        text, why = read_trusted(absent, TRUSTED, require_parent=True)
        self.assertIsNone(text)
        self.assertEqual(why, f"{parent} is writable by its group or by others")
        nested = parent / "private"
        nested.mkdir(mode=0o755)
        self.assertEqual(read_trusted(nested / "receipt.json", TRUSTED, require_parent=True), (None, None),
                         "a sticky directory further up is an ancestor like /tmp")

    def test_the_root_directory_as_the_immediate_parent_follows_the_same_rule(self):
        fstat = os.fstat

        def sticky_root(descriptor):
            info = fstat(descriptor)
            if os.path.samestat(info, ROOT):  # Only the root directory: world-writable and sticky, as /tmp is.
                return SimpleNamespace(st_mode=info.st_mode | 0o1777, st_uid=info.st_uid)
            return info
        absent = Path("/") / f"subspace-trust-test-{os.getpid()}-absent.json"
        self.assertFalse(absent.exists())
        self.assertEqual(read_trusted(absent, TRUSTED, require_parent=True), (None, None), "a protected root")
        with patch.object(engineer_trust.os, "fstat", sticky_root):
            self.assertEqual(read_trusted(absent, TRUSTED), (None, None), "a sticky ancestor: absent")
            self.assertEqual(read_trusted(absent, TRUSTED, require_parent=True),
                             (None, "/ is writable by its group or by others"), "never proved absent")
            self.assertEqual(read_trusted(self.folder / "receipt.json", TRUSTED, require_parent=True), (None, None),
                             "the root directory further up is an ancestor")


if __name__ == "__main__":
    unittest.main()
