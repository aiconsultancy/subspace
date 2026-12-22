#!/usr/bin/env python3
"""Exercise the journal's additive schema and the update plan store, without a planner."""

from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
from types import ModuleType
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_journal  # noqa: E402
import engineer_updates  # noqa: E402
from engineer_journal import JOB_SCHEMA, SCHEMA, Journal  # noqa: E402
from engineer_plans import PlanState, PlanStore, StepState, digest  # noqa: E402

SCOPE = "subspace+stargate"
BASE = {"subspace": {"repo": "https://git.example.com/example-oss/subspace.git", "commit": "1" * 40}}
# Last main journal before the plan store. Pin the source, not a moving local branch.
PRE_PLAN_MAIN = "64c3be5b732622f1045e727c37e3f4e1a3982885"


def target(commit):
    return {"subspace": {"repo": "https://git.example.com/example-oss/subspace.git", "tag": "v1", "commit": commit}}


def version_2(path):
    """A journal as a version 2 Engineer leaves it: a run, a report and a model job."""
    with closing(sqlite3.connect(path)) as db:
        for statement in (*SCHEMA.split(";"), *JOB_SCHEMA):
            db.execute(statement)
        db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, units) "
                   "VALUES ('fleet', 1, 'failed', 'fixture', 'restart', 'restored', '[]')")
        db.execute("INSERT INTO reports (run, message) VALUES (1, 'fixture report')")
        db.execute("INSERT INTO model_jobs (kind, key, target) VALUES ('fault', 'fixture', 'fixture')")
        db.execute("PRAGMA user_version=2")
        db.commit()


def tables(db):
    return {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


class Store(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.time = 1000
        self.plans = PlanStore(self.db, lambda: self.time)

    def connect(self):
        db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(db.close)
        return db


class MigrationTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"

    def test_a_version_2_journal_gains_plan_tables_without_changing_version_or_records(self):
        version_2(self.path)
        with closing(sqlite3.connect(self.path)) as db:
            PlanStore(db)
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertLessEqual({"update_plans", "plan_steps", "plan_decisions", "runs", "model_jobs"}, tables(db))
            self.assertEqual(db.execute("SELECT message FROM reports").fetchall(), [("fixture report",)])
            self.assertEqual(Journal(db).job_counts(), {"queued": 1})

    def test_the_previous_main_journal_can_read_and_write_after_plans_are_added(self):
        version_2(self.path)
        with closing(sqlite3.connect(self.path)) as db:
            plan = PlanStore(db).create(SCOPE, target("a" * 40), BASE)

        path = "subspace-installer/lib/engineer_journal.py"
        try:
            source = subprocess.run(["git", "show", f"{PRE_PLAN_MAIN}:{path}"], capture_output=True,
                                    cwd=Path(__file__).resolve().parents[2], check=False)
        except FileNotFoundError:
            self.skipTest("Git is unavailable; cannot load the pinned previous journal")
        if source.returncode:
            self.skipTest("The pinned previous journal is not available in this checkout")

        previous = ModuleType("previous_engineer_journal")
        with patch.dict(sys.modules, {previous.__name__: previous}):
            exec(compile(source.stdout, f"{PRE_PLAN_MAIN}:{path}", "exec"), vars(previous))
            self.assertEqual(previous.VERSION, 2)
            self.assertEqual(previous.Journal.summary_at(self.path)["reports"], {"queued": 1})
            with closing(sqlite3.connect(self.path)) as db:
                journal = previous.Journal(db)
                self.assertEqual(journal.job_counts(), {"queued": 1})
                journal.set_status("fixture", "updated by the previous payload")

        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(Journal(db).status("fixture"), "updated by the previous payload")
            self.assertEqual(PlanStore(db).get(plan.id), plan)

    def test_a_reader_accepts_version_2_and_changes_nothing(self):
        version_2(self.path)
        before = self.path.read_bytes()
        self.assertEqual(Journal.summary_at(self.path)["reports"], {"queued": 1})
        self.assertEqual(self.path.read_bytes(), before)

    def test_merge_base_plans_and_standing_answers_read_before_a_writer_migrates(self):
        with closing(sqlite3.connect(self.path)) as db:
            store = PlanStore(db)
            plan = store.create(SCOPE, target("a" * 40), BASE)
            store.ask(plan.id, "choice", standing=True)
            store.answer(plan.id, "choice", "keep", by="local:0:root")
            # The merge base has the same plan schema minus this additive table.
            db.execute("DROP TABLE plan_answer_order")
        before = self.path.read_bytes()
        with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)) as db:
            self.assertEqual(engineer_updates.status(db)["updates"][0]["plan"], plan.id)
            self.assertEqual(engineer_updates.show(db, plan.id)["decisions"][0]["answer"], "keep")
            self.assertEqual(PlanStore.reader(db).standing_answer("choice").answer, "keep")
        self.assertEqual(self.path.read_bytes(), before)
        with closing(sqlite3.connect(self.path)) as db:
            store = PlanStore(db, clock=lambda: 1)  # Deliberately older wall clock than the historical answer.
            other = store.create("other-scope", target("b" * 40), BASE)
            store.ask(other.id, "choice", standing=True)
            store.answer(other.id, "choice", "prepare", by="local:0:root")
            self.assertEqual(store.standing_answer("choice").answer, "prepare")

    def test_a_new_journal_is_version_2_and_preparing_again_is_a_no_op(self):
        with closing(sqlite3.connect(self.path)) as db:
            Journal(db)
            statements = []
            db.set_trace_callback(statements.append)
            PlanStore(db)
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (engineer_journal.VERSION,))
            self.assertIn("update_plans", tables(db))
            self.assertNotIn("BEGIN IMMEDIATE", statements)

    def test_a_missing_schema_object_is_restored_without_removing_extra_tables(self):
        schema = "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
        with closing(sqlite3.connect(":memory:")) as db:
            Journal(db)
            expected = set(db.execute(schema))
        for kind, name in sorted(expected):
            with self.subTest(kind=kind, name=name), closing(sqlite3.connect(":memory:")) as db:
                Journal(db)
                db.execute("CREATE TABLE fixture_extra (note TEXT)")
                db.execute(f'DROP {kind} "{name}"')
                Journal(db)
                self.assertEqual(set(db.execute(schema)), expected | {("table", "fixture_extra")})
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))

    def test_unknown_versions_are_refused_by_writers_and_readers(self):
        for version in (1, 3, 4):
            with self.subTest(version=version), closing(sqlite3.connect(self.path)) as db:
                db.execute(f"PRAGMA user_version={version}")
                with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
                    PlanStore(db)
                with self.assertRaisesRegex(ValueError, "Unsupported Engineer journal schema"):
                    Journal.summary_at(self.path)


