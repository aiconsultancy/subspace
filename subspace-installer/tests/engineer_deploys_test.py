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
from engineer_deploys import DeployRefused, DeployWaiting, deploy_key  # noqa: E402
from engineer_deploy_model import EDGES, STEP, DeployState  # noqa: E402
import engineer_deploy_executor as executor  # noqa: E402
import engineer_journal  # noqa: E402
from engineer_journal import JOB_SCHEMA, SCHEMA, Journal  # noqa: E402
from engineer_plan_model import PLAN_SCHEMA  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_model import ROLLOUT_SCHEMA  # noqa: E402

S = DeployState
# The last main journal before the deploy group: pin the source, not a moving branch.
PRE_DEPLOY_MAIN = "83b7e867fa028834940056ff2c314166be8a7d0f"
CONFIG = {"fleet": "fleet-a", "components": {"subspace": {}}, "shared": {"irc": "fleet-a", "hub": "fleet-a", "api": "fleet-b"}}
TO_APPLYING = (S.QUIESCING, S.CAPTURING, S.APPLYING)


def selected(commit="a" * 40):
    return {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": commit}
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
        return self.get(id=deploy_id)["control"]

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
            Journal(db)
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
    def test_missing_inventory_cannot_displace_work_but_allows_idempotent_lookup(self):
        first = self.submit()
        config = {name: value for name, value in CONFIG.items() if name != "components"}
        other = self.ready(selected("b" * 40))
        with self.assertRaises(deploys.DeployRefused):
            deploys.submit(self.db, other.id, digest(other.selected), config=config, clock=self.clock)
        reused = deploys.submit(self.db, self.plan.id, digest(self.plan.selected), config=config, clock=self.clock)
        self.assertEqual(reused, (*first[:2], True))
        self.assertEqual(deploys.active(self.db)["id"], first[0])

    def test_admit_the_planners_upgrade_marker_without_changing_the_tested_target(self):
        for private in (False, True):
            with self.subTest(private=private):
                inputs = {**selected(), "upgrade": True}
                if private:
                    inputs["deployment"] = {"repository": "https://github.com/example-org/fleet.git", "commit": "f" * 40}
                plan = self.ready(inputs)
                unmarked = {k: v for k, v in inputs.items() if k != "upgrade"}
                with self.assertRaises(deploys.DeployRefused):
                    deploys.submit(self.db, plan.id, digest(unmarked), config=CONFIG, clock=self.clock)
                deploy_id, key, reused = self.submit(plan)
                self.assertFalse(reused)
                deploy = self.get(id=deploy_id)
                self.assertEqual(deploy["target"], inputs)
                writes = deploys.WriteSet(("subspace",), private, ())
                settings = dict(CONFIG)
                if private:
                    self.assertIsNone(executor.admitted(self.db, deploy, CONFIG))
                    settings["deploymentRepositoryUrl"] = inputs["deployment"]["repository"]
                self.assertEqual(executor.admitted(self.db, deploy, settings), writes)
                self.assertIsNone(executor.admitted(self.db, {**deploy, "target": unmarked}, settings))
                self.assertEqual(self.submit(plan), (deploy_id, key, True))

    def test_only_the_literal_upgrade_marker_is_admitted(self):
        for mode in (False, 1, "true", None, {}, []):
            with self.subTest(mode=mode), self.assertRaises(deploys.DeployRefused):
                self.submit(self.ready({**selected(), "upgrade": mode}))
        with self.assertRaises(deploys.DeployRefused):
            self.submit(self.ready({**selected(), "upgrade": True, "unknown": True}))

    def test_the_key_and_scope_come_from_the_fleet_the_components_and_the_target(self):
        target = digest(self.plan.selected)
        deploy_id, key, reused = self.submit()
        self.assertEqual((key, reused), (deploy_key("fleet-a", "fleet", target, excluded=CONFIG["shared"]), False))
        self.assertEqual(key, digest({"fleet": "fleet-a", "scope": {
            "name": "fleet", "excluded": ["api", "hub", "irc"]}, "target": target}))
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
                                         config={"fleet": "fleet-a", "components": {"subspace": {}}, "shared": {"a,b": "fleet-a"}}), "shared map"),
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
        self.assertEqual(sorted(record["phase"]), ["queued"], "the earlier attempt's times are cleared")
        self.assertIs(record["control"]["now"], True)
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
        deploys.release(self.db, key, clock=self.clock)  # The hold ends; its back-off is kept.
        self.submit(retry=True)
        record = self.get(id=deploy_id)
        self.assertEqual((record["state"], record["due"], record["attempts"]), ("deferred", 1000 + 24 * 3600, 3))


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
        with self.assertRaisesRegex(DeployRefused, f"Deploy {first} is active; a retry never supersedes it"):
            self.submit(newer, retry=True)
        self.assertEqual((self.state(first), self.state(second)), ("queued", "failed"))

    def test_while_quiescing_a_new_target_is_a_request_and_applying_refuses_it(self):
        first, _, _ = self.submit()
        self.move(first, S.QUIESCING)
        newer = self.ready(selected("b" * 40))
        with self.assertRaisesRegex(DeployWaiting, "supersede is requested"):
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
        self.assertEqual((record["state"], record["due"], record["control"]["holds"]), ("held", 0, {"key": {
            "until": 5000, "reason": "fixture\r\nline"}}))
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


