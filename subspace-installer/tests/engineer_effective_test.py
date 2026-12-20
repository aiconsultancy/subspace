"""Offline effective-config snapshots."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import LEGACY_MONITORING, effective_report, redacted_report  # noqa: E402


class EffectiveSettingsTests(unittest.TestCase):
    def test_strips_aliases_and_raw_database_urls(self):
        secrets = {"proxyKey": "fictional-key-value", "apiToken": "fixture.bearer.token"}
        effective = {"alias": f"Bearer {secrets['apiToken']}", "credentials": {"unexpected": "fictional-derived"},
                     "agentsview": {"readerUrl": "postgres://fixture:fictional-pass@example.test/fixture"},
                     "passwords": {"fixture": secrets["proxyKey"]}, "normal": True}
        result = json.loads(redacted_report(effective, secrets, {("agentsview", "readerUrl")}, LEGACY_MONITORING))
        self.assertEqual(result["settings"], {"alias": "[redacted]", "credentials": "[redacted]",
                                             "agentsview": {"readerUrl": "[redacted]"},
                                             "passwords": "[redacted]", "normal": True})
        self.assertEqual(result["secretLengths"], [{"path": [key], "length": len(value)}
                                                   for key, value in sorted(secrets.items())])

    def test_redacts_exactly_the_private_paths_it_is_given(self):
        effective = {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "fixture-derived-dsn"}}
        self.assertEqual(json.loads(redacted_report(effective, {}, {("example", "dsn")}, LEGACY_MONITORING))["settings"],
                         {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "[redacted]"}})

    def test_monitoring_values_are_exported_only_in_their_form(self):
        watch = {"id": "web", "mode": "observe", "service": ["not", "a", "label"], "environment": "production",
                 "pollIntervalSeconds": True, "source": {"type": "datadog", "site": "datadoghq.eu",
                                                         "tokenEnv": "NOT_A_MONITOR_NAME", "failureThreshold": 10}}
        unknown = {"id": "later", "source": {"type": "future-provider", "key": "fixture-unknown"}}
        report = json.loads(redacted_report({"incidentMonitoring": [watch, unknown]}, {}, set(), LEGACY_MONITORING))
        self.assertEqual(report["settings"]["incidentMonitoring"], [
            {"id": "web", "mode": "observe", "environment": "production",
             "source": {"type": "datadog", "site": "datadoghq.eu", "failureThreshold": 10}},
            {"id": "later"}])

    def test_report_reads_and_validates_only_the_given_files_quietly(self):
        files = {"config": {"name": "example"}, "secrets": {"proxyKey": "fictional-key-value"}}

        def validate(config, credentials, *, check_files, checkout_rows):
            print("validator chatter that may quote an input")
            self.assertEqual((check_files, checkout_rows), (False, []))
            return {**config, "proxy": {"key": credentials["proxyKey"]}}

        with redirect_stdout(StringIO()) as output:
            report = effective_report(lambda path, private: files[path], validate, "config", "secrets",
                                      {("proxy", "key")}, LEGACY_MONITORING)
        self.assertEqual(output.getvalue(), "")
        self.assertEqual(json.loads(report)["settings"], {"name": "example", "proxy": {"key": "[redacted]"}})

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
