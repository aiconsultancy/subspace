"""Offline effective-config snapshots."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import effective_settings  # noqa: E402


class EffectiveSettingsTests(unittest.TestCase):
    def test_strips_aliases_and_raw_database_urls(self):
        fixtures = {"config": {}, "secrets": {"proxyKey": "fictional-key-value", "apiToken": "fixture.bearer.token"}}

        def validate(config, secrets, *, check_files, checkout_rows):
            self.assertFalse(check_files)
            self.assertEqual(checkout_rows, [])
            return {"alias": f"Bearer {secrets['apiToken']}", "credentials": {"unexpected": "fictional-derived"},
                    "agentsview": {"readerUrl": "postgres://fixture:fictional-pass@example.test/fixture"},
                    "passwords": {"fixture": secrets["proxyKey"]}, "normal": True}

        runtime = SimpleNamespace(read_json=lambda path, private: fixtures[path], validate=validate)
        result = json.loads(effective_settings(runtime, "config", "secrets"))
        self.assertEqual(result["settings"], {"alias": "[redacted]", "credentials": "[redacted]",
                                             "agentsview": {"readerUrl": "[redacted]"},
                                             "passwords": "[redacted]", "normal": True})
        self.assertEqual(result["secretLengths"], [{"path": [key], "length": len(value)}
                                                   for key, value in sorted(fixtures["secrets"].items())])

    def test_redacts_the_private_paths_the_runtime_declares(self):
        def validate(config, secrets, *, check_files, checkout_rows):
            return {"proxy": {"key": "fixture-derived-key", "port": 8300},
                    "example": {"dsn": "fixture-derived-dsn"}}

        runtime = SimpleNamespace(read_json=lambda path, private: {}, validate=validate,
                                  EFFECTIVE_PRIVATE_PATHS=frozenset({("example", "dsn")}))
        self.assertEqual(json.loads(effective_settings(runtime, "config", "secrets"))["settings"],
                         {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "[redacted]"}})

    def legacy(self, source):
        with tempfile.TemporaryDirectory() as directory:
            tree = Path(directory)
            lib = tree / "subspace-installer" / "lib"
            lib.mkdir(parents=True)
            (lib / "runtime.py").write_text(source)
            return subprocess.run([sys.executable, "-B", str(LIB / "engineer_effective.py"), str(tree),
                                   str(tree / "fleet.json"), str(tree / "secrets.json")], capture_output=True, text=True)

    def test_legacy_shim_calls_only_the_known_shape_and_redacts(self):
        result = self.legacy('''
print("This line should not reach the caller")
def read_json(path, private=False):
    assert private
    return {"proxyKey": "example-fake-value"} if path.name == "secrets.json" else {}
def validate(config, credentials, check_files=True, installed=None, checkout_rows=None):
    assert not check_files and checkout_rows == []
    return {"proxy": {"key": credentials["proxyKey"], "port": 8300}}
''')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(json.loads(result.stdout)["settings"], {"proxy": {"key": "[redacted]", "port": 8300}})

    def test_legacy_signature_mismatch_and_error_are_unknown_without_diagnostics(self):
        for invalid in (
            'def validate(config, credentials, check_files=True):\n    print("do not call")',
            '''def read_json(path, private=False):
    raise ValueError("bad credential: example-fake-value")
def validate(config, credentials, check_files=True, installed=None, checkout_rows=None):
    return {}
''',
        ):
            with self.subTest(source=invalid):
                result = self.legacy(invalid)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stderr, "")
                self.assertEqual(json.loads(result.stdout), {"status": "unknown"})


if __name__ == "__main__":
    unittest.main()