class RequestTest(Store):
    """Requests recorded while quiescing or capturing, honoured only through transition's checks (HONOUR)."""

    def setUp(self):
        super().setUp()
        self.deploy, self.key, _ = self.submit()
        self.executor = self.connect()  # The executor's own connection.

    def step(self, state, expected):
        return deploys.transition(self.executor, self.deploy, state, expected, clock=self.clock)

    def hold(self, **options):
        return deploys.hold(self.db, self.key, clock=self.clock, **options)

    def test_a_hold_requested_after_the_executor_read_the_state_stops_it_applying(self):
        self.move(self.deploy, S.QUIESCING, S.CAPTURING)
        self.assertTrue(self.hold(until=9000))  # Between the executor's read and its step.
        with self.assertRaisesRegex(DeployRefused, "request to become held"):
            self.step(S.APPLYING, S.CAPTURING)
        self.step(S.HELD, S.CAPTURING)
        self.assertEqual((self.state(self.deploy), self.control(self.deploy)),
                         ("held", {"holds": {"key": {"until": 9000}}, "now": False}))

    def test_a_hold_withdrawn_after_the_executor_read_it_is_not_honoured(self):
        self.move(self.deploy, S.QUIESCING)
        self.hold()
        deploys.release(self.db, self.key, clock=self.clock)  # Between the executor's read and its step.
        with self.assertRaisesRegex(DeployRefused, "by step"):
            self.step(S.HELD, S.QUIESCING)
        self.step(S.CAPTURING, S.QUIESCING)
        self.assertEqual(self.control(self.deploy), {"now": False})

    def test_a_step_to_deferred_or_failed_settles_the_request(self):
        self.move(self.deploy, S.QUIESCING)
        self.hold()
        self.step(S.DEFERRED, S.QUIESCING)  # A hold request becomes the hold.
        self.assertEqual((self.state(self.deploy), list(self.control(self.deploy)["holds"])), ("held", ["key"]))
        deploys.release(self.db, self.key, clock=self.clock)
        self.move(self.deploy, S.QUIESCING)
        self.hold()
        self.step(S.FAILED, S.QUIESCING)  # Failing clears it.
        self.assertEqual((self.state(self.deploy), self.control(self.deploy)), ("failed", {"now": False}))

    def test_a_timed_hold_request_expires(self):
        self.move(self.deploy, S.QUIESCING, S.CAPTURING)
        self.hold(until=1500)
        self.time = 1600
        self.assertEqual(self.control(self.deploy), {"now": False}, "reads show it expired")
        self.step(S.APPLYING, S.CAPTURING)

    def test_a_key_release_keeps_the_fleet_hold(self):
        self.hold()
        deploys.hold(self.db, clock=self.clock)
        deploys.release(self.db, self.key, clock=self.clock)
        self.assertEqual((self.state(self.deploy), list(self.control(self.deploy)["holds"])), ("held", ["fleet"]))
        deploys.release(self.db, clock=self.clock)
        self.assertEqual(self.state(self.deploy), "queued")
        self.move(self.deploy, S.QUIESCING)
        deploys.hold(self.db, clock=self.clock)  # The fleet's request ...
        deploys.release(self.db, self.key, clock=self.clock)  # ... which a key release never cancels.
        self.assertEqual(self.control(self.deploy)["request"], "held")

    def test_a_second_hold_joins_the_first(self):
        self.hold(until=2000)
        self.hold(until=1500)
        self.assertEqual(self.control(self.deploy)["holds"]["key"], {"until": 2000}, "the longer wins")
        self.hold()
        self.hold(until=9000)
        self.assertEqual(self.control(self.deploy)["holds"]["key"], {}, "an indefinite hold beats a timed one")

    def test_the_fleet_and_key_holds_expire_and_release_independently(self):
        self.hold(until=3000)
        deploys.hold(self.db, until=2000, clock=self.clock)
        self.time = 2500  # The fleet's has expired; the key's still holds it.
        self.assertEqual((self.state(self.deploy), list(self.control(self.deploy)["holds"])), ("held", ["key"]))
        self.time = 3100
        self.assertEqual(self.state(self.deploy), "queued")
        self.hold()
        deploys.hold(self.db, clock=self.clock)
        deploys.release(self.db, clock=self.clock)  # Releasing either one keeps the other.
        self.assertEqual((self.state(self.deploy), list(self.control(self.deploy)["holds"])), ("held", ["key"]))
        deploys.release(self.db, self.key, clock=self.clock)
        self.assertEqual(self.state(self.deploy), "queued")

    def test_a_row_held_by_the_revision_3_store_releases(self):
        # As #536 left a hold: held, its until in due, and no control row.
        self.db.execute("UPDATE deploys SET state='held', due=5000, phase=? WHERE id=?",
                        ('{"held": 1000, "now": false}', self.deploy))
        self.db.commit()
        self.assertEqual(self.state(self.deploy), "held")
        deploys.release(self.db, self.key, clock=self.clock)
        self.assertEqual(self.state(self.deploy), "queued")
        self.db.execute("UPDATE deploys SET state='held', due=1500 WHERE id=?", (self.deploy,))
        self.db.execute("DELETE FROM deploy_controls")
        self.db.commit()
        self.time = 1600  # Its until (kept in due) has passed.
        self.assertEqual(self.state(self.deploy), "queued")

    def test_a_keyed_hold_of_an_ended_deploy_is_refused(self):
        self.move(self.deploy, S.QUIESCING, S.CAPTURING, S.APPLYING, S.MIGRATING, S.VERIFYING, S.RESUMING, S.DONE)
        before = self.counts()
        self.assertFalse(self.hold())
        self.assertEqual((self.counts(), self.control(self.deploy)), (before, {"now": False}))

    def test_reads_work_on_a_read_only_connection_and_never_write(self):
        self.hold(until=1500)
        self.time = 1600
        before = self.counts()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            record = deploys.get(reader, key=self.key, clock=self.clock)
        self.assertEqual((record["state"], self.counts()), ("queued", before), "released as read, not written")
        deploys.release_failure(self.db, digest(self.plan.selected), clock=self.clock)  # A write expires it.
        self.assertEqual(self.db.execute("SELECT state FROM deploys").fetchone(), ("queued",))

    def test_one_moment_per_call_even_as_the_clock_moves_and_a_fleet_hold_expires(self):
        ticks = iter(range(1999, 10 ** 6))
        moving = lambda: next(ticks)  # noqa: E731 - each read of the clock is a second later
        deploys.hold(self.db, until=2000, clock=self.clock)
        newer = self.ready(selected("b" * 40))
        other, _, _ = deploys.submit(self.db, newer.id, digest(newer.selected), config=CONFIG, clock=moving)
        record = deploys.get(self.db, id=other, clock=lambda: 1999)
        self.assertEqual((record["state"], record["control"]["holds"]), ("held", {"fleet": {"until": 2000}}))
        ticks = iter(range(1999, 10 ** 6))
        deploys.release(self.db, deploys.get(self.db, id=other)["key"], clock=moving)  # Not the key's: nothing.
        self.assertEqual(deploys.get(self.db, id=other, clock=lambda: 2001)["state"], "queued")

    def test_a_revision_3_fleet_hold_released_by_the_fleet(self):
        self.db.execute("UPDATE deploys SET state='held', due=0 WHERE id=?", (self.deploy,))
        self.db.execute("DELETE FROM deploy_controls")
        self.db.execute("INSERT INTO status VALUES ('deployHold', '{\"until\": null, \"reason\": \"\"}')")
        self.db.commit()
        deploys.release(self.db, clock=self.clock)
        self.assertEqual(self.state(self.deploy), "queued")

    def test_a_future_deferred_due_survives_a_release_and_an_expiry(self):
        self.move(self.deploy, S.DEFERRED, due=5000)
        self.hold()
        deploys.release(self.db, self.key, clock=self.clock)
        self.assertEqual((self.state(self.deploy), self.get(id=self.deploy)["due"]), ("deferred", 5000))
        self.hold(until=1500)
        self.time = 1600
        self.assertEqual((self.state(self.deploy), self.get(id=self.deploy)["due"]), ("deferred", 5000))

    def test_a_refused_submit_writes_nothing_not_even_expiry(self):
        self.hold(until=1500)
        self.time = 1600
        before = self.counts()
        with self.assertRaises(DeployRefused):
            self.submit(components=["irc"])
        self.assertEqual((self.db.execute("SELECT state FROM deploys").fetchone(), self.counts()), (("held",), before))
        deploys.release_failure(self.db, "0" * 64, clock=self.clock)  # The next accepted write records the expiry.
        self.assertEqual(self.db.execute("SELECT state FROM deploys").fetchone(), ("queued",))

    def test_withdrawing_a_hold_request_restores_the_supersede_it_replaced(self):
        self.move(self.deploy, S.QUIESCING)
        with self.assertRaises(DeployWaiting):
            self.submit(self.ready(selected("b" * 40)))
        self.hold()
        self.assertEqual(self.control(self.deploy)["request"], "held")
        deploys.release(self.db, self.key, clock=self.clock)
        self.assertEqual(self.control(self.deploy), {"now": False, "request": "superseded"})

    def test_reads_of_a_journal_not_yet_prepared_by_this_code(self):
        self.db.execute("DROP TABLE deploy_controls")
        self.db.commit()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            self.assertEqual(deploys.get(reader, key=self.key, clock=self.clock)["control"], {})
        with closing(sqlite3.connect(":memory:")) as empty:
            self.assertIsNone(deploys.get(empty, id=1, clock=self.clock))


