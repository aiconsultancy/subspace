#!/usr/bin/env python3
"""Exercise the check-now settlement (engineer_deploy_check.py, SUB-DOC-10 revision 6 §3 and §5) on a synthetic
SQLite journal, with engineer_verify.verify fed synthetic evidence: no probe, deploy or other side effect."""

from functools import partial
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_check as check  # noqa: E402
from engineer_deploy_check import Outcome  # noqa: E402
import engineer_deploy_status as status  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_model import API_CHECK, GATEWAY_CHECK  # noqa: E402
import engineer_verify  # noqa: E402

INVENTORY = {"components": {"subspace": {"status": "match", "runningRevision": {"commit": "a" * 40}}}}
SCAN = SimpleNamespace(endpoints={API_CHECK: True, GATEWAY_CHECK: True})
DEPLOY_TABLES = ("deploys", "deploy_steps", "deploy_controls", "release_failures", "status")


class Settle(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(lambda: self.db.close())
        self.time = 1000
        Journal(self.db, self.clock)
        self.run, self.check = status.check_now(self.db, clock=self.clock)
        self.time, self.calls = 1100, 0
        self.probes = {"migrations": lambda: (True, "every migration the API needs is applied"),
                       "signin": lambda: True, "round_trip": lambda: True}

    def clock(self):
        return self.time

    def verify(self, sites=lambda: [], **changes):
        """engineer_verify.verify with synthetic, read-only evidence at the current time."""
        self.calls += 1
        probes = {**self.probes, **changes}
        return engineer_verify.verify(scan=SCAN, inventory=INVENTORY, sites=sites, clock=self.clock, **probes)

    def settle(self, verify=None, db=None, expected=None):
        return check.settle(db or self.db, self.check, verify or self.verify, clock=self.clock,
                            expected=check.expected_checks(sites=()) if expected is None else expected)

    def tables(self, *names):
        return [self.db.execute(f"SELECT * FROM {name} ORDER BY 1").fetchall() for name in names]

    def report(self):
        return self.db.execute("SELECT message, state FROM reports WHERE run=?", (self.run,)).fetchone()

    def test_a_healthy_result_is_saved_once_on_the_checks_own_run(self):
        before = self.tables(*DEPLOY_TABLES, "runs")
        self.assertIs(self.settle(), Outcome.SETTLED)
        result = status.check_result(self.db, self.check)
        self.assertEqual((result["at"], result["verification"]["healthy"], result["verification"]["revisions"]),
                         (1100, True, {"subspace": "a" * 40}))
        self.assertEqual(self.db.execute("SELECT run FROM deploy_checks WHERE id=?", (self.check,)).fetchone()[0],
                         self.run)
        self.assertEqual(self.tables(*DEPLOY_TABLES, "runs"), before, "no deploy write, and the run is kept")
        self.assertEqual(self.report(), (f"Engineer #{self.run}: deploy check {self.check} healthy", "queued"))
        self.assertEqual(self.db.execute("SELECT count(*) FROM reports").fetchone()[0], 1)
        self.assertIs(self.settle(), Outcome.ALREADY)
        self.assertEqual(self.calls, 1, "a settled check is never verified again")

    def test_a_known_failure_is_unhealthy_and_an_outage_stays_unknown(self):
        self.assertIs(self.settle(partial(self.verify, migrations=lambda: (False, "migrations are pending"))),
                      Outcome.SETTLED)
        self.assertIs(status.check_result(self.db, self.check)["verification"]["healthy"], False)
        self.assertTrue(self.report()[0].endswith(" unhealthy"))
        for outage in (lambda: None, self.raising):
            with self.subTest(outage=outage):
                self.setUp()
                self.assertIs(self.settle(partial(self.verify, round_trip=outage)), Outcome.SETTLED)
                verification = status.check_result(self.db, self.check)["verification"]
                self.assertIsNone(verification["healthy"], "a provider outage is unknown, never unhealthy")
                self.assertIn({"name": "officer-round-trip", "ok": None, "observed": "probe unavailable",
                               "at": 1100}, verification["checks"])
                self.assertTrue(self.report()[0].endswith(" health unknown"))

    @staticmethod
    def raising():
        raise OSError("fixture provider outage")

    def test_an_unavailable_stale_or_malformed_result_saves_nothing(self):
        def result(**changes):
            return lambda: {**self.verify(), **changes}

        def first_check(**changes):
            def build():
                found = self.verify()
                found["checks"][0] = {**found["checks"][0], **changes}
                return found
            return build
        cases = {Outcome.UNAVAILABLE: [self.raising],
                 Outcome.STALE: [result(at=999), result(at=1200), first_check(at=900)],
                 Outcome.INVALID: [result(healthy=False), result(healthy=1), result(at=True), result(extra=1),
                                   result(revisions={"subspace": "short"}),
                                   result(revisions={"a.example.com/x": "a" * 40}),
                                   result(checks=[]), result(truncated=False), first_check(ok=1),
                                   first_check(observed="see https://example.com/log"),
                                   first_check(name="Subspace API"),
                                   first_check(observed="x" * 200),
                                   result(checks=[{"name": f"site:s{i}", "ok": True, "observed": "y" * 140, "at": 1100}
                                                  for i in range(40)]), lambda: "healthy"]}
        for expected, verifies in cases.items():
            for verify in verifies:
                with self.subTest(expected=expected, verify=verify):
                    self.setUp()
                    before = self.tables("deploy_checks", "runs", "reports", *DEPLOY_TABLES)
                    self.assertIs(self.settle(verify), expected)
                    self.assertEqual(self.tables("deploy_checks", "runs", "reports", *DEPLOY_TABLES), before)
                    self.assertIsNone(status.check_result(self.db, self.check)["verification"], "still pending")

    def test_a_concurrent_settlement_wins_once_and_a_reopen_repeats_nothing(self):
        other = sqlite3.connect(self.path)
        self.addCleanup(other.close)

        def racing():
            found = self.verify()
            self.assertIs(self.settle(partial(self.verify, migrations=lambda: (False, "migrations are pending")),
                                      db=other), Outcome.SETTLED)
            return found
        self.assertIs(self.settle(racing), Outcome.ALREADY)
        self.assertIs(status.check_result(self.db, self.check)["verification"]["healthy"], False, "the first stands")
        self.assertTrue(self.report()[0].endswith(" unhealthy"))
        self.db.close()
        self.db = sqlite3.connect(self.path)
        calls = self.calls
        self.assertIs(self.settle(), Outcome.ALREADY)
        self.assertEqual(self.calls, calls)

    def test_a_report_already_sent_is_left_as_it_went(self):
        Journal(self.db, self.clock).mark_report(self.run, "sent")
        sent = self.report()
        self.assertIs(self.settle(), Outcome.SETTLED)
        self.assertEqual(self.report(), sent)

    def test_a_missing_check_or_journal_without_checks(self):
        self.assertIs(check.settle(self.db, self.check + 1, self.verify, clock=self.clock,
                                   expected=check.expected_checks(sites=())), Outcome.MISSING)
        self.db.execute("DROP TABLE deploy_checks")
        self.db.commit()
        self.assertIs(self.settle(), Outcome.MISSING)
        self.assertEqual(self.calls, 0)

    def test_a_result_must_hold_exactly_the_expected_checks(self):
        def edited(change):
            def build():
                found = self.verify()
                change(found["checks"])
                return found
            return build
        site = SimpleNamespace(name="web", outcome="exited", exit_code=0)
        cases = {"missing": (edited(lambda checks: checks.pop()), None),
                 "repeated": (edited(lambda checks: checks.append(dict(checks[0]))), None),
                 "unexpected": (edited(lambda checks: checks.append({**checks[0], "name": "site:extra"})), None),
                 "site expected, none run": (self.verify, check.expected_checks(sites=("web",))),
                 "no site runner, one expected": (self.verify, check.expected_checks()),
                 "active work expected": (self.verify, check.expected_checks(sites=(), active_work=True))}
        for name, (verify, expected) in cases.items():
            with self.subTest(name):
                self.setUp()
                before = self.tables("deploy_checks", "runs", "reports")
                self.assertIs(self.settle(verify, expected=expected), Outcome.INVALID, "never healthy on part")
                self.assertEqual(self.tables("deploy_checks", "runs", "reports"), before)
        self.setUp()
        complete = partial(self.verify, sites=lambda: [site])
        self.assertIs(self.settle(complete, expected=check.expected_checks(sites=("web",))), Outcome.SETTLED)
        verification = status.check_result(self.db, self.check)["verification"]
        self.assertIs(verification["healthy"], True)
        self.assertEqual(sorted(item["name"] for item in verification["checks"]),
                         sorted(check.BASELINE | {"site:web"}))
        self.setUp()
        self.assertIs(self.settle(partial(self.verify, round_trip=self.raising)), Outcome.SETTLED)
        self.assertIsNone(status.check_result(self.db, self.check)["verification"]["healthy"], "still unknown")
        with self.assertRaises(ValueError):
            self.settle(expected=frozenset({"revisions"}))  # A caller that leaves out the baseline.

    def test_an_unrepresentable_or_loosely_typed_result_writes_nothing(self):
        class Loose(dict):
            pass

        def first(**changes):
            def build():
                found = self.verify()
                found["checks"][0] = {**found["checks"][0], **changes}
                return found
            return build
        cases = [first(observed="\ud800 lone surrogate"), first(at=1100.0), first(name=b"api"),
                 lambda: Loose(self.verify()), lambda: {**self.verify(), "checks": tuple(self.verify()["checks"])},
                 lambda: {**self.verify(), "revisions": Loose(subspace="a" * 40)},
                 lambda: {**self.verify(), "at": float("nan")}]
        for verify in cases:
            with self.subTest(verify=verify):
                self.setUp()
                before = self.tables("deploy_checks", "runs", "reports")
                self.assertIs(self.settle(verify), Outcome.INVALID)
                self.assertEqual(self.tables("deploy_checks", "runs", "reports"), before)

    def test_an_expired_hold_is_not_recorded_by_a_settlement(self):
        deploys.hold(self.db, until=1050, clock=lambda: 1000)  # The fleet hold, expired by now (1100).
        before = self.tables(*DEPLOY_TABLES)
        self.assertIs(self.settle(), Outcome.SETTLED)
        self.assertEqual(self.tables(*DEPLOY_TABLES), before)


if __name__ == "__main__":
    unittest.main()