class PlanTest(Store):
    def test_a_target_has_one_plan_and_a_newer_one_queues_behind_it(self):
        first = self.plans.create(SCOPE, target("a" * 40), BASE)
        self.assertEqual(self.plans.create(SCOPE, target("a" * 40), BASE), first)
        self.assertIs(first.state, PlanState.PREPARING)
        second = self.plans.create(SCOPE, target("b" * 40), BASE)
        third = self.plans.create(SCOPE, target("c" * 40), BASE)
        self.assertEqual((second.state, third.state), (PlanState.QUEUED, PlanState.QUEUED))
        self.assertEqual(self.plans.active(SCOPE), first)
        self.assertEqual(self.db.execute("SELECT count(*) FROM update_plans").fetchone(), (3,))
        self.assertIs(self.plans.create("stargate", target("b" * 40), BASE).state, PlanState.PREPARING, "own scope")

    def test_only_one_plan_per_scope_can_be_in_flight(self):
        self.plans.create(SCOPE, target("a" * 40), BASE)
        queued = self.plans.create(SCOPE, target("b" * 40), BASE)
        self.assertFalse(self.plans.transition(queued, PlanState.PREPARING), "only promote starts a queued plan")
        self.assertIsNone(self.plans.promote(SCOPE))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE update_plans SET state='waiting' WHERE id=?", (queued.id,))
        self.db.rollback()

    def test_a_transition_writes_its_report_in_the_same_transaction_only_when_it_moves(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE)
        reported = []

        def report(run_id):
            reported.append(self.db.in_transaction)
            return f"Engineer #{run_id}: fixture"

        self.assertTrue(self.plans.transition(plan, PlanState.WAITING, report=report))
        self.assertFalse(self.plans.transition(plan, PlanState.FAILED, report=report), "a stale version")
        self.assertEqual(reported, [True])

    def test_a_finished_plan_lets_the_next_start_and_never_moves_again(self):
        first = self.plans.create(SCOPE, target("a" * 40), BASE)
        queued = self.plans.create(SCOPE, target("b" * 40), BASE)
        self.assertTrue(self.plans.transition(first, PlanState.READY, selected={"subspace": "a" * 40}))
        ready = self.plans.get(first.id)
        self.assertEqual((ready.state, ready.selected), (PlanState.READY, {"subspace": "a" * 40}))
        self.assertFalse(self.plans.transition(ready, PlanState.PREPARING))
        self.assertEqual(self.plans.promote(SCOPE).id, queued.id)
        self.assertIs(self.plans.get(queued.id).state, PlanState.PREPARING)
        self.assertIsNone(self.plans.promote(SCOPE))
        later = self.plans.create(SCOPE, target("c" * 40), BASE)
        self.assertIs(later.state, PlanState.QUEUED)

    def test_promotion_uses_plan_ids_and_skips_superseded_plans_without_a_second_order(self):
        first = self.plans.create(SCOPE, target("a" * 40), BASE)
        superseded = self.plans.create(SCOPE, target("b" * 40), BASE)
        oldest = self.plans.create(SCOPE, target("c" * 40), BASE)
        self.plans.create(SCOPE, target("d" * 40), BASE)
        self.assertTrue(self.plans.transition(superseded, PlanState.SUPERSEDED))
        self.assertTrue(self.plans.transition(first, PlanState.READY))
        self.assertEqual(self.plans.promote(SCOPE).id, oldest.id)
        self.assertNotIn("follows", {row[1] for row in self.db.execute("PRAGMA table_info(update_plans)")})

    def test_a_plan_read_before_another_change_cannot_overwrite_it(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE)
        self.assertTrue(self.plans.transition(plan, PlanState.WAITING))
        self.assertFalse(self.plans.transition(plan, PlanState.BLOCKED), "stale version")
        self.assertIs(self.plans.get(plan.id).state, PlanState.WAITING)

    def test_names_and_values_are_bounded(self):
        with self.assertRaisesRegex(ValueError, "Invalid plan name"):
            self.plans.create("x" * 201, target("a" * 40), BASE)
        with self.assertRaisesRegex(ValueError, "stored limit"):
            self.plans.create(SCOPE, target("a" * 40), {"notes": "x" * 17000})
        plan = self.plans.create(SCOPE, target("a" * 40), BASE)
        with self.assertRaisesRegex(ValueError, "stage"):
            self.plans.evaluate(plan.id, {"deploy": digest(1)})
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.plans.evaluate(plan.id, {"resolve": "short"})