class AuthorisedTest(Store):
    """submit's authorised hook: asked once, before any write, and a revoked turn writes nothing."""

    def tables(self):
        return [self.db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("deploys", "deploy_controls", "runs", "reports", "status")]

    def revoked(self, plan=None, **options):
        calls, before = [], self.tables()
        self.assertIsNone(self.submit(plan, authorised=lambda: calls.append(1) or False, **options))
        self.assertEqual((calls, self.tables()), ([1], before), "asked once, and nothing written")

    def test_a_revoked_turn_writes_nothing(self):
        self.revoked()  # A new row.
        first, key, _ = self.submit()
        deploys.hold(self.db, key, until=1500, clock=self.clock)
        self.time = 1600  # An expired hold: its housekeeping is not written either.
        self.revoked(rollout="rollout-r")  # A rollout claim.
        self.assertEqual(self.db.execute("SELECT state FROM deploys").fetchone(), ("held",))
        self.move(first, S.QUIESCING)
        newer = self.ready(selected("b" * 40))
        self.revoked(newer)  # A supersede request.
        self.move(first, S.FAILED)
        self.revoked(retry=True)  # A reopen.

    def test_an_authorised_turn_proceeds_and_an_exception_rolls_back(self):
        calls = []
        deploy_id, _, reused = self.submit(authorised=lambda: calls.append(1) or True, rollout="rollout-r")
        self.assertEqual((calls, reused, self.get(id=deploy_id)["rollout"]), ([1], False, "rollout-r"))
        self.move(deploy_id, S.FAILED)
        before = self.tables()

        def fails():
            raise RuntimeError("fixture")

        with self.assertRaisesRegex(RuntimeError, "fixture"):
            self.submit(retry=True, authorised=fails)
        self.assertEqual(self.tables(), before, "the reopen rolled back")


