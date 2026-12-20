"""Offline effective-config snapshots and prepare-update policy tests."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
from engineer_effective import (  # noqa: E402
    Change, TestedOption, decision_reason, effective_settings, preserve_defaults, settings_diff,
)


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


class PreservationTests(unittest.TestCase):
    def test_reports_added_removed_implicit_and_explicit_with_typed_values(self):
        before = {"gone": True, "implicit": 1, "nested": {"explicit": 1}}
        after = {"added": True, "implicit": True, "nested": {"explicit": False}}
        result = settings_diff(before, after, {"nested": {"explicit": 0}})
        self.assertEqual({key: change.kind for key, change in result.items()},
                         {("added",): "added", ("gone",): "removed", ("implicit",): "changed-default",
                          ("nested", "explicit"): "changed-explicit"})

    def test_preserves_defaults_only_when_every_other_effective_setting_stays_put(self):
        before = {"dashboard": {"port": 8020}, "screenshots": False, "memory": {"reserve": 1}, "listeners": [1]}
        after = {"dashboard": {"port": 8021}, "screenshots": True, "memory": {"reserve": 2}, "listeners": [2]}
        inputs = {"dashboard": {}}

        def candidate(raw):
            if raw.get("memory"):
                return None  # The old value is no longer accepted.
            return {**after, "dashboard": {"port": raw["dashboard"].get("port", 8021)},
                    "screenshots": raw.get("screenshots", True), "listeners": [raw.get("screenshots", 2)]}

        kept, remaining = preserve_defaults(before, after, inputs, candidate)
        self.assertEqual(kept, {("dashboard", "port"): 8020})
        self.assertEqual(inputs, {"dashboard": {}})
        self.assertEqual(remaining[("screenshots",)], Change("changed-default", False, True))
        self.assertNotIn(("dashboard", "port"), remaining)

    def test_does_not_restore_redacted_or_explicit_values(self):
        def not_called(_raw):
            self.fail("No trial should rewrite a credential or an explicit setting.")

        kept, remaining = preserve_defaults({"api": {"token": "[redacted]"}, "screenshots": False},
                                            {"api": {"token": None}, "screenshots": True},
                                            {"screenshots": False}, not_called)
        self.assertEqual(kept, {})
        self.assertEqual(len(remaining), 2)

    def test_asks_only_for_real_behaviour_choices_override_exhaustion_or_data_loss(self):
        old = TestedOption("old", {"irc": {"auth": "password"}, "systemPackages": []})
        same = TestedOption("same", {"irc": {"auth": "password"}, "systemPackages": ["test"]})
        new = TestedOption("new", {"irc": {"auth": "certificate"}})
        self.assertIsNone(decision_reason((old,)))
        self.assertIsNone(decision_reason((old, same), override_unresolved=True, repair_rounds=1))
        self.assertIsNone(decision_reason((old, same), override_unresolved=True, repair_rounds=2,
                                          tests_establish_behaviour=True))
        self.assertEqual(decision_reason((old, new)), "behaviour-choice")
        self.assertEqual(decision_reason((old, new), old_behaviour_refused=True), "old-behaviour-unavailable")
        self.assertEqual(decision_reason(override_unresolved=True, repair_rounds=2), "unresolved-override")
        self.assertEqual(decision_reason(migration_irreversible=True), "data-recovery")
        self.assertEqual(decision_reason(recovery_discards_writes=True), "data-recovery")


if __name__ == "__main__":
    unittest.main()