class StepTest(Store):
    STEPS = ("resolve", "compare", "integrate:example-org/stargate", "integrate:example-org/subspace", "merged",
             "deploy-repo")

    def setUp(self):
        super().setUp()
        self.plan = self.plans.create(SCOPE, target("a" * 40), BASE).id
        self.inputs = {name: digest([name, 1]) for name in self.STEPS}
        self.assertEqual(self.plans.evaluate(self.plan, self.inputs), list(self.STEPS))
        for name in self.STEPS:
            claim = self.plans.start_step(self.plan, name, self.inputs[name])
            self.assertIsNotNone(claim)
            self.assertTrue(self.plans.finish_step(self.plan, name, self.inputs[name], StepState.DONE,
                                                   claim=claim.token, charged=False,
                                                   result={"step": name}, external={"pr": 7}))

    def states(self):
        return {step.name: step.state for step in self.plans.steps(self.plan)}

    def test_unchanged_inputs_reset_nothing(self):
        self.assertEqual(self.plans.evaluate(self.plan, self.inputs), [])
        self.assertEqual(set(self.states().values()), {StepState.DONE})
        self.assertEqual({step.name: step.input_digest for step in self.plans.steps(self.plan)}, self.inputs)

    def test_a_changed_input_resets_its_step_and_every_later_stage(self):
        reset = self.plans.evaluate(self.plan, {"compare": digest("moved upstream")})
        self.assertEqual(reset, ["compare", "integrate:example-org/stargate", "integrate:example-org/subspace",
                                 "merged",
                                 "deploy-repo"])
        self.assertIs(self.states()["resolve"], StepState.DONE)
        compare = next(step for step in self.plans.steps(self.plan) if step.name == "compare")
        self.assertEqual((compare.result, compare.external, compare.attempts), (None, {"pr": 7}, 0))

    def test_a_peer_in_the_same_stage_is_left_alone(self):
        reset = self.plans.evaluate(self.plan, {"integrate:example-org/subspace": digest("local push")})
        self.assertEqual(reset, ["integrate:example-org/subspace", "merged", "deploy-repo"])
        self.assertIs(self.states()["integrate:example-org/stargate"], StepState.DONE)

    def test_a_new_step_resets_the_later_stages(self):
        self.assertEqual(self.plans.evaluate(self.plan, {"decide:irc-auth": digest("question")}),
                         ["decide:irc-auth", "merged", "deploy-repo"])

    def test_a_result_from_moved_inputs_is_discarded(self):
        moved = digest("newer")
        self.plans.evaluate(self.plan, {"merged": moved})
        claim = self.plans.start_step(self.plan, "merged", moved)
        self.assertIsNotNone(claim)
        self.assertFalse(self.plans.start_step(self.plan, "merged", moved), "already running")
        self.plans.evaluate(self.plan, {"merged": digest("newest")})
        self.assertFalse(self.plans.finish_step(self.plan, "merged", moved, StepState.DONE, claim=claim.token, charged=False,
                                                result={"old": True}))
        self.assertIs(self.states()["merged"], StepState.PENDING)

    def test_old_attempt_cannot_settle_a_replacement_with_the_same_digest(self):
        other = PlanStore(self.connect(), lambda: self.time)
        key = self.inputs["merged"]
        self.plans.evaluate(self.plan, {"compare": digest("first")})
        old = self.plans.start_step(self.plan, "merged", key)
        self.assertIsNotNone(old)
        other.evaluate(self.plan, {"compare": digest("second")})
        current = other.start_step(self.plan, "merged", key)
        self.assertNotEqual(old, current)
        self.assertFalse(self.plans.finish_step(self.plan, "merged", key, StepState.DONE, claim=old.token, charged=False))
        self.assertTrue(other.finish_step(self.plan, "merged", key, StepState.DONE, claim=current.token, charged=False))

    def test_reset_invalidates_an_earlier_ready_transition(self):
        plan = self.plans.get(self.plan)
        self.plans.evaluate(self.plan, self.inputs)
        self.assertEqual(self.plans.get(self.plan).version, plan.version)
        self.plans.evaluate(self.plan, {"compare": digest("moved")})
        self.assertFalse(self.plans.transition(plan, PlanState.READY))

    def test_legacy_unconfirmed_creates_survive_upgrade_and_plan_replacement(self):
        from engineer_plans import CreateReservation
        key = digest("legacy")
        name = "deploy-repo"
        self.plans.evaluate(self.plan, {name: key})
        claim = self.plans.start_step(self.plan, name, key)
        external = {"branch": "old-deployment", "intended": "a" * 40,
                    "integration": {"phase": "publish", "branch": "old-fork"}}
        self.assertTrue(self.plans.checkpoint_step(self.plan, name, key, external, claim=claim.token))
        self.assertTrue(self.plans.finish_step(self.plan, name, key, StepState.WAITING, claim=claim.token, charged=False))
        self.assertEqual(self.plans.step(self.plan, name).external, external)
        self.plans.db.execute("DROP TABLE publication_creates")
        upgraded = PlanStore(self.plans.db)
        reservation = CreateReservation(upgraded, False, lambda _: None)
        for branch in ("old-deployment", "old-fork"):
            self.assertFalse(reservation.reserve(81, branch))
        self.assertTrue(reservation.reserve(81, "new-branch"))

    def test_create_reservation_and_checkpoint_roll_back_together_on_lost_claim(self):
        from engineer_plans import CreateReservation
        key = digest("deploy")
        self.plans.evaluate(self.plan, {"deploy-repo": key})
        claim = self.plans.start_step(self.plan, "deploy-repo", key)

        def checkpoint(attempted):
            if not self.plans.checkpoint_step(self.plan, "deploy-repo", key, {"attempted": attempted}, claim=token):
                raise RuntimeError("lost claim")

        reservation = CreateReservation(self.plans, False, checkpoint)
        token = "stale"
        with self.assertRaisesRegex(RuntimeError, "lost claim"):
            reservation.reserve(81, "branch")
        token = claim.token
        self.assertTrue(reservation.reserve(81, "branch"))
        token = "stale"
        with self.assertRaisesRegex(RuntimeError, "lost claim"):
            reservation.refused(81, "branch")
        self.assertFalse(reservation.reserve(81, "branch"))
        self.assertEqual(self.plans.step(self.plan, "deploy-repo").external, {"attempted": True})

    def test_a_running_step_saves_its_external_reference_only_under_its_own_claim(self):
        key = digest("deploy")
        self.plans.evaluate(self.plan, {"deploy-repo": key})
        claim = self.plans.start_step(self.plan, "deploy-repo", key)
        self.assertTrue(self.plans.checkpoint_step(self.plan, "deploy-repo", key, {"intended": "c" * 40},
                                                   claim=claim.token))
        self.assertEqual(self.plans.step(self.plan, "deploy-repo").external, {"intended": "c" * 40})
        self.assertFalse(self.plans.checkpoint_step(self.plan, "deploy-repo", key, {"intended": "d" * 40},
                                                    claim="stale"))
        self.plans.recover_running(self.plan)  # A run that died keeps what it saved, and only that.
        self.assertEqual(self.plans.step(self.plan, "deploy-repo").external, {"intended": "c" * 40})
        self.assertFalse(self.plans.checkpoint_step(self.plan, "deploy-repo", key, {}, claim=claim.token))

    def test_resume_interrupted_poll_preserves_the_remote_reference(self):
        name = "pr"
        key = digest("branch")
        self.plans.evaluate(self.plan, {name: key})
        claim = self.plans.start_step(self.plan, name, key)
        self.assertIsNotNone(claim)
        self.assertTrue(self.plans.finish_step(self.plan, name, key, StepState.WAITING,
                                               claim=claim.token, charged=False, external={"pr": 8}, due=2000))
        self.assertEqual(self.plans.recover_running(self.plan), 0)
        self.assertFalse(self.plans.start_step(self.plan, name, key))
        self.time = 2000
        claim = self.plans.start_step(self.plan, name, key)
        self.assertIsNotNone(claim)
        resumed = PlanStore(self.db, lambda: self.time)
        self.assertEqual(resumed.recover_running(self.plan), 1)
        self.assertEqual(resumed.recover_running(self.plan), 0)
        self.assertFalse(self.plans.finish_step(self.plan, name, key, StepState.DONE, claim=claim.token, charged=False))
        claim = resumed.start_step(self.plan, name, key)
        self.assertIsNotNone(claim)
        step = next(s for s in resumed.steps(self.plan) if s.name == name)
        self.assertEqual((step.external, step.attempts), ({"pr": 8}, 3))
        self.assertTrue(resumed.finish_step(self.plan, name, key, StepState.DONE, claim=claim.token, charged=False))

    def test_a_step_waits_until_it_is_due(self):
        self.plans.evaluate(self.plan, {"merged": digest("retry")})
        claim = self.plans.start_step(self.plan, "merged", digest("retry"))
        self.assertIsNotNone(claim)
        self.assertTrue(self.plans.finish_step(self.plan, "merged", digest("retry"), StepState.FAILED,
                                               claim=claim.token, charged=True,
                                               due=2000))
        self.assertFalse(self.plans.start_step(self.plan, "merged", digest("retry")))
        self.time = 2000
        claim = self.plans.start_step(self.plan, "merged", digest("retry"))
        self.assertIsNotNone(claim)
        with self.assertRaisesRegex(ValueError, "settles"):
            self.plans.finish_step(self.plan, "merged", digest("retry"), StepState.RUNNING, claim=claim.token, charged=False)