class PlanMismatchTest(Store):
    """A rollout submit that would reuse another plan's done deploy for the same key is refused, writing nothing."""

    tables = AuthorisedTest.tables

    def other_plan(self):
        """A second READY plan, of another scope, with the identical selection: the same deploy key."""
        plan = self.plans.create("scope-other", self.plan.selected, {})
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY, selected=self.plan.selected))
        return self.plans.get(plan.id)

    def test_another_plans_done_deploy_is_never_admitted_for_a_rollout(self):
        for claimed in ("rollout-p1", None):
            with self.subTest(claimed=claimed):
                self.setUp()
                first, key, _ = self.submit(rollout=claimed)
                self.move(first, *TO_APPLYING, S.MIGRATING, S.VERIFYING, S.RESUMING, S.DONE)
                other = self.other_plan()
                before, calls = self.tables(), []
                with self.assertRaisesRegex(deploys.PlanMismatch, f"done for plan {self.plan.id}, not plan {other.id}"):
                    self.submit(other, rollout="rollout-p2", authorised=lambda: calls.append(1) or True)
                self.assertEqual((calls, self.tables()), ([], before), "refused before authorising or any write")
                self.assertEqual(self.get(key=key)["rollout"], claimed, "an unclaimed done row stays unclaimed")
                self.assertEqual(self.submit(rollout="rollout-p1")[:2], (first, key), "its own plan still reads it")

    def test_another_plans_deploy_in_any_state_is_never_claimed_or_reopened_for_a_rollout(self):
        for case, states, retry in (("queued", (), False), ("running", (S.QUIESCING,), False),
                                    ("failed, retried", (S.QUIESCING, S.FAILED), True),
                                    ("restored, resubmitted", (*TO_APPLYING, S.RECOVERING, S.RESTORED), False)):
            with self.subTest(case):
                self.setUp()
                first, key, _ = self.submit()  # unclaimed: outside any rollout
                self.move(first, *states)
                other = self.other_plan()
                before, calls = self.tables(), []
                with self.assertRaisesRegex(deploys.PlanMismatch, f"for plan {self.plan.id}, not plan {other.id}"):
                    self.submit(other, rollout="rollout-p2", retry=retry, authorised=lambda: calls.append(1) or True)
                self.assertEqual((calls, self.tables()), ([], before), "refused before authorising or any write")
                self.assertIsNone(self.get(key=key)["rollout"])

    def test_a_submit_outside_a_rollout_is_unchanged(self):
        first, key, _ = self.submit()
        self.move(first, *TO_APPLYING, S.MIGRATING, S.VERIFYING, S.RESUMING, S.DONE)
        self.assertEqual(self.submit(self.other_plan()), (first, key, True))


