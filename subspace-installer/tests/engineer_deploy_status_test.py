#!/usr/bin/env python3
"""Exercise the deploy snapshot and check-now (engineer_deploy_status.py, SUB-DOC-10 §3–§5)."""

from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_deploy_choices as choices  # noqa: E402
import engineer_deploy_status as status  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_journal import LAST_PASS, Journal  # noqa: E402
from engineer_model import CompletedPass, HeldPass  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402

UNKNOWN = {"fleet": None, "components": {}, "health": {"at": None, "ok": None, "failing": []}, "activeRun": None,
           "lastRun": None, "recent": [], "releaseHolds": [], "window": {"open": True, "next": None}, "paused": None,
           "pendingDecisions": []}
SHARED = {"irc": "fleet-a"}
LEAKS = ("https://", "git.internal.example.com", "fixture-secret")


def selected(commit):
    return {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": commit} for name in ("subspace", "irc")}}


class Snapshot(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.time = 1000
        Journal(self.db, self.clock)
        self.config = {"fleet": "fleet-a", "components": {"subspace": {}}, "shared": SHARED, "stateDir": str(self.root)}

    def clock(self):
        return self.time

    def snapshot(self, db=None):
        return status.snapshot(db or self.db, self.config, clock=self.clock)

    def test_health_is_independent_of_reportable_check_names(self):
        journal = Journal(self.db)
        for checks, expected in (({"Subspace API": False}, False), ({"gateway endpoint": False}, False),
                                 ({"fleet config": True}, True), ({"api": "unknown"}, None), ({}, None)):
            with self.subTest(checks=checks):
                journal.set_status(LAST_PASS, {"at": 1050, "checks": checks})
                self.assertEqual(self.snapshot()["health"], {"at": 1050, "ok": expected, "failing": []})

    def test_only_a_completed_pass_with_every_check_passing_is_healthy(self):
        journal, at = Journal(self.db), 1050
        cases = [(CompletedPass(at, {"api": True, "gateway": True}, (), 7).to_status(), True),  # as the journal writes
                 ({"at": at, "lastRunID": 7, "installerLock": "free", "checks": {"api": True}, "faults": []}, True),
                 ({"at": at, "checks": {"api": True}}, True),  # an older pass: no faults, no run
                 (CompletedPass(at, {"api": True}, ("gateway",), 7).to_status(), False),  # a fault recorded
                 (HeldPass(at, 1000, {"api": True}, ()).to_status(), None),  # deferred: not a completed pass
                 ({"at": at, "checks": {"api": True}, "deferred": ""}, None),  # deferred, even empty
                 ({"at": at, "checks": {"api": True}, "deferred": True}, None),  # a malformed deferral
                 ({"at": at, "checks": {"api": True}, "faults": "gateway"}, None),  # malformed faults
                 ({"at": at, "checks": {"api": True}, "faults": [1]}, None),
                 ({"at": at, "checks": {"api": True}, "lastRunID": -1}, None),
                 ({"at": at, "checks": {"api": True}, "heldSince": 1000}, None),  # held metadata on a completed one
                 ({"at": at, "checks": {"api": True, "irc": None}}, None),  # a check not seen
                 ({"at": at, "checks": {"api": 1}}, None), ({"at": at, "checks": {}}, None)]
        for last, ok in cases:
            with self.subTest(last=last):
                journal.set_status(LAST_PASS, last)
                self.assertEqual(self.snapshot()["health"], {"at": at, "ok": ok, "failing": []})
        for last in (None, "pass", {"checks": {"api": True}}, {"at": "1050", "checks": {"api": True}},
                     {"at": True, "checks": {"api": True}}, {"at": -1, "checks": {"api": True}},
                     {"at": 2**63, "checks": {"api": True}}, {"at": at, "checks": ["api"]}):
            with self.subTest(last=last):
                journal.set_status(LAST_PASS, last)
                self.assertEqual(self.snapshot()["health"], {"at": None, "ok": None, "failing": []})

    def test_an_observed_failure_is_false_whatever_else_the_pass_holds(self):
        journal = Journal(self.db)
        for last in (HeldPass(1050, 1000, {"api": True, "gateway": False}, ("gateway",)).to_status(),
                     {"at": 1050, "checks": {"api": True, "gateway": False}, "deferred": ""},
                     {"at": 1050, "checks": {"gateway": False}, "faults": "malformed"}):
            with self.subTest(last=last):
                journal.set_status(LAST_PASS, last)
                self.assertEqual(self.snapshot()["health"], {"at": 1050, "ok": False, "failing": ["gateway"]})

    def test_deferred_pass_retains_observed_failure_without_displaying_private_probe(self):
        Journal(self.db).set_status(LAST_PASS, {"at": 1050, "checks": {"Subspace API": False}, "deferred": True})
        self.assertEqual(self.snapshot()["health"], {"at": 1050, "ok": False, "failing": []})

    def test_a_failed_check_is_kept_whatever_the_passs_time(self):
        journal, held = Journal(self.db), HeldPass(1050, 1000, {"api": True, "gateway": False}, ()).to_status()
        for at in (None, -1, 2**63, True, "1050"):
            timed = {} if at is None else {"at": at}
            cases = [({**timed, "checks": {"api": True, "gateway": False}}, False, ["gateway"]),
                     ({**timed, "checks": {"api": True}}, None, []),  # every check passed: a bad time is unknown
                     ({**timed, "checks": {"gateway": False}, "faults": "malformed"}, False, ["gateway"]),
                     ({**timed, "checks": {"api": True}, "faults": ["gateway"]}, None, []),  # fault-only: unknown
                     ({**{k: v for k, v in held.items() if k != "at"}, **timed}, False, ["gateway"])]
            for last, ok, failing in cases:
                with self.subTest(last=last):
                    journal.set_status(LAST_PASS, last)
                    self.assertEqual(self.snapshot()["health"], {"at": None, "ok": ok, "failing": failing})
        for last, ok in (({"at": 1050, "checks": {"api": True}, "faults": ["gateway"]}, False),  # fault-only failure
                         ({"at": 1050, "checks": {"api": True}, "faults": [1]}, None),  # malformed faults: unknown
                         ({"at": 1050, "checks": {"gateway": False}, "faults": [1]}, False),
                         (held, False)):
            with self.subTest(last=last):
                journal.set_status(LAST_PASS, last)
                self.assertEqual(self.snapshot()["health"]["ok"], ok)

    def ready(self, commit):
        plans = PlanStore(self.db, self.clock)
        plan = plans.create(f"scope-{commit[:4]}", selected(commit), {})
        self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=selected(commit)))
        return plans.get(plan.id)

    def submit(self, plan):
        return deploys.submit(self.db, plan.id, digest(plan.selected), config=self.config, clock=self.clock)

    def inventory(self, components):
        (self.root / "inventory.json").write_text(json.dumps({"at": 900, "components": components}))

    def test_a_fresh_journal_gives_every_unknown_form(self):
        self.config = {}
        self.assertEqual(self.snapshot(), UNKNOWN)

    def test_a_snapshot_of_deploys_holds_plans_health_and_the_survey(self):
        first = self.ready("a" * 40)
        failed, _, _ = self.submit(first)
        deploys.transition(self.db, failed, "failed", failure="outside", clock=self.clock)
        deploys.release_failure(self.db, digest(first.selected), failed, clock=self.clock)
        self.time = 1100
        newer = self.ready("b" * 40)
        active, key, _ = self.submit(newer)
        deploys.hold(self.db, key, reason="fixture-secret", clock=self.clock)
        deploys.hold(self.db, clock=self.clock)
        plans = PlanStore(self.db, self.clock)
        pending = plans.create("scope-pending", selected("c" * 40), {})
        plans.ask(pending.id, "question")
        plans.attach(pending.id, "question", "00000000-0000-4000-8000-000000000001", "D-00001-SUB")
        Journal(self.db).set_status(LAST_PASS, {"at": 1050, "checks": {"api": True, "gateway": False},
                                                "faults": ["gateway"]})
        self.inventory({"subspace": {"status": "drift", "runningRevision": {"commit": "c" * 40},
                                     "desiredPin": {"commit": "d" * 40, "repo": "https://git.internal.example.com/x"},
                                     "evidence": ["drift: gateway on git.internal.example.com"]}})
        snapshot = self.snapshot()
        self.assertEqual(snapshot["fleet"], "fleet-a")
        self.assertEqual(snapshot["components"], {
            "irc": {"running": None, "desired": None, "proposed": "b" * 40, "drift": "unknown"},
            "subspace": {"running": "c" * 40, "desired": "d" * 40, "proposed": "b" * 40, "drift": "drift"}})
        self.assertEqual(snapshot["health"], {"at": 1050, "ok": False, "failing": ["gateway"]})
        self.assertEqual(snapshot["activeRun"], {"id": active, "key": key, "state": "held", "since": 1100})
        self.assertEqual(snapshot["lastRun"]["id"], failed)
        self.assertEqual((snapshot["lastRun"]["state"], snapshot["lastRun"]["failure"]), ("failed", "outside"))
        self.assertEqual([run["id"] for run in snapshot["recent"]], [active, failed])
        self.assertEqual(snapshot["releaseHolds"], [{"targetDigest": digest(first.selected), "failures": 1,
                                                     "nextAllowed": 1000 + 3600}])
        self.assertEqual(snapshot["paused"], {"by": "control", "until": None})
        self.assertEqual(snapshot["pendingDecisions"], ["D-00001-SUB"])
        text = json.dumps(snapshot)
        self.assertFalse([leak for leak in LEAKS if leak in text], "no URL, hostname or secret")

    def test_the_snapshot_stays_within_16_kib(self):
        self.ready("e" * 40)
        self.inventory({f"component-{index:03}": {"status": "match", "runningRevision": {"commit": "f" * 64},
                                                  "desiredPin": {"commit": "f" * 64}} for index in range(500)})
        self.assertLessEqual(len(json.dumps(self.snapshot()).encode()), status.SNAPSHOT_LIMIT)

    def test_a_read_only_connection_will_do_and_nothing_is_written(self):
        self.submit(self.ready("a" * 40))
        before = self.path.read_bytes()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            self.assertEqual(self.snapshot(reader)["activeRun"]["state"], "queued")
        self.assertEqual(self.path.read_bytes(), before)

    def test_check_now_queues_one_pending_check_with_its_run_and_report(self):
        run, check = status.check_now(self.db, clock=self.clock)
        self.assertEqual(status.check_now(self.db, clock=self.clock), (run, check), "a pending check is reused")
        self.assertEqual(self.db.execute("SELECT runs.target, runs.action, reports.state FROM runs JOIN reports "
                                         "ON reports.run=runs.id").fetchall(), [("deploy check", "observe", "queued")])
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            self.assertEqual(status.check_result(reader, check),
                             {"id": check, "requested": 1000, "at": None, "verification": None})
        self.assertIsNone(status.check_result(self.db, check + 1))
        self.db.execute("UPDATE deploy_checks SET at=1200, verification='{\"healthy\": true}'")  # As verify will.
        self.db.commit()
        self.assertEqual(status.check_result(self.db, check)["verification"], {"healthy": True})
        self.assertNotEqual(status.check_now(self.db, clock=self.clock)[1], check, "a finished check is not reused")

    def dump(self):
        """Every row of every table, as a reuse must leave them."""
        return {name: self.db.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall()
                for name, in self.db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")}

    def held_until(self, until):
        """An active deploy held by its own key and the fleet until until."""
        active, key, _ = self.submit(self.ready("a" * 40))
        deploys.hold(self.db, key, until=until, clock=self.clock)
        deploys.hold(self.db, until=until, clock=self.clock)
        return active, key

    def test_reusing_a_pending_check_writes_nothing_even_past_a_holds_until(self):
        active, _ = self.held_until(1500)
        run, check = status.check_now(self.db, clock=self.clock)
        self.time = 2000  # Both holds are now past their until, not yet recorded.
        before, changes, data = self.dump(), self.db.total_changes, self.path.read_bytes()
        self.assertEqual(status.check_now(self.db, clock=self.clock), (run, check))
        self.assertEqual(self.dump(), before, "no run, report, hold, check or other write")
        self.assertEqual((self.db.total_changes, self.path.read_bytes()), (changes, data))
        self.assertEqual(status.check_result(self.db, check)["requested"], 1000, "the original request")
        self.assertEqual(self.db.execute("SELECT state FROM deploys WHERE id=?", (active,)).fetchone(), ("held",))
        self.assertIsNotNone(Journal(self.db).status(deploys.FLEET_HOLD), "the expiry is not recorded")

    def test_a_new_request_records_expired_holds_with_its_check_run_and_report(self):
        active, _ = self.held_until(1500)
        self.time = 2000
        run, check = status.check_now(self.db, clock=self.clock)
        self.assertEqual(self.db.execute("SELECT state FROM deploys WHERE id=?", (active,)).fetchone(), ("queued",))
        self.assertIsNone(Journal(self.db).status(deploys.FLEET_HOLD), "the fleet hold's expiry is recorded")
        self.assertEqual(status.check_result(self.db, check),
                         {"id": check, "requested": 2000, "at": None, "verification": None})
        self.assertEqual(self.db.execute("SELECT message, state FROM reports WHERE run=?", (run,)).fetchall(),
                         [(f"Engineer #{run}: deploy check {check} requested", "queued")])

    # pendingDecisions (SUB-DOC-10 §4).

    def question(self, identifier):
        """An unfinished plan, in its own scope, with one open question attached to identifier."""
        plans = PlanStore(self.db, self.clock)
        plan = plans.create(f"scope-{self.db.execute('SELECT count(*) FROM update_plans').fetchone()[0]}",
                            selected("c" * 40), {})
        plans.ask(plan.id, "question")
        self.assertTrue(plans.attach(plan.id, "question", "00000000-0000-4000-8000-000000000001", identifier))
        return plans, plans.get(plan.id)

    def choice(self, identifier, number=None):
        """A failed deploy (a new one, or number retried) whose current attempt offers a choice bound to
        identifier, as engineer_deploy_remote binds it."""
        if number is None:
            commit = f"{self.db.execute('SELECT count(*) FROM deploys').fetchone()[0] + 1:040x}"
            plan = self.ready(commit)
            number, _, _ = self.submit(plan)
        else:
            plan = PlanStore(self.db, self.clock).get(deploys.get(self.db, id=number)["plan"])
            deploys.submit(self.db, plan.id, digest(plan.selected), retry=True, config=self.config, clock=self.clock)
        attempts = deploys.get(self.db, id=number)["attempts"]
        found = choices.Choice(number, attempts, digest(plan.selected), "a" * 24)
        choices.settle(self.db, found, ["restore", "leave-off"], expected="queued", state="failed", clock=self.clock)
        with self.db:
            self.db.execute("UPDATE deploy_decisions SET decision_id='attached', identifier=? WHERE deploy=? "
                            "AND attempt=?", (identifier, number, attempts))
        return found

    def test_a_decision_on_two_plans_or_a_plan_and_a_deploy_choice_is_listed_once(self):
        self.question("D-00001-SUB")
        self.question("D-00001-SUB")
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-00001-SUB"], "two unfinished plans")
        self.choice("D-00002-SUB")
        self.question("D-00002-SUB")
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-00001-SUB", "D-00002-SUB"], "a plan and a choice")

    def test_only_unfinished_plans_questions_are_pending(self):
        for state in (PlanState.SUPERSEDED, PlanState.ABANDONED, PlanState.READY):
            plans, plan = self.question(f"D-{state.value}")
            self.assertTrue(plans.transition(plan, state, selected=selected("c" * 40)))
            self.assertFalse(plans.answer(plan.id, "question", "yes", by="operator"), "no longer answerable")
        plans, current = self.question("D-current")
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-current"])
        _, superseded = self.question("D-00003-SUB")
        self.assertTrue(plans.transition(superseded, PlanState.SUPERSEDED))
        _, replacement = self.question("D-00003-SUB")
        self.assertIn("D-00003-SUB", self.snapshot()["pendingDecisions"])
        self.assertTrue(plans.answer(replacement.id, "question", "yes", by="operator"))
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-current"], "answered on the current plan")

    def test_stale_answered_and_earlier_attempt_choices_are_not_pending(self):
        stale = self.choice("D-stale")
        self.choice("D-current", stale.deploy)  # The retry makes the first attempt's choice stale.
        self.assertEqual(self.db.execute("SELECT attempt, disposition FROM deploy_decisions ORDER BY attempt")
                         .fetchall(), [(1, "stale"), (2, "open")])
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-current"])
        with self.db:  # An older journal's open row from an earlier attempt.
            self.db.execute("UPDATE deploy_decisions SET disposition='open' WHERE attempt=1")
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-current"])
        answered = self.choice("D-answered")
        self.assertEqual(choices.answer_local(self.db, answered, "restore", "operator", clock=self.clock), "restore")
        self.assertEqual(self.snapshot()["pendingDecisions"], ["D-current"])
        with self.db:  # Unbound: closed in the tracker, or never attached.
            self.db.execute("UPDATE deploy_decisions SET identifier=NULL WHERE attempt=2")
        self.assertEqual(self.snapshot()["pendingDecisions"], [])

    def test_more_than_twenty_keep_the_deploy_choices_then_the_newest_plans(self):
        for identifier in ("D-Z0001", "D-Z0002", "bad name!", "D-B0000"):  # Choices: two sort last.
            self.choice(identifier)
        for index in range(30):
            self.question(f"D-B{index:04}")  # The oldest duplicates a choice.
        for identifier in ("D-B0029", "D-B0028", "x" * 65, "D-B0027", "é" * 65, *(f"has space {n}" for n in range(5))):
            self.question(identifier)  # The newest plans: duplicates and refused names, more than a cut of 20 bears.
        found = self.snapshot()["pendingDecisions"]
        newest = [f"D-B{index:04}" for index in range(29, 12, -1)]  # 17 valid distinct after the choices
        self.assertEqual(found, sorted(["D-Z0001", "D-Z0002", "D-B0000", *newest]))
        self.assertEqual((len(found), len(set(found))), (status.DECISIONS, status.DECISIONS))

    def test_a_valid_question_behind_many_refused_identifiers_is_listed_without_a_write(self):
        self.question("D-00001-SUB")
        plans, newer = self.question("D-00002-SUB")
        for index in range(260):  # A newer plan's refused names rank ahead of the older valid one.
            plans.ask(newer.id, f"refused-{index}")
            plans.attach(newer.id, f"refused-{index}", "00000000-0000-4000-8000-000000000001", f"bad name {index:03}")
        before = self.path.read_bytes()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            self.assertEqual(self.snapshot(reader)["pendingDecisions"], ["D-00001-SUB", "D-00002-SUB"])
            self.assertEqual(reader.total_changes, 0)
        self.assertEqual(self.path.read_bytes(), before)

    def test_an_older_journal_without_deploy_or_plan_tables_contributes_nothing_and_is_not_written(self):
        self.choice("D-choice")
        self.question("D-question")
        missing = {"deploy": ("deploy_decisions", "deploy_controls", "deploys"),
                   "plan": ("plan_decisions", "update_plans")}
        for kind, names in missing.items():
            with self.subTest(missing=kind):
                with TemporaryDirectory() as folder:
                    path = Path(folder) / "older.sqlite3"
                    with closing(sqlite3.connect(path)) as older:
                        self.db.backup(older)
                        for table in names:
                            older.execute(f"DROP TABLE {table}")
                        older.commit()
                    before = path.read_bytes()
                    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as reader:
                        found = self.snapshot(reader)["pendingDecisions"]
                        self.assertEqual(reader.total_changes, 0)
                    self.assertEqual(found, ["D-question"] if kind == "deploy" else ["D-choice"])
                    self.assertEqual(path.read_bytes(), before, "nothing written")

    def test_engineer_status_shows_the_deploy_snapshot(self):
        path = self.root / "engineer.json"
        path.write_text(json.dumps(self.config))
        config = SimpleNamespace(state_dir=self.root, skipped_units=(), database=self.path)
        output = io.StringIO()
        with patch.object(engineer, "load_config", return_value=config), redirect_stdout(output):
            engineer.main(["status", "--config", str(path), "--json"])
        result = json.loads(output.getvalue())
        self.assertEqual(result["deploy"], {**UNKNOWN, "fleet": "fleet-a"})


if __name__ == "__main__":
    unittest.main()