class StepApiTest(Store):
    """The step API the planner and the fork integration share."""

    def setUp(self):
        super().setUp()
        self.plan = self.plans.create(SCOPE, target("a" * 40), BASE).id

    def settle(self, name, key, state, *, charged=False, **fields):
        claim = self.plans.start_step(self.plan, name, key)
        self.assertIsNotNone(claim)
        self.assertTrue(self.plans.finish_step(self.plan, name, key, state, claim=claim.token, charged=charged, **fields))
        return claim

    def test_step_and_ensure_step(self):
        self.assertIsNone(self.plans.step(self.plan, "compare"))
        created = self.plans.ensure_step(self.plan, "compare", digest(1))
        self.assertEqual((created.name, created.state, created.input_digest), ("compare", StepState.PENDING, digest(1)))
        self.assertEqual(self.plans.ensure_step(self.plan, "compare", digest(1)), created)
        with self.assertRaisesRegex(ValueError, "other inputs"):
            self.plans.ensure_step(self.plan, "compare", digest(2))
        self.assertEqual(self.plans.step(self.plan, "compare"), created)

    def test_only_explicitly_charged_results_count_as_failures(self):
        key = digest("poll")
        self.plans.evaluate(self.plan, {"merged:subspace": key})
        for attempt in (1, 2, 3):  # Polls of a waiting pull request spend no retries.
            claim = self.settle("merged:subspace", key, StepState.WAITING)
            self.assertEqual((claim.attempt, claim.failures), (attempt, 0))
        interrupted = self.plans.start_step(self.plan, "merged:subspace", key)
        self.assertEqual(self.plans.recover_running(self.plan), 1)  # A restart spends no retry either.
        self.assertEqual((interrupted.attempt, self.plans.step(self.plan, "merged:subspace").failures), (4, 0))
        self.settle("merged:subspace", key, StepState.FAILED, charged=True)
        claim = self.settle("merged:subspace", key, StepState.BLOCKED, charged=True)
        self.assertEqual((claim.attempt, claim.failures), (6, 1))
        step = self.plans.step(self.plan, "merged:subspace")
        self.assertEqual((step.attempts, step.failures), (6, 2))
        self.plans.evaluate(self.plan, {"merged:subspace": digest("new inputs")})
        step = self.plans.step(self.plan, "merged:subspace")
        self.assertEqual((step.attempts, step.failures), (0, 0))

    def test_done_steps_select_build_inputs_and_a_reset_clears_them(self):
        inputs = {"compare": digest(1), "integrate:subspace": digest(2), "merged:subspace": digest(3),
                  "deploy-repo": digest(4)}
        self.plans.evaluate(self.plan, inputs)
        self.settle("compare", inputs["compare"], StepState.DONE)
        with self.assertRaisesRegex(ValueError, "only a done step selects"):
            self.plans.finish_step(self.plan, "integrate:subspace", inputs["integrate:subspace"], StepState.WAITING,
                                   claim=self.plans.start_step(self.plan, "integrate:subspace",
                                                               inputs["integrate:subspace"]).token,
                                   selected={"components": {}}, charged=False)
        self.plans.recover_running(self.plan)
        self.settle("integrate:subspace", inputs["integrate:subspace"], StepState.DONE,
                    selected={"components": {"subspace": {"repository": "fork", "commit": "b" * 40}}})
        self.settle("merged:subspace", inputs["merged:subspace"], StepState.DONE,
                    selected={"components": {"subspace": {"repository": "fork", "commit": "c" * 40}}})
        self.settle("deploy-repo", inputs["deploy-repo"], StepState.DONE,
                    selected={"components": {"stargate": {"repository": "oss", "commit": "d" * 40}},
                              "deployment": {"repository": "example-org/fleet", "commit": "e" * 40}})
        self.assertEqual(self.plans.selection(self.plan), {
            "components": {"subspace": {"repository": "fork", "commit": "c" * 40},
                           "stargate": {"repository": "oss", "commit": "d" * 40}},
            "deployment": {"repository": "example-org/fleet", "commit": "e" * 40}})
        self.plans.evaluate(self.plan, {"merged:subspace": digest("rechecked")})  # merged and deploy-repo reset
        self.assertEqual(self.plans.selection(self.plan),
                         {"components": {"subspace": {"repository": "fork", "commit": "b" * 40}}})
        self.assertIsNone(self.plans.step(self.plan, "deploy-repo").selected)

    def test_queries_name_their_plans_without_sql(self):
        queued = self.plans.create(SCOPE, target("b" * 40), BASE)
        other = self.plans.create("stargate", target("c" * 40), BASE)
        self.assertEqual([plan.id for plan in self.plans.unfinished()], [self.plan, queued.id, other.id])
        self.assertEqual([plan.id for plan in self.plans.queued(SCOPE)], [queued.id])
        self.plans.ask(self.plan, "retention")
        self.plans.ask(self.plan, "irc-auth")
        self.assertTrue(self.plans.transition(self.plans.get(self.plan), PlanState.READY, selected={"a": 1}))
        self.assertTrue(self.plans.transition(other, PlanState.READY, selected={"c": 1}))
        self.assertEqual([plan.id for plan in self.plans.latest_ready()], [self.plan, other.id])
        self.assertEqual([item.key for item in self.plans.plan_decisions(self.plan)], ["irc-auth", "retention"])
        self.assertEqual(self.plans.plan_decisions(queued.id), [])

    def test_transitions_and_promotions_are_reported_with_the_change(self):
        queued = self.plans.create(SCOPE, target("b" * 40), BASE)
        line = lambda run: f"Engineer #{run}: fixture change"  # noqa: E731
        plan = self.plans.get(self.plan)
        self.assertTrue(self.plans.transition(plan, PlanState.READY, report=line))
        self.assertFalse(self.plans.transition(plan, PlanState.FAILED, report=line), "a stale version")
        self.assertEqual(self.plans.promote(SCOPE, report=line).id, queued.id)
        self.assertIsNone(self.plans.promote(SCOPE, report=line), "nothing queued")
        runs = self.db.execute("SELECT id, target, observed, cause, action, outcome FROM runs ORDER BY id").fetchall()
        self.assertEqual([run[1:] for run in runs],
                         [(f"update {SCOPE}", "ready", f"plan {self.plan}", "observe", "observed"),
                          (f"update {SCOPE}", "preparing", f"plan {queued.id}", "observe", "observed")])
        self.assertEqual(self.db.execute("SELECT run, message FROM reports ORDER BY run").fetchall(),
                         [(run[0], f"Engineer #{run[0]}: fixture change") for run in runs])

    def test_a_reader_never_changes_the_schema(self):
        old = Path(self.path.parent) / "old.sqlite3"
        version_2(old)
        with closing(sqlite3.connect(old)) as db:
            before = tables(db)
            self.assertIsNone(PlanStore.reader(db))
            PlanStore(db, create=False)
            self.assertEqual(tables(db), before)
        self.plans.evaluate(self.plan, {"compare": digest(1)})
        self.db.commit()
        with closing(sqlite3.connect(self.path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
            reader = PlanStore.reader(db)
            self.assertEqual(reader.step(self.plan, "compare").failures, 0)
            self.assertEqual([plan.id for plan in reader.unfinished()], [self.plan])
            with self.assertRaisesRegex(PermissionError, "cannot write"):
                reader.evaluate(self.plan, {"compare": digest(2)})
        self.db.execute("DROP TABLE plan_step_outcomes")  # A journal no current planner has prepared yet.
        self.db.commit()
        with closing(sqlite3.connect(self.path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
            self.assertIsNone(PlanStore.reader(db))

    def test_a_later_section_replaces_all_but_components(self):
        inputs = {"merged:subspace": digest(1), "deploy-repo": digest(2), "pair-test": digest(3)}
        self.plans.evaluate(self.plan, inputs)
        self.settle("merged:subspace", inputs["merged:subspace"], StepState.DONE,
                    selected={"settings": {"irc.auth": "password", "stargate.exampleTimeout": 30}})
        self.settle("deploy-repo", inputs["deploy-repo"], StepState.DONE,
                    selected={"deployment": {"repository": "example-org/fleet", "commit": "a" * 40,
                                             "pins": "pins.json"}})
        self.settle("pair-test", inputs["pair-test"], StepState.DONE,
                    selected={"settings": {"irc.auth": "certificate"},
                              "deployment": {"repository": "example-org/fleet", "commit": "b" * 40}})
        self.assertEqual(self.plans.selection(self.plan), {
            "settings": {"irc.auth": "certificate"},
            "deployment": {"repository": "example-org/fleet", "commit": "b" * 40}})

    def test_components_refuses_invalid_writes_and_legacy_sections_do_not_crash_reads(self):
        first, later = "integrate:subspace", "merged:subspace"
        key = digest("fixture")
        self.plans.evaluate(self.plan, {first: key, later: key})
        claim = self.plans.start_step(self.plan, first, key)
        for invalid in (None, [], "fixture"):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "sections must be objects"):
                self.plans.finish_step(self.plan, first, key, StepState.DONE, claim=claim.token,
                                       selected={"components": invalid}, charged=False)
        self.assertTrue(self.plans.finish_step(self.plan, first, key, StepState.DONE, claim=claim.token,
                                               selected={"components": {}}, charged=False))
        self.db.execute("UPDATE plan_step_outcomes SET selected=? WHERE plan=? AND step=?",
                        ('{"components": null}', self.plan, first))
        self.db.commit()
        self.assertEqual(self.plans.selection(self.plan), {})
        replacement = {"components": {"subspace": {"commit": "b" * 40}}}
        self.settle(later, key, StepState.DONE, selected=replacement)
        self.assertEqual(self.plans.selection(self.plan), replacement)

    def test_legacy_invalid_selections_do_not_overwrite_valid_components(self):
        key = digest("fixture")
        self.plans.evaluate(self.plan, {"resolve": key, "compare": key, "effective": key})
        expected = {"components": {"subspace": {"commit": "b" * 40}}}
        self.settle("resolve", key, StepState.DONE, selected=expected)
        self.settle("compare", key, StepState.DONE)
        self.settle("effective", key, StepState.DONE)
        self.db.executemany("UPDATE plan_step_outcomes SET selected=? WHERE plan=? AND step=?", (
            ('["legacy"]', self.plan, "compare"), ('{"components": null, "settings": {"keep": true}}',
                                                  self.plan, "effective")))
        self.db.commit()
        self.assertEqual(self.plans.selection(self.plan), {**expected, "settings": {"keep": True}})

    def test_transition_rejects_invalid_selection_without_moving_plan(self):
        plan = self.plans.get(self.plan)
        for selected in (["fixture"], {"components": None}, {"components": []}):
            with self.subTest(selected=selected), self.assertRaisesRegex(ValueError, "sections must be objects"):
                self.plans.transition(plan, PlanState.READY, selected=selected, report=self.fail)
        self.assertEqual(self.plans.get(self.plan), plan)

    def test_reader_refuses_direct_report_even_in_a_writable_transaction(self):
        reader = PlanStore.reader(self.db)
        self.assertFalse(hasattr(reader, "journal"))
        with self.plans.write():
            with self.assertRaisesRegex(PermissionError, "reader cannot write"):
                reader.report(self.plan, SCOPE, PlanState.READY, lambda _: "Fixture report")
        self.assertEqual(self.db.execute("SELECT count(*) FROM runs").fetchone(), (0,))
        self.assertEqual(self.db.execute("SELECT count(*) FROM reports").fetchone(), (0,))

    def test_ensure_step_is_one_transaction_and_refuses_other_inputs_untouched(self):
        self.plans.ensure_step(self.plan, "compare", digest(1))
        version = self.plans.get(self.plan).version
        with self.assertRaisesRegex(ValueError, "other inputs"):
            self.plans.ensure_step(self.plan, "compare", digest(2))
        self.assertFalse(self.db.in_transaction)
        self.assertEqual((self.plans.step(self.plan, "compare").input_digest, self.plans.get(self.plan).version),
                         (digest(1), version))

    def test_an_interrupted_attempt_is_requeued_without_a_failure_by_its_own_claim_only(self):
        key = digest("launch")
        self.plans.evaluate(self.plan, {"integrate:subspace": key})
        claim = self.plans.start_step(self.plan, "integrate:subspace", key)
        self.assertFalse(self.plans.requeue_step(self.plan, "integrate:subspace", key, "stale-token"))
        self.assertFalse(self.plans.requeue_step(self.plan, "integrate:subspace", digest("other"), claim.token))
        self.assertTrue(self.plans.requeue_step(self.plan, "integrate:subspace", key, claim.token))
        step = self.plans.step(self.plan, "integrate:subspace")
        self.assertEqual((step.state, step.failures, step.attempts), (StepState.PENDING, 0, 1))
        self.assertFalse(self.plans.finish_step(self.plan, "integrate:subspace", key, StepState.DONE,
                                                claim=claim.token, charged=False), "the requeued attempt cannot settle")

    def test_a_legacy_checks_step_stays_readable_but_is_never_recorded(self):
        self.plans.evaluate(self.plan, {"integrate:subspace": digest(1), "deploy-repo": digest(2)})
        self.db.execute("INSERT INTO plan_steps (plan, step, state, input_digest) VALUES (?, 'checks', 'done', ?)",
                        (self.plan, digest(3)))
        self.db.commit()
        self.assertEqual([step.name for step in self.plans.steps(self.plan)],
                         ["integrate:subspace", "checks", "deploy-repo"])
        self.assertEqual(self.plans.evaluate(self.plan, {"integrate:subspace": digest(4)}),
                         ["integrate:subspace", "checks", "deploy-repo"])
        with self.assertRaisesRegex(ValueError, "name a stage"):
            self.plans.evaluate(self.plan, {"checks": digest(5)})

    def test_write_observation_reports_within_the_callers_transaction(self):
        journal = Journal(self.db)
        with journal.transaction():
            run = journal.write_observation("update example", "ready", "plan 1", lambda run_id: f"#{run_id} ready")
            self.assertTrue(self.db.in_transaction)
        self.assertEqual(self.db.execute("SELECT message FROM reports WHERE run=?", (run,)).fetchone(),
                         (f"#{run} ready",))


class DecisionTest(Store):
    def test_missing_and_final_plans_cannot_acquire_steps_or_decisions(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE)
        key = digest("input")
        self.plans.evaluate(plan.id, {"resolve": key})
        self.plans.ask(plan.id, "choice")
        claim = self.plans.start_step(plan.id, "resolve", key)
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.ABANDONED))
        for plan_id in (plan.id, plan.id + 1):
            with self.assertRaisesRegex(ValueError, "Unknown or final"):
                self.plans.evaluate(plan_id, {"compare": key})
            with self.assertRaisesRegex(ValueError, "Unknown or final"):
                self.plans.ask(plan_id, "another")
            self.assertFalse(self.plans.answer(plan_id, "choice", "keep", by="local:0:root"))
        self.assertFalse(self.plans.checkpoint_step(plan.id, "resolve", key, {}, claim=claim.token))
        self.assertFalse(self.plans.finish_step(plan.id, "resolve", key, StepState.DONE, claim=claim.token, charged=False))
        with self.assertRaises(sqlite3.IntegrityError), self.db:
            self.db.execute("INSERT INTO plan_decisions (plan, key) VALUES (?, 'orphan')", (plan.id + 1,))

    def test_decision_fields_are_byte_bounded_without_truncating_ids(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE).id
        self.plans.ask(plan, "choice")
        oversized = "é" * 101
        for identifier, label in ((oversized, "D-123"), ("fixture-id", oversized)):
            with self.assertRaisesRegex(ValueError, "Invalid decision field"):
                self.plans.attach(plan, "choice", identifier, label)
        with self.assertRaisesRegex(ValueError, "Invalid decision field"):
            self.plans.answer(plan, "choice", oversized, by="local:0:root")
        decision = self.plans.decision(plan, "choice")
        self.assertEqual((decision.decision_id, decision.identifier, decision.answer), (None, None, None))

    def test_standing_answer_uses_write_order_not_plan_id_or_time(self):
        older = self.plans.create(SCOPE, target("a" * 40), BASE).id
        newer = self.plans.create(SCOPE, target("b" * 40), BASE).id
        for plan in (older, newer):
            self.plans.ask(plan, "choice", standing=True)
        self.plans.answer(newer, "choice", "first", by="local:0:root")
        self.plans.answer(older, "choice", "second", by="local:0:root")
        self.assertEqual(self.plans.standing_answer("choice").answer, "second")

    def test_a_question_is_asked_attached_and_answered_once(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE).id
        first = self.plans.ask(plan, "irc-auth")
        self.assertEqual(self.plans.ask(plan, "irc-auth", standing=True), first, "created once")
        self.assertEqual((first.answered, first.standing), (None, False))
        self.assertTrue(self.plans.attach(plan, "irc-auth", "uuid-1", "D-00001-EXAMPLE"))
        self.assertFalse(self.plans.attach(plan, "irc-auth", "uuid-2", "D-00002-EXAMPLE"))
        self.assertTrue(self.plans.answer(plan, "irc-auth", "certificate", by="local:0:root"))
        self.assertFalse(self.plans.answer(plan, "irc-auth", "keep", by="local:0:root"))
        answered = self.plans.decision(plan, "irc-auth")
        self.assertEqual((answered.identifier, answered.answered, answered.answer),
                         ("D-00001-EXAMPLE", self.time, "certificate"))
        self.assertNotIn("state", {row[1] for row in self.db.execute("PRAGMA table_info(plan_decisions)")})
        self.assertIsNone(self.plans.decision(plan, "absent"))

    def test_only_a_standing_answer_reaches_a_later_plan(self):
        first = self.plans.create(SCOPE, target("a" * 40), BASE).id
        self.plans.ask(first, "irc-auth")
        self.plans.answer(first, "irc-auth", "keep", by="local:0:root")
        self.assertIsNone(self.plans.standing_answer("irc-auth"))
        later = self.plans.create(SCOPE, target("b" * 40), BASE).id
        self.assertIsNone(self.plans.ask(later, "irc-auth").answered, "the later plan asks for itself")
        self.plans.ask(first, "retention", standing=True)
        self.assertIsNone(self.plans.standing_answer("retention"), "not answered yet")
        self.time = 0
        self.plans.answer(first, "retention", "ninety days", by="local:0:root")
        answer = self.plans.standing_answer("retention")
        self.assertEqual((answer.answer, answer.answered), ("ninety days", 0))


class ConcurrencyTest(Store):
    def race(self, work, writers=8):
        """Run work(store) from writers connections at once and return their results."""
        stores = [PlanStore(self.connect(), lambda: self.time) for _ in range(writers)]
        barrier, results = threading.Barrier(writers), [None] * writers

        def run(index):
            barrier.wait()
            results[index] = work(stores[index])

        threads = [threading.Thread(target=run, args=(index,)) for index in range(writers)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return results

    def test_concurrent_creates_make_one_plan_in_flight(self):
        plans = self.race(lambda store: store.create(SCOPE, target("a" * 40), BASE).id)
        self.assertEqual(len(set(plans)), 1)
        commits = self.race(lambda store: store.create(SCOPE, target(f"{threading.get_ident():040x}"[-40:]), BASE))
        self.assertEqual({plan.state for plan in commits}, {PlanState.QUEUED})
        self.assertEqual(self.db.execute("SELECT count(*) FROM update_plans WHERE state='preparing'").fetchone(), (1,))

    def test_one_writer_starts_a_step_and_one_moves_a_plan(self):
        plan = self.plans.create(SCOPE, target("a" * 40), BASE)
        self.plans.evaluate(plan.id, {"resolve": digest(1)})
        started = self.race(lambda store: store.start_step(plan.id, "resolve", digest(1)))
        self.assertEqual(sum(token is not None for token in started), 1)
        plan = self.plans.get(plan.id)
        moved = self.race(lambda store: store.transition(plan, PlanState.WAITING))
        self.assertEqual(moved.count(True), 1)


if __name__ == "__main__":
    unittest.main()
