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

    def test_a_callers_transaction_is_never_probed_under_written_into_or_rolled_back(self):
        self.db.execute("INSERT INTO status (key, value) VALUES ('sentinel', '1')")  # The caller's, uncommitted.
        self.assertIs(self.settle(), Outcome.BUSY)
        self.assertEqual(self.calls, 0, "nothing probed")
        self.db.commit()
        self.assertEqual(self.db.execute("SELECT value FROM status WHERE key='sentinel'").fetchone(), ("1",))

        def opening():
            found = self.verify()
            self.db.execute("INSERT INTO status (key, value) VALUES ('opened', '1')")  # Left open by the probe.
            return found
        self.assertIs(self.settle(opening), Outcome.BUSY)
        self.db.commit()
        self.assertEqual(self.db.execute("SELECT value FROM status WHERE key='opened'").fetchone(), ("1",))
        self.assertIsNone(status.check_result(self.db, self.check)["verification"], "still pending")

    def test_a_held_writer_lock_is_retryable_and_other_database_errors_propagate(self):
        holder = sqlite3.connect(self.path)
        self.addCleanup(holder.close)
        holder.execute("BEGIN IMMEDIATE")
        quick = sqlite3.connect(self.path, timeout=0.05)
        self.addCleanup(quick.close)
        self.assertIs(self.settle(db=quick), Outcome.LOCKED)
        holder.rollback()
        self.assertIsNone(status.check_result(self.db, self.check)["verification"])
        self.db.execute("DROP TABLE reports")
        self.db.commit()
        with self.assertRaises(sqlite3.OperationalError):
            self.settle()
        self.assertIsNone(status.check_result(self.db, self.check)["verification"], "its own write rolled back")

    def receipts(self, count, ok=True):
        return [SimpleNamespace(name=f"site-check-{index:02d}-" + "n" * 40, outcome="exited",
                                exit_code=0 if ok or index else 1) for index in range(count)]

    def test_a_cut_down_or_runner_less_result_settles_explicitly_not_healthy(self):
        sites = self.receipts(64)
        expected = check.expected_checks(sites=[site.name for site in sites])
        produced = self.verify(sites=lambda: sites)
        self.assertTrue(produced["truncated"], "the verifier itself had to cut it down")
        self.assertIs(self.settle(lambda: produced, expected=expected), Outcome.SETTLED)
        saved = status.check_result(self.db, self.check)["verification"]
        self.assertEqual((saved["healthy"], saved["truncated"]), (None, True))
        self.setUp()
        failing = self.receipts(64, ok=False)
        self.assertIs(self.settle(partial(self.verify, sites=lambda: failing),
                                  expected=check.expected_checks(sites=[site.name for site in failing])),
                      Outcome.SETTLED)
        self.assertIs(status.check_result(self.db, self.check)["verification"]["healthy"], False, "a kept failure")
        self.setUp()

        def unavailable():
            raise OSError("fixture runner unavailable")
        self.assertIs(self.settle(partial(self.verify, sites=unavailable),
                                  expected=check.expected_checks(sites=("web", "docs"))), Outcome.SETTLED)
        saved = status.check_result(self.db, self.check)["verification"]
        self.assertIsNone(saved["healthy"])
        self.assertIn({"name": "site:*", "ok": None, "observed": "no post-deploy check runner", "at": 1100},
                      saved["checks"])

    def test_check_specific_meanings_are_enforced(self):
        def edited(**changes):
            def build():
                found = self.verify(sites=None)
                for entry in found["checks"]:
                    entry.update(changes.get(entry["name"], {}))
                found["healthy"] = changes.get("healthy", found["healthy"])
                found["revisions"] = changes.get("revisions", found["revisions"])
                return found
            return build
        no_runner = check.expected_checks()
        cases = [(edited(**{"site:*": {"ok": True}}, healthy=True), no_runner),
                 (edited(revisions={}), no_runner)]
        for verify, expected in cases:
            with self.subTest(verify=verify):
                self.setUp()
                self.assertIs(self.settle(verify, expected=expected), Outcome.INVALID)

        class Key(str):
            pass
        self.setUp()
        self.assertIs(self.settle(lambda: {Key(key) if key == "at" else key: value
                                           for key, value in self.verify().items()}), Outcome.INVALID)

    def test_diagnostics_clipped_at_the_byte_limit_still_settle_and_the_size_limit_holds(self):
        for text in ("x" * 139 + " tail", "y" * 134 + " see example.com/path", "z" * 138 + "  é"):
            with self.subTest(text=text):
                self.setUp()
                self.assertIs(self.settle(partial(self.verify, migrations=lambda text=text: (True, text))),
                              Outcome.SETTLED)
                saved = [entry for entry in status.check_result(self.db, self.check)["verification"]["checks"]
                         if entry["name"] == "migrations"][0]
                self.assertLessEqual(len(saved["observed"].encode()), engineer_verify.OBSERVED)
        self.setUp()
        names = [f"site-{index:02d}" for index in range(30)]

        def oversized():
            found = self.verify()
            found["checks"] += [{"name": f"site:{name}", "ok": True, "observed": "w" * 140, "at": 1100}
                                for name in names]
            return found
        self.assertIs(self.settle(oversized, expected=check.expected_checks(sites=names)), Outcome.INVALID,
                      "complete, every name expected, but over the byte limit without saying it was cut")

    def test_any_number_of_revisions_settles_within_the_byte_budget(self):
        for count, truncated in ((65, False), (120, True)):
            with self.subTest(count=count):
                self.setUp()
                inventory = {"components": {f"c{index:02d}": {"status": "match",
                                                             "runningRevision": {"commit": "a" * 40}}
                                            for index in range(count)}}
                produced = engineer_verify.verify(scan=SCAN, inventory=inventory, sites=lambda: [], clock=self.clock,
                                                  **self.probes)
                self.assertEqual(produced.get("truncated", False), truncated)
                self.assertIs(self.settle(lambda: produced), Outcome.SETTLED, "never left pending")
                saved = status.check_result(self.db, self.check)["verification"]
                self.assertIs(saved["healthy"], None if truncated else True)
                if not truncated:
                    self.assertEqual(len(saved["revisions"]), count)

    def test_the_verdict_is_exactly_what_the_kept_evidence_shows(self):
        def edited(change):
            def build():
                found = self.verify()
                change(found)
                return found
            return build

        def site_and_sentinel(found, truncated=False):
            found["checks"] += [{"name": "site:*", "ok": None, "observed": "no post-deploy check runner", "at": 1100},
                                {"name": "site:web", "ok": None, "observed": "not run", "at": 1100}]
            found["healthy"] = None
            if truncated:
                found["truncated"] = True
        web = check.expected_checks(sites=("web",))
        cases = [(edited(lambda found: found.update(truncated=True, healthy=False)), None),
                 (edited(lambda found: found["checks"][1].update(ok=False)), None),
                 (edited(site_and_sentinel), web), (edited(lambda found: site_and_sentinel(found, True)), web)]
        for verify, expected in cases:
            with self.subTest(verify=verify):
                self.setUp()
                self.assertIs(self.settle(verify, expected=expected), Outcome.INVALID)
        self.setUp()

        def mixed():
            found = self.verify(sites=None, migrations=lambda: (False, "migrations are pending"))
            return found
        self.assertIs(self.settle(mixed, expected=web), Outcome.SETTLED, "an unavailable runner and a failure")
        self.assertIs(status.check_result(self.db, self.check)["verification"]["healthy"], False)

    def test_contention_on_the_read_is_retryable(self):
        holder = sqlite3.connect(self.path)
        self.addCleanup(holder.close)
        holder.execute("BEGIN EXCLUSIVE")
        quick = sqlite3.connect(self.path, timeout=0.05)
        self.addCleanup(quick.close)
        self.assertIs(self.settle(db=quick), Outcome.LOCKED)
        self.assertEqual(self.calls, 0, "nothing probed")
        holder.rollback()
        self.assertIsNone(status.check_result(self.db, self.check)["verification"])

    def settles_and_finishes(self, db):
        self.assertIs(self.settle(db=db), Outcome.SETTLED)
        self.assertFalse(db.in_transaction, "its own transaction ended")
        self.assertIs(status.check_result(self.db, self.check)["verification"]["healthy"], True, "committed")
        self.assertEqual(self.report(), (f"Engineer #{self.run}: deploy check {self.check} healthy", "queued"))

    def test_a_connection_without_implicit_transactions_finishes_its_own_write(self):
        legacy = sqlite3.connect(self.path, isolation_level=None)  # Every supported Python.
        self.addCleanup(legacy.close)
        self.settles_and_finishes(legacy)

    @unittest.skipUnless(sys.version_info >= (3, 12), "sqlite3.connect(autocommit=...) is Python 3.12 or later")
    def test_explicit_autocommit_connections(self):
        automatic = sqlite3.connect(self.path, autocommit=True)
        self.addCleanup(automatic.close)
        self.settles_and_finishes(automatic)
        self.setUp()
        manual = sqlite3.connect(self.path, autocommit=False)
        self.addCleanup(manual.close)
        self.assertIs(self.settle(db=manual), Outcome.BUSY, "always in a transaction: refused")
        self.assertEqual(self.calls, 0, "nothing probed")

    def test_count_changes_does_not_hide_the_write(self):
        for mode in ({}, {"isolation_level": None}):
            with self.subTest(mode=mode):
                self.setUp()
                counting = sqlite3.connect(self.path, **mode)
                self.addCleanup(counting.close)
                counting.execute("PRAGMA count_changes = ON")
                if counting.execute("PRAGMA count_changes").fetchone() != (1,):
                    self.skipTest("this SQLite has no count_changes")
                self.settles_and_finishes(counting)
                self.assertIs(self.settle(db=counting), Outcome.ALREADY)

    def test_a_check_deleted_or_reissued_during_the_probe_is_not_claimed_as_settled(self):
        changes = (("DELETE FROM deploy_checks WHERE id=?", Outcome.MISSING),
                   ("UPDATE deploy_checks SET requested=requested-1 WHERE id=?", Outcome.STALE),
                   ("UPDATE deploy_checks SET run=run+1 WHERE id=?", Outcome.STALE))
        for change, outcome in changes:
            with self.subTest(change=change):
                self.setUp()
                other = sqlite3.connect(self.path)
                self.addCleanup(other.close)

                def changing(change=change, other=other):
                    found = self.verify()
                    with other:
                        other.execute(change, (self.check,))
                    return found
                before = self.report()
                self.assertIs(self.settle(changing), outcome)
                self.assertEqual(self.report(), before, "no report written")
                row = self.db.execute("SELECT verification FROM deploy_checks WHERE id=?", (self.check,)).fetchone()
                self.assertIn(row, (None, (None,)), "no result written")

    def test_an_expired_hold_is_not_recorded_by_a_settlement(self):
        deploys.hold(self.db, until=1050, clock=lambda: 1000)  # The fleet hold, expired by now (1100).
        before = self.tables(*DEPLOY_TABLES)
        self.assertIs(self.settle(), Outcome.SETTLED)
        self.assertEqual(self.tables(*DEPLOY_TABLES), before)



