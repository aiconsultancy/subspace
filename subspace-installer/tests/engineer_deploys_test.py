#!/usr/bin/env python3
"""Exercise the deploy record (engineer_deploys.py) and its additive journal group (SUB-DOC-10 rev 3 §2 and §5)."""

from contextlib import closing
import os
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
from engineer_deploy_model import EDGES, STEP, DeployState  # noqa: E402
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

    def get(self, **options):
        return deploys.get(self.db, clock=self.clock, **options)

    def runs(self, rollout):
        return deploys.runs_for_rollout(self.db, rollout, clock=self.clock)

    def state(self, deploy_id):
        return self.get(id=deploy_id)["state"]

    def control(self, deploy_id):
        return self.get(id=deploy_id)["phase"]["control"]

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
                source = None
            if source is None or source.returncode:
                # CI must run it (a full clone): elsewhere a checkout without the pinned commit may skip it.
                (self.fail if os.environ.get("CI") else self.skipTest)("The pinned previous journal is unavailable")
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
        record = self.get(key=key)
        self.assertEqual((record["id"], record["scope"], record["state"], record["attempts"], record["trigger"]),
                         (deploy_id, "fleet", "queued", 1, "plan"))
        self.assertEqual(record["target"], self.plan.selected)
        # Another scope never supersedes the active deploy, even of the same target: it waits.
        with self.assertRaisesRegex(DeployRefused, f"Deploy {deploy_id} \\(fleet\\) is queued"):
            self.submit(components=["irc", "hub"])
        self.assertEqual(self.state(deploy_id), "queued")
        self.move(deploy_id, S.FAILED)
        _, shared, _ = self.submit(components=["irc", "hub"])
        self.assertEqual(shared, deploy_key("fleet-a", "shared:hub,irc", target))
        self.assertEqual(self.submit(components=["hub", "irc", "irc"])[1:], (shared, True), "order does not matter")
        self.assertEqual(self.get(key=shared)["scope"], "shared:hub,irc")
        with self.assertRaisesRegex(DeployRefused, "shared:hub,irc"):
            self.submit(components=["irc"])

    def test_refusals_write_nothing(self):
        waiting = self.ready(selected("b" * 40), make_ready=False)
        cases = [(lambda: self.submit(waiting), "ready plan"),
                 (lambda: deploys.submit(self.db, self.plan.id, "0" * 64, config=CONFIG), "does not match"),
                 (lambda: self.submit(components=["subspace"]), "not a shared component"),
                 (lambda: self.submit(components=["api"]), "owner fleet"),
                 (lambda: self.submit(components="irc"), "list of component names"),
                 (lambda: self.submit(components=["irc,hub"]), "not valid"),
                 (lambda: deploys.submit(self.db, self.plan.id, digest(self.plan.selected),
                                         config={"fleet": "fleet-a", "shared": {"a,b": "fleet-a"}}), "shared map"),
                 (lambda: deploys.submit(self.db, self.plan.id, digest(self.plan.selected), config={}), "no fleet")]
        for attempt, why in cases:
            with self.subTest(why), self.assertRaisesRegex(DeployRefused, why):
                attempt()
        self.assertEqual(self.counts(), [0, 0, 0])

    def test_the_same_target_returns_its_row_and_only_retry_reopens_it(self):
        deploy_id, key, _ = self.submit()
        self.assertEqual(self.submit(), (deploy_id, key, True))
        self.move(deploy_id, S.QUIESCING)
        self.move(deploy_id, S.FAILED, failure="outside", verification={"healthy": False})
        self.assertEqual(self.submit(), (deploy_id, key, True))
        self.assertEqual(self.state(deploy_id), "failed", "returned unchanged without retry")
        self.assertEqual(self.submit(retry=True, now=True), (deploy_id, key, True))
        record = self.get(id=deploy_id)
        self.assertEqual((record["state"], record["attempts"], record["failure"], record["verification"]),
                         ("queued", 2, None, None))
        self.assertEqual(sorted(record["phase"]), ["control", "queued"], "the earlier attempt's times are cleared")
        self.assertIs(record["phase"]["control"]["now"], True)
        self.assertEqual(self.counts()[0], 1)

    def test_a_retry_backs_off_then_holds_the_release_until_it_is_released(self):
        target = digest(self.plan.selected)
        deploy_id, key, _ = self.submit()
        self.move(deploy_id, S.FAILED)
        self.assertEqual(deploys.release_failure(self.db, target, deploy_id, "fixture", clock=self.clock),
                         (1, 1000 + 3600))
        self.submit(retry=True)
        record = self.get(id=deploy_id)
        self.assertEqual((record["state"], record["due"], record["attempts"]), ("deferred", 4600, 2))
        self.move(deploy_id, S.FAILED)
        self.assertEqual(deploys.release_failure(self.db, target, clock=self.clock)[1], 1000 + 6 * 3600)
        self.assertEqual(deploys.release_failure(self.db, target, clock=self.clock), (3, 1000 + 24 * 3600))
        with self.assertRaisesRegex(DeployRefused, "held"):
            self.submit(retry=True)
        self.assertEqual(self.state(deploy_id), "failed")
        deploys.release(self.db, key, clock=self.clock)
        self.submit(retry=True)
        self.assertEqual((self.state(deploy_id), self.get(id=deploy_id)["attempts"]), ("queued", 3))


