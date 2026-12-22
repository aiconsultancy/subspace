"""Offline effective-config snapshots."""

import ipaddress
import json
from pathlib import Path
import sys
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import (Unredactable, effective_report, monitoring_summary,  # noqa: E402
                                redacted_report)


MIXED_CASE_SAMPLE = "0123ABCDEF4567".lower()


class EffectiveSettingsTests(unittest.TestCase):
    def test_redacts_private_paths_and_any_credential_from_the_secrets_file(self):
        secrets = {"proxyKey": "fictional-key-value", "apiToken": "fixture.bearer.token"}
        effective = {"alias": f"Bearer {secrets['apiToken']}",
                     "agentsview": {"readerUrl": "postgres://fixture:fictional-pass@example.test/fixture"},
                     "passwords": {"fixture": "fictional-derived"}, "normal": True}
        private = {("agentsview", "readerUrl"), ("passwords",)}
        result = redacted_report(effective, secrets, private)
        self.assertEqual(result["settings"], {"alias": "[redacted]", "agentsview": {"readerUrl": "[redacted]"},
                                             "passwords": "[redacted]", "normal": True})
        self.assertEqual(result["secretLengths"], [{"path": [key], "length": len(value)}
                                                   for key, value in sorted(secrets.items())])

    def test_redacts_an_unexpected_nested_credential_by_its_key_name(self):
        effective = {"credentials": {"unexpected": "fictional-derived"}, "example": {"apiKey": "fixture-derived"},
                     "normal": True}
        self.assertEqual(redacted_report(effective, {}, set())["settings"],
                         {"credentials": "[redacted]", "example": {"apiKey": "[redacted]"}, "normal": True})

    def test_redacts_exactly_the_private_paths_it_is_given(self):
        effective = {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "fixture-derived-dsn"}}
        self.assertEqual(redacted_report(effective, {}, {("example", "dsn")})["settings"],
                         {"proxy": {"key": "fixture-derived-key", "port": 8300}, "example": {"dsn": "[redacted]"}})

    def test_a_credential_in_a_settings_name_refuses_the_report_instead_of_dropping_settings(self):
        secrets = {"apiToken": "fixture-token-in-a-name"}
        effective = {"labels": {"fixture-token-in-a-name": "web", "other": "kept"}, "normal": True}
        with self.assertRaisesRegex(Unredactable, "name holds a credential"):
            redacted_report(effective, secrets, set())

    def test_a_short_credential_refuses_the_report_and_never_narrows_by_length(self):
        # A short value matches unrelated text by chance; with its length beside it, it could be narrowed down.
        effective = {"service": "web", "port": 8300, "normal": True}
        for short in ("web", "a", "1234567"):
            with self.subTest(short=short), self.assertRaisesRegex(Unredactable, "too short"):
                redacted_report(effective, {"ircPasswords": {"example": short}}, set())
        result = redacted_report(effective, {"ircPasswords": {"example": "12345678"}}, set())
        self.assertEqual(result["settings"], effective)

    def test_a_credential_in_a_secrets_file_name_refuses_the_report(self):
        secrets = {"apiToken": "FIXTURE-TOKEN-9",
                   "incidentMonitoringEnv": {"STARGATE_MONITOR_FIXTURE-TOKEN-9": "fixture-value-1"}}
        with self.assertRaisesRegex(Unredactable, "name the report publishes holds a credential"):
            redacted_report({"normal": True}, secrets, set())

    def test_a_credential_is_found_in_any_name_whatever_its_case(self):
        # A monitoring variable's name is uppercase: a lowercase hex credential uppercased into one is still it.
        secrets = {"apiToken": MIXED_CASE_SAMPLE, "incidentMonitoringEnv": {"STARGATE_MONITOR_0123ABCDEF4567": "x" * 8}}
        with self.assertRaisesRegex(Unredactable, "name the report publishes holds a credential"):
            redacted_report({"normal": True}, secrets, set())
        with self.assertRaisesRegex(Unredactable, "setting's name holds a credential"):
            redacted_report({"labels": {"0123ABCDEF4567": "web"}}, {"apiToken": MIXED_CASE_SAMPLE}, set())

    def test_a_credential_in_a_value_is_redacted_whatever_its_case(self):
        # Thermo F4: values are matched as names are, case-folded; that only ever redacts more.
        report = redacted_report({"note": "uses 0123ABCDEF4567 here", "other": "kept"}, {"apiToken": MIXED_CASE_SAMPLE},
                                 set())
        self.assertEqual(report["settings"], {"note": "[redacted]", "other": "kept"})

    def test_a_credential_in_an_input_paths_name_refuses_the_report(self):
        paths = {"protectedBranches": {"input": ("githubPolicy", "protectedBranches"), "sameShape": True}}
        report = json.loads(effective_report({"incidentMonitoring": []}, {"apiToken": "fixture-token-9"}, set(), paths))
        self.assertEqual(report["inputPaths"], {"protectedBranches": {"input": ["githubPolicy", "protectedBranches"],
                                                                      "sameShape": True}})
        for credential in ("githubPolicy", "GITHUBPOLICY", "protectedBranches"):
            with self.subTest(credential=credential), self.assertRaisesRegex(Unredactable, "name the report publishes"):
                effective_report({"incidentMonitoring": []}, {"apiToken": credential}, set(), paths)

    def test_addresses_and_networks_are_reported_as_their_canonical_text(self):
        effective = {"agentEgress": [(ipaddress.ip_network("10.30.0.0/24"), 443),
                                     (ipaddress.ip_network("fd00:1:0::/64"), 8443)],
                     "loopbackGateway": {"httpsEgress": [ipaddress.ip_address("10.20.1.5"),
                                                         ipaddress.ip_address("fd00:0::5")]}}
        self.assertEqual(redacted_report(effective, {}, set())["settings"],
                         {"agentEgress": [["10.30.0.0/24", 443], ["fd00:1::/64", 8443]],
                          "loopbackGateway": {"httpsEgress": ["10.20.1.5", "fd00::5"]}})

    def test_the_entry_point_summarises_monitoring_before_redacting(self):
        watch = {"id": "web", "mode": "observe", "source": {"type": "sentry", "dsn": "https://key@example.com/1"}}
        result = json.loads(effective_report({"incidentMonitoring": [watch]}, {}, set(), {}))
        self.assertEqual(result["settings"]["incidentMonitoring"], [{"mode": "observe", "source": {"type": "sentry"}}])

    def test_monitoring_keeps_only_the_mode_and_source_type(self):
        watch = {"id": "web", "mode": "observe", "service": "web", "environment": "0123456789abcdef0123456789abcdef",
                 "pollIntervalSeconds": 123456,
                 "source": {"type": "datadog", "site": "datadoghq.eu", "fixture-key-as-name": "x"}}
        self.assertEqual(monitoring_summary([watch]), [{"mode": "observe", "source": {"type": "datadog"}}])

if __name__ == "__main__":
    unittest.main()
