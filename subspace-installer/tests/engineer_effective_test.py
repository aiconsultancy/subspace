"""Offline effective-config snapshots."""

import json
from pathlib import Path
import sys
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import monitoring_summary, redacted_report  # noqa: E402


class EffectiveSettingsTests(unittest.TestCase):
    def test_redacts_private_paths_and_any_credential_from_the_secrets_file(self):
        secrets = {"proxyKey": "fictional-key-value", "apiToken": "fixture.bearer.token"}
        effective = {"alias": f"Bearer {secrets['apiToken']}", secrets["proxyKey"]: "a credential as a key",
                     "agentsview": {"readerUrl": "postgres://fixture:fictional-pass@example.test/fixture"},
                     "passwords": {"fixture": "fictional-derived"}, "normal": True}
        private = {("agentsview", "readerUrl"), ("passwords",)}
        result = json.loads(redacted_report(effective, secrets, private))
        self.assertEqual(result["settings"], {"alias": "[redacted]", "agentsview": {"readerUrl": "[redacted]"},
                                             "passwords": "[redacted]", "normal": True})
        self.assertEqual(result["secretLengths"], [{"path": [key], "length": len(value)}
                                                   for key, value in sorted(secrets.items())])

    def test_redacts_an_unexpected_nested_credential_by_its_key_name(self):
        effective = {"credentials": {"unexpected": "fictional-derived"}, "example": {"apiKey": "fixture-derived"},
                     "normal": True}
        self.assertEqual(json.loads(redacted_report(effective, {}, set()))["settings"],
                         {"credentials": "[redacted]", "example": {"apiKey": "[redacted]"}, "normal": True})

    def test_redacts_exactly_the_private_paths_it_is_given(self):
        effective = {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "fixture-derived-dsn"}}
        self.assertEqual(json.loads(redacted_report(effective, {}, {("example", "dsn")}))["settings"],
                         {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "[redacted]"}})

    def test_monitoring_keeps_only_the_mode_and_source_type(self):
        watch = {"id": "web", "mode": "observe", "service": "web", "environment": "0123456789abcdef0123456789abcdef",
                 "pollIntervalSeconds": 123456,
                 "source": {"type": "datadog", "site": "datadoghq.eu", "fixture-key-as-name": "x"}}
        self.assertEqual(monitoring_summary([watch]), [{"mode": "observe", "source": {"type": "datadog"}}])

if __name__ == "__main__":
    unittest.main()
