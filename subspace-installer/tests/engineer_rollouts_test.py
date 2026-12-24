#!/usr/bin/env python3
"""Exercise the rollout store, its additive journal group and its report line, with a fake per-fleet deploy API."""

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
from engineer_journal import JOB_SCHEMA, SCHEMA, Journal  # noqa: E402
from engineer_plan_model import PLAN_SCHEMA  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_report import rollout_line  # noqa: E402
from engineer_rollout_model import FINAL, RolloutState, TargetState  # noqa: E402
from engineer_rollouts import Resume, Role, RolloutStore, fleet_local, rollout_key, running_target  # noqa: E402
from engineer_rollout_fakes import FakeDeploy  # noqa: E402
from irc_client import LINE_LIMIT  # noqa: E402

S = RolloutState
SCOPE = "subspace+stargate"
CHANNEL = "#fixture-engineer"
WAVES = [["fleet-a"], ["fleet-b"], ["fleet-c"]]
SHARED = [{"component": "api", "kind": "pipeline"}]
# Last main journal before the rollout group. Pin the source, not a moving local branch.
PRE_ROLLOUT_MAIN = "eaa788e80084cf087154294b12a9e7f6b8857982"


def selected(subspace="a" * 40, stargate="b" * 40):
    return {"components": {"subspace": {"repository": "example-oss/subspace", "commit": subspace},
                           "stargate": {"repository": "example-oss/stargate", "commit": stargate}}}


def published(subspace="a" * 40, stargate="b" * 40, ok=True):
    """A fleet's status as SUB-DOC-10 §4 publishes it."""
    return {"fleet": "fleet-a", "health": {"at": 2000, "ok": ok, "failing": []},
            "components": {"subspace": {"running": subspace}, "stargate": {"running": stargate}}}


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
        self.store = RolloutStore(self.db, lambda: self.time)
        self.plan = self.ready_plan(selected())
        self.digest = digest(selected())

    def ready_plan(self, inputs):
        plan = self.plans.create(SCOPE, inputs, {"subspace": {"commit": "0" * 40}})
        self.assertTrue(self.plans.transition(plan, PlanState.READY, selected=inputs))
        return self.plans.get(plan.id)

    def create(self, waves=WAVES, shared=SHARED, **options):
        return self.store.create(self.plan.id, SCOPE, self.digest, waves, shared, **options)

    def put(self, rollout, state, wave=0, halted_in=None, deferred_from=None):
        """Place a rollout in a state directly, for the transition table."""
        self.db.execute("UPDATE rollouts SET state=?, wave=?, halted_in=?, deferred_from=? WHERE id=?",
                        (state.value, wave, halted_in and halted_in.value, deferred_from and deferred_from.value,
                         rollout.id))
        self.db.commit()
        return self.store.get(rollout.id)

    def reports(self):
        return self.db.execute("SELECT runs.id, runs.target, runs.action, reports.message FROM runs "
                               "JOIN reports ON reports.run=runs.id ORDER BY runs.id").fetchall()

    def connect(self):
        db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(db.close)
        return db


class MigrationTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"

    def plans_only(self):
        """A journal as the plan store's payload leaves it: version 2, a run, a report and a plan."""
        with closing(sqlite3.connect(self.path)) as db:
            for statement in (*SCHEMA.split(";"), *JOB_SCHEMA, *PLAN_SCHEMA):
                db.execute(statement)
            db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, units) "
                       "VALUES ('fleet', 1, 'failed', 'fixture', 'restart', 'restored', '[]')")
            db.execute("INSERT INTO reports (run, message) VALUES (1, 'fixture report')")
            db.execute("INSERT INTO update_plans (scope, target, base, state, created, updated) "
                       "VALUES ('fixture', '{}', '{}', 'ready', 1, 1)")
            db.execute("PRAGMA user_version=2")
            db.commit()

    def test_the_journal_stays_at_version_2_with_rollout_tables(self):
        self.assertEqual(engineer_journal.VERSION, 2)
        self.assertIn(("table", "rollout_targets"), engineer_journal.EXPECTED_OBJECTS)

    def test_a_plans_only_journal_gains_the_rollout_group_without_changing_version_or_records(self):
        self.plans_only()
        with closing(sqlite3.connect(self.path)) as db:
            RolloutStore(db)
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertLessEqual({"rollouts", "rollout_targets", "update_plans", "runs"}, tables(db))
            self.assertEqual(db.execute("SELECT message FROM reports").fetchall(), [("fixture report",)])
            self.assertEqual(db.execute("SELECT scope, state FROM update_plans").fetchall(), [("fixture", "ready")])

    def test_a_reader_of_a_plans_only_journal_changes_nothing(self):
        self.plans_only()
        before = self.path.read_bytes()
        self.assertEqual(Journal.summary_at(self.path)["reports"], {"queued": 1})
        self.assertEqual(self.path.read_bytes(), before)

    def test_the_previous_main_journal_can_read_and_write_after_rollouts_are_added(self):
        self.plans_only()
        with closing(sqlite3.connect(self.path)) as db:
            RolloutStore(db)
        root = Path(__file__).resolve().parents[2]
        sources = {}
        for name in ("engineer_journal", "engineer_plan_model"):
            path = f"subspace-installer/lib/{name}.py"
            try:
                source = subprocess.run(["git", "show", f"{PRE_ROLLOUT_MAIN}:{path}"], capture_output=True, cwd=root,
                                        check=False)
            except FileNotFoundError:
                self.skipTest("Git is unavailable; cannot load the pinned previous journal")
            if source.returncode:
                self.skipTest("The pinned previous journal is not available in this checkout")
            sources[name] = source.stdout

        plan_model = ModuleType("engineer_plan_model")
        previous = ModuleType("previous_engineer_journal")
        with patch.dict(sys.modules, {"engineer_plan_model": plan_model, previous.__name__: previous}):
            exec(compile(sources["engineer_plan_model"], "previous engineer_plan_model", "exec"), vars(plan_model))
            exec(compile(sources["engineer_journal"], "previous engineer_journal", "exec"), vars(previous))
            self.assertNotIn(("table", "rollout_targets"), previous.SCHEMA_MARKERS)
            with closing(sqlite3.connect(self.path)) as db:
                statements = []
                db.set_trace_callback(statements.append)
                journal = previous.Journal(db)
                self.assertNotIn("BEGIN IMMEDIATE", statements, "the older payload has nothing to add")
                journal.set_status("fixture", "updated by the previous payload")

        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(Journal(db).status("fixture"), "updated by the previous payload")
            self.assertIn("rollouts", tables(db))

    def test_missing_rollout_objects_reopen_the_additive_schema(self):
        with closing(sqlite3.connect(self.path)) as db:
            journal = Journal(db)
            journal.set_status("fixture", "keep")
            db.execute("DROP INDEX active_rollout")
            Journal(db)
            self.assertIsNotNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='active_rollout'").fetchone())
            db.execute("DROP TABLE rollout_targets")
            Journal(db)
            self.assertIn("rollout_targets", tables(db))
            self.assertEqual(journal.status("fixture"), "keep")

    def test_the_partial_index_leaves_out_exactly_the_final_states(self):
        with closing(sqlite3.connect(self.path)) as db:
            RolloutStore(db)
            sql, = db.execute("SELECT sql FROM sqlite_master WHERE name='active_rollout'").fetchone()
        for state in RolloutState:
            with self.subTest(state=state):
                self.assertEqual(f"'{state.value}'" in sql, state in FINAL)