class TypedRefusalTest(Store):
    """A held release (ReleaseHeld) and another active deploy (DeployActive, with its state) have their own types;
    every other refusal stays a plain DeployRefused. Messages are unchanged and a refusal writes nothing."""

    def dump(self):
        return {name: self.db.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall()
                for name in sorted(tables(self.db))}

    def refused(self, call):
        before = self.dump()
        with self.assertRaises(DeployRefused) as caught:
            call()
        self.assertEqual(self.dump(), before, "a refused submit writes nothing")
        return caught.exception

    def hold_release(self, deploy_id):
        """deploy_id failed, and its release held after HOLD_AFTER failures."""
        self.move(deploy_id, S.FAILED)
        for _ in range(deploys.HOLD_AFTER):
            deploys.release_failure(self.db, digest(self.plan.selected), deploy_id, "fixture", clock=self.clock)

    def test_a_held_release_is_release_held(self):
        deploy_id, _, _ = self.submit()
        self.hold_release(deploy_id)
        error = self.refused(lambda: self.submit(retry=True))
        self.assertIs(type(error), deploys.ReleaseHeld)
        self.assertEqual(str(error), "This release is held after repeated failures; release it first")

    def test_a_held_release_is_reported_before_another_active_deploy(self):
        deploy_id, _, _ = self.submit()
        self.hold_release(deploy_id)
        self.submit(self.ready(selected("b" * 40)))  # Another deploy of this scope is now active.
        self.assertIs(type(self.refused(lambda: self.submit(retry=True))), deploys.ReleaseHeld)

    def test_a_running_deploy_that_cannot_be_superseded_is_deploy_active(self):
        first, _, _ = self.submit()
        newer = self.ready(selected("b" * 40))
        self.move(first, *TO_APPLYING)
        error = self.refused(lambda: self.submit(newer))
        self.assertIs(type(error), deploys.DeployActive)
        self.assertEqual((error.state, str(error)),
                         (S.APPLYING, f"Deploy {first} (fleet) is applying; submit again when it ends"))

    def test_a_held_deploy_refuses_another_scope_as_held(self):
        first, key, _ = self.submit()
        self.assertTrue(deploys.hold(self.db, key, reason="operator", clock=self.clock))
        self.assertEqual(self.state(first), "held")
        error = self.refused(lambda: self.submit(components=["irc"]))
        self.assertIs(type(error), deploys.DeployActive)
        self.assertEqual((error.state, str(error)),
                         (S.HELD, f"Deploy {first} (fleet) is held; submit again when it ends"))

    def test_a_requested_hold_refuses_a_supersede_with_the_running_state(self):
        first, key, _ = self.submit()
        newer = self.ready(selected("b" * 40))
        self.move(first, S.QUIESCING)
        self.assertTrue(deploys.hold(self.db, key, reason="operator", clock=self.clock))
        error = self.refused(lambda: self.submit(newer))
        self.assertIs(type(error), deploys.DeployActive)
        self.assertEqual((error.state, str(error)),
                         (S.QUIESCING, f"Deploy {first} (fleet) is quiescing; submit again when it ends"))

    def test_a_retry_while_another_deploy_is_active_is_deploy_active(self):
        first, _, _ = self.submit()
        newer = self.ready(selected("b" * 40))
        second, _, _ = self.submit(newer)
        self.move(second, S.FAILED)
        self.submit()  # The superseded first reopens and is queued.
        error = self.refused(lambda: self.submit(newer, retry=True))
        self.assertIs(type(error), deploys.DeployActive)
        self.assertEqual((error.state, str(error)),
                         (S.QUEUED, f"Deploy {first} is active; a retry never supersedes it"))

    def test_other_refusals_stay_plain_and_waiting_is_unchanged(self):
        unready = self.ready(selected("c" * 40), make_ready=False)
        error = self.refused(lambda: self.submit(unready))
        self.assertIs(type(error), DeployRefused)
        self.assertEqual(str(error), "A deploy takes a ready plan")
        first, _, _ = self.submit()
        self.move(first, S.QUIESCING)
        with self.assertRaises(DeployRefused) as caught:
            self.submit(self.ready(selected("b" * 40)))
        self.assertIs(type(caught.exception), DeployWaiting)