class ActiveTest(Store):
    def test_a_new_target_supersedes_only_a_queued_run_of_its_scope_and_a_superseded_key_reopens(self):
        first, first_key, _ = self.submit()
        newer = self.ready(selected("b" * 40))
        second, _, _ = self.submit(newer)
        self.assertEqual((self.state(first), self.state(second)), ("superseded", "queued"))
        self.move(second, S.FAILED)
        self.assertEqual(self.submit(), (first, first_key, True), "the superseded row never touched the VM")
        self.assertEqual((self.state(first), self.get(id=first)["attempts"]), ("queued", 2))
        # A retry of the failed one waits instead of superseding the queued one.
        with self.assertRaisesRegex(DeployRefused, f"Deploy {first} \\(fleet\\) is queued"):
            self.submit(newer, retry=True)
        self.assertEqual((self.state(first), self.state(second)), ("queued", "failed"))

    def test_while_quiescing_a_new_target_is_a_request_and_applying_refuses_it(self):
        first, _, _ = self.submit()
        self.move(first, S.QUIESCING)
        newer = self.ready(selected("b" * 40))
        with self.assertRaisesRegex(DeployRefused, "supersede is requested"):
            self.submit(newer)
        self.assertEqual((self.state(first), self.control(first)["request"]), ("quiescing", "superseded"))
        with self.assertRaisesRegex(DeployRefused, "is quiescing, not capturing"):
            self.move(first, S.SUPERSEDED, expected=S.CAPTURING)  # A compare-and-set on the state read.
        self.move(first, S.SUPERSEDED, expected=S.QUIESCING)  # The executor honours it at a step boundary.
        self.assertNotIn("request", self.control(first))
        second, _, _ = self.submit(newer)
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
        self.assertEqual([run["id"] for run in self.runs("rollout-1")], [deploy_id])
        self.assertEqual(self.runs("rollout-2"), [])

    def test_holds_and_releases(self):
        deploy_id, key, _ = self.submit()
        self.assertTrue(deploys.hold(self.db, key, until=5000, reason="fixture\r\nline", clock=self.clock))
        record = self.get(id=deploy_id)
        self.assertEqual((record["state"], record["due"], record["phase"]["control"]["until"]), ("held", 0, 5000))
        self.assertFalse([message for message, in self.db.execute("SELECT message FROM reports")
                          if "\r" in message or "\n" in message], "report lines are cleaned")
        with self.assertRaisesRegex(DeployRefused, "by step"):
            self.move(deploy_id, S.QUEUED)  # Only release (or expiry) resumes a held deploy.
        deploys.release(self.db, key, clock=self.clock)
        self.assertEqual((self.state(deploy_id), self.control(deploy_id)), ("queued", {"now": False}))
        self.assertTrue(deploys.hold(self.db, clock=self.clock))  # The fleet: new targets start held.
        newer, _, _ = self.submit(self.ready(selected("b" * 40)))
        self.assertEqual((self.state(deploy_id), self.state(newer)), ("superseded", "held"))
        deploys.release(self.db, clock=self.clock)
        self.assertEqual(self.state(newer), "queued")
        self.assertIsNone(Journal(self.db).status(deploys.FLEET_HOLD))
        for bad in ({"until": "tomorrow"}, {"until": True}):
            with self.subTest(bad), self.assertRaises(ValueError):
                deploys.hold(self.db, clock=self.clock, **bad)
        with self.assertRaises(ValueError):
            self.submit(rollout="x" * 300)
        self.move(newer, *TO_APPLYING)
        self.assertFalse(deploys.hold(self.db, self.get(id=newer)["key"], clock=self.clock))

    def test_a_hold_and_release_during_a_back_off_keep_its_due(self):
        target = digest(self.plan.selected)
        deploy_id, key, _ = self.submit()
        self.move(deploy_id, S.FAILED)
        deploys.release_failure(self.db, target, clock=self.clock)
        self.submit(retry=True)
        self.assertEqual((self.state(deploy_id), self.get(id=deploy_id)["due"]), ("deferred", 4600))
        for hold, release in (((key,), (key,)), ((), ())):  # The deploy, then the fleet.
            with self.subTest(hold=hold):
                deploys.hold(self.db, *hold, clock=self.clock)
                self.assertEqual((self.state(deploy_id), self.get(id=deploy_id)["due"]), ("held", 4600))
                deploys.release(self.db, *release, clock=self.clock)
                self.assertEqual((self.state(deploy_id), self.get(id=deploy_id)["due"]), ("deferred", 4600))
        # Under a fleet hold, a new target whose release backs off starts held and keeps its due.
        newer = self.ready(selected("b" * 40))
        deploys.release_failure(self.db, digest(newer.selected), clock=self.clock)
        deploys.hold(self.db, clock=self.clock)
        other, _, _ = self.submit(newer)
        self.assertEqual((self.state(other), self.get(id=other)["due"]), ("held", 4600))

    def test_a_timed_hold_expires_and_keeps_the_back_off(self):
        deploy_id, key, _ = self.submit()
        deploys.hold(self.db, key, until=1500, clock=self.clock)
        self.time = 1400
        self.assertEqual(self.state(deploy_id), "held")
        deploys.release_failure(self.db, digest(self.plan.selected), clock=self.clock)
        self.time = 1600
        self.assertEqual((self.state(deploy_id), self.get(id=deploy_id)["due"]), ("deferred", 1400 + 3600))
        self.assertNotIn("until", self.control(deploy_id))

    def test_a_hold_while_quiescing_is_a_request(self):
        deploy_id, key, _ = self.submit()
        self.move(deploy_id, S.QUIESCING)
        before = self.counts()
        self.assertTrue(deploys.hold(self.db, key, reason="operator", clock=self.clock))
        self.assertEqual((self.state(deploy_id), self.control(deploy_id)["request"]), ("quiescing", "held"))
        self.assertEqual(self.counts(), before, "no change of state, so no report")
        deploys.release(self.db, key, clock=self.clock)
        self.assertEqual((self.state(deploy_id), self.control(deploy_id)), ("quiescing", {"now": False}))


class TransitionTest(Store):
    def test_illegal_transitions_are_refused_and_write_nothing(self):
        deploy_id, _, _ = self.submit()
        before = self.counts()
        for state in set(S) - {to for to, via in EDGES[S.QUEUED].items() if via == STEP}:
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
            run = self.get(id=deploy_id)["run"]
            self.assertEqual(self.db.execute("SELECT runs.target, runs.action, runs.observed, reports.state FROM runs "
                                             "JOIN reports ON reports.run=runs.id WHERE runs.id=?", (run,)).fetchone(),
                             ("deploy fleet", "observe", state.value, "queued"))
        record = self.get(id=deploy_id)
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
        with self.assertRaisesRegex(DeployRefused, "from done to running"):
            deploys.mark_step(self.db, deploy_id, "apply:subspace", "running", clock=self.clock)
        deploys.step(self.db, deploy_id, "verify:api", clock=self.clock)
        with self.assertRaisesRegex(ValueError, "limit"):
            deploys.mark_step(self.db, deploy_id, "verify:api", "running", receipt="/" + "r" * 2000)
        self.move(deploy_id, S.FAILED)
        with self.assertRaises(DeployRefused):
            deploys.mark_step(self.db, deploy_id, "verify:api", "running", clock=self.clock)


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