class CreateTest(Store):
    def test_create_is_idempotent_by_key_and_makes_a_pending_target_per_fleet_and_shared_component(self):
        first = self.create(role=Role.COORDINATOR)
        again = self.create(role=Role.COORDINATOR)
        self.assertEqual(first, again)
        self.assertEqual(first.key, rollout_key(SCOPE, self.digest, WAVES, SHARED))
        self.assertEqual((first.state, first.wave, first.role), (S.PLANNED, 0, Role.COORDINATOR))
        self.assertEqual(self.db.execute("SELECT count(*) FROM rollouts").fetchone(), (1,))
        self.assertEqual([(t.name, t.state) for t in self.store.targets(first.id)],
                         [("fleet-a", TargetState.PENDING), ("fleet-b", TargetState.PENDING),
                          ("fleet-c", TargetState.PENDING), ("shared:api", TargetState.PENDING)])

    def test_a_rollout_starts_only_from_a_ready_plan_with_the_same_selected_digest(self):
        with self.assertRaisesRegex(ValueError, "ready plan"):
            self.store.create(self.plan.id, SCOPE, digest(selected("c" * 40)), WAVES)
        preparing = self.plans.create("other", selected("d" * 40), {})
        with self.assertRaisesRegex(ValueError, "ready plan"):
            self.store.create(preparing.id, "other", digest(selected("d" * 40)), WAVES)
        with self.assertRaisesRegex(ValueError, "ready plan"):
            self.store.create(999, SCOPE, self.digest, WAVES)
        self.assertIsNone(self.store.active(SCOPE))

    def test_waves_shared_components_and_digests_are_checked(self):
        for waves, shared in (([], []), ([["fleet-a", "fleet-b"]], []), ([["fleet-a"], ["fleet-a"]], []),
                              ([["fleet-a"], []], []), (["fleet-a"], []), ([["shared:api"]], []),
                              (WAVES, [{"component": "irc", "kind": "vm", "host": "fleet-z"}]),
                              (WAVES, [{"component": "api", "kind": "pipeline", "host": "fleet-a"}]),
                              (WAVES, [{"component": "api", "kind": "other"}]),
                              (WAVES, [SHARED[0], SHARED[0]])):
            with self.subTest(waves=waves, shared=shared), self.assertRaises(ValueError):
                self.create(waves, shared)
        with self.assertRaises(ValueError):
            self.store.create(self.plan.id, SCOPE, "A" * 64, WAVES)
        vm = self.create(WAVES, [{"component": "irc", "kind": "vm", "host": "fleet-b"}])
        self.assertEqual(vm.shared, ({"component": "irc", "kind": "vm", "host": "fleet-b"},))

    def test_a_new_key_supersedes_the_scope_rollout_in_flight_and_reports_it_once(self):
        old = self.create()
        line = []
        new = self.create([["fleet-b"], ["fleet-a"]], report=lambda run: line.append(run) or f"Engineer #{run}: x")
        self.assertNotEqual(old.key, new.key)
        self.assertEqual(self.store.get(old.id).state, S.SUPERSEDED)
        for status in (None, published()):
            self.assertIs(self.store.resume_from_observed(old.id, "fleet-a", status), Resume.SETTLED)
        self.assertEqual(self.store.active(SCOPE), new)
        self.assertEqual(len(self.reports()), 1)
        self.assertEqual(self.store.get(old.id).report_run, line[0])
        self.create([["fleet-b"], ["fleet-a"]], report=lambda run: line.append(run) or "again")
        self.assertEqual(len(self.reports()), 1, "a rerun of the new key supersedes and reports nothing")
        self.assertEqual(self.create(), self.store.get(old.id), "an old key stays as it ended")

    def test_a_new_plan_gives_a_new_rollout(self):
        old = self.create()
        inputs = selected("e" * 40)
        plan = self.ready_plan(inputs)
        new = self.store.create(plan.id, SCOPE, digest(inputs), WAVES, SHARED)
        self.assertNotEqual(new.id, old.id)
        self.assertEqual(self.store.get(old.id).state, S.SUPERSEDED)
        for status in (None, published()):
            self.assertIs(self.store.resume_from_observed(old.id, "fleet-a", status), Resume.SETTLED)

    def test_concurrent_creates_make_one_rollout(self):
        results, errors = [], []

        def create():
            try:
                store = RolloutStore(self.connect(), lambda: self.time)
                results.append(store.create(self.plan.id, SCOPE, self.digest, WAVES, SHARED).id)
            except Exception as error:  # noqa: BLE001 - reported below
                errors.append(error)

        threads = [threading.Thread(target=create) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(self.db.execute("SELECT count(*) FROM rollout_targets").fetchone(), (4,))


class FollowTest(Store):
    def test_role_and_shared_order_stay_as_created_for_a_key(self):
        two = [{"component": "api", "kind": "pipeline"}, {"component": "irc", "kind": "vm", "host": "fleet-b"}]
        first = self.create(shared=two, role=Role.COORDINATOR)
        self.assertEqual(self.create(shared=two, role=Role.MEMBER), first)
        self.assertNotEqual(self.create(shared=list(reversed(two))).key, first.key, "another order is another key")

    def test_following_the_shared_copy_moves_targets_only_forward_and_keeps_the_role(self):
        rollout = self.create()
        self.store.set_target(rollout.id, "fleet-b", TargetState.STARTED, TargetState.PENDING, deploy_key="k")
        self.assertTrue(self.store.follow(rollout, S.COMPAT, 0, None, None, 1500,
                                          {"fleet-a": "healthy", "shared:api": "healthy"}))
        followed = self.store.get(rollout.id)
        self.assertEqual((followed.state, followed.shared_at, followed.role), (S.COMPAT, 1500, Role.MEMBER))
        self.assertEqual([(t.name, t.state) for t in self.store.targets(rollout.id)],
                         [("fleet-a", TargetState.HEALTHY), ("fleet-b", TargetState.STARTED),
                          ("fleet-c", TargetState.PENDING), ("shared:api", TargetState.HEALTHY)])
        self.assertFalse(self.store.follow(rollout, S.ROLLING, 1, None, None, 1500, {}), "read before the change")
        self.assertFalse(self.store.follow(followed, S.ROLLING, 1, None, None, 1500, {"fleet-b": "failed"}))
        self.assertTrue(self.store.transition(followed, S.ABANDONED))
        self.assertFalse(self.store.follow(self.store.get(rollout.id), S.CANARY, 0, None, None, None, {}),
                         "a final rollout is not reopened")


class FollowCutoffTest(Store):
    def test_a_takeover_keeps_the_same_attempts_negative_cutoff_and_drops_another_attempts(self):
        for attempt, kept in ((1, {"unhealthyAt": 200}), (2, {})):
            with self.subTest(attempt=attempt):
                self.setUp()
                rollout = self.create()
                self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING, deploy_key="k")
                self.store.set_target(rollout.id, "fleet-a", TargetState.FAILED, TargetState.STARTED,
                                      verification={"attempt": 1, "driftAt": 150, "unhealthyAt": 200})
                self.assertTrue(self.store.follow(self.store.get(rollout.id), S.HALTED, 0, S.CANARY_VERIFY, None, None,
                                                  {}, {"fleet-a": {"key": "k", "attempt": attempt, "driftAt": 160}}))
                self.assertEqual(self.store.target(rollout.id, "fleet-a").verification,
                                 {"attempt": attempt, "driftAt": 160, **kept})