class ReopenTest(Store):
    def test_a_reopen_resets_every_step_but_migrations_and_clears_the_attempt(self):
        deploy_id, _, _ = self.submit()
        self.move(deploy_id, S.QUIESCING, S.CAPTURING, S.APPLYING, recovery={"dump": "a" * 64})
        for name in ("capture:database", "apply:subspace", "migrate:0001"):
            deploys.step(self.db, deploy_id, name, clock=self.clock)
            deploys.mark_step(self.db, deploy_id, name, "done", {"attempt": 1}, clock=self.clock)
        self.move(deploy_id, S.RECOVERING, S.RESTORED, phase_inputs={"payload": "b" * 64})
        self.submit(retry=True)
        record = self.get(id=deploy_id)
        self.assertEqual((record["recovery"], record["phase_inputs"], record["previous"]), (None, None, None))
        states = dict(self.db.execute("SELECT step, state FROM deploy_steps WHERE deploy=?", (deploy_id,)))
        self.assertEqual(states, {"capture:database": "pending", "apply:subspace": "pending", "migrate:0001": "done"})
        self.move(deploy_id, S.QUIESCING, S.CAPTURING)
        self.assertTrue(deploys.mark_step(self.db, deploy_id, "capture:database", "running", clock=self.clock))

    def test_a_refused_retry_never_claims_the_rollout(self):
        first, _, _ = self.submit()
        self.move(first, S.FAILED)
        newer = self.ready(selected("b" * 40))
        second, _, _ = self.submit(newer)
        with self.assertRaises(DeployRefused):
            self.submit(retry=True, rollout="rollout-r")
        self.assertIsNone(self.get(id=first)["rollout"])
        self.move(second, S.FAILED)
        self.submit(retry=True, rollout="rollout-r")
        self.assertEqual(self.get(id=first)["rollout"], "rollout-r")


class TransitionTest(Store):
    def test_a_step_out_of_deferred_waits_for_its_due_and_phase_inputs_round_trip(self):
        deploy_id, _, _ = self.submit()
        self.move(deploy_id, S.DEFERRED, due=2000, phase_inputs={"payload": "c" * 64})
        with self.assertRaisesRegex(DeployRefused, "backs off until 2000"):
            self.move(deploy_id, S.QUIESCING)
        self.move(deploy_id, S.FAILED)  # Failing is not leaving early.
        self.assertEqual(self.get(id=deploy_id)["phase_inputs"], {"payload": "c" * 64})
        second, _, _ = self.submit(self.ready(selected("b" * 40)))
        self.move(second, S.DEFERRED, due=2000)
        self.time = 2000
        self.move(second, S.QUIESCING)

    def test_components_may_be_any_iterable(self):
        _, key, _ = self.submit(components=(name for name in ("irc", "hub")))
        self.assertEqual(self.get(key=key)["scope"], "shared:hub,irc")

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
        with patch.object(deploys, "printable", side_effect=RuntimeError("fixture")), \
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
