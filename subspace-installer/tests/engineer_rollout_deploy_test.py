#!/usr/bin/env python3
"""Exercise the rollout coordinator against stream A's real deploy record (engineer_deploys): fake fleets, each with
its own journal holding the plan store, deploy and rollout tables, sharing one in-memory exchange, with A's executor
simulated by engineer_deploys.transition."""

import copy
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploys as deploys  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_coordinator import Rollouts, Settings  # noqa: E402
from engineer_rollout_deploy import DeployRecord  # noqa: E402
from engineer_rollout_fakes import SCOPE, FakePins, MemoryExchange  # noqa: E402
from engineer_rollout_model import RolloutState, TargetState  # noqa: E402

S, D = RolloutState, DeployState
LIB = Path(__file__).resolve().parents[1] / "lib"
SELECTED = {"components": {name: {"repository": f"example-oss/{name}", "commit": commit}
                           for name, commit in (("subspace", "a" * 40), ("stargate", "b" * 40), ("irc", "c" * 40))}}
DIGEST = digest(SELECTED)
PREVIOUS = {"subspace": "0" * 40, "stargate": "1" * 40, "irc": "2" * 40}
WAVES = (("fleet-a",), ("fleet-b",), ("fleet-c",))
API = ({"component": "api", "kind": "pipeline"},)
TO_APPLYING = (D.QUIESCING, D.CAPTURING, D.APPLYING)
FINISH = {"done": (*TO_APPLYING, D.MIGRATING, D.VERIFYING, D.RESUMING, D.DONE),
          "restored": (*TO_APPLYING, D.RECOVERING, D.RESTORED)}


class RealFleet:
    """A fleet with its own journal, a ready plan and stream A's real deploy record behind DeployRecord. check-now
    and snapshot, not on main yet, are fixtures; execute() plays A's executor on the queued deploy."""

    def __init__(self, case, name, waves, shared, outcomes=()):
        self.case, self.name, self.outcomes = case, name, list(outcomes)
        self.db = sqlite3.connect(Path(case.folder.name) / f"{name}.sqlite3")
        case.addCleanup(self.db.close)
        plans = PlanStore(self.db, case.clock)
        plan = plans.create(SCOPE, SELECTED, {"subspace": {"commit": "0" * 40}})
        plans.transition(plan, PlanState.READY, selected=SELECTED)
        self.plan = plans.get(plan.id)
        self.running, self.checks = dict(PREVIOUS), {}
        self.config = {"fleet": name, "shared": {item["component"]: item["host"] for item in shared
                                                 if item["kind"] == "vm"}}
        self.record = DeployRecord(self.config, check_now=self.check_now, check_result=self.check_result,
                                   snapshot=self.snapshot, clock=case.clock)
        settings = Settings(name, SCOPE, waves, shared, "fleet-a", "fleet-b", "#fixture-engineer", 600, 300)
        self.rollouts = Rollouts(self.db, settings, self.record, case.exchange, case.pins, case.clock)
        self.store = self.rollouts.store

    def snapshot(self, db):
        return {"fleet": self.name, "components": {name: {"running": commit} for name, commit in self.running.items()},
                "health": {"at": self.case.time, "ok": True, "failing": []}}

    def check_now(self, db):
        number = len(self.checks) + 1
        self.checks[number] = {"state": "queued", "verification": None}
        return number, f"result-{number}"

    def check_result(self, db, run_id):
        run = self.checks.get(run_id)
        if run is not None and run["state"] == "queued":
            run.update(state="done", verification={"at": self.case.time, "healthy": True,
                                                   "revisions": dict(self.running), "checks": []})
        return copy.deepcopy(run)

    def execute(self):
        """A's executor: start the queued deploy, or a deferred one once due, and end it with the next outcome."""
        deploy = deploys.active(self.db)
        if deploy is None or deploy["state"] not in (D.QUEUED.value, D.DEFERRED.value):
            return
        if deploy["state"] == D.DEFERRED.value:
            if deploy["due"] > self.case.time:
                return
            deploys.transition(self.db, deploy["id"], D.QUEUED, clock=self.case.clock)
        outcome = self.outcomes.pop(0) if self.outcomes else "done"
        scope = deploy["scope"]
        if outcome == "done":
            names = SELECTED["components"] if scope == "fleet" else scope.split(":", 1)[1].split(",")
            self.running.update({name: SELECTED["components"][name]["commit"] for name in names})
        for state in FINISH[outcome][:-1]:
            deploys.transition(self.db, deploy["id"], state, clock=self.case.clock)
        verification = {"at": self.case.time, "healthy": outcome == "done", "revisions": dict(self.running),
                        "checks": [{"name": "api", "ok": outcome == "done"}]}
        deploys.transition(self.db, deploy["id"], FINISH[outcome][-1], clock=self.case.clock,
                           verification=verification)

    def rows(self):
        return deploys.runs_for_rollout(self.db, self.case.document()["key"]) if self.case.document() else []

    def reports(self):
        return self.db.execute("SELECT count(*) FROM reports").fetchone()[0]

    def target(self, name):
        return self.store.target(self.store.rollouts("ORDER BY id DESC LIMIT 1")[0].id, name)


