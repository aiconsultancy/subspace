#!/usr/bin/env python3
"""Exercise the deploy record (engineer_deploys.py) and its additive journal group (SUB-DOC-10 rev 3 §2 and §5)."""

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
import engineer_deploys as deploys  # noqa: E402
from engineer_deploys import DeployRefused, deploy_key  # noqa: E402
from engineer_deploy_model import ALLOWED, DeployState  # noqa: E402
import engineer_journal  # noqa: E402
from engineer_journal import JOB_SCHEMA, SCHEMA, Journal  # noqa: E402
from engineer_plan_model import PLAN_SCHEMA  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_model import ROLLOUT_SCHEMA  # noqa: E402

S = DeployState
# The last main journal before the deploy group: pin the source, not a moving branch.
PRE_DEPLOY_MAIN = "83b7e867fa028834940056ff2c314166be8a7d0f"
CONFIG = {"fleet": "fleet-a", "shared": {"irc": "fleet-a", "hub": "fleet-a", "api": "fleet-b"}}
TO_APPLYING = (S.QUIESCING, S.CAPTURING, S.APPLYING)


def selected(commit="a" * 40):
    return {"components": {name: {"repository": f"example-oss/{name}", "commit": commit}
                           for name in ("subspace", "irc", "hub", "api")}}


def tables(db):
    return {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


class Store(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = self.connect()
        self.time = 1000
        self.plans = PlanStore(self.db, self.clock)
        self.plan = self.ready(selected())

    def clock(self):
        return self.time

    def connect(self):
        db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(db.close)
        return db

    def ready(self, inputs, make_ready=True):
        plan = self.plans.create(f"scope-{digest(inputs)[:8]}", inputs, {})
        if make_ready:
            self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY, selected=inputs))
        return self.plans.get(plan.id)

    def submit(self, plan=None, components=None, **options):
        plan = plan or self.plan
        return deploys.submit(self.db, plan.id, digest(plan.selected), components, config=CONFIG, clock=self.clock,
                              **options)

    def move(self, deploy_id, *states, **fields):
        for state in states:
            deploys.transition(self.db, deploy_id, state, clock=self.clock, **fields)

    def state(self, deploy_id):
        return deploys.get(self.db, id=deploy_id)["state"]

    def counts(self):
        return [self.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                for table in ("deploys", "runs", "reports")]


class MigrationTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        with closing(sqlite3.connect(self.path)) as db:  # As the plan and rollout payload leaves it.
            for statement in (*SCHEMA.split(";"), *JOB_SCHEMA, *PLAN_SCHEMA, *ROLLOUT_SCHEMA):
                db.execute(statement)
            db.execute("INSERT INTO runs (target, started, observed, cause, action, outcome, units) "
                       "VALUES ('fleet', 1, 'failed', 'fixture', 'restart', 'restored', '[]')")
            db.execute("INSERT INTO update_plans (scope, target, base, state, created, updated) "
                       "VALUES ('fixture', '{}', '{}', 'ready', 1, 1)")
            db.execute("PRAGMA user_version=2")
            db.commit()

    def test_a_v2_journal_with_plans_and_rollouts_gains_the_deploy_group_in_contract_order(self):
        self.assertEqual(engineer_journal.VERSION, 2)
        names = [name for kind, name in engineer_journal.EXPECTED_OBJECTS if kind == "table"]
        self.assertLess(names.index("update_plans"), names.index("deploys"))
        self.assertLess(names.index("deploys"), names.index("rollouts"))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(deploys.runs_for_rollout(db, "none"), [])
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertLessEqual({"deploys", "deploy_steps", "release_failures", "rollouts", "update_plans"},
                                 tables(db))
            self.assertEqual(db.execute("SELECT count(*) FROM runs").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT scope FROM update_plans").fetchall(), [("fixture",)])

    def test_the_previous_payload_still_opens_and_writes_the_journal(self):
        with closing(sqlite3.connect(self.path)) as db:
            Journal(db)
        root = Path(__file__).resolve().parents[2]
        modules = {}
        for name in ("engineer_journal", "engineer_plan_model", "engineer_rollout_model"):
            try:
                source = subprocess.run(["git", "show", f"{PRE_DEPLOY_MAIN}:subspace-installer/lib/{name}.py"],
                                        capture_output=True, cwd=root, check=False)
            except FileNotFoundError:
                self.skipTest("Git is unavailable; cannot load the pinned previous journal")
            if source.returncode:
                self.skipTest("The pinned previous journal is not available in this checkout")
            modules[name] = source.stdout
        loaded = {name: ModuleType(name) for name in modules}
        with patch.dict(sys.modules, loaded):
            for name in ("engineer_plan_model", "engineer_rollout_model", "engineer_journal"):
                exec(compile(modules[name], f"previous {name}", "exec"), vars(loaded[name]))
            previous = loaded["engineer_journal"]
            self.assertNotIn(("table", "deploys"), previous.EXPECTED_OBJECTS)
            with closing(sqlite3.connect(self.path)) as db:
                statements = []
                db.set_trace_callback(statements.append)
                previous.Journal(db).set_status("fixture", "written by the previous payload")
                self.assertNotIn("BEGIN IMMEDIATE", statements, "the older payload has nothing to add")
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(Journal(db).status("fixture"), "written by the previous payload")
            self.assertIn("deploys", tables(db))


class SubmitTest(Store):
    def test_the_key_and_scope_come_from_the_fleet_the_components_and_the_target(self):
        target = digest(self.plan.selected)
        deploy_id, key, reused = self.submit()
        self.assertEqual((key, reused), (deploy_key("fleet-a", "fleet", target), False))
        self.assertEqual(key, digest({"fleet": "fleet-a", "scope": "fleet", "target": target}))
        record = deploys.get(self.db, key=key)
        self.assertEqual((record["id"], record["scope"], record["state"], record["attempts"], record["trigger"]),
                         (deploy_id, "fleet", "queued", 1, "plan"))
        self.assertEqual(record["target"], self.plan.selected)
        _, shared, _ = self.submit(components=["irc", "hub"])
        self.assertEqual(shared, deploy_key("fleet-a", "shared:hub,irc", target))
        self.assertEqual(self.submit(components=["hub", "irc", "irc"])[1:], (shared, True), "order does not matter")
        self.assertEqual(deploys.get(self.db, key=shared)["scope"], "shared:hub,irc")
        self.assertEqual(self.submit(components=["irc"])[1], deploy_key("fleet-a", "shared:irc", target))

    def test_refusals_write_nothing(self):
        waiting = self.ready(selected("b" * 40), make_ready=False)
        cases = [(lambda: self.submit(waiting), "ready plan"),
                 (lambda: deploys.submit(self.db, self.plan.id, "0" * 64, config=CONFIG), "does not match"),
                 (lambda: self.submit(components=["subspace"]), "not a shared component"),
                 (lambda: self.submit(components=["api"]), "owner fleet"),
                 (lambda: self.submit(components="irc"), "list of component names"),
                 (lambda: deploys.submit(self.db, self.plan.id, digest(self.plan.selected), config={}), "no fleet")]
        for attempt, why in cases:
            with self.subTest(why), self.assertRaisesRegex(DeployRefused, why):
                attempt()
        self.assertEqual(self.counts(), [0, 0, 0])

    def test_the_same_target_returns_its_row_and_only_retry_reopens_it(self):
        deploy_id, key, _ = self.submit()
        self.assertEqual(self.submit(), (deploy_id, key, True))
        self.move(deploy_id, S.FAILED, failure="outside")
        self.assertEqual(self.submit(), (deploy_id, key, True))
        self.assertEqual(self.state(deploy_id), "failed", "returned unchanged without retry")
        self.assertEqual(self.submit(retry=True, now=True), (deploy_id, key, True))
        record = deploys.get(self.db, id=deploy_id)
        self.assertEqual((record["state"], record["attempts"], record["failure"], record["phase"]["now"]),
                         ("queued", 2, None, True))
        self.assertEqual(self.counts()[0], 1)

    def test_a_retry_backs_off_then_holds_the_release_until_it_is_released(self):
        target = digest(self.plan.selected)
        deploy_id, key, _ = self.submit()
        self.move(deploy_id, S.FAILED)
        self.assertEqual(deploys.release_failure(self.db, target, deploy_id, "fixture", clock=self.clock),
                         (1, 1000 + 3600))
        self.submit(retry=True)
        record = deploys.get(self.db, id=deploy_id)
        self.assertEqual((record["state"], record["due"], record["attempts"]), ("deferred", 4600, 2))
        self.move(deploy_id, S.FAILED)
        self.assertEqual(deploys.release_failure(self.db, target, clock=self.clock)[1], 1000 + 6 * 3600)
        self.assertEqual(deploys.release_failure(self.db, target, clock=self.clock), (3, 1000 + 24 * 3600))
        with self.assertRaisesRegex(DeployRefused, "held"):
            self.submit(retry=True)
        self.assertEqual(self.state(deploy_id), "failed")
        deploys.release(self.db, key, clock=self.clock)
        self.submit(retry=True)
        self.assertEqual((self.state(deploy_id), deploys.get(self.db, id=deploy_id)["attempts"]), ("queued", 3))


class ActiveTest(Store):
    def test_a_new_target_supersedes_before_applying_and_is_refused_after(self):
        first, _, _ = self.submit()
        self.move(first, S.QUIESCING)
        second, _, _ = self.submit(self.ready(selected("b" * 40)))
        self.assertEqual((self.state(first), self.state(second)), ("superseded", "queued"))
        self.move(second, *TO_APPLYING)
        with self.assertRaisesRegex(DeployRefused, "applying"):
            self.submit(self.ready(selected("c" * 40)))
        self.assertEqual(self.state(second), "applying")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("INSERT INTO deploys (key, trigger, scope, target, state, phase, created, updated) "
                            "VALUES ('k', 'operator', 'fleet', '{}', 'held', '{}', 1, 1)")

    def test_the_rollout_is_recorded_once_and_found_by_its_key(self):
        deploy_id, _, _ = self.submit()
        self.submit(rollout="rollout-1")
        self.submit(rollout="rollout-2")
        self.assertEqual([run["id"] for run in deploys.runs_for_rollout(self.db, "rollout-1")], [deploy_id])
        self.assertEqual(deploys.runs_for_rollout(self.db, "rollout-2"), [])

    def test_holds_and_releases(self):
        deploy_id, key, _ = self.submit()
        self.assertTrue(deploys.hold(self.db, key, until=5000, reason="fixture", clock=self.clock))
        self.assertEqual((self.state(deploy_id), deploys.get(self.db, id=deploy_id)["due"]), ("held", 5000))
        deploys.release(self.db, key, clock=self.clock)
        self.assertEqual(self.state(deploy_id), "queued")
        self.assertTrue(deploys.hold(self.db, clock=self.clock))  # The fleet: new targets start held.
        newer, _, _ = self.submit(self.ready(selected("b" * 40)))
        self.assertEqual((self.state(deploy_id), self.state(newer)), ("superseded", "held"))
        deploys.release(self.db, clock=self.clock)
        self.assertEqual(self.state(newer), "queued")
        self.assertIsNone(Journal(self.db).status(deploys.FLEET_HOLD))
        self.move(newer, *TO_APPLYING)
        self.assertFalse(deploys.hold(self.db, deploys.get(self.db, id=newer)["key"], clock=self.clock))


class TransitionTest(Store):
    def test_illegal_transitions_are_refused_and_write_nothing(self):
        deploy_id, _, _ = self.submit()
        before = self.counts()
        for state in set(S) - ALLOWED[S.QUEUED]:
            with self.subTest(state), self.assertRaises(DeployRefused):
                self.move(deploy_id, state)
        self.move(deploy_id, S.FAILED)
        for state in S:
            with self.subTest(f"failed to {state.value}"), self.assertRaises(DeployRefused):
                self.move(deploy_id, state)
        with self.assertRaises(ValueError):
            self.move(deploy_id, S.QUEUED, attempts=9)
        self.assertEqual(self.counts(), [before[0], before[1] + 1, before[2] + 1])

    def test_each_transition_writes_one_run_and_one_queued_report_in_its_transaction(self):
        deploy_id, _, _ = self.submit()
        for state in (S.QUIESCING, S.CAPTURING, S.APPLYING, S.RECOVERING, S.VERIFYING, S.RESUMING, S.DONE):
            before = self.counts()
            self.move(deploy_id, state, verification={"healthy": state is S.DONE})
            self.assertEqual(self.counts(), [before[0], before[1] + 1, before[2] + 1])
            run = deploys.get(self.db, id=deploy_id)["run"]
            self.assertEqual(self.db.execute("SELECT runs.target, runs.action, runs.observed, reports.state FROM runs "
                                             "JOIN reports ON reports.run=runs.id WHERE runs.id=?", (run,)).fetchone(),
                             ("deploy fleet", "observe", state.value, "queued"))
        record = deploys.get(self.db, id=deploy_id)
        self.assertEqual((record["verification"], sorted(record["phase"])[:2]), ({"healthy": True}, ["applying",
                                                                                                    "capturing"]))
        newer, _, _ = self.submit(self.ready(selected("b" * 40)))
        before = self.counts()
        with patch.object(deploys, "observed_settlement", side_effect=RuntimeError("fixture")), \
                self.assertRaises(RuntimeError):
            self.move(newer, S.QUIESCING)
        self.assertEqual((self.counts(), self.state(newer)), (before, "queued"), "nothing of a failed transition")

    def test_steps_are_created_once_and_keep_bounded_evidence(self):
        deploy_id, _, _ = self.submit()
        self.assertEqual(deploys.step(self.db, deploy_id, "apply:subspace", clock=self.clock)["state"], "pending")
        self.time = 1100
        self.assertTrue(deploys.mark_step(self.db, deploy_id, "apply:subspace", "running", clock=self.clock))
        self.time = 1200
        self.assertTrue(deploys.mark_step(self.db, deploy_id, "apply:subspace", "done", {"commit": "a" * 40},
                                          clock=self.clock))
        step = deploys.step(self.db, deploy_id, "apply:subspace")
        self.assertEqual((step["state"], step["evidence"], step["started"], step["finished"]),
                         ("done", {"commit": "a" * 40}, 1100, 1200))
        with self.assertRaisesRegex(ValueError, "limit"):
            deploys.mark_step(self.db, deploy_id, "apply:subspace", "failed", {"output": "x" * 5000})
        self.assertFalse(deploys.mark_step(self.db, deploy_id, "verify:api", "done"))


class ConcurrencyTest(Store):
    def test_concurrent_submits_from_two_connections_create_one_row(self):
        barrier, results, errors = threading.Barrier(2), [], []
        target = digest(self.plan.selected)

        def submit():
            db = self.connect()
            try:
                barrier.wait()
                results.append(deploys.submit(db, self.plan.id, target, config=CONFIG, clock=self.clock))
            except Exception as error:  # noqa: BLE001 - reported below
                errors.append(error)

        threads = [threading.Thread(target=submit) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len({result[:2] for result in results}), 1)
        self.assertEqual(sorted(result[2] for result in results), [False, True])
        self.assertEqual(self.counts(), [1, 1, 1])


if __name__ == "__main__":
    unittest.main()