class FollowDriftTest(Store):
    def test_a_takeover_never_lowers_the_same_attempts_drift_and_a_new_attempt_takes_the_copys(self):
        cases = {"older": ({"driftAt": 160}, 1, 180), "absent": ({}, 1, 180), "newer": ({"driftAt": 190}, 1, 190),
                 "new attempt": ({"driftAt": 160}, 2, 160)}
        for name, (copied, attempt, drift) in cases.items():
            with self.subTest(name):
                self.setUp()
                rollout = self.create()
                self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING, deploy_key="k")
                self.store.set_target(rollout.id, "fleet-a", TargetState.FAILED, TargetState.STARTED,
                                      verification={"attempt": 1, "driftAt": 180, "unhealthyAt": 200})
                self.assertTrue(self.store.follow(self.store.get(rollout.id), S.HALTED, 0, S.CANARY_VERIFY, None, None,
                                                  {}, {"fleet-a": {"key": "k", "attempt": attempt, **copied}}))
                kept = {"unhealthyAt": 200} if attempt == 1 else {}
                self.assertEqual(self.store.target(rollout.id, "fleet-a").verification,
                                 {"attempt": attempt, "driftAt": drift, **kept})


class TransitionTest(Store):
    ALWAYS = {S.SUPERSEDED, S.ABANDONED}
    # (state, wave, halted_in, deferred_from) -> the states it may move to, for waves of three and one shared component.
    TABLE = (
        ((S.PLANNED, 0, None, None), {S.CANARY, S.DEFERRED}),
        ((S.CANARY, 0, None, None), {S.CANARY_VERIFY, S.HALTED, S.DEFERRED}),
        ((S.CANARY_VERIFY, 0, None, None), {S.SHARED, S.HALTED, S.DEFERRED}),
        ((S.SHARED, 0, None, None), {S.COMPAT, S.HALTED, S.DEFERRED}),
        ((S.COMPAT, 0, None, None), {S.ROLLING, S.HALTED, S.DEFERRED}),
        ((S.ROLLING, 1, None, None), {S.ROLLING, S.HALTED, S.DEFERRED}),
        ((S.ROLLING, 2, None, None), {S.DONE, S.HALTED, S.DEFERRED}),
        ((S.HALTED, 0, S.SHARED, None), {S.SHARED, S.DEFERRED}),
        ((S.DEFERRED, 0, None, S.COMPAT), {S.COMPAT}),
        ((S.DEFERRED, 0, S.CANARY, S.HALTED), {S.HALTED}),
    )

    def test_every_allowed_and_refused_transition(self):
        rollout = self.create()
        for (state, wave, halted_in, deferred_from), allowed in self.TABLE:
            for target in RolloutState:
                expected = target in allowed | self.ALWAYS
                with self.subTest(state=state, wave=wave, target=target):
                    placed = self.put(rollout, state, wave, halted_in, deferred_from)
                    self.assertEqual(self.store.transition(placed, target), expected)
                    if not expected:
                        self.assertEqual(self.store.get(rollout.id).version, placed.version)

    def test_a_final_rollout_never_moves(self):
        rollout = self.create()
        for state in FINAL:
            placed = self.put(rollout, state)
            for target in RolloutState:
                with self.subTest(state=state, target=target):
                    self.assertFalse(self.store.transition(placed, target))

    def test_steps_without_shared_components_or_later_waves_are_skipped(self):
        cases = (([["fleet-a"]], [], S.DONE), ([["fleet-a"], ["fleet-b"]], [], S.ROLLING),
                 ([["fleet-a"]], SHARED, S.SHARED))
        for waves, shared, following in cases:
            with self.subTest(waves=waves, shared=shared):
                rollout = self.store.create(self.plan.id, SCOPE, self.digest, waves, shared)
                placed = self.put(rollout, S.CANARY_VERIFY)
                refused = {S.SHARED, S.COMPAT, S.ROLLING, S.DONE} - {following}
                self.assertFalse(any(self.store.transition(placed, state) for state in refused))
                self.assertTrue(self.store.transition(placed, following))
        rollout = self.store.active(SCOPE)
        placed = self.put(rollout, S.COMPAT)
        self.assertFalse(self.store.transition(placed, S.ROLLING), "one wave: no rolling step")
        self.assertTrue(self.store.transition(placed, S.DONE))

    def test_waves_advance_and_halting_and_deferring_return_to_where_they_left(self):
        rollout = self.create()
        for state in (S.CANARY, S.CANARY_VERIFY, S.SHARED, S.COMPAT, S.ROLLING):
            self.assertTrue(self.store.transition(self.store.get(rollout.id), state))
        self.assertEqual(self.store.get(rollout.id).wave, 1)
        self.assertTrue(self.store.transition(self.store.get(rollout.id), S.HALTED))
        halted = self.store.get(rollout.id)
        self.assertEqual((halted.halted_in, halted.wave), (S.ROLLING, 1))
        self.assertTrue(self.store.transition(halted, S.DEFERRED))
        deferred = self.store.get(rollout.id)
        self.assertEqual((deferred.deferred_from, deferred.halted_in), (S.HALTED, S.ROLLING))
        self.assertTrue(self.store.transition(deferred, S.HALTED))
        self.assertEqual(self.store.get(rollout.id).halted_in, S.ROLLING)
        self.assertTrue(self.store.transition(self.store.get(rollout.id), S.ROLLING))
        resumed = self.store.get(rollout.id)
        self.assertEqual((resumed.state, resumed.wave, resumed.halted_in, resumed.deferred_from),
                         (S.ROLLING, 1, None, None))
        self.assertTrue(self.store.transition(resumed, S.ROLLING))
        self.assertEqual(self.store.get(rollout.id).wave, 2)
        self.assertFalse(self.store.transition(self.store.get(rollout.id), S.ROLLING), "no fourth wave")
        self.assertTrue(self.store.transition(self.store.get(rollout.id), S.DONE))
        self.assertIsNone(self.store.active(SCOPE))

    def test_a_rollout_read_before_another_change_cannot_overwrite_it(self):
        rollout = self.create()
        stale = self.store.get(rollout.id)
        self.assertTrue(self.store.transition(rollout, S.CANARY, report=lambda run: f"Engineer #{run}: canary"))
        self.assertFalse(self.store.transition(stale, S.DEFERRED, report=lambda run: f"Engineer #{run}: stale"))
        self.assertFalse(self.store.transition(stale, S.CANARY, report=lambda run: f"Engineer #{run}: again"))
        self.assertEqual(self.store.get(rollout.id).state, S.CANARY)
        self.assertEqual([message for *_, message in self.reports()], [f"Engineer #{self.reports()[0][0]}: canary"])

    def test_shared_deployment_is_confirmed_once_in_the_shared_step(self):
        rollout = self.create()
        self.assertFalse(self.store.confirm_shared(rollout, 1500), "not in the shared step")
        placed = self.put(rollout, S.SHARED)
        self.assertTrue(self.store.confirm_shared(placed, 1500))
        self.assertFalse(self.store.confirm_shared(self.store.get(rollout.id), 1600))
        self.assertEqual(self.store.get(rollout.id).shared_at, 1500)

    def test_one_writer_moves_a_rollout(self):
        rollout = self.create()
        results = []

        def move():
            store = RolloutStore(self.connect(), lambda: self.time)
            results.append(store.transition(rollout, S.CANARY))

        threads = [threading.Thread(target=move) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(results.count(True), 1)


class TargetTest(Store):
    def test_every_allowed_and_refused_target_change(self):
        allowed = {TargetState.PENDING: {TargetState.STARTED, TargetState.HEALTHY, TargetState.HELD,
                                         TargetState.SKIPPED},
                   TargetState.STARTED: {TargetState.HEALTHY, TargetState.FAILED, TargetState.HELD},
                   TargetState.FAILED: {TargetState.STARTED, TargetState.HEALTHY, TargetState.HELD},
                   TargetState.HELD: {TargetState.PENDING, TargetState.STARTED}}
        rollout = self.create()
        for current in TargetState:
            for target in TargetState:
                with self.subTest(current=current, target=target):
                    self.db.execute("UPDATE rollout_targets SET state=? WHERE rollout=? AND target='fleet-b'",
                                    (current.value, rollout.id))
                    self.db.commit()
                    expected = target in allowed.get(current, ())
                    self.assertEqual(self.store.set_target(rollout.id, "fleet-b", target, current), expected)

    def test_a_target_change_is_checked_against_the_state_it_was_read_in(self):
        rollout = self.create()
        self.assertTrue(self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING,
                                              deploy_key="k1"))
        self.assertFalse(self.store.set_target(rollout.id, "fleet-a", TargetState.HELD, TargetState.PENDING))
        self.assertFalse(self.store.set_target(rollout.id, "fleet-a", TargetState.FAILED, TargetState.STARTED,
                                               deploy_key="k2"), "a deploy key is never replaced")
        self.assertTrue(self.store.set_target(rollout.id, "fleet-a", TargetState.FAILED, TargetState.STARTED,
                                              deploy_key="k1", verification={"healthy": False}))
        target = self.store.target(rollout.id, "fleet-a")
        self.assertEqual((target.state, target.deploy_key, target.verification),
                         (TargetState.FAILED, "k1", {"healthy": False}))
        self.assertFalse(self.store.set_target(rollout.id, "fleet-z", TargetState.STARTED, TargetState.PENDING))

    def test_targets_of_a_final_rollout_never_move(self):
        rollout = self.create()
        self.assertTrue(self.store.transition(rollout, S.ABANDONED))
        self.assertFalse(self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING))

    def test_a_target_change_is_reported_once_with_its_run_recorded(self):
        rollout = self.create()

        def report(run):
            return rollout_line(run, SCOPE, "canary started", CHANNEL, "verify", target="fleet-a")

        self.assertTrue(self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING,
                                              report=report))
        self.assertFalse(self.store.set_target(rollout.id, "fleet-a", TargetState.STARTED, TargetState.PENDING,
                                               report=report))
        (run, target, action, message), = self.reports()
        self.assertEqual((target, action), (f"rollout {SCOPE}", "observe"))
        self.assertEqual(self.store.target(rollout.id, "fleet-a").report_run, run)
        self.assertTrue(message.startswith(f"Engineer #{run}: {SCOPE} canary started on fleet-a"))
        self.assertEqual(self.db.execute("SELECT state FROM reports").fetchall(), [("queued",)])