class Harness(unittest.TestCase):
    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.time = 10_000
        self.exchange, self.pins = MemoryExchange(), FakePins()
        self.offline = set()

    def clock(self):
        return self.time

    def fleets(self, waves=WAVES, shared=API, outcomes=None):
        self.fleet = {name: RealFleet(self, name, waves, shared, (outcomes or {}).get(name, ()))
                      for wave in waves for name in wave}
        return self.fleet

    def round(self):
        for name, fleet in self.fleet.items():
            if name not in self.offline:
                fleet.rollouts.tick()
                fleet.execute()
        self.time += 10

    def run_until(self, done, limit=60):
        for _ in range(limit):
            if done():
                return
            self.round()
        self.fail("the rollout did not get there")

    def document(self):
        return self.exchange.read_rollout(SCOPE).document

    def state(self):
        return (self.document() or {}).get("state")

    def all_rows(self, name):
        return self.fleet[name].db.execute("SELECT key, scope, attempts, state FROM deploys ORDER BY id").fetchall()

    def quiet(self, rounds=8):
        def seen():
            return (self.exchange.read_rollout(SCOPE), {name: self.all_rows(name) for name in self.fleet},
                    self.pins.opened, sum(fleet.reports() for fleet in self.fleet.values()))
        before = seen()
        for _ in range(rounds):
            self.round()
        self.assertEqual(seen(), before)


class KeyTest(Harness):
    def test_the_stored_key_is_the_deploy_records_and_a_hosted_component_has_its_own(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-a"},)
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc)
        self.run_until(lambda: self.state() == S.DONE.value)
        a = fleet["fleet-a"]
        own, hosted = deploys.deploy_key("fleet-a", "fleet", DIGEST), deploys.deploy_key("fleet-a", "shared:irc",
                                                                                          DIGEST)
        self.assertNotEqual(own, hosted)
        self.assertEqual((a.target("fleet-a").deploy_key, a.target("shared:irc").deploy_key), (own, hosted))
        self.assertEqual(self.all_rows("fleet-a"), [(own, "fleet", 1, "done"), (hosted, "shared:irc", 1, "done")])
        self.assertEqual(self.all_rows("fleet-b"),
                         [(deploys.deploy_key("fleet-b", "fleet", DIGEST), "fleet", 1, "done")])
        self.quiet()