class LockedCommit(sqlite3.Connection):
    """A connection whose COMMIT finds the journal locked, as a busy writer would leave it."""

    def execute(self, sql, *args):
        if sql == "COMMIT":
            raise sqlite3.OperationalError("database is locked")
        return super().execute(sql, *args)


class CollectedSamples(unittest.TestCase):
    """The private, fixture-only seam: one trusted collection handed back only by the settlement it committed."""

    setUp, clock, verify, settle, tables, report = (Settle.setUp, Settle.clock, Settle.verify, Settle.settle,
                                                    Settle.tables, Settle.report)

    def collection(self, gathered=1050, verification=None):
        """A synthetic collector's batch: its result and when each sample was gathered (after the request at 1000)."""
        verification = self.verify() if verification is None else verification
        return check.Collected(verification, {
            "checks": {entry["name"]: gathered for entry in verification["checks"]},
            "pins": dict.fromkeys(verification["revisions"], gathered)})

    def collect(self, batch=None, db=None, expected=None):
        return check._settle_collected(db or self.db, self.check, lambda: batch or self.collection(), clock=self.clock,
                                       expected=check.expected_checks(sites=()) if expected is None else expected)

    def stored(self):
        return self.tables("deploy_checks", "reports", "runs", "status")

    def test_the_settlement_it_committed_hands_back_its_request_and_only_its_batch(self):
        batch = self.collection()
        outcome, handed = self.collect(batch)
        self.assertIs(outcome, Outcome.SETTLED)
        saved = status.check_result(self.db, self.check)
        self.assertEqual((handed.check, handed.run, handed.requested), (self.check, self.run, 1000))
        self.assertEqual(handed.verification, saved["verification"])
        self.assertEqual(handed.samples, batch.samples)
        batch.samples["checks"]["api"] = 1099  # The caller's own object: the hand-back is a copy.
        self.assertEqual(handed.samples["checks"]["api"], 1050)
        self.assertEqual(self.report(), (f"Engineer #{self.run}: deploy check {self.check} healthy", "queued"))
        columns = [row[1] for row in self.db.execute("PRAGMA table_info(deploy_checks)")]
        self.assertEqual(columns, ["id", "requested", "run", "at", "verification"], "no schema added")
        self.assertNotIn("1050", self.db.execute("SELECT verification FROM deploy_checks").fetchone()[0],
                         "the samples are never stored")
        self.assertEqual(self.collect(), (Outcome.ALREADY, None), "settled: nothing handed back again")

    def test_a_losing_batch_for_the_same_request_is_never_handed_back(self):
        other = sqlite3.connect(self.path)
        self.addCleanup(other.close)
        winning = self.collection(gathered=1060)
        handed = []

        def racing():
            found = self.collection(gathered=1070)  # The same values, collected separately.
            handed.append(check._settle_collected(other, self.check, lambda: winning, clock=self.clock,
                                                  expected=check.expected_checks(sites=())))
            return found
        outcome = check._settle_collected(self.db, self.check, racing, clock=self.clock,
                                          expected=check.expected_checks(sites=()))
        self.assertEqual(outcome, (Outcome.ALREADY, None))
        self.assertIs(handed[0][0], Outcome.SETTLED)
        self.assertEqual(handed[0][1].samples["checks"]["api"], 1060, "only the winner's batch")
        self.assertEqual(status.check_result(self.db, self.check)["verification"], handed[0][1].verification)

    def test_no_hand_back_and_nothing_written_unless_this_call_commits(self):
        good = self.collection()
        stale_samples = {**good.samples, "checks": {**good.samples["checks"], "api": 1000}}  # not after the request
        late_samples = {**good.samples, "pins": {"subspace": 1101}}  # after the revisions check that used it
        cases = [check.Collected(good.verification, stale_samples), check.Collected(good.verification, late_samples),
                 check.Collected(good.verification, {**good.samples, "checks": {"api": 1050}}),  # checks missing
                 check.Collected(good.verification, {**good.samples, "pins": {"other": 1050}}),
                 check.Collected(good.verification, {**good.samples, "extra": {}}),
                 check.Collected(good.verification, {**good.samples, "pins": {"subspace": True}}),
                 check.Collected({**good.verification, "at": 900}, good.samples),  # an older result
                 check.Collected({"healthy": True}, good.samples)]
        before = self.stored()
        for batch in cases:
            with self.subTest(batch=batch):
                outcome, handed = self.collect(batch)
                self.assertIn(outcome, (Outcome.INVALID, Outcome.STALE))
                self.assertIsNone(handed)
                self.assertEqual(self.stored(), before)
        for raising in (lambda: (_ for _ in ()).throw(OSError("collector down")), lambda: good.verification):
            with self.subTest(collect=raising):
                outcome = check._settle_collected(self.db, self.check, raising, clock=self.clock,
                                                  expected=check.expected_checks(sites=()))
                self.assertEqual(outcome, (Outcome.UNAVAILABLE, None), "no batch, or not a Collected one")
        locked = sqlite3.connect(self.path, factory=LockedCommit)
        self.addCleanup(locked.close)
        self.assertEqual(self.collect(good, db=locked), (Outcome.LOCKED, None), "a commit that fails")
        self.assertEqual(self.stored(), before)
        self.assertIs(self.collect(good)[0], Outcome.SETTLED, "the same batch, committed")

    def test_settle_keeps_its_contract(self):
        self.assertIs(self.settle(), Outcome.SETTLED)
        self.assertIs(self.settle(), Outcome.ALREADY)


if __name__ == "__main__":
    unittest.main()
