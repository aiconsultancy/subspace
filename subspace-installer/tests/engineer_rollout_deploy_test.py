#!/usr/bin/env python3
"""Exercise the rollout coordinator against stream A's real deploy record (engineer_deploys): fake fleets, each with
its own journal holding the plan store, deploy and rollout tables, sharing one in-memory exchange, with A's executor
simulated by engineer_deploys.transition."""

import copy
from dataclasses import replace
import json
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploys as deploys  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_model import Action, Fault  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_coordinator import Rollouts, Settings, SubmitRefused  # noqa: E402
import engineer_deploy_status as status  # noqa: E402
from engineer_deploy_check import Outcome  # noqa: E402
from engineer_deploy_recheck import Settled, Unsettled  # noqa: E402
from engineer_deploy_scope_verify import Held, Proof, Reason, Request  # noqa: E402
from engineer_rollout_deploy import DeployRecord, Handoff, ProofContext  # noqa: E402
from engineer_rollout_model import REFUSALS  # noqa: E402
from engineer_rollout_fakes import SCOPE, FakePins, MemoryExchange  # noqa: E402
from engineer_rollout_model import RolloutState, TargetState  # noqa: E402

S, D = RolloutState, DeployState
LIB = Path(__file__).resolve().parents[1] / "lib"
SELECTED = {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": commit}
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
    and snapshot use fixtures for simulated fleets; execute() plays A's executor on the queued deploy."""

    def __init__(self, case, name, waves, shared, outcomes=(), standby="fleet-b", running=None):
        self.case, self.name, self.outcomes = case, name, list(outcomes)
        self.db = sqlite3.connect(Path(case.folder.name) / f"{name}.sqlite3")
        case.addCleanup(self.db.close)
        plans = PlanStore(self.db, case.clock)
        plan = plans.create(SCOPE, SELECTED, {"subspace": {"commit": "0" * 40}})
        plans.transition(plan, PlanState.READY, selected=SELECTED)
        self.plan = plans.get(plan.id)
        # A fleet runs a shared component it does not host only as the fixture says: absent, null or old.
        self.running, self.checks = dict(PREVIOUS if running is None else running), {}
        self.shared = {item["component"] for item in shared}
        self.config = {"fleet": name, "components": dict.fromkeys(SELECTED["components"], {}),
                       "shared": {item["component"]: item["host"] for item in shared
                                                 if item["kind"] == "vm"}}
        self.record = DeployRecord(self.config, check_now=self.check_now, check_result=self.check_result,
                                   snapshot=self.snapshot, clock=case.clock, last_check=lambda db: len(self.checks))
        settings = Settings(name, SCOPE, waves, shared, "fleet-a", standby, "#fixture-engineer", 600, 300)
        self.rollouts = Rollouts(self.db, settings, self.record, case.exchange, case.pins, case.clock)
        self.store = self.rollouts.store

    def snapshot(self, db):
        """The fixture's survey, with A's own activeRun and releaseHolds from the real deploy record."""
        real = status.snapshot(db, self.config, clock=self.case.clock)
        return {"fleet": self.name, "components": {name: {"running": commit} for name, commit in self.running.items()},
                "health": {"at": self.case.time, "ok": True, "failing": []},
                "activeRun": real["activeRun"], "releaseHolds": real["releaseHolds"]}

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
            # A fleet deploy changes its fleet-local components; a shared one only its host's shared deploy changes.
            names = ([name for name in SELECTED["components"] if name not in self.shared] if scope == "fleet"
                     else scope.split(":", 1)[1].split(","))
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

    def steps(self):
        """The rollout's reported steps, such as "canary started", leaving out the deploy record's own reports."""
        lines = [line for (line,) in self.db.execute("SELECT message FROM reports ORDER BY run")]
        return [re.match(rf"Engineer #\d+: {re.escape(SCOPE)} ([^;]*);", line)[1] for line in lines
                if re.match(rf"Engineer #\d+: {re.escape(SCOPE)} ", line)]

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

    def fleets(self, waves=WAVES, shared=API, outcomes=None, standby="fleet-b", running=None):
        self.fleet = {name: RealFleet(self, name, waves, shared, (outcomes or {}).get(name, ()), standby,
                                      (running or {}).get(name))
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
    def test_inconsistent_executor_owner_blocks_the_rollout(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        fleet = self.fleets(shared=irc)
        for owner in ("fleet-a", 123):
            fleet["fleet-a"].config["shared"] = {"irc": owner}
            self.round()
            self.assertIsNone(self.document())
            self.assertFalse(self.all_rows("fleet-a"))

    def test_selected_pipeline_cannot_be_applied_as_a_local_component(self):
        pipeline = ({"component": "irc", "kind": "pipeline"},)
        fleet = self.fleets(shared=pipeline)
        self.round()
        self.assertIsNone(self.document())
        self.assertFalse(self.all_rows("fleet-a"))
        for member in fleet.values():
            member.config["shared"] = {"irc": "pipeline"}
        self.round()
        self.assertEqual(self.state(), S.CANARY.value)

    def test_a_shared_component_becoming_local_needs_a_new_fleet_deploy(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc)
        self.run_until(lambda: self.state() == S.DONE.value)
        a = fleet["fleet-a"]
        first = a.target("fleet-a").deploy_key
        self.assertEqual(a.running["irc"], PREVIOUS["irc"])
        for member in fleet.values():
            member.config["shared"] = {}
            member.shared.clear()
            member.rollouts.settings = replace(member.rollouts.settings, shared=())
        a.rollouts.coordinate()
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertNotEqual(a.target("fleet-a").deploy_key, first)
        self.assertEqual(a.running["irc"], SELECTED["components"]["irc"]["commit"])

    def test_the_stored_key_is_the_deploy_records_and_a_hosted_component_has_its_own(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-a"},)
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc)
        self.run_until(lambda: self.state() == S.DONE.value)
        a = fleet["fleet-a"]
        own = deploys.deploy_key("fleet-a", "fleet", DIGEST, excluded={"irc"})
        hosted = deploys.deploy_key("fleet-a", "shared:irc", DIGEST)
        self.assertNotEqual(own, hosted)
        self.assertEqual((a.target("fleet-a").deploy_key, a.target("shared:irc").deploy_key), (own, hosted))
        self.assertEqual(self.all_rows("fleet-a"), [(own, "fleet", 1, "done"), (hosted, "shared:irc", 1, "done")])
        self.assertEqual(self.all_rows("fleet-b"),
                         [(deploys.deploy_key("fleet-b", "fleet", DIGEST, excluded={"irc"}), "fleet", 1, "done")])
        self.quiet()


class SharedTest(Harness):
    def test_non_hosts_never_run_the_shared_component_and_the_host_runs_the_selected_commit(self):
        # irc is selected, as A requires, and hosted by fleet-b, which is not the canary. The canary runs an old irc,
        # fleet-c none: absent, null or old. Neither is ever given one; both pass on their fleet-local commits.
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        old = {name: commit for name, commit in PREVIOUS.items() if name != "irc"}
        for case, other in {"absent": old, "null": {**old, "irc": None}, "old": {**old, "irc": "9" * 40}}.items():
            with self.subTest(case):
                self.setUp()
                fleet = self.fleets(shared=(*API, irc), running={"fleet-a": PREVIOUS, "fleet-c": other})
                self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
                self.pins.merge(1)
                self.run_until(lambda: self.state() == S.DONE.value)
                self.assertEqual(fleet["fleet-a"].running["irc"], PREVIOUS["irc"])
                self.assertEqual(fleet["fleet-c"].running.get("irc", "absent"), other.get("irc", "absent"))
                self.assertEqual(fleet["fleet-b"].running["irc"], SELECTED["components"]["irc"]["commit"])
                self.assertEqual([[row[1] for row in self.all_rows(name)] for name in fleet],
                                 [["fleet"], ["shared:irc", "fleet"], ["fleet"]])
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


class ProofTest(Harness):
    """The winning proof reader: what stream A hands over after one lock-held recheck, on the real deploy record."""

    def drifted(self):
        """A done canary that drifted: its target failed at driftAt, with the old done receipt unchanged."""
        fleet = self.fleets(shared=())
        a = fleet["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        a.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.running.update({name: pin["commit"] for name, pin in SELECTED["components"].items()})
        return a, a.target("fleet-a")

    def request(self, a, target, commit=True):
        """A check requested after the drift and, with commit, settled as A's winning recheck commits it: the result
        A hands over and what that recheck was made for."""
        record = deploys.get(a.db, key=target.deploy_key)
        self.time += 1
        run, check = status.check_now(a.db, clock=self.clock)
        requested = status.check_result(a.db, check)["requested"]
        self.time += 1
        pins = {name: pin["commit"] for name, pin in SELECTED["components"].items()}
        if commit:
            verification = {"at": self.time, "healthy": True, "revisions": pins, "checks": []}
            a.db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=?",
                         (self.time, json.dumps(verification), check))
            a.db.commit()
        proof = Proof(deploy=record["id"], key=record["key"], plan=a.plan.id, digest=DIGEST, check=check, run=run,
                      requested=requested, at=self.time, pins=tuple(sorted(pins.items())))
        rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
        context = ProofContext(rollout.id, rollout.key, record["id"], record["key"], record["attempts"],
                               target.verification["driftAt"], Held(a.plan.id, DIGEST), Request(check, run, requested))
        return Settled(proof), context

    def row(self, a, key):
        cursor = a.db.execute("SELECT * FROM deploys WHERE key=?", (key,))
        return cursor.fetchone()

    def test_a_healthy_survey_never_heals_a_drifted_canary_and_only_the_winning_proof_resumes_it(self):
        a, target = self.drifted()
        done = self.row(a, target.deploy_key)
        for _ in range(5):  # the old receipt is still fresh: a later healthy survey alone heals nothing
            self.round()
        self.assertEqual((self.state(), self.all_rows("fleet-b")), (S.HALTED.value, []))
        settled, context = self.request(a, target)
        refused = [("already", Unsettled(Outcome.ALREADY), context),
                   ("unhealthy", Settled(Reason.UNHEALTHY), context),
                   ("not after its request", Settled(replace(settled.verdict, at=context.request.requested)), context),
                   ("another attempt", settled, context._replace(attempt=context.attempt + 1)),
                   ("another drift", settled, context._replace(drift=context.drift - 1)),
                   ("another plan", settled, context._replace(held=Held(a.plan.id + 1, DIGEST))),
                   ("another check", settled, context._replace(request=context.request._replace(run=0))),
                   ("another rollout key", settled, context._replace(rollout_key="0" * 64)),
                   ("another rollout", settled, context._replace(rollout=context.rollout + 1))]
        for name, result, bound in refused:
            with self.subTest(refused=name):
                self.assertFalse(a.record.accept_proof(a.db, result, bound))
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.row(a, target.deploy_key), done, "the done row is never rewritten")
        self.assertEqual(len(self.all_rows("fleet-a")), 1, "the canary is never deployed again")

    def test_an_uncommitted_check_or_a_withdrawn_plan_is_refused(self):
        a, target = self.drifted()
        settled, context = self.request(a, target, commit=False)
        self.assertFalse(a.record.accept_proof(a.db, settled, context))
        settled, context = self.request(a, target)
        self.assertTrue(a.rollouts.plans.withdraw_ready(a.plan, "deployment reverted"))
        self.assertFalse(a.record.accept_proof(a.db, settled, context))

    def test_a_malformed_check_record_fails_closed_on_acceptance_and_on_use(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        good = a.db.execute("SELECT verification FROM deploy_checks WHERE id=?", (context.request.check,)).fetchone()[0]

        def corrupt(text):
            a.db.execute("UPDATE deploy_checks SET verification=? WHERE id=?", (text, context.request.check))
            a.db.commit()

        malformed = ["[]", "true", '"healthy"', "1", "null", "{not json", "[" * 100000 + "]" * 100000,
                     json.dumps({**json.loads(good), "revisions": []})]
        for text in malformed:
            with self.subTest(check=text[:20]):
                corrupt(text)
                self.assertFalse(a.record.accept_proof(a.db, settled, context))
                corrupt(good)
                self.assertTrue(a.record.accept_proof(a.db, settled, context))
                corrupt(text)
                self.assertIsNone(self.shown(a, target.deploy_key))
                corrupt(good)

    def test_a_non_fleet_done_row_is_refused(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        a.db.execute("UPDATE deploys SET scope='shared:subspace' WHERE id=?", (context.receipt,))
        a.db.commit()
        self.assertFalse(a.record.accept_proof(a.db, settled, context))

    def test_a_canary_healed_by_a_proof_needs_one_again_and_a_survey_heal_takes_none(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
        # As the coordinator heals a canary: the proof's time, keeping the attempt and the drift it answered.
        healed = {"healthy": True, "at": settled.verdict.at, "attempt": context.attempt, "driftAt": context.drift}
        self.assertTrue(a.store.set_target(rollout.id, "fleet-a", TargetState.HEALTHY, TargetState.FAILED,
                                           verification=healed))
        self.assertEqual(self.shown(a, target.deploy_key), settled.verdict.at)
        restarted = DeployRecord(a.config, clock=self.clock)
        self.assertIsNone(self.shown(a, target.deploy_key, restarted), "the old receipt never stands in again")
        self.assertTrue(restarted.accept_proof(a.db, settled, context), "the same attempt and drift take a proof")
        older = settled.verdict.at
        settled, context = self.request(a, target)
        self.assertTrue(restarted.accept_proof(a.db, settled, context))
        a.store.set_target(rollout.id, "fleet-a", TargetState.HEALTHY, TargetState.HEALTHY,
                           verification={**healed, "at": settled.verdict.at})
        stale = DeployRecord(a.config, clock=self.clock)
        self.assertFalse(stale.accept_proof(a.db, Settled(replace(settled.verdict, at=older)), context))
        surveyed = {"healthy": True, "at": settled.verdict.at, "attempt": context.attempt}
        a.db.execute("UPDATE rollout_targets SET verification=? WHERE rollout=? AND target='fleet-a'",
                     (json.dumps(surveyed), rollout.id))
        a.db.commit()
        self.assertFalse(DeployRecord(a.config, clock=self.clock).accept_proof(a.db, settled, context),
                         "a target healed without a drift takes no proof")

    def shown(self, a, key, record=None, consumer=True):
        """The verification time the port publishes for key to the consumer (by default the latest rollout), or None
        when it publishes no run."""
        if consumer is True:
            rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
            consumer = (rollout.id, rollout.key)
        run = (record or a.record).get(a.db, key=key, consumer=consumer)
        return None if run is None else run["verification"]["at"]

    def test_a_proof_lapses_on_expiry_or_restart_and_a_new_check_is_needed(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertIsNone(self.shown(a, target.deploy_key), "a drift-marked canary publishes no old receipt")
        for lapse in ("expiry", "restart"):
            with self.subTest(lapse=lapse):
                self.assertIs(a.record.accept_proof(a.db, settled, context), Handoff.TAKEN)
                self.assertEqual(self.shown(a, target.deploy_key), settled.verdict.at)
                if lapse == "expiry":
                    before = self.time
                    self.time = context.request.requested + a.record.proofs.max_age + 1
                    self.assertIsNone(self.shown(a, target.deploy_key))
                    self.assertFalse(a.record.accept_proof(a.db, settled, context))
                    self.time = before
                else:
                    restarted = DeployRecord(a.config, clock=self.clock)
                    self.assertIsNone(self.shown(a, target.deploy_key, restarted), "a restart keeps no proof")
        self.time = settled.verdict.at - 1
        self.assertFalse(a.record.accept_proof(a.db, settled, context), "never a proof from the future")

    def test_a_later_drift_seen_by_the_ticks_ends_the_proof_of_the_earlier_one(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        running = dict(a.running)
        a.running = dict(PREVIOUS)  # drift again, after the proof, on the same key and attempt
        self.time += 1
        self.round()
        later = a.target("fleet-a")
        self.assertEqual((later.state, later.verification["attempt"]), (TargetState.FAILED, context.attempt))
        # Seen after the proof's check was requested: kept as the cutoff before the proof is shown again.
        self.assertGreater(later.verification["unhealthyAt"], context.request.requested)
        a.running = running  # a healthy survey again: the earlier proof never comes back
        for _ in range(5):
            self.round()
        self.assertEqual((self.state(), self.all_rows("fleet-b")), (S.HALTED.value, []))
        self.assertIsNone(self.shown(a, target.deploy_key))
        self.assertFalse(a.record.accept_proof(a.db, settled, context))
        self.assertFalse(a.record.accept_proof(a.db, settled, context._replace(drift=later.verification["driftAt"])),
                         "a check requested before the later observation does not answer it")

    def test_the_receipt_identity_names_the_done_deploy_and_shows_none_of_its_success(self):
        a, target = self.drifted()
        self.assertIsNone(self.shown(a, target.deploy_key), "the receipt itself is withheld")
        record = deploys.get(a.db, key=target.deploy_key)
        self.assertEqual(a.record.receipt_identity(a.db, target.deploy_key), {
            "key": record["key"], "state": "done", "attempts": record["attempts"], "plan": a.plan.id,
            "scope": "fleet", "at": record["verification"]["at"]})
        self.assertIsNone(a.record.receipt_identity(a.db, "0" * 64))

    def test_another_active_rollout_sharing_the_deploy_key_never_sees_the_proof(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        old = deploys.get(a.db, key=target.deploy_key)["verification"]["at"]
        # A second scope's active rollout of the same plan reuses this fleet's done deploy (the same key).
        other = a.store.create(a.plan.id, "fleet-other", DIGEST, (("fleet-a",), ("fleet-b",)))
        self.assertTrue(a.store.set_target(other.id, "fleet-a", TargetState.STARTED, TargetState.PENDING,
                                           deploy_key=target.deploy_key))
        own = (context.rollout, context.rollout_key)
        self.assertEqual(self.shown(a, target.deploy_key, consumer=own), settled.verdict.at,
                         "its own consumer sees the proof")
        self.assertEqual(self.shown(a, target.deploy_key, consumer=(other.id, other.key)), old,
                         "the other consumer sees only the done receipt")
        self.assertIsNone(self.shown(a, target.deploy_key, consumer=None), "no consumer: no proof, no old receipt")
        self.assertEqual(self.shown(a, target.deploy_key, consumer=(other.id, context.rollout_key)), old)
        drift = {**target.verification}
        self.assertTrue(a.store.set_target(other.id, "fleet-a", TargetState.FAILED, TargetState.STARTED,
                                           verification=drift))
        self.assertIsNone(self.shown(a, target.deploy_key, consumer=(other.id, other.key)),
                          "its own drift withholds the receipt from it")
        self.assertEqual(self.shown(a, target.deploy_key, consumer=own), settled.verdict.at,
                         "the proof stays with its consumer")
        self.assertFalse(a.record.accept_proof(a.db, settled, context._replace(rollout=other.id)))
        # Handed over for the other rollout itself, it is that rollout's own, and the first keeps its own.
        self.assertTrue(a.record.accept_proof(a.db, settled, context._replace(rollout=other.id, rollout_key=other.key)))
        self.assertEqual(self.shown(a, target.deploy_key, consumer=(other.id, other.key)), settled.verdict.at)
        self.assertEqual(self.shown(a, target.deploy_key, consumer=own), settled.verdict.at)

    def test_another_scope_ticking_on_the_same_deploy_record_never_relays_or_releases_on_the_proof(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        receipt = deploys.get(a.db, key=target.deploy_key)["verification"]["at"]
        # The old receipt is too old to pass a canary gate; only the proof (still within its age) is fresh.
        self.time = receipt + 301
        self.assertLess(self.time - context.request.requested, a.record.proofs.max_age)
        # A second scope, active beside the first, with its own ready plan of the same selection on every fleet:
        # normal ticks over the same journals and the same DeployRecord ports, and its own exchange and pins.
        other, exchange, pins = "subspace+other", MemoryExchange(), FakePins()
        ticking = {}
        for name, member in self.fleet.items():
            plans = PlanStore(member.db, self.clock)
            plan = plans.create(other, SELECTED, {"subspace": {"commit": "0" * 40}})
            plans.transition(plan, PlanState.READY, selected=SELECTED)
            settings = Settings(name, other, WAVES, (), "fleet-a", "fleet-b", "#fixture-engineer", 600, 300)
            ticking[name] = Rollouts(member.db, settings, member.record, exchange, pins, self.clock)
        for _ in range(12):
            for name, rollouts in ticking.items():
                rollouts.tick()
                self.fleet[name].execute()
            self.time += 10
            status = exchange.read_status("fleet-a").document or {}
            run = ((status.get("targets") or {}).get("fleet-a") or {}).get("run") or {}
            self.assertNotEqual((run.get("verification") or {}).get("at"), settled.verdict.at,
                                "the other scope never relays the proof")
            self.assertNotIn((exchange.read_rollout(other).document or {}).get("state"),
                             (S.ROLLING.value, S.SHARED.value, S.COMPAT.value, S.DONE.value))
        second = ticking["fleet-a"].store.rollouts("WHERE scope=? ORDER BY id DESC LIMIT 1", other)[0]
        # Its plan is another (a plan has one scope), so the shared deploy is refused before it starts at all; the
        # same-plan consumer binding is covered by the test above.
        self.assertIsNone(ticking["fleet-a"].store.target(second.id, "fleet-a").deploy_key, "never STARTED on it")
        self.assertEqual([len(self.all_rows(name)) for name in ("fleet-b", "fleet-c")], [0, 0], "nobody released")
        self.assertEqual(self.shown(a, target.deploy_key, consumer=(context.rollout, context.rollout_key)),
                         settled.verdict.at, "the proof stays with the rollout it was taken for")

    def restart(self, a):
        a.db.close()
        a.db = sqlite3.connect(Path(self.folder.name) / "fleet-a.sqlite3")
        self.addCleanup(a.db.close)
        a.record = DeployRecord(a.config, snapshot=a.snapshot, clock=self.clock)
        a.rollouts = Rollouts(a.db, a.rollouts.settings, a.record, self.exchange, self.pins, self.clock)
        a.store = a.rollouts.store

    def interrupt_completion(self, accepted=False):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        write = self.exchange.write_rollout
        lost = []

        def interrupt(scope, document, version):
            if document["state"] == S.DONE.value:
                lost.append(document)
                if accepted:
                    self.assertTrue(write(scope, document, version))
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = interrupt
        self.run_until(lambda: lost)
        self.exchange.write_rollout = write
        self.assertEqual(a.store.get(context.rollout).state, S.ROLLING)
        return a, target, context

    def test_cached_member_status_never_extends_a_proof_or_covers_a_later_shared_change(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        self.round()
        rollout = a.store.get(context.rollout)
        status = a.rollouts.fresh("fleet-a", rollout)
        self.assertEqual(status["at"], context.request.requested)
        self.assertGreater(status["health"]["at"], settled.verdict.at)
        # Simulate the holder reading that status before the member sees the shared publication.
        later = replace(rollout, shared_at=settled.verdict.at)
        self.assertEqual(a.rollouts.fleet_verdict(later, "fleet-a", after_shared=True).name, "WAITING")
        self.time = context.request.requested + a.rollouts.settings.stale_seconds + 1
        self.assertTrue(a.rollouts.recent(settled.verdict.at))
        self.assertIsNone(a.rollouts.fresh("fleet-a", rollout))

    def test_member_observes_shared_publication_without_importing_the_lease(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        document = {**self.document(), "sharedAt": settled.verdict.at}
        self.assertIsNone(a.store.get(context.rollout).shared_at)
        member = a.rollouts.member_step(document, WAVES, (), a.plan, a.snapshot(a.db), {})
        self.assertIsNone(member["targets"]["fleet-a"]["run"])
        self.assertEqual(a.store.get(context.rollout).shared_at, document["sharedAt"])
        self.assertIsNone(self.shown(a, target.deploy_key, consumer=(context.rollout, context.rollout_key)))
        newer, bound = self.request(a, a.target("fleet-a"))
        self.assertTrue(a.record.accept_proof(a.db, newer, bound))
        member = a.rollouts.member_step(document, WAVES, (), a.plan, a.snapshot(a.db), {})
        self.assertEqual(member["targets"]["fleet-a"]["run"]["verification"]["at"], newer.verdict.at)

    def test_partial_survey_still_invalidates_a_winning_check_on_known_failure(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        name = next(iter(PREVIOUS))
        for components in ({name: {"running": PREVIOUS[name]}}, {}):
            at = self.time
            a.record._snapshot = lambda db: {"fleet": "fleet-a", "components": components,
                                             "health": {"at": at, "ok": bool(components), "failing": []}}
            self.round()
            self.assertEqual(a.target("fleet-a").verification["unhealthyAt"], at)
        self.assertFalse(a.record.accept_proof(a.db, settled, context))

    def test_lost_status_after_restart_cannot_publish_stale_success(self):
        a, _, _ = self.interrupt_completion()
        self.restart(a)
        with patch.object(self.exchange, "write_status", return_value=False):
            self.round()
        self.assertEqual(self.state(), S.ROLLING.value)

    def test_first_canary_drift_during_rolling_survives_restart(self):
        a = self.fleets(shared=())["fleet-a"]
        self.run_until(lambda: self.state() == S.ROLLING.value)
        current, a.running = a.running, dict(PREVIOUS)
        drift = self.time
        self.round()
        self.assertEqual(a.target("fleet-a").verification.get("driftAt"), drift)
        self.restart(a)
        a.running = current
        for _ in range(6):
            self.round()
        self.assertEqual(self.all_rows("fleet-c"), [])
        newer, bound = self.request(a, a.target("fleet-a"))
        self.assertTrue(a.record.accept_proof(a.db, newer, bound))
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_lost_rolling_ack_reconciles_the_published_result(self):
        a, _, context = self.interrupt_completion(accepted=True)
        self.assertEqual(self.state(), S.DONE.value)
        self.restart(a)
        self.round()
        self.assertEqual(a.store.get(context.rollout).state, S.DONE)
        self.assertEqual(a.steps().count("done"), 1)

    def test_older_local_completion_cannot_republish_the_original_receipt(self):
        a, target, context = self.interrupt_completion()
        self.assertTrue(a.store.transition(a.store.get(context.rollout), S.DONE))
        self.restart(a)
        for _ in range(3):
            self.round()
        self.assertIsNone(self.shown(a, target.deploy_key, consumer=(context.rollout, context.rollout_key)))
        self.assertEqual(self.state(), S.ROLLING.value)

    def test_lost_rolling_completion_needs_a_new_proof_after_restart(self):
        a, _, _ = self.interrupt_completion()
        self.restart(a)
        for _ in range(3):
            self.round()
        self.assertNotEqual(self.state(), S.DONE.value)
        newer, bound = self.request(a, a.target("fleet-a"))
        self.assertTrue(a.record.accept_proof(a.db, newer, bound))
        self.run_until(lambda: self.state() == S.DONE.value)

    def late_failure(self, restart):
        a, target = self.drifted()
        done = self.row(a, target.deploy_key)
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        if restart:
            self.restart(a)
        else:
            a.record.discard_proofs()
        at = settled.verdict.at - 1
        a.record._snapshot = lambda db: {
            "fleet": "fleet-a", "components": {name: {"running": commit} for name, commit in PREVIOUS.items()},
            "health": {"at": at, "ok": True, "failing": []}}
        self.round()
        self.assertEqual(a.target("fleet-a").verification.get("unhealthyAt"), at)
        run = self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"]
        self.assertFalse(run["verification"]["healthy"])
        a.record._snapshot = a.snapshot
        for _ in range(8):
            self.round()
        self.assertEqual(self.all_rows("fleet-c"), [])
        self.assertNotEqual(self.state(), S.DONE.value)
        self.assertFalse(a.record.accept_proof(a.db, settled, context))
        newer, bound = self.request(a, a.target("fleet-a"))
        self.assertTrue(a.record.accept_proof(a.db, newer, bound))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.row(a, target.deploy_key), done)

    def test_late_failure_after_restart(self):
        self.late_failure(True)

    def test_late_failure_after_discard(self):
        self.late_failure(False)

    def test_a_delayed_survey_older_than_the_healing_proof_reopens_nothing(self):
        a, target = self.drifted()
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
        healed = {"healthy": True, "at": settled.verdict.at, "attempt": context.attempt, "driftAt": context.drift}
        self.assertTrue(a.store.set_target(rollout.id, "fleet-a", TargetState.HEALTHY, TargetState.FAILED,
                                           verification=healed))
        a.record.discard_proofs()  # the proof is lost after healing

        def surveyed(at):
            a.record._snapshot = lambda db: {
                "fleet": "fleet-a", "components": {name: {"running": commit} for name, commit in PREVIOUS.items()},
                "health": {"at": at, "ok": True, "failing": []}}

        surveyed(settled.verdict.at - 1)  # other pins, but seen before the proof's own samples
        self.time += 10
        self.round()
        self.assertEqual((a.target("fleet-a").state, a.target("fleet-a").verification),
                         (TargetState.HEALTHY, healed), "a survey older than the proof reopens no drift")
        self.assertIsNone(self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"],
                          "nor is it relayed as one")
        surveyed(self.time)  # a genuinely newer observation of other pins is still a drift, with no proof held
        self.round()
        later = a.target("fleet-a").verification
        self.assertEqual(later, {**healed, "unhealthyAt": self.time - 10}, "kept as the cutoff for any proof")
        run = self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"]
        self.assertEqual((run["verification"]["healthy"], run["verification"]["at"]), (False, self.time - 10))
        self.assertNotEqual(self.state(), S.ROLLING.value)
        self.assertFalse(a.record.accept_proof(a.db, settled, context), "a check requested before it answers nothing")

    def test_delayed_surveys_never_lower_the_negative_cutoff_and_an_earlier_request_never_passes(self):
        a, target = self.drifted()
        record = deploys.get(a.db, key=target.deploy_key)
        self.time += 20
        run, check = status.check_now(a.db, clock=self.clock)  # requested now, settled only at the end
        requested = status.check_result(a.db, check)["requested"]
        pins = {name: pin["commit"] for name, pin in SELECTED["components"].items()}

        def surveyed(running, at):
            a.record._snapshot = lambda db: {
                "fleet": "fleet-a", "components": {name: {"running": commit} for name, commit in running.items()},
                "health": {"at": at, "ok": True, "failing": []}}
            self.round()

        self.time += 10
        surveyed(PREVIOUS, self.time)  # other pins, after the request: the cutoff
        cutoff = a.target("fleet-a").verification["unhealthyAt"]
        self.assertGreater(cutoff, requested)
        surveyed(pins, requested - 5)  # a delayed healthy survey, then a delayed negative, both older than the cutoff
        surveyed(PREVIOUS, requested - 3)
        kept = a.target("fleet-a").verification
        self.assertEqual((kept["driftAt"], kept["unhealthyAt"]), (target.verification["driftAt"], cutoff))
        self.assertNotIn("recovered", kept)
        self.time += 1
        verification = {"at": self.time, "healthy": True, "revisions": pins, "checks": []}
        a.db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=?", (self.time, json.dumps(verification),
                                                                                  check))
        a.db.commit()
        proof = Proof(deploy=record["id"], key=record["key"], plan=a.plan.id, digest=DIGEST, check=check, run=run,
                      requested=requested, at=self.time, pins=tuple(sorted(pins.items())))
        rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
        context = ProofContext(rollout.id, rollout.key, record["id"], record["key"], record["attempts"],
                               kept["driftAt"], Held(a.plan.id, DIGEST), Request(check, run, requested))
        self.assertFalse(a.record.accept_proof(a.db, Settled(proof), context), "requested before the cutoff")

    def test_a_negative_seen_in_the_same_second_as_the_request_ends_the_proof(self):
        a, target = self.drifted()
        record = deploys.get(a.db, key=target.deploy_key)
        self.time += 20
        run, check = status.check_now(a.db, clock=self.clock)
        requested = status.check_result(a.db, check)["requested"]
        pins = {name: pin["commit"] for name, pin in SELECTED["components"].items()}
        self.time += 5
        verification = {"at": self.time, "healthy": True, "revisions": pins, "checks": []}
        a.db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=?", (self.time, json.dumps(verification),
                                                                                  check))
        a.db.commit()
        proof = Proof(deploy=record["id"], key=record["key"], plan=a.plan.id, digest=DIGEST, check=check, run=run,
                      requested=requested, at=self.time, pins=tuple(sorted(pins.items())))
        rollout = a.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
        context = ProofContext(rollout.id, rollout.key, record["id"], record["key"], record["attempts"],
                               target.verification["driftAt"], Held(a.plan.id, DIGEST), Request(check, run, requested))
        self.assertTrue(a.record.accept_proof(a.db, Settled(proof), context))
        for at, running in ((requested - 1, PREVIOUS), (requested, PREVIOUS)):  # older, then the same second
            a.record._snapshot = lambda db, at=at, running=running: {
                "fleet": "fleet-a", "components": {name: {"running": commit} for name, commit in running.items()},
                "health": {"at": at, "ok": True, "failing": []}}
            self.round()
            if at < requested:
                self.assertNotIn("unhealthyAt", a.target("fleet-a").verification, "an older survey fences nothing")
        self.assertEqual(a.target("fleet-a").verification["unhealthyAt"], requested)
        a.record._snapshot = lambda db: a.snapshot(db)
        for _ in range(4):
            self.round()
        self.assertNotIn(self.state(), (S.ROLLING.value, S.DONE.value))
        self.assertEqual(self.all_rows("fleet-b"), [], "no peer is released")
        self.assertFalse(a.record.accept_proof(a.db, Settled(proof), context), "that request is fenced")

    def keyed_upgrade(self, shared, step):
        """fleet-b has a done fleet deploy of another plan with this plan's selection (the same key). This rollout
        reaches step; then both fleet-b's and the coordinator's records of fleet-b are as an older journal left
        them: HEALTHY with that deploy key. (the fleets, fleet-b's done row)"""
        fleet = self.fleets(shared=shared)
        b = fleet["fleet-b"]
        plans = PlanStore(b.db, self.clock)
        old = plans.create("subspace+old", SELECTED, {"subspace": {"commit": "0" * 40}})
        plans.transition(old, PlanState.READY, selected=SELECTED)
        key = deploys.submit(b.db, old.id, DIGEST, config=b.config, clock=self.clock)[1]
        b.execute()
        done = self.row(b, key)
        self.assertEqual(deploys.get(b.db, key=key)["state"], "done")
        self.run_until(step)
        for member in (fleet["fleet-a"], b):
            rollout = member.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
            member.db.execute("UPDATE rollout_targets SET state='healthy', deploy_key=?, verification=? "
                              "WHERE rollout=? AND target='fleet-b'",
                              (key, json.dumps({"healthy": True, "at": self.time, "attempt": 1}), rollout.id))
            member.db.commit()
        return fleet, done, key

    def test_a_standby_importing_a_keyless_healthy_label_never_passes_a_member_keyed_target_without_its_receipt(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-c",), ("fleet-b",)), shared=())
        c = fleet["fleet-c"]
        plans = PlanStore(c.db, self.clock)
        old = plans.create("subspace+old", SELECTED, {"subspace": {"commit": "0" * 40}})
        plans.transition(old, PlanState.READY, selected=SELECTED)
        key = deploys.submit(c.db, old.id, DIGEST, config=c.config, clock=self.clock)[1]
        c.execute()
        done = self.row(c, key)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        # Older journals: fleet-c's member HEALTHY with that key (its receipt withheld, another plan's); the standby's
        # record HEALTHY with no key at all, as a takeover can import it.
        for member, deploy_key in ((c, key), (fleet["fleet-b"], None)):
            rollout = member.store.rollouts("ORDER BY id DESC LIMIT 1")[0]
            member.db.execute("UPDATE rollout_targets SET state='healthy', deploy_key=?, verification=? "
                              "WHERE rollout=? AND target='fleet-c'",
                              (deploy_key, json.dumps({"healthy": True, "at": self.time, "attempt": 1}), rollout.id))
            member.db.commit()
        self.offline.add("fleet-a")
        self.time += 600
        self.run_until(lambda: (self.document().get("lease") or {}).get("holder") == "fleet-b")
        for _ in range(8):  # fleet-c's surveys are healthy; its entry names the key and carries no run
            self.round()
            self.assertEqual((self.state(), self.document()["wave"]), (S.ROLLING.value, 1))
            entry = self.exchange.read_status("fleet-c").document["targets"]["fleet-c"]
            self.assertEqual((entry["key"], entry["run"]), (key, None))
        self.assertEqual(self.all_rows("fleet-b"), [], "the next wave never starts")
        self.assertEqual(self.row(c, key), done, "the receipt is never rewritten")

    def test_an_upgraded_keyed_healthy_target_on_another_plans_receipt_never_passes_rolling(self):
        fleet, done, key = self.keyed_upgrade((), lambda: self.state() == S.ROLLING.value)
        for _ in range(8):  # healthy surveys of the selected pins on fleet-b
            self.round()
            self.assertEqual((self.state(), self.document()["wave"]), (S.ROLLING.value, 1))
        self.assertEqual(self.all_rows("fleet-c"), [], "the next wave never starts")
        self.assertEqual(self.row(fleet["fleet-b"], key), done, "the receipt is never rewritten")

    def test_an_upgraded_keyed_healthy_target_on_another_plans_receipt_never_passes_compatibility(self):
        fleet, done, key = self.keyed_upgrade(API, lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        for _ in range(8):
            self.round()
            self.assertEqual(self.state(), S.COMPAT.value)
        self.assertEqual((self.all_rows("fleet-c"), self.row(fleet["fleet-b"], key)), ([], done))

    def test_a_reused_done_deploy_of_another_ready_plan_releases_nothing_and_says_why(self):
        fleet = self.fleets(shared=())
        a = fleet["fleet-a"]
        self.run_until(lambda: self.state() == S.DONE.value)
        rows = {name: self.all_rows(name) for name in fleet}
        done = self.row(a, deploys.deploy_key("fleet-a", "fleet", DIGEST))
        # A second scope's READY plan of the identical selection: the same fleet deploy keys, other plan ids.
        other, exchange, pins = "subspace+other", MemoryExchange(), FakePins()
        ticking = {}
        for name, member in fleet.items():
            plans = PlanStore(member.db, self.clock)
            plan = plans.create(other, SELECTED, {"subspace": {"commit": "0" * 40}})
            plans.transition(plan, PlanState.READY, selected=SELECTED)
            settings = Settings(name, other, WAVES, (), "fleet-a", "fleet-b", "#fixture-engineer", 600, 300)
            ticking[name] = Rollouts(member.db, settings, member.record, exchange, pins, self.clock)
        for _ in range(10):
            for name, rollouts in ticking.items():
                rollouts.tick()
                fleet[name].execute()
            self.time += 10
            self.assertNotIn((exchange.read_rollout(other).document or {}).get("state"),
                             (S.ROLLING.value, S.SHARED.value, S.COMPAT.value, S.DONE.value))
            run = (((exchange.read_status("fleet-a").document or {}).get("targets") or {}).get("fleet-a") or {})
            self.assertIsNone(run.get("run"), "the other plan's done receipt is never shown")
        second = ticking["fleet-a"].store.rollouts("WHERE scope=? ORDER BY id DESC LIMIT 1", other)[0]
        # A refuses the admission itself (engineer_deploys.PlanMismatch), before any write; the member says why.
        reason = ticking["fleet-a"].refusals(second)["fleet-a"]
        self.assertEqual(reason["code"], "plan-mismatch")
        self.assertIn(f"Deploy {deploys.deploy_key('fleet-a', 'fleet', DIGEST)[:12]} "
                      f"is done for plan {a.plan.id}, not plan {second.plan}", reason["detail"])
        canary = ticking["fleet-a"].store.target(second.id, "fleet-a")
        self.assertEqual((canary.state, canary.deploy_key), (TargetState.PENDING, None), "never STARTED on it")
        self.assertEqual({name: self.all_rows(name) for name in fleet}, rows, "nothing is deployed again")
        self.assertEqual(self.row(a, deploys.deploy_key("fleet-a", "fleet", DIGEST)), done, "the receipt is kept")

    def test_an_open_caller_transaction_is_never_read_and_never_ended(self):
        a, target = self.drifted()
        settled, context = self.request(a, target, commit=False)
        a.db.execute("BEGIN")
        verification = {"at": settled.verdict.at, "healthy": True, "checks": [],
                        "revisions": dict(settled.verdict.pins)}
        a.db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=?",
                     (settled.verdict.at, json.dumps(verification), context.request.check))
        self.assertIs(a.record.accept_proof(a.db, settled, context), Handoff.UNREADABLE)
        self.assertTrue(a.db.in_transaction, "the caller's transaction is left open")
        a.db.rollback()  # the uncommitted settlement never happened
        self.assertIs(a.record.accept_proof(a.db, settled, context), Handoff.REFUSED)
        settled, context = self.request(a, target)
        self.assertTrue(a.record.accept_proof(a.db, settled, context))
        a.db.execute("BEGIN")
        self.assertIsNone(self.shown(a, target.deploy_key), "nothing is shown from inside an open transaction")
        self.assertTrue(a.db.in_transaction)
        a.db.rollback()
        self.assertEqual(self.shown(a, target.deploy_key), settled.verdict.at, "the proof was kept")
        a.record.discard_proofs()
        self.assertIsNone(self.shown(a, target.deploy_key), "ownership lost: no proof")


class WaitTest(Harness):
    def busy(self, fleet, until=D.APPLYING):
        """Another deploy on fleet's VM, of another ready plan, that has got as far as until."""
        other = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace", "commit": "e" * 40}}}
        plans = PlanStore(fleet.db, self.clock)
        plan = plans.create("operator-fix", other, {})
        plans.transition(plan, PlanState.READY, selected=other)
        row, _, _ = deploys.submit(fleet.db, plan.id, digest(other), config=fleet.config, clock=self.clock)
        for state in TO_APPLYING[:TO_APPLYING.index(until) + 1]:
            deploys.transition(fleet.db, row, state, clock=self.clock)
        return row

    def waiting(self, b, code="refused"):
        """fleet-b's target waits: pending, with no deploy of its own, and published as waiting on a refused submit."""
        self.assertEqual((self.state(), b.target("fleet-b").state), (S.ROLLING.value, TargetState.PENDING))
        self.assertEqual(b.rows(), [])
        entry = self.exchange.read_status("fleet-b").document["targets"]["fleet-b"]
        self.assertEqual((entry["state"], entry["key"], entry["run"], entry["refused"]["code"]),
                         ("pending", None, None, code))

    def test_a_refused_submit_waits_while_another_deploy_applies_then_submits_once(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        b = fleet["fleet-b"]
        operator = self.busy(b)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(3):
            self.round()
        self.waiting(b, "busy")
        with self.assertRaises(deploys.DeployRefused):
            deploys.submit(b.db, b.plan.id, DIGEST, config=b.config, clock=self.clock)
        for state in (D.MIGRATING, D.VERIFYING, D.RESUMING, D.DONE):
            deploys.transition(b.db, operator, state, clock=self.clock)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([scope for _, scope, _, _ in self.all_rows("fleet-b")], ["fleet", "fleet"])
        self.assertEqual(len(b.rows()), 1)

    def test_a_waiting_submit_whose_supersede_is_requested_submits_once_the_request_is_honoured(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        b = fleet["fleet-b"]
        operator = self.busy(b, until=D.CAPTURING)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(3):
            self.round()
        self.waiting(b, "waiting")
        self.assertEqual(deploys.get(b.db, id=operator, clock=self.clock)["control"].get("request"),
                         D.SUPERSEDED.value, "DeployWaiting: the supersede request was committed")
        deploys.transition(b.db, operator, D.SUPERSEDED, clock=self.clock)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([state for _, _, _, state in self.all_rows("fleet-b")], ["superseded", "done"])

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
        self.waiting(b, "release-held")
        self.assertEqual(self.all_rows("fleet-b"), [])
        deploys.release(b.db, clock=self.clock)
        self.run_until(lambda: self.all_rows("fleet-b"))
        self.assertEqual(self.all_rows("fleet-b")[0][3], D.DEFERRED.value, "a release keeps its back-off")
        self.time += deploys.BACKOFF[-1]
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.all_rows("fleet-b")[0][2:], (1, "done"))


class RefusalTest(Harness):
    """A refused submit on the real deploy record: reported once with its code, still waiting, and never published
    as A's text. An unsupported target (SUB-175 to-do 61) is admitted and fails instead, which halts and reports."""

    def waiting_steps(self, fleet):
        return [step for step in fleet.steps() if step.startswith("waiting: submit")]

    def test_a_held_release_is_reported_once_as_held_then_finishes_once_released(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        for _ in range(deploys.HOLD_AFTER):
            deploys.release_failure(b.db, DIGEST, clock=self.clock)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(300 // 10 + 40):
            self.round()
        self.assertEqual(self.waiting_steps(a), ["waiting: submit release-held on fleet-b"], "one report")
        self.assertEqual((self.state(), b.target("fleet-b").state, b.rows()),
                         (S.ROLLING.value, TargetState.PENDING, []))
        published = json.dumps([document for document, _ in self.exchange.files.values()])
        self.assertNotIn("held after repeated failures", published, "A's text never leaves the fleet")
        kept = b.rollouts.refusals(b.store.rollouts("ORDER BY id DESC LIMIT 1")[0])["fleet-b"]
        self.assertIn("held after repeated failures", kept["detail"])
        deploys.release(b.db, clock=self.clock)
        self.time += deploys.BACKOFF[-1]
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.waiting_steps(a), ["waiting: submit release-held on fleet-b"], "and no more")
        self.assertEqual(self.all_rows("fleet-b")[0][2:], (1, "done"))

    def test_a_backing_off_release_is_admitted_deferred_and_never_described_as_held(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        deploys.release_failure(b.db, DIGEST, clock=self.clock)
        self.run_until(lambda: self.all_rows("fleet-b"))
        for _ in range(40):
            self.round()
            self.assertNotIn("refused", self.exchange.read_status("fleet-b").document["targets"]["fleet-b"])
        self.assertEqual(self.waiting_steps(a), [])

    def other_deploy(self, b, scope, until=(), hold=False):
        """Another deploy on fleet-b, of an operator's plan: its fleet scope, or fleet-b's own irc (another scope),
        moved as far as the states in until, and held if asked. Its key."""
        other = {"components": {"irc": {"repository": "https://github.com/example-oss/irc", "commit": "e" * 40}}}
        if scope == "fleet":
            other = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace",
                                                 "commit": "e" * 40}}}
        plans = PlanStore(b.db, self.clock)
        plan = plans.create("operator-fix", other, {})
        plans.transition(plan, PlanState.READY, selected=other)
        b.config["shared"] = {"irc": "fleet-b"} if scope != "fleet" else {}
        row, key, _ = deploys.submit(b.db, plan.id, digest(other), components=None if scope == "fleet" else ["irc"],
                                     config=b.config, clock=self.clock)
        b.config["shared"] = {}
        for state in until:
            deploys.transition(b.db, row, state, clock=self.clock)
        if hold:
            self.assertTrue(deploys.hold(b.db, key, clock=self.clock))
        return key

    def refusal(self, b, **options):
        """The code fleet-b's port gives for a submit of its plan, or None if it is admitted."""
        try:
            b.record.submit(b.db, b.plan.id, DIGEST, **options)
        except SubmitRefused as refused:
            self.assertIn(refused.code, REFUSALS)
            return refused.code
        return None

    def test_each_refusal_type_gives_its_code(self):
        cases = {
            "waiting": lambda b: self.other_deploy(b, "fleet", (D.QUIESCING, D.CAPTURING)),
            "release-held": lambda b: [deploys.release_failure(b.db, DIGEST, clock=self.clock)
                                       for _ in range(deploys.HOLD_AFTER)],
            "active-held, another scope held": lambda b: self.other_deploy(b, "irc", hold=True),
            "busy, another scope running": lambda b: self.other_deploy(b, "irc", (D.QUIESCING,)),
            "busy, a hold requested but not reached": lambda b: self.other_deploy(b, "fleet", (D.QUIESCING,),
                                                                                  hold=True),
        }
        for case, cause in cases.items():
            with self.subTest(case):
                self.setUp()
                b = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())["fleet-b"]
                cause(b)
                self.assertEqual(self.refusal(b), case.split(",")[0])
        self.setUp()
        b = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())["fleet-b"]
        first, _, _ = deploys.submit(b.db, b.plan.id, DIGEST, config=b.config, clock=self.clock)
        deploys.transition(b.db, first, D.FAILED, clock=self.clock)
        self.other_deploy(b, "irc", (D.QUIESCING,))
        self.assertEqual(self.refusal(b, retry=True), "busy", "a retry while another deploy is active")
        self.setUp()
        b = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())["fleet-b"]
        plans = PlanStore(b.db, self.clock)
        older = plans.create("subspace+older", SELECTED, {"subspace": {"commit": "0" * 40}})
        plans.transition(older, PlanState.READY, selected=SELECTED)
        done, _, _ = deploys.submit(b.db, older.id, DIGEST, config=b.config, clock=self.clock)
        for state in FINISH["done"]:
            deploys.transition(b.db, done, state, clock=self.clock)
        self.assertEqual(self.refusal(b, rollout="rollout-r"), "plan-mismatch")

    def test_the_code_never_depends_on_the_snapshot(self):
        for snapshot in ("no active run", "another release's hold", "none at all"):
            for cause in ("active-held", "release-held"):
                with self.subTest(snapshot=snapshot, cause=cause):
                    self.setUp()
                    fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
                    b = fleet["fleet-b"]
                    if cause == "active-held":
                        self.other_deploy(b, "irc", hold=True)
                    else:
                        for _ in range(deploys.HOLD_AFTER):
                            deploys.release_failure(b.db, DIGEST, clock=self.clock)
                    survey = b.snapshot
                    extra = {"no active run": {"activeRun": None, "releaseHolds": []},
                             "another release's hold": {"activeRun": None, "releaseHolds": [
                                 {"targetDigest": "0" * 64, "failures": deploys.HOLD_AFTER, "nextAllowed": 0}]},
                             "none at all": None}[snapshot]
                    b.rollouts.deploy._snapshot = lambda db, survey=survey, extra=extra: (
                        {key: value for key, value in survey(db).items() if key not in ("activeRun", "releaseHolds")}
                        if extra is None else {**survey(db), **extra})
                    self.run_until(lambda: self.state() == S.ROLLING.value)
                    self.round()
                    entry = self.exchange.read_status("fleet-b").document["targets"]["fleet-b"]
                    self.assertEqual(entry["refused"]["code"], cause)

    def test_a_cause_that_really_changes_is_reported_as_it_now_is(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        key = self.other_deploy(b, "irc", (D.QUIESCING,))  # another scope, still running
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(40):
            self.round()
        self.assertEqual(self.waiting_steps(a), ["waiting: submit busy on fleet-b"])
        self.assertTrue(deploys.hold(b.db, key, clock=self.clock))  # an operator asks for a hold: still running
        for _ in range(3):
            self.round()
        self.assertEqual(self.waiting_steps(a), ["waiting: submit busy on fleet-b"], "nothing new to say")
        row = deploys.get(b.db, key=key, clock=self.clock)["id"]
        deploys.transition(b.db, row, D.HELD, clock=self.clock)  # A reaches the hold at its next safe point
        self.round()
        self.round()
        self.assertEqual(self.waiting_steps(a), ["waiting: submit busy on fleet-b",
                                                 "waiting: submit active-held on fleet-b"], "at once, once")
        for _ in range(10):
            self.round()
        self.assertEqual(len(self.waiting_steps(a)), 2)
        deploys.release(b.db, key, clock=self.clock)  # released: it runs and ends, and the submit follows
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(len(self.waiting_steps(a)), 2)

    def test_a_held_active_deploy_of_another_scope_is_reported_as_held_and_the_submit_follows_its_release(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        other = {"components": {"irc": {"repository": "https://github.com/example-oss/irc", "commit": "e" * 40}}}
        plans = PlanStore(b.db, self.clock)
        plan = plans.create("operator-fix", other, {})
        plans.transition(plan, PlanState.READY, selected=other)
        b.config["shared"] = {"irc": "fleet-b"}  # an operator's deploy of fleet-b's own irc: another scope
        _, key, _ = deploys.submit(b.db, plan.id, digest(other), components=["irc"], config=b.config,
                                   clock=self.clock)
        b.config["shared"] = {}
        self.assertTrue(deploys.hold(b.db, key, clock=self.clock))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(40):
            self.round()
        self.assertEqual(self.exchange.read_status("fleet-b").document["targets"]["fleet-b"]["refused"]["code"],
                         "active-held")
        lines = [line for (line,) in a.db.execute("SELECT message FROM reports ORDER BY run")
                 if "waiting: submit" in line]
        self.assertEqual(len(lines), 1)
        self.assertIn("waiting: submit active-held on fleet-b", lines[0])
        self.assertIn("release the hold on the active deploy", lines[0])
        self.assertEqual((self.state(), b.target("fleet-b").state), (S.ROLLING.value, TargetState.PENDING))
        deploys.release(b.db, key, clock=self.clock)  # it runs and ends; then the submit is accepted
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([row[3] for row in self.all_rows("fleet-b")], ["done", "done"])

    def test_an_unsupported_target_admitted_then_failed_halts_and_reports_the_rollout(self):
        for start in (D.QUEUED, D.DEFERRED):
            with self.subTest(start=start.value):
                self.setUp()
                fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
                a, b = fleet["fleet-a"], fleet["fleet-b"]
                if start is D.DEFERRED:
                    deploys.release_failure(b.db, DIGEST, clock=self.clock)
                # As A will end it (to-do 61): admitted, then failed from where it started, nothing paused.
                row, _, _ = deploys.submit(b.db, b.plan.id, DIGEST, config=b.config, clock=self.clock)
                self.assertEqual(deploys.get(b.db, id=row, clock=self.clock)["state"], start.value)
                deploys.transition(b.db, row, D.FAILED, clock=self.clock)
                b.outcomes = []
                self.run_until(lambda: self.state() == S.HALTED.value)
                self.assertEqual(self.document()["haltedIn"], S.ROLLING.value)
                self.assertIn("rolling halted on fleet-b", a.steps())
                self.assertEqual(self.waiting_steps(a), [])
                self.assertEqual([row[3] for row in self.all_rows("fleet-b")], ["failed"], "no other deploy")


class CompatRequestTest(Harness):
    """The compatibility step counts only a check A made after this fleet first saw the step, proved by A's check
    run numbers, not a clock: A joins a pending check, whose inputs it collects after that check's own request. On
    A's real check record."""

    def real_checks(self, fleet, behind=0):
        """fleet's port with A's real check_now, check reader and last_check, its own clock behind by behind."""
        clock = lambda: self.time - behind  # noqa: E731
        fleet.record = DeployRecord(fleet.config, snapshot=fleet.snapshot, clock=clock)
        fleet.rollouts = Rollouts(fleet.db, fleet.rollouts.settings, fleet.record, self.exchange, self.pins, clock)
        fleet.store = fleet.rollouts.store

    def settle(self, fleet, healthy, behind=0):
        """A settles every pending check now on the fleet's own clock, its revisions what fleet runs."""
        at = self.time - behind
        verification = {"at": at, "healthy": healthy, "revisions": dict(fleet.running), "checks": []}
        fleet.db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE verification IS NULL",
                         (at, json.dumps(verification)))
        fleet.db.commit()

    def checks(self, fleet):
        return fleet.db.execute("SELECT count(*) FROM deploy_checks").fetchone()[0]

    def to_compat_with_an_old_check(self, behind=0):
        """A rollout in compatibility on fleet-b, with a check A had pending since before the shared deploy."""
        fleet = self.fleets()
        b = fleet["fleet-b"]
        self.real_checks(b, behind)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        status.check_now(b.db, clock=self.clock)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        self.seen_at = self.time
        self.round()  # the step is seen; A joins the old check, which is not kept
        self.assertEqual(self.checks(b), 1, "joined")
        return b

    def held_in_compat(self, rounds=3):
        for _ in range(rounds):
            self.round()
            self.assertIsNone(self.exchange.read_status("fleet-b").document.get("checkNow"), "never published")
            self.assertEqual(self.state(), S.COMPAT.value, "it neither passes nor halts the step")

    def test_a_joined_check_from_before_the_shared_deploy_never_counts_and_the_next_one_does(self):
        for old in (True, False):  # the old check settles healthy, or failed
            with self.subTest(old_healthy=old):
                self.setUp()
                b = self.to_compat_with_an_old_check()
                self.time += 5
                self.settle(b, old)
                self.held_in_compat()
                self.assertEqual(self.checks(b), 2, "one new check is requested")
                self.settle(b, True)
                self.run_until(lambda: self.state() == S.ROLLING.value)
                self.assertEqual(self.checks(b), 2, "no loop")

    def test_an_old_check_that_ends_while_deferred_never_counts_after_the_resume(self):
        for old in (True, False):
            with self.subTest(old_healthy=old):
                self.setUp()
                b = self.to_compat_with_an_old_check()
                self.exchange.set_controls(SCOPE, {"defer": True})
                self.run_until(lambda: self.state() == S.DEFERRED.value)
                self.time += 5
                self.settle(b, old)  # it ends while deferred, after the shared deploy
                self.assertGreater(self.time, self.document()["sharedAt"])
                for _ in range(3):
                    self.round()
                    self.assertIsNone(self.exchange.read_status("fleet-b").document.get("checkNow"))
                self.exchange.set_controls(SCOPE, {"defer": False})
                self.run_until(lambda: self.state() == S.COMPAT.value)
                self.held_in_compat()
                self.assertEqual(self.checks(b), 2, "one new check, which alone decides")
                self.settle(b, True)
                self.run_until(lambda: self.state() == S.ROLLING.value)
                self.assertEqual(self.checks(b), 2)

    def test_a_clock_set_back_after_the_step_was_seen_never_lets_an_old_check_count(self):
        # The step is seen while A has a check pending from before the shared deploy; the fleet's clock is then set
        # back to between the shared deploy and that moment, and the old check ends after the shared deploy. Run
        # numbers, not the clock, decide: the old check never counts, and a new one does with the clock still behind.
        b = self.to_compat_with_an_old_check()
        shared_at, seen_at = self.document()["sharedAt"], self.seen_at
        self.time += 1
        behind = self.time - (shared_at + seen_at + 1) // 2  # reset to between the shared deploy and the step
        self.real_checks(b, behind=behind)
        self.assertTrue(shared_at < self.time - behind < seen_at, (shared_at, self.time - behind, seen_at))
        self.settle(b, True, behind)
        self.held_in_compat(rounds=1)
        self.assertEqual(self.checks(b), 2)
        requested = b.db.execute("SELECT requested FROM deploy_checks ORDER BY id DESC").fetchone()[0]
        self.assertLess(requested, seen_at, "the new check is requested with the clock still behind")
        self.settle(b, True, behind)
        self.run_until(lambda: self.state() == S.ROLLING.value)  # and it counts

    def test_the_ordinary_step_makes_exactly_one_check(self):
        fleet = self.fleets()
        b = fleet["fleet-b"]
        self.real_checks(b)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        self.run_until(lambda: self.checks(b))
        self.settle(b, True)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        self.assertEqual(self.checks(b), 1)

    def test_a_withdrawn_started_run_at_the_top_never_lets_a_later_check_fall_below_an_earlier_one(self):
        fleet = self.fleets()
        b = fleet["fleet-b"]
        self.real_checks(b)
        document = {"state": S.COMPAT.value, "key": "k", "sharedAt": self.time - 5}
        early, _ = status.check_now(b.db, clock=self.clock)  # made before the step is seen
        self.settle(b, True)
        b.rollouts.compat_check(document, TargetState.HEALTHY.value, {})  # the step is seen; nothing is asked
        journal = Journal(b.db, self.clock)
        started = journal.begin(Fault("fixture", "failed", "fixture cause", Action.RESTART), [])
        journal.withdraw(started)  # the only runs row ever deleted: its number is reused
        self.time += 1
        later, _ = status.check_now(b.db, clock=self.clock)
        self.assertEqual(later, started.id, "the withdrawn run's number was reused")
        earlier = [run for (run,) in b.db.execute("SELECT run FROM deploy_checks WHERE run != ?", (later,))]
        self.assertTrue(earlier and all(later > run for run in earlier), "still above every earlier check")
        for run, counts in ((later, True), (early, False)):
            with self.subTest(run=run):
                status_ = b.rollouts.compat_check(document, TargetState.PENDING.value,
                                                  {"fleet": "fleet-b", "rollout": "k", "checkRun": run})
                self.assertEqual(status_["checkRun"] == run, counts)

    def test_last_check_is_the_highest_check_run_or_zero(self):
        record = DeployRecord({"fleet": "fleet-a"}, clock=self.clock)
        empty = sqlite3.connect(":memory:")
        self.addCleanup(empty.close)
        self.assertEqual(record.last_check(empty), 0, "no table yet")
        a = self.fleets()["fleet-a"]
        self.assertEqual(record.last_check(a.db), 0, "no check")
        first, _ = status.check_now(a.db, clock=self.clock)
        self.assertEqual(record.last_check(a.db), first, "a pending check")
        self.settle(a, True)
        self.time += 1
        second, _ = status.check_now(a.db, clock=self.clock)
        self.assertGreater(second, first)
        self.assertEqual(record.last_check(a.db), second, "after an ended one")


class AdmissionTest(Harness):
    def test_a_revoked_turn_submits_nothing_and_is_asked_before_the_submit(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a = fleet["fleet-a"]
        asked = []
        self.assertIsNone(a.record.submit(a.db, a.plan.id, DIGEST, authorised=lambda: asked.append(1) or False))
        self.assertEqual((asked, self.all_rows("fleet-a")), ([1], []))
        _, key, reused = a.record.submit(a.db, a.plan.id, DIGEST, authorised=lambda: True)
        self.assertEqual((key, reused), (deploys.deploy_key("fleet-a", "fleet", DIGEST), False))

    def test_the_turn_check_moves_into_the_deploy_records_admission_when_it_takes_one(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, real, seen = fleet["fleet-a"], deploys.submit, []

        def admitting(*args, authorised=None, **kwargs):
            seen.append(authorised)
            return None if not authorised() else real(*args, **kwargs)

        asked = []

        def check():
            asked.append(1)
            return False

        with patch.object(deploys, "submit", admitting):
            self.assertIsNone(a.record.submit(a.db, a.plan.id, DIGEST, authorised=check))
        self.assertEqual((seen, asked, self.all_rows("fleet-a")), ([check], [1], []), "asked once, inside admission")

    def test_a_turn_revoked_between_the_decision_and_admission_admits_nothing(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a = fleet["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        submit, decided = a.record.submit, []

        def deferring(*args, **kwargs):
            decided.append(1)
            self.exchange.set_controls(SCOPE, {"defer": True})
            return submit(*args, **kwargs)

        with patch.object(a.record, "submit", deferring):
            a.rollouts.take_part()
        self.assertEqual((decided, self.all_rows("fleet-a"), a.target("fleet-a").state),
                         ([1], [], TargetState.PENDING))


class Losing:
    """A fleet's view of the exchange whose next write of one kind, when when(document) holds, loses its
    compare-and-swap: another writer moves the document first, with the same content."""

    def __init__(self, exchange, kind, when):
        self.exchange, self.kind, self.when, self.lost = exchange, kind, when, 0

    def __getattr__(self, name):
        return getattr(self.exchange, name)

    def write_rollout(self, scope, document, version):
        return self.write("rollout", scope, document, version)

    def write_status(self, fleet, status, version):
        return self.write("status", fleet, status, version)

    def write(self, kind, name, document, version):
        write, read = getattr(self.exchange, f"write_{kind}"), getattr(self.exchange, f"read_{kind}")
        if kind == self.kind and not self.lost and self.when(document):
            self.lost += 1
            assert write(name, read(name).document, version)
        return write(name, document, version)


class ReportTest(Harness):
    def losing(self, fleet, kind, when):
        fleet.rollouts.exchange = Losing(self.exchange, kind, when)
        return fleet.rollouts.exchange

    def test_a_transition_whose_publication_lost_is_reported_once_when_it_is_published(self):
        fleet = self.fleets(shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        lost = [self.losing(a, "rollout", lambda document: document["state"] == S.CANARY_VERIFY.value),
                self.losing(b, "status", lambda status: "targets" in status)]
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([view.lost for view in lost], [1, 1])
        self.assertEqual(a.steps(), ["canary started", "canary-verify", "rolling", "rolling", "done"])
        self.assertEqual((b.steps(), fleet["fleet-c"].steps()), ([], []), "members report no steps")
        self.quiet()

    def test_a_lost_final_publication_reports_drift_before_completion(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(), standby=None)
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        view = self.losing(a, "rollout", lambda document: document["state"] == S.DONE.value)
        real = view.write

        def drifting(kind, name, document, version):
            lost = view.lost
            written = real(kind, name, document, version)
            if view.lost > lost:
                b.running = dict(PREVIOUS)  # drift before the next tick
            return written

        view.write = drifting
        self.run_until(lambda: view.lost)
        self.assertEqual(a.store.rollouts("ORDER BY id DESC LIMIT 1")[0].state, S.ROLLING, "completion waits for publication")
        self.assertEqual(a.steps(), ["canary started", "canary-verify", "rolling"], "done is not reported unpublished")
        for _ in range(6):
            self.round()
        halted = ["canary started", "canary-verify", "rolling", "rolling halted on a check"]
        self.assertEqual((self.state(), a.steps()), (S.HALTED.value, halted),
                         "no stale or repeated report")
        b.running = {name: entry["commit"] for name, entry in SELECTED["components"].items()}
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(a.steps(), [*halted, "resumed after repair", "done"])
        self.quiet()


class WiringTest(Harness):
    def test_default_port_uses_the_run_not_the_check_id(self):
        fleet = self.fleets()["fleet-a"]
        record = DeployRecord(fleet.config, clock=self.clock)
        db = fleet.db
        first, check = record.check_now(db)
        db.execute("UPDATE deploy_checks SET verification='{}' WHERE id=?", (check,))
        db.execute("INSERT INTO deploy_checks (requested, run, verification) VALUES (1, -1, '{}')")
        db.commit()
        run, check = record.check_now(db)
        self.assertNotEqual(run, check)
        self.assertEqual(record.get(db, id=run)["state"], "queued")
        self.assertIsNone(record.get(db, id=run+100))
        db.execute("""UPDATE deploy_checks SET verification='{"healthy":true}' WHERE id=?""", (check,))
        db.commit()
        self.assertEqual(record.get(db, id=run), {"state": "done", "verification": {"healthy": True},
                                                  "requested": self.time})
        self.assertEqual(record.get(db, id=first)["verification"], {})
        self.assertEqual(record.snapshot(db)["fleet"], "fleet-a")

    def test_a_check_keeps_the_time_a_admitted_it_through_coalescing_and_settlement(self):
        fleet = self.fleets()["fleet-a"]
        record = DeployRecord(fleet.config, clock=self.clock)
        db = fleet.db
        admitted = self.time
        run, check = record.check_now(db)
        self.time += 120
        self.assertEqual(record.check_now(db), (run, check), "a pending check is coalesced, not admitted again")
        self.assertEqual(record.get(db, id=run), {"state": "queued", "verification": None, "requested": admitted})
        self.time += 60
        verification = {"at": self.time, "healthy": True, "revisions": {}, "checks": []}
        db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=?",
                   (self.time, json.dumps(verification), check))
        db.commit()
        done = record.get(db, id=run)
        self.assertEqual(done, {"state": "done", "verification": verification, "requested": admitted})
        self.assertNotEqual(done["requested"], done["verification"]["at"])
        self.assertIsNone(record.get(db, id=run + 100))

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