class AcceptanceTest(Harness):
    def test_a_failed_canary_on_the_real_record_resumes_after_a_retry_on_the_same_row(self):
        fleet = self.fleets(outcomes={"fleet-a": ["restored", "done"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        a = fleet["fleet-a"]
        self.assertEqual(self.all_rows("fleet-a"), [(deploys.deploy_key("fleet-a", "fleet", DIGEST), "fleet", 1,
                                                     "restored")])
        self.assertEqual((self.all_rows("fleet-b"), self.all_rows("fleet-c"), self.pins.opened), ([], [], 0))
        self.quiet(4)  # halted stays halted: the coordinator never retries for the operator

        row, key, reused = deploys.submit(a.db, a.plan.id, DIGEST, retry=True, config=a.config, clock=self.clock)
        self.assertTrue(reused)
        self.assertEqual(deploys.get(a.db, key=key)["attempts"], 2)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.all_rows("fleet-a"), [(key, "fleet", 2, "done")])
        self.assertEqual([len(self.all_rows(name)) for name in fleet], [1, 1, 1])
        self.assertEqual([row["rollout"] for row in a.rows()], [self.document()["key"]])
        self.assertEqual(self.pins.opened, 1)
        self.quiet()


class WaitTest(Harness):
    def busy(self, fleet):
        """Another deploy on fleet's VM, of another ready plan, that has started applying."""
        other = {"components": {"subspace": {"repository": "example-oss/subspace", "commit": "e" * 40}}}
        plans = PlanStore(fleet.db, self.clock)
        plan = plans.create("operator-fix", other, {})
        plans.transition(plan, PlanState.READY, selected=other)
        row, _, _ = deploys.submit(fleet.db, plan.id, digest(other), config=fleet.config, clock=self.clock)
        for state in TO_APPLYING:
            deploys.transition(fleet.db, row, state, clock=self.clock)
        return row

    def test_a_refused_submit_waits_while_another_deploy_applies_then_submits_once(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        b = fleet["fleet-b"]
        operator = self.busy(b)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(3):
            self.round()
        status = self.exchange.read_status("fleet-b").document
        self.assertEqual(status["targets"]["fleet-b"]["state"], TargetState.PENDING.value)
        self.assertIs(status["targets"]["fleet-b"]["busy"], True)
        self.assertEqual(len(self.all_rows("fleet-b")), 1, "only the operator's deploy")
        self.assertEqual(self.state(), S.ROLLING.value)
        for state in (D.MIGRATING, D.VERIFYING, D.RESUMING, D.DONE):
            deploys.transition(b.db, operator, state, clock=self.clock)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([scope for _, scope, _, _ in self.all_rows("fleet-b")], ["fleet", "fleet"])
        self.assertEqual(len(b.rows()), 1)
        self.assertNotIn("busy", self.exchange.read_status("fleet-b").document["targets"]["fleet-b"])

    def test_a_backed_off_release_is_waited_for_not_failed(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        deploys.release_failure(fleet["fleet-b"].db, DIGEST, clock=self.clock)  # one earlier failure: back off
        self.run_until(lambda: self.all_rows("fleet-b"))
        self.assertEqual(self.all_rows("fleet-b")[0][3], D.DEFERRED.value)
        for _ in range(5):
            self.round()
        self.assertEqual(self.state(), S.ROLLING.value)
        self.assertEqual(fleet["fleet-b"].target("fleet-b").state, TargetState.STARTED)
        self.time += 3600
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.all_rows("fleet-b")[0][2:], (1, "done"))

    def test_a_held_release_is_waited_for_until_it_is_released(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        b = fleet["fleet-b"]
        for _ in range(deploys.HOLD_AFTER):
            deploys.release_failure(b.db, DIGEST, clock=self.clock)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(4):
            self.round()
        self.assertEqual((self.state(), b.target("fleet-b").state), (S.ROLLING.value, TargetState.PENDING))
        self.assertEqual(self.all_rows("fleet-b"), [])
        self.assertIs(self.exchange.read_status("fleet-b").document["targets"]["fleet-b"]["busy"], True)
        deploys.release(b.db, clock=self.clock)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.all_rows("fleet-b")[0][2:], (1, "done"))


class WiringTest(unittest.TestCase):
    def test_check_now_and_snapshot_have_no_default_yet(self):
        with self.assertRaisesRegex(ValueError, "check_now, check_result, snapshot"):
            DeployRecord({"fleet": "fleet-a"})
        with self.assertRaisesRegex(ValueError, "^DeployRecord needs snapshot"):
            DeployRecord({"fleet": "fleet-a"}, check_now=print, check_result=print)

    def test_nothing_installs_or_renders_the_rollout_modules(self):
        listed = (LIB / "payload.list").read_text()
        install = (LIB / "engineer_install.py").read_text()
        for module in ("engineer_rollout_deploy", "engineer_rollout_coordinator", "engineer_rollout_git",
                       "engineer_rollout_exchange", "engineer_rollouts.py"):
            with self.subTest(module=module):
                self.assertNotIn(module, listed)
                self.assertNotIn(module, install)


if __name__ == "__main__":
    unittest.main()