class ResumeTest(Store):
    def test_a_fleet_running_the_target_and_healthy_is_marked_healthy_without_a_submit(self):
        rollout = self.create()
        self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-a", published()), Resume.HEALTHY)
        target = self.store.target(rollout.id, "fleet-a")
        self.assertEqual(target.state, TargetState.HEALTHY)
        self.assertEqual(target.verification["revisions"], {"subspace": "a" * 40, "stargate": "b" * 40})
        self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-a", published()), Resume.SETTLED)

    def test_anything_else_needs_a_submit(self):
        rollout = self.create()
        for status in (published(), published(stargate="c" * 40), published(ok=False), {"components": {}}, {}, None,
                       {"health": {"ok": True}, "components": {"subspace": {"running": "a" * 40}}}):
            with self.subTest(status=status):
                self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-b", status), Resume.SUBMIT)
        self.assertEqual(self.store.target(rollout.id, "fleet-b").state, TargetState.PENDING)

    def test_only_a_proven_shared_component_is_left_out_of_a_fleet_observation(self):
        stargate = {"component": "stargate", "kind": "vm", "host": "fleet-b"}
        rollout = self.create(shared=[stargate])
        absent = {**published(), "components": {"subspace": {"running": "a" * 40}}}
        for status in (absent, published(stargate=None), published(stargate="0" * 40)):
            with self.subTest(status=status):
                self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-a", status), Resume.SUBMIT)
        self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-a", absent, shared=[stargate]),
                         Resume.HEALTHY)
        self.assertEqual(self.store.target(rollout.id, "fleet-a").verification["revisions"], {"subspace": "a" * 40})

    def test_the_fleet_local_selection_is_a_new_dict_and_an_empty_one_never_passes(self):
        selected = {"components": {"subspace": {"commit": "a" * 40}}, "settings": {}}
        before = repr(selected)
        local = fleet_local(selected, [{"component": "subspace", "kind": "pipeline"}])
        self.assertEqual((local, repr(selected)), ({"components": {}}, before))
        self.assertFalse(running_target(local, published()))
        self.assertEqual(fleet_local({"components": "x"}, []), {"components": {}})

    def test_a_held_target_stays_held_and_a_shared_target_is_refused(self):
        rollout = self.create()
        self.store.set_target(rollout.id, "fleet-b", TargetState.HELD, TargetState.PENDING)
        self.assertEqual(self.store.resume_from_observed(rollout.id, "fleet-b", published()), Resume.HELD)
        with self.assertRaises(ValueError):
            self.store.resume_from_observed(rollout.id, "shared:api", published())
        with self.assertRaises(ValueError):
            self.store.resume_from_observed(rollout.id, "fleet-z", published())


