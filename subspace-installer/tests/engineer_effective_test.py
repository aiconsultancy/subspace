"""Offline effective-config snapshots."""

import json
from pathlib import Path
import sys
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import PRESENT, monitoring_presence, redacted_report  # noqa: E402


class EffectiveSettingsTests(unittest.TestCase):
    def test_strips_aliases_and_raw_database_urls(self):
        secrets = {"proxyKey": "fictional-key-value", "apiToken": "fixture.bearer.token"}
        effective = {"alias": f"Bearer {secrets['apiToken']}", "credentials": {"unexpected": "fictional-derived"},
                     "agentsview": {"readerUrl": "postgres://fixture:fictional-pass@example.test/fixture"},
                     "passwords": {"fixture": secrets["proxyKey"]}, "normal": True}
        result = json.loads(redacted_report(effective, secrets, {("agentsview", "readerUrl")}))
        self.assertEqual(result["settings"], {"alias": "[redacted]", "credentials": "[redacted]",
                                             "agentsview": {"readerUrl": "[redacted]"},
                                             "passwords": "[redacted]", "normal": True})
        self.assertEqual(result["secretLengths"], [{"path": [key], "length": len(value)}
                                                   for key, value in sorted(secrets.items())])

    def test_redacts_exactly_the_private_paths_it_is_given(self):
        effective = {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "fixture-derived-dsn"}}
        self.assertEqual(json.loads(redacted_report(effective, {}, {("example", "dsn")}))["settings"],
                         {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "[redacted]"}})

    def test_monitoring_shows_only_the_mode_and_source_type(self):
        watch = {"id": "web", "mode": "observe", "service": "web", "environment": "0123456789abcdef0123456789abcdef",
                 "pollIntervalSeconds": 123456,
                 "source": {"type": "datadog", "site": "datadoghq.eu", "failureThreshold": 98765, "unlisted": None}}
        self.assertEqual(monitoring_presence([watch]),
                         [{"id": PRESENT, "mode": "observe", "service": PRESENT, "environment": PRESENT,
                           "pollIntervalSeconds": PRESENT,
                           "source": {"type": "datadog", "site": PRESENT, "failureThreshold": PRESENT,
                                      "unlisted": PRESENT}}])

if __name__ == "__main__":
    unittest.main()
