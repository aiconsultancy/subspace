#!/usr/bin/env python3
"""Check the shareable evidence boundary independently of the acceptance commands."""

from contextlib import redirect_stdout
from dataclasses import asdict
from io import StringIO
import json
from pathlib import Path
import stat
from subprocess import CompletedProcess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_model as model  # noqa: E402
from engineer_evidence import Evidence, Failure, PassObservation, run_evidence  # noqa: E402


class EvidenceTests(unittest.TestCase):
    def test_raw_arguments_and_nested_credentials_are_private(self):
        raw = {"apiKeys": ["test-key"], "nested": {"credentials": {"token": "test-secret"}}}
        with TemporaryDirectory() as folder, redirect_stdout(StringIO()):
            root = Path(folder) / "evidence"
            with Evidence(root, "inventory", lambda *args: CompletedProcess(args, 0, json.dumps(raw), "test-secret"),
                          lambda: 10) as evidence:
                result = evidence.run("fixture", "test-private-argument")
                evidence.record("inventory.json", result)
                evidence.write("inventory.json", {"captured": True})
            self.assertEqual(json.loads((evidence.out / "inventory.json").read_text()), {"captured": True})
            self.assertEqual(json.loads((evidence.private / "inventory.json").read_text()), raw)
            self.assertNotIn(evidence.out, evidence.private.parents)
            self.assertIn("test-private-argument", (evidence.private / "commands.tsv").read_text())
            self.assertEqual(stat.S_IMODE(evidence.private.stat().st_mode), 0o700)
            shared = "".join(path.read_text() for path in evidence.out.iterdir())
            for value in ("apiKeys", "credentials", "test-key", "test-secret", "test-private-argument"):
                self.assertNotIn(value, shared)

    def test_existing_world_readable_private_parent_is_refused(self):
        with TemporaryDirectory() as folder:
            root = Path(folder) / "evidence"
            private = root.with_name("evidence-private")
            private.mkdir()
            private.chmod(0o755)
            with self.assertRaisesRegex(Failure, "not owner-only"), Evidence(root, "inventory", None, None):
                self.fail("opened a nonprivate diagnostics directory")
            self.assertFalse(root.exists())

    def test_projections_keep_only_known_checks_and_enum_values(self):
        private = "ss-fleet-private"
        checks = {model.GATEWAY: True, private: False}
        row = {"id": 5, "started": 15, "target": private, "outcome": private, "action": private,
               "verification": {"checks": checks, "credentials": private}, "cause": private}
        self.assertEqual(run_evidence(row), {"id": 5, "started": 15, "target": "<other>", "outcome": "<other>",
                                            "action": "<other>", "checks": {model.GATEWAY: True}})
        last = model.LastPass(15, checks, (private,), run_id=5)
        self.assertEqual(asdict(PassObservation.from_pass(last)), {"at": 15, "lastRunID": 5, "deferred": False,
                                                                  "checks": {model.GATEWAY: True}, "faults": ("<other>",)})


if __name__ == "__main__":
    unittest.main()