class CanaryTest(Store):
    """A minimal coordinator, enough to show the store keeps a failed canary from reaching the other fleets."""

    def setUp(self):
        super().setUp()
        self.fleets = {"fleet-a": FakeDeploy("fleet-a", ["restored", "done"], backoff=True),
                       "fleet-b": FakeDeploy("fleet-b"),
                       "fleet-c": FakeDeploy("fleet-c")}
        self.rollout = self.create()
        self.status = {}  # what each fleet publishes

    def deploy(self, fleet, retry=False):
        """Submit a fleet unless what it publishes already shows the target, record the key A returns, then settle."""
        rollout = self.store.get(self.rollout.id)
        if self.store.resume_from_observed(rollout.id, fleet, self.status.get(fleet)) is not Resume.SUBMIT:
            return self.store.target(rollout.id, fleet).state
        _, key, _ = self.fleets[fleet].submit(None, rollout.plan, rollout.target_digest, rollout=rollout.key,
                                              retry=retry)
        current = self.store.target(rollout.id, fleet).state
        if current is not TargetState.STARTED:
            self.assertTrue(self.store.set_target(rollout.id, fleet, TargetState.STARTED, current, deploy_key=key))
        return self.settle(fleet)

    def settle(self, fleet):
        """Apply the canary gate to the fleet's run: done with verification.healthy, or any other ending state."""
        target = self.store.target(self.rollout.id, fleet)
        run = self.fleets[fleet].get(None, key=target.deploy_key)
        if run["state"] not in FakeDeploy.ENDING:
            return target.state
        healthy = run["state"] == "done" and run["verification"]["healthy"] is True
        self.assertTrue(self.store.set_target(self.rollout.id, fleet, TargetState.HEALTHY if healthy else
                                              TargetState.FAILED, TargetState.STARTED,
                                              verification=run["verification"],
                                              report=lambda number: rollout_line(
                                                  number, SCOPE, f"deploy {run['state']}", CHANNEL, "continue",
                                                  target=fleet, verification=run["verification"])))
        return self.store.target(self.rollout.id, fleet).state

    def move(self, state, **options):
        self.assertTrue(self.store.transition(self.store.get(self.rollout.id), state, **options))

    def test_a_failed_canary_halts_untouched_fleets_and_resumes_after_repair_without_duplicates(self):
        self.move(S.CANARY)
        self.assertEqual(self.deploy("fleet-a"), TargetState.FAILED)
        self.move(S.HALTED, report=lambda run: rollout_line(
            run, SCOPE, "canary halted (restored)", CHANNEL, "repair fleet-a, then resume", target="fleet-a",
            impact="fleet-b, fleet-c untouched"))
        halted = self.store.get(self.rollout.id)
        self.assertEqual((halted.state, halted.halted_in), (S.HALTED, S.CANARY))
        for fleet in ("fleet-b", "fleet-c"):
            self.assertEqual(self.store.target(halted.id, fleet).state, TargetState.PENDING)
            self.assertEqual(self.fleets[fleet].calls, [], "never submitted")
        self.assertEqual(self.store.target(halted.id, "shared:api").state, TargetState.PENDING)

        # Repair: a retry reopens the same row under the key A made; a back-off defers it, and the rollout stays halted.
        key = self.store.target(halted.id, "fleet-a").deploy_key
        self.assertEqual(self.deploy("fleet-a", retry=True), TargetState.STARTED)
        self.assertFalse(self.store.transition(self.store.get(halted.id), S.CANARY_VERIFY), "only back to canary")
        self.fleets["fleet-a"].advance()
        self.assertEqual(self.settle("fleet-a"), TargetState.HEALTHY)
        self.move(S.CANARY)
        self.assertEqual(self.store.target(halted.id, "fleet-a").deploy_key, key)
        self.assertEqual([retry for _, retry in self.fleets["fleet-a"].submitted()], [False, True])
        rows = self.fleets["fleet-a"].runs_for_rollout(None, self.rollout.key)
        self.assertEqual([(row["key"], row["attempts"], row["state"]) for row in rows], [(key, 2, "done")])

        self.move(S.CANARY_VERIFY)
        self.move(S.SHARED)
        self.assertTrue(self.store.set_target(self.rollout.id, "shared:api", TargetState.STARTED, TargetState.PENDING,
                                              deploy_key='{"pr":7,"repo":"example-org/fleet-deployment"}'))
        self.assertTrue(self.store.set_target(self.rollout.id, "shared:api", TargetState.HEALTHY,
                                              TargetState.STARTED))
        self.assertTrue(self.store.confirm_shared(self.store.get(self.rollout.id), 1500))
        self.move(S.COMPAT)
        checks = {name: api.check_now(None)[0] for name, api in self.fleets.items() if name != "fleet-a"}
        self.assertTrue(all(self.fleets[name].get(None, id=run)["verification"]["healthy"]
                            for name, run in checks.items()))
        self.move(S.ROLLING)
        self.assertEqual(self.deploy("fleet-b"), TargetState.HEALTHY)
        self.move(S.ROLLING)
        # fleet-c already runs the target (say, after a crash between its deploy and the record): no submit.
        self.status["fleet-c"] = dict(published(), fleet="fleet-c")
        self.assertEqual(self.deploy("fleet-c"), TargetState.HEALTHY)
        self.assertEqual(self.fleets["fleet-c"].submitted(), [])
        self.move(S.DONE)

        # A rerun of the whole rollout is a no-op: the same key, every target settled, nothing submitted again.
        calls = {name: list(api.calls) for name, api in self.fleets.items()}
        reports = len(self.reports())
        self.assertEqual(self.create(), self.store.get(self.rollout.id))
        for fleet in self.fleets:
            self.assertIs(self.store.resume_from_observed(self.rollout.id, fleet, published()), Resume.SETTLED)
        self.assertEqual({name: api.calls for name, api in self.fleets.items()}, calls)
        self.assertEqual(len(self.reports()), reports)
        halted_line = next(message for *_, message in self.reports() if "canary halted" in message)
        self.assertIn("impact: fleet-b, fleet-c untouched; next: repair fleet-a, then resume.", halted_line)


