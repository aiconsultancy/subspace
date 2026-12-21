#!/usr/bin/env python3
"""Exercise deploy verification (engineer_verify.py, SUB-DOC-10 §3) and its check-now turn in the model worker."""

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_status as status  # noqa: E402
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_model import (API_CHECK, GATEWAY, GATEWAY_CHECK, IRC_CHECK, OFFICER_CHECK, Action, Fault,  # noqa: E402
                            LockState)
import engineer_verify as verify  # noqa: E402

A, B = "a" * 40, "b" * 40
PROBES = {API_CHECK: True, GATEWAY_CHECK: True, IRC_CHECK: True, OFFICER_CHECK: True}


def scan(**endpoints):
    return SimpleNamespace(endpoints={**PROBES, **endpoints}, unavailable={})


def result(code, stdout=""):
    return subprocess.CompletedProcess([], code, stdout)


class Verify(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name)
        self.inventory({"subspace": ("match", A), "stargate": ("match", B)})

    def inventory(self, components):
        reports = {name: {"status": state, "runningRevision": {"commit": commit}}
                   for name, (state, commit) in components.items()}
        (self.state / "inventory.json").write_text(json.dumps({"at": 1, "components": reports}))

    def verify(self, target=None, scanned="fresh", migrations=lambda: (True, "applied"), sites=lambda: (), **options):
        return verify.verify(target, scan=scan() if scanned == "fresh" else scanned, state_dir=self.state,
                             migrations=migrations, sites=sites, clock=lambda: 1000, **options)

    def checks(self, outcome):
        return {entry["name"]: entry["ok"] for entry in outcome["checks"]}

    def test_healthy_only_when_every_check_passes_and_null_when_one_is_unknown(self):
        outcome = self.verify()
        self.assertEqual((outcome["at"], outcome["healthy"], outcome["revisions"]), (1000, True, {"subspace": A,
                                                                                                  "stargate": B}))
        self.assertEqual(self.checks(outcome), {"revisions": True, "migrations": True, "api": True, "stargate": True,
                                                "irc-signin": True, "officer-round-trip": True})
        self.assertIs(self.verify(scanned=scan(**{IRC_CHECK: False}))["healthy"], False)
        unknown = self.verify(scanned=SimpleNamespace(endpoints={API_CHECK: True}, unavailable={}))
        self.assertIsNone(unknown["healthy"])
        self.assertIsNone(self.checks(unknown)["officer-round-trip"])
        self.assertIs(self.verify(scanned=scan(**{IRC_CHECK: False}), migrations=None)["healthy"], False,
                      "a failure outweighs an unknown")
        self.assertIsNone(self.verify(scanned=None)["healthy"], "a failed scan is unknown")
        officer = next(entry for entry in outcome["checks"] if entry["name"] == "officer-round-trip")
        self.assertIn("authentication probe only", officer["observed"])
        self.assertIs(self.checks(self.verify(round_trip=lambda: (False, "no reply")))["officer-round-trip"], False)

    def test_observed_is_bounded_and_names_no_url_or_host(self):
        why = "curl https://user:secret@git.internal.example.com/x failed on api.internal.example.com " + "x" * 300
        outcome = self.verify(scanned=SimpleNamespace(endpoints={}, unavailable={API_CHECK: why}))
        text = json.dumps(outcome)
        self.assertFalse([leak for leak in ("://", "secret", "example.com") if leak in text], text)
        self.assertTrue(all(len(entry["observed"].encode()) <= verify.OBSERVED for entry in outcome["checks"]))

    def test_revisions_with_and_without_a_target(self):
        self.assertTrue(self.checks(self.verify({"subspace": A}))["revisions"])
        self.assertIs(self.checks(self.verify({"subspace": B}))["revisions"], False)
        self.assertIsNone(self.checks(self.verify({"irc": A}))["revisions"], "not in the inventory")
        self.inventory({"subspace": ("drift", A), "stargate": ("match", B)})
        self.assertIs(self.checks(self.verify())["revisions"], False)
        self.inventory({"subspace": ("unknown", A)})
        self.assertIsNone(self.checks(self.verify())["revisions"])
        (self.state / "inventory.json").unlink()
        self.assertIsNone(self.checks(self.verify())["revisions"])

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


class CheckNow(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name)
        self.db = sqlite3.connect(self.state / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        self.lock, self.scans = LockState.FREE, 0
        self.journal = Journal(self.db, lambda: 1000)

        def scanned():
            self.scans += 1
            return scan()

        fleet = SimpleNamespace(installer_lock=lambda: self.lock, root=lambda *args, **kwargs: result(1))
        self.worker = SimpleNamespace(journal=self.journal, fleet=fleet, config=SimpleNamespace(state_dir=self.state),
                                      scan=scanned)

    def rows(self):
        return self.db.execute("SELECT runs.target, runs.observed, reports.message FROM runs JOIN reports "
                               "ON reports.run=runs.id ORDER BY runs.id").fetchall()

    def test_a_requested_check_is_verified_and_stored_once(self):
        self.assertIsNone(verify.run_pending(self.worker), "nothing runs unless a check was requested")
        self.assertEqual(self.scans, 0)
        _, check = status.check_now(self.db, clock=lambda: 900)
        outcome = verify.run_pending(self.worker)
        self.assertEqual(status.check_result(self.db, check), {"id": check, "requested": 900, "at": 1000,
                                                               "verification": outcome})
        self.assertIsNone(outcome["healthy"], "migrations and site checks are unknown here")
        self.assertEqual(self.rows()[-1], ("deploy check", "unknown", f"Engineer #2: deploy check {check} done: "
                                                                      "unknown"))
        self.assertIsNone(verify.run_pending(self.worker), "a second turn does not run it again")
        self.assertEqual((len(self.rows()), self.scans), (2, 1))

    def test_a_check_waits_while_an_installer_or_a_repair_holds_the_fleet(self):
        _, check = status.check_now(self.db, clock=lambda: 900)
        self.lock = LockState.HELD
        self.assertIsNone(verify.run_pending(self.worker))
        self.lock = LockState.FREE
        self.journal.begin(Fault(GATEWAY, "failed", "fixture", Action.RESTART), [GATEWAY])
        self.assertIsNone(verify.run_pending(self.worker))
        self.assertIsNone(status.check_result(self.db, check)["verification"])
        self.assertEqual(self.scans, 0)


if __name__ == "__main__":
    unittest.main()
