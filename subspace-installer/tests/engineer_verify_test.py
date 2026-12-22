#!/usr/bin/env python3
"""Exercise deploy verification (engineer_verify.py, SUB-DOC-10 §3)."""

import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_declare import Declaration, Presence, State  # noqa: E402
from engineer_inventory import InventorySnapshot, LocalReport, RunningRevision  # noqa: E402
from engineer_model import API_CHECK, GATEWAY_CHECK, IRC_CHECK, OFFICER_CHECK  # noqa: E402
import engineer_verify as verify  # noqa: E402

A, B = "a" * 40, "b" * 40
PROBES = {API_CHECK: True, GATEWAY_CHECK: True, IRC_CHECK: True, OFFICER_CHECK: True}


def scan(**endpoints):
    return SimpleNamespace(endpoints={**PROBES, **endpoints}, unavailable={})


def result(code, stdout=""):
    return subprocess.CompletedProcess([], code, stdout)


class Verify(unittest.TestCase):
    def setUp(self):
        self.inventory({"subspace": ("match", A), "stargate": ("match", B)})

    def inventory(self, components):
        reports = {name: {"status": state, "runningRevision": {"commit": commit}}
                   for name, (state, commit) in components.items()}
        self.report = {"at": 1, "components": reports}

    def verify(self, target=None, scanned="fresh", migrations=lambda: (True, "applied"), sites=lambda: (), **options):
        options.setdefault("round_trip", lambda: True)
        options.setdefault("signin", lambda: True)
        return verify.verify(target, scan=scan() if scanned == "fresh" else scanned, inventory=self.report,
                             migrations=migrations, sites=sites, clock=lambda: 1000, **options)

    def checks(self, outcome):
        return {entry["name"]: entry["ok"] for entry in outcome["checks"]}

    def test_healthy_only_when_every_check_passes_and_null_when_one_is_unknown(self):
        outcome = self.verify()
        self.assertEqual((outcome["at"], outcome["healthy"], outcome["revisions"]), (1000, True, {"subspace": A,
                                                                                                  "stargate": B}))
        self.assertEqual(self.checks(outcome), {"revisions": True, "migrations": True, "api": True, "stargate": True,
                                                "irc-signin": True, "officer-round-trip": True})
        self.assertIs(self.verify(signin=lambda: False)["healthy"], False)
        unknown = self.verify(round_trip=None, scanned=SimpleNamespace(endpoints={API_CHECK: True}, unavailable={}))
        self.assertIsNone(unknown["healthy"])
        self.assertIsNone(self.checks(unknown)["officer-round-trip"])
        self.assertIs(self.verify(signin=lambda: False, migrations=None)["healthy"], False,
                      "a failure outweighs an unknown")
        self.assertIsNone(self.verify(scanned=None)["healthy"], "a failed scan is unknown")
        self.assertIsNone(self.verify(round_trip=None)["healthy"])
        self.assertIsNone(self.verify(signin=None)["healthy"])
        self.assertIs(self.verify(round_trip=lambda: False)["healthy"], False)

    def test_probe_errors_are_unknown(self):
        def offline():
            raise OSError("private detail")

        outcome = self.verify(signin=offline, sites=offline, migrations=offline)
        self.assertIsNone(outcome["healthy"])
        self.assertNotIn("private detail", json.dumps(outcome))

        def timeout():
            raise subprocess.TimeoutExpired("docker", 8)

        self.assertIsNone(self.verify(migrations=timeout)["healthy"])
        failed = CheckReceipt("startup", "launchFailed", None, 1.0)
        self.assertIsNone(self.verify(sites=lambda: [failed])["healthy"])

    def test_bad_inventory_cannot_clear_a_canary(self):
        for report in ({}, {"x": {"status": "match", "runningRevision": "invalid"}}):
            self.report = {"components": report}
            self.assertIsNone(self.verify()["healthy"])
        self.inventory({"subspace": ("match", A), "stargate": ("drift", B)})
        self.assertFalse(self.verify({"subspace": A})["healthy"])
        self.inventory({f"component-{n}": ("match", A) for n in range(100)})
        large = self.verify()
        self.assertIsNone(large["healthy"])
        failed = self.verify(signin=lambda: False)
        self.assertIs(self.checks(failed)["irc-signin"], False)
        self.assertIsNone(self.verify({"subspace": None})["healthy"])
        self.assertLessEqual(len(json.dumps(large).encode()), verify.RESULT_LIMIT)

    def test_observed_is_bounded_and_names_no_url_or_host(self):
        why = "curl https://user:secret@git.internal.example.com/x failed on api.internal.example.com " + "x" * 300
        outcome = self.verify(migrations=lambda: (None, "192.0.2.1:123 " + why))
        text = json.dumps(outcome)
        self.assertFalse([leak for leak in ("://", "secret", "example.com", "192.0.2.1") if leak in text], text)
        self.assertTrue(all(len(entry["observed"].encode()) <= verify.OBSERVED for entry in outcome["checks"]))

    def test_observed_of_its_own_output_is_that_output_even_at_the_byte_limit(self):
        for text in ("x" * 139 + " tail", "y" * 134 + " see example.com/path", "z" * 138 + "  é", "a" * 137 + " b.co",
                     "probe completed", ""):
            with self.subTest(text=text):
                once = verify.observed(text)
                self.assertEqual(verify.observed(once), once)
                self.assertLessEqual(len(once.encode()), verify.OBSERVED)
                self.assertNotIn("example.com", once)

    def test_revisions_with_and_without_a_target(self):
        self.assertTrue(self.checks(self.verify({"subspace": A}))["revisions"])
        self.assertIs(self.checks(self.verify({"subspace": B}))["revisions"], False)
        self.assertIsNone(self.checks(self.verify({"irc": A}))["revisions"], "not in the inventory")
        self.inventory({"subspace": ("drift", A), "stargate": ("match", B)})
        self.assertIs(self.checks(self.verify())["revisions"], False)
        self.inventory({"subspace": ("unknown", A)})
        self.assertIsNone(self.checks(self.verify())["revisions"])
        self.report = None
        self.assertIsNone(self.checks(self.verify())["revisions"])

    def test_clean_payload_is_a_revision_only_in_the_fresh_private_snapshot(self):
        repo = "https://github.com/example-oss/subspace"
        pin = Declaration("fixture", "deployment", State.PIN, repo + ".git", A, "")
        source = {"state": Presence.READ, "commit": A, "repo": repo, "localChanges": False}
        report = self.report["components"]["subspace"]
        report.update(deployedSource=source, runningRevision=None)
        local = LocalReport(report, None, False, None, pin, observed_installation=RunningRevision(A, repo))
        snapshot = InventorySnapshot(self.report, {"subspace": local})
        self.assertIsNone(self.verify()["healthy"], "a display report alone cannot attest an installation")
        self.report = snapshot
        result = self.verify({"subspace": A, "stargate": B})
        self.assertTrue(result["healthy"])
        self.assertEqual(result["revisions"], {"subspace": A, "stargate": B})
        self.assertIsNone(report["runningRevision"])
        self.assertFalse(self.verify({"subspace": B})["healthy"])
        for changed in (local._replace(installed=None), local._replace(observed_installation=None),
                        local._replace(observed_installation=RunningRevision(B, repo)),
                        local._replace(observed_installation=RunningRevision(A, repo + "-other"))):
            self.report = snapshot._replace(components={"subspace": changed})
            self.assertIsNone(self.verify()["healthy"])
        self.report = snapshot
        for changes in ({"state": Presence.REFUSED}, {"localChanges": True}, {"commit": B}):
            report["deployedSource"] = {**source, **changes}
            self.assertIsNone(self.verify()["healthy"])
        report["deployedSource"] = source
        report["runningRevision"] = {"commit": None}
        self.assertIsNone(self.verify()["healthy"], "never fill in an ambiguous live observation")
        report["runningRevision"] = None
        snapshot.report["components"]["stargate"]["runningRevision"] = None
        self.assertIsNone(self.verify()["healthy"], "Stargate needs a running gateway")

    def test_migrations_through_the_api_container(self):
        def root(answers):
            calls = []

            def run(*args, **_):
                calls.append(args)
                return answers[(len(calls) - 1) % len(answers)]
            return run

        down = verify.api_migrations(root([result(1)]))
        self.assertEqual(down(), (None, "the API container could not be reached"))
        self.assertEqual(verify.api_migrations(root([result(0, "abc\n"), result(3)]))()[0], False)
        self.assertEqual(verify.api_migrations(root([result(0, "abc\n"), result(0)]))()[0], True)
        self.assertIsNone(verify.api_migrations(root([result(0, "abc\n"), result(1)]))()[0])
        self.assertIsNone(self.checks(self.verify(migrations=down))["migrations"])

    def test_site_checks_through_a_runner_and_unknown_without_one(self):
        receipts = [CheckReceipt("smoke", "exited", 0, 1.0), CheckReceipt("api", "exited", 1, 1.0),
                    CheckReceipt.not_run("network", "offline")]
        checks = self.checks(self.verify(sites=lambda: receipts))
        self.assertEqual((checks["site:smoke"], checks["site:api"], checks["site:network"]), (True, False, None))
        without = self.verify(sites=None)
        self.assertEqual((self.checks(without)["site:*"], without["healthy"]), (None, None))
        many = self.verify(sites=lambda: [CheckReceipt(f"check-{index}", "exited", 0, 1.0) for index in range(200)])
        self.assertLessEqual(len(json.dumps(many).encode()), verify.RESULT_LIMIT)

    def test_a_receipt_without_a_unit_result_is_read_only_when_it_failed_and_then_fails_closed(self):
        # SUB-179 to-do 124: runners that predate unit_result (#580's) return receipts without it.
        exited = SimpleNamespace(name="smoke", outcome="exited", exit_code=0)
        failed = SimpleNamespace(name="api", outcome="failed", exit_code=None)
        recorded = CheckReceipt("db", "failed", None, 1.0, unit_result="oom-kill")
        result = self.verify(sites=lambda: [exited, failed, recorded])
        checks = {entry["name"]: entry for entry in result["checks"]}
        self.assertEqual((checks["site:smoke"]["ok"], checks["site:api"]["ok"], checks["site:db"]["ok"]),
                         (True, False, False))
        self.assertEqual(checks["site:api"]["observed"], "failed (unknown result)")
        self.assertEqual(checks["site:db"]["observed"], "failed (oom-kill)")
        self.assertIs(result["healthy"], False)


if __name__ == "__main__":
    unittest.main()