class ReportLineTest(unittest.TestCase):
    def test_long_next_step_fits_a_multibyte_channel(self):
        channel = "#" + "é" * 30
        line = rollout_line(7, SCOPE, "halted" * 40, channel, "retry" * 200)
        self.assertLessEqual(len(f"PRIVMSG {channel} :{line}\r\n".encode()), 512)

    def test_a_rollout_line_names_the_change_observed_revisions_checks_and_next_step(self):
        verification = {"revisions": {"subspace": "a" * 40, "stargate": "b" * 40},
                        "checks": [{"name": "api", "ok": True}, {"name": "officer-round-trip", "ok": False}]}
        line = rollout_line(7, SCOPE, "canary halted (restored)", CHANNEL, "repair fleet-a, then resume",
                            change=("1" * 40, "2" * 40), target="fleet-a", verification=verification)
        self.assertEqual(line, f"Engineer #7: {SCOPE} {'1' * 12}->{'2' * 12} canary halted (restored) on fleet-a; "
                               f"observed stargate={'b' * 12} subspace={'a' * 12}; passed: api; "
                               "impact: officer-round-trip; next: repair fleet-a, then resume.")

    def test_without_checks_nothing_is_claimed(self):
        line = rollout_line(8, SCOPE, "planned", CHANNEL, "start the canary")
        self.assertEqual(line, f"Engineer #8: {SCOPE} planned; passed: no checks; impact: not checked; "
                               "next: start the canary.")

    def test_many_revisions_never_push_out_the_impact_or_next_step(self):
        verification = {"revisions": {f"component-{n}": "f" * 40 for n in range(30)}, "checks": []}
        line = rollout_line(9, SCOPE, "canary halted", CHANNEL, "repair fleet-a, then resume",
                            verification=verification, impact="fleet-b, fleet-c untouched")
        self.assertIn("+", line.split("observed ")[1].split(";")[0])
        self.assertTrue(line.endswith("impact: fleet-b, fleet-c untouched; next: repair fleet-a, then resume."))

    def test_a_rollout_line_fits_one_irc_line_in_bytes_and_keeps_its_next_step(self):
        channel = "#" + "c" * 49
        line = rollout_line(9, "é" * 300, "ü" * 300, channel, "repair fleet-a, then resume", target="ß" * 300,
                            verification={"revisions": {f"c{n}": "f" * 40 for n in range(40)},
                                          "checks": [{"name": "x" * 100, "ok": False}]})
        self.assertLessEqual(len(f"PRIVMSG {channel} :{line}\r\n".encode()), LINE_LIMIT)
        self.assertTrue(line.endswith("; next: repair fleet-a, then resume."))
        self.assertTrue(line.isascii() and line.isprintable())


if __name__ == "__main__":
    unittest.main()
