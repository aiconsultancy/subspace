#!/usr/bin/env python3
"""Exercise the rollout coordinator end to end: fake fleets, each with its own journal and stream A, sharing one
in-memory exchange and pins pull request store (acceptance check 3 of SUB-175)."""

import copy
import json
from dataclasses import replace
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploys import DeployRefused  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_coordinator import (Rollouts, Settings, SubmitRefused, Verdict, accepted, gate,  # noqa: E402
                                          owned)
from engineer_rollout_fakes import PREVIOUS, SCOPE, TARGET, FakeDeploy, FakePins, MemoryExchange  # noqa: E402
from engineer_rollout_exchange import INVALID, Read, Unavailable  # noqa: E402
from engineer_rollout_model import FINAL, REFUSALS, Role, RolloutState, TargetState  # noqa: E402
from engineer_rollout_publish import published_status  # noqa: E402
from engineer_rollouts import Target, rollout_key  # noqa: E402

S = RolloutState
SELECTED = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace", "commit": "a" * 40},
                           "stargate": {"repository": "https://github.com/example-oss/stargate", "commit": "b" * 40}}}
DIGEST = digest(SELECTED)
# A plan that also selects the shared vm component irc, as A requires before any fleet deploys it (derive_scope).
WITH_IRC = {"components": {**SELECTED["components"], "irc": {"repository": "https://github.com/example-oss/irc", "commit": "c" * 40}}}
WAVES = (("fleet-a",), ("fleet-b",), ("fleet-c",))
API = ({"component": "api", "kind": "pipeline"},)
LEASE, STALE = 600, 300


class Fleet:
    """One fake fleet: its journal with a ready plan, its stream A and its Rollouts."""

    def __init__(self, case, name, waves, shared, coordinator, standby, outcomes=(), owned=(), running=PREVIOUS,
                 check_delay=0, selected=SELECTED):
        self.name = name
        self.db = sqlite3.connect(Path(case.folder.name) / f"{name}.sqlite3")
        case.addCleanup(self.db.close)
        plans = PlanStore(self.db, case.clock)
        plan = plans.create(SCOPE, selected, {"subspace": {"commit": "0" * 40}})
        plans.transition(plan, PlanState.READY, selected=selected)
        self.plan = plans.get(plan.id)
        self.deploy = FakeDeploy(name, outcomes, owned=owned, running=running, clock=case.clock,
                                 check_delay=check_delay, selected=selected)
        settings = Settings(name, SCOPE, waves, shared, coordinator, standby, "#fixture-engineer", LEASE, STALE)
        self.rollouts = Rollouts(self.db, settings, self.deploy, case.exchange, case.pins, case.clock)
        self.store = self.rollouts.store

    def reports(self):
        return self.db.execute("SELECT count(*) FROM reports").fetchone()[0]

    def local(self):
        return self.store.active(SCOPE) or self.store.rollouts("ORDER BY id DESC LIMIT 1")[0]


class Rollout(unittest.TestCase):
    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.time = 10_000
        self.exchange, self.pins = MemoryExchange(), FakePins()
        self.offline = set()

    def clock(self):
        return self.time

    def fleets(self, waves=WAVES, shared=API, coordinator="fleet-a", standby="fleet-b", outcomes=None, owned=None,
               running=None, check_delay=0, selected=SELECTED):
        names = [name for wave in waves for name in wave]
        self.fleet = {name: Fleet(self, name, waves, shared, coordinator, standby, (outcomes or {}).get(name, ()),
                                  (owned or {}).get(name, ()), (running or {}).get(name, PREVIOUS), check_delay,
                                  selected)
                      for name in names}
        return self.fleet

    def round(self):
        for name, fleet in self.fleet.items():
            if name not in self.offline:
                fleet.rollouts.tick()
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

    def submits(self, name):
        return self.fleet[name].deploy.submitted()

    def quiet(self, rounds=10):
        """Everything that would show a change: the document and its version, submits, pins and reports."""
        before = (self.exchange.read_rollout(SCOPE), {n: list(f.deploy.calls) for n, f in self.fleet.items()},
                  self.pins.opened, sum(f.reports() for f in self.fleet.values()))
        for _ in range(rounds):
            self.round()
        after = (self.exchange.read_rollout(SCOPE),
                 {n: [c for c in f.deploy.calls] for n, f in self.fleet.items()},
                 self.pins.opened, sum(f.reports() for f in self.fleet.values()))
        self.assertEqual(after, before)


class AcceptanceTest(Rollout):
    def test_a_failed_canary_leaves_the_others_untouched_and_resumes_after_a_retry_without_duplicates(self):
        fleet = self.fleets(outcomes={"fleet-a": ["restored", "done"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        document = self.document()
        self.assertEqual(document["haltedIn"], S.CANARY.value)
        self.assertEqual({name: document["targets"][name] for name in ("fleet-b", "fleet-c", "shared:api")},
                         dict.fromkeys(("fleet-b", "fleet-c", "shared:api"), TargetState.PENDING.value))
        self.assertEqual((fleet["fleet-b"].deploy.calls, fleet["fleet-c"].deploy.calls, self.pins.opened), ([], [], 0))
        self.quiet(5)  # halted stays halted: no retry is made for the operator

        # The repair: a retry on the same key, which A reopens as the same row with one more attempt.
        a = fleet["fleet-a"]
        _, key, reused = a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.assertTrue(reused)
        self.assertEqual(a.store.target(a.local().id, "fleet-a").deploy_key, key)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)

        self.assertEqual(self.pins.opened, 1, "the shared service is deployed once")
        self.assertEqual(self.submits("fleet-a"), [("submit", False), ("submit", True)])
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")), ([("submit", False)], [("submit", False)]))
        self.assertEqual([len(f.deploy.deploys()) for f in fleet.values()], [1, 1, 1])
        for name in ("fleet-b", "fleet-c"):  # compat checks each fleet still behind, once
            self.assertEqual(fleet[name].deploy.calls.count(("check-now", False)), 1)
        self.assertNotIn(("check-now", False), fleet["fleet-a"].deploy.calls)
        self.assertEqual(set(self.document()["targets"].values()), {TargetState.HEALTHY.value})
        self.assertGreater(self.document()["sharedAt"], 0)
        self.quiet()  # a rerun is a no-op

    def test_a_canary_hosting_a_vm_component_deploys_it_under_its_own_key_once(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-a"},)
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc, owned={"fleet-a": ("irc",)},
                            selected=WITH_IRC)
        self.run_until(lambda: self.state() == S.DONE.value)
        a = fleet["fleet-a"].deploy
        self.assertEqual(a.components, [None, ["irc"]])
        self.assertEqual(sorted(row["scope"] for row in a.deploys()), ["fleet", "shared:irc"])
        self.assertEqual(len({row["key"] for row in a.deploys()}), 2)
        self.assertEqual(self.submits("fleet-b"), [("submit", False)])
        with self.assertRaises(SubmitRefused):
            fleet["fleet-b"].deploy.submit(None, 1, digest(WITH_IRC), components=["irc"])
        self.assertEqual(self.submits("fleet-b"), [("submit", False)])
        self.quiet()

    def test_only_the_selected_and_hosted_components_leave_a_fleet(self):
        # Two fleets: a canary hosting irc, then a fleet still behind that checks compatibility after the pins pull.
        # Each also observes a component no plan selects and no rollout shares; it never reaches the exchange.
        irc = {"component": "irc", "kind": "vm", "host": "fleet-a"}
        unselected = {"cache": "e" * 40}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(*API, irc), owned={"fleet-a": ("irc",)},
                            selected=WITH_IRC,
                            running={name: {**PREVIOUS, **unselected} for name in ("fleet-a", "fleet-b")})
        for f in fleet.values():
            f.deploy.target.update(unselected)  # still observed after each fleet's own deploy
        written, write = [], self.exchange.write_status

        def record(name, status, version):
            written.append(copy.deepcopy(status))
            return write(name, status, version)

        self.exchange.write_status = record
        self.round()  # the coordinator takes part before any rollout document: no trusted plan, so no component
        self.assertEqual((written[0]["fleet"], written[0]["components"]), ("fleet-a", {}))
        self.assertNotIn("rollout", written[0])
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)

        selected = set(WITH_IRC["components"])
        for status in written:
            mine = selected | ({"irc"} if status["fleet"] == "fleet-a" else set())
            self.assertLessEqual(set(status["components"]), mine)
            for name, entry in (status.get("targets") or {}).items():
                revisions = ((entry["run"] or {}).get("verification") or {}).get("revisions", {})
                self.assertLessEqual(set(revisions), {"irc"} if name == "shared:irc" else selected - {"irc"}, name)
            self.assertLessEqual(set((status.get("checkNow") or {}).get("revisions", {})), selected - {"irc"})
        relayed = [status for status in written if status.get("checkNow")]
        self.assertTrue(relayed and all(status["checkNow"]["revisions"] for status in relayed))
        hosted = [status["targets"]["shared:irc"]["run"]["verification"]["revisions"] for status in written
                  if ((status.get("targets") or {}).get("shared:irc") or {}).get("run")]
        self.assertEqual(hosted[-1], {"irc": WITH_IRC["components"]["irc"]["commit"]})
        last = [status for status in written if status["fleet"] == "fleet-a"][-1]
        self.assertEqual(set(last["components"]), selected | {"irc"})
        self.assertEqual(fleet["fleet-b"].deploy.calls.count(("check-now", False)), 1)
        for f in fleet.values():  # stream A still observes it; only publication drops it
            self.assertIn("cache", f.deploy.snapshot(None)["components"])

    def test_a_shared_component_this_fleet_was_not_given_to_host_is_not_published(self):
        # The rollout document names fleet-b as irc's host, but fleet-b's own settings share nothing.
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        b = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(irc,), owned={"fleet-b": ("irc",)},
                        selected=WITH_IRC, running={"fleet-b": {**PREVIOUS, "irc": "c" * 40}})["fleet-b"]
        from dataclasses import replace
        self.run_until(lambda: self.document() is not None)
        b.rollouts.settings = replace(b.rollouts.settings, shared=())
        b.rollouts.take_part()
        status = self.exchange.read_status("fleet-b").document
        self.assertEqual(status["rollout"], self.document()["key"])
        self.assertIn(irc, self.document()["shared"])
        self.assertNotIn("shared:irc", status["targets"])

    def test_a_shared_deploy_is_refused_unless_owned_and_selected_without_a_write(self):
        # A's derive_scope: refused before authorised is asked, and nothing recorded.
        cases = {"owned but not selected": (SELECTED, ("irc",)),
                 "selected but not owned": (WITH_IRC, ())}
        for case, (selected, owned) in cases.items():
            with self.subTest(case):
                b = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(), owned={"fleet-b": owned},
                                selected=selected)["fleet-b"]
                asked = []
                for db in (b.db, None):  # the journal's ready plan, then its explicit equivalent
                    with self.assertRaises(SubmitRefused):
                        b.deploy.submit(db, b.plan.id, digest(selected), components=["irc"],
                                        authorised=lambda: asked.append(True) or True)
                    with self.assertRaises(DeployRefused):  # the reason, as A gives it
                        b.deploy.admitted(db, b.plan.id, ["irc"])
                self.assertEqual((asked, b.deploy.calls, b.deploy.components, b.deploy.rows), ([], [], [], {}))
                self.assertNotIn("irc", b.deploy.running)
        admitted = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(), owned={"fleet-b": ("irc",)},
                               selected=WITH_IRC)["fleet-b"].deploy
        admitted.submit(None, 1, digest(WITH_IRC), components=["irc"])
        self.assertEqual(admitted.running["irc"], WITH_IRC["components"]["irc"]["commit"])

    def test_a_fleet_already_running_the_target_is_never_submitted(self):
        self.fleets(shared=(), running={"fleet-c": TARGET})
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.submits("fleet-c"), [])
        self.assertEqual(self.document()["targets"]["fleet-c"], TargetState.HEALTHY.value)

    def test_a_misfiled_compatibility_result_cannot_be_republished_as_our_own(self):
        member = self.fleets(check_delay=2)["fleet-b"]
        document = {"state": S.COMPAT.value, "key": "same", "sharedAt": self.time - 1}
        foreign = {"fleet": "fleet-c", "rollout": "same", "checkRun": 999,
                   "checkNow": {"at": self.time, "healthy": True}}
        status = member.rollouts.compat_check(document, TargetState.PENDING.value, foreign)
        self.assertIsNone(status["checkNow"])
        self.assertNotEqual(status["checkRun"], 999)
        self.assertEqual(member.deploy.calls.count(("check-now", False)), 1)

    def test_repaired_compatibility_is_checked_again_after_a_failed_result_expires(self):
        fleet = self.fleets()
        b = fleet["fleet-b"].deploy
        b.compatible = False
        self.run_until(lambda: self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.submits("fleet-b"), [])
        b.compatible = True
        self.time += STALE + 1
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(b.calls.count(("check-now", False)), 2)

    def test_pipeline_pr_contains_all_shared_pins_from_the_first_call(self):
        self.fleets(shared=(*API, {"component": "irc", "kind": "pipeline"}))
        original = self.pins.open_or_find

        def publish(key, components, selected, authorised):
            self.assertEqual(components, ["api", "irc"])
            return original(key, components, selected, authorised)

        self.pins.open_or_find = publish
        self.run_until(lambda: self.pins.opened)
        self.assertEqual(self.pins.opened, 1)

    def test_a_pending_check_holds_compat_until_it_ends_and_is_never_asked_twice(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), check_delay=2)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.exchange.read_status("fleet-b").document.get("checkRun") is not None)
        status = self.exchange.read_status("fleet-b").document
        self.assertIsNone(status["checkNow"], "admitted, not yet a result")
        self.assertEqual(self.state(), S.COMPAT.value)
        self.round()
        self.assertEqual(self.state(), S.COMPAT.value, "the check is still pending")
        self.run_until(lambda: self.state() == S.DONE.value)
        b = fleet["fleet-b"].deploy
        self.assertEqual(b.calls.count(("check-now", False)), 1)
        check = self.exchange.read_status("fleet-b").document["checkNow"]
        self.assertGreater(check["at"], self.document()["sharedAt"])
        self.assertEqual(sorted(check), ["at", "checks", "healthy", "revisions"])

    def test_a_pipeline_component_needs_a_pins_port(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        settings = Settings("fleet-a", SCOPE, WAVES, API, "fleet-a")
        with self.assertRaisesRegex(ValueError, "pins pull request port"):
            Rollouts(db, settings, FakeDeploy("fleet-a"), self.exchange, pins=None, clock=self.clock)
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        Rollouts(db, Settings("fleet-a", SCOPE, WAVES, irc, "fleet-a"), FakeDeploy("fleet-a"), self.exchange,
                 pins=None, clock=self.clock)

    def test_held_with_a_decision_halts(self):
        self.fleets(outcomes={"fleet-a": ["held-decision"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")), ([], []))

    def test_controls_defer_and_resume_the_rollout(self):
        fleet = self.fleets()
        self.exchange.set_controls(SCOPE, {"defer": True})
        self.run_until(lambda: self.state() == S.DEFERRED.value)
        self.quiet(5)
        self.assertEqual(self.submits("fleet-a"), [])
        self.exchange.set_controls(SCOPE, {"defer": False})
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([len(f.deploy.submitted()) for f in fleet.values()], [1, 1, 1])


class LeaseTest(Rollout):
    def test_standby_losing_the_lease_cannot_open_a_pipeline_pr(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.time += LEASE
        self.exchange.write_rollout = lambda *_: False
        fleet["fleet-b"].rollouts.coordinate()
        self.assertEqual(self.pins.opened, 0)

    def test_a_reused_healthy_run_does_not_pass_for_a_different_installation(self):
        a = self.fleets()["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        for _ in range(10):
            self.round()
        self.assertEqual(self.pins.opened, 0)
        self.assertEqual(self.submits("fleet-b"), [])

        self.assertEqual(self.state(), S.HALTED.value)

        a.deploy.running = dict(TARGET)
        # A healthy survey within the old receipt's freshness never heals the drifted canary on its own.
        for _ in range(5):
            self.round()
        self.assertEqual((self.state(), self.pins.opened, self.submits("fleet-b")), (S.HALTED.value, 0, []))
        # Only the done receipt proved again after the drift, as the port shows a winning check, releases it.
        receipt = a.deploy.rows[a.store.target(a.local().id, "fleet-a").deploy_key]
        receipt["verification"] = {**receipt["verification"], "at": self.time}
        self.run_until(lambda: self.pins.opened)

    def drifted_canary(self):
        """fleet-a's done canary drifted and is running its plan's pins again: (fleet, its done receipt)."""
        a = self.fleets()["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.deploy.running = dict(TARGET)
        return a, a.deploy.rows[a.store.target(a.local().id, "fleet-a").deploy_key]

    def assert_still_drifted(self, a):
        for _ in range(5):
            self.round()
        self.assertEqual((self.state(), self.pins.opened, self.submits("fleet-b")), (S.HALTED.value, 0, []))
        self.assertIs(a.store.target(a.local().id, "fleet-a").state, TargetState.FAILED, "the drift is kept")

    def test_a_drifted_canary_does_not_heal_on_a_proved_receipt_with_other_pins(self):
        a, receipt = self.drifted_canary()
        revisions = receipt["verification"]["revisions"]
        wrong = {**revisions, next(iter(revisions)): "c" * 40}
        receipt["verification"] = {**receipt["verification"], "at": self.time, "revisions": wrong}
        self.assert_still_drifted(a)
        receipt["verification"] = {**receipt["verification"], "at": self.time, "revisions": revisions}
        self.run_until(lambda: self.pins.opened)

    def test_a_drifted_canary_does_not_heal_when_its_published_key_is_another(self):
        a, receipt = self.drifted_canary()
        write = self.exchange.write_status

        def other_key(fleet, status, version):
            if fleet == "fleet-a" and "fleet-a" in (status.get("targets") or {}):
                status = copy.deepcopy(status)
                status["targets"]["fleet-a"]["key"] = "f" * 64
            return write(fleet, status, version)

        self.exchange.write_status = other_key
        receipt["verification"] = {**receipt["verification"], "at": self.time}
        self.assert_still_drifted(a)
        self.exchange.write_status = write
        receipt["verification"] = {**receipt["verification"], "at": self.time}
        self.run_until(lambda: self.pins.opened)

    def test_withdrawal_during_pins_lookup_preserves_rollout_and_canary_receipt(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.SHARED.value)
        before = self.exchange.read_rollout(SCOPE)
        receipt = a.store.target(a.local().id, "fleet-a")
        original = self.pins.open_or_find

        def delayed(*args):
            self.assertTrue(a.rollouts.plans.withdraw_ready(a.plan, "deployment reverted"))
            return original(*args)

        self.pins.open_or_find = delayed
        a.rollouts.coordinate()
        self.round()
        self.assertEqual(self.pins.opened, 0)
        self.assertEqual(self.exchange.read_rollout(SCOPE), before)
        self.assertEqual(a.store.target(a.local().id, "fleet-a"), receipt)
        self.assertFalse(self.submits("fleet-b"))

    def test_withdrawal_before_turn_blocks_even_an_identical_reselection(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        before = self.exchange.read_rollout(SCOPE)
        plans = a.rollouts.plans
        self.assertTrue(plans.withdraw_ready(a.plan, "deployment reverted"))
        replacement = plans.create(SCOPE, {"revision": "new"}, a.plan.base)
        plans.transition(replacement, PlanState.READY, selected=a.plan.selected)
        self.round()
        self.assertFalse(self.submits("fleet-a"))
        self.assertEqual(self.exchange.read_rollout(SCOPE), before)
        self.assertEqual(a.local().plan, a.plan.id)

    def test_lease_expiring_during_pins_lookup_cannot_authorise_a_write(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.SHARED.value)
        original = self.pins.open_or_find

        def delayed(*args):
            self.time += LEASE
            return original(*args)

        self.pins.open_or_find = delayed
        a.rollouts.coordinate()
        self.assertEqual(self.pins.opened, 0)

    def test_unmerged_pins_can_recover_but_merge_alone_is_not_deployment(self):
        self.fleets()
        self.run_until(lambda: self.pins.opened)
        self.pins.close(1)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.pins.deployed = lambda *_: None
        self.pins.merge(1)
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)
        self.pins.deployed = lambda *_: True
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.pins.opened, 1)

    def test_takeover_retains_failed_attempt_until_positive_repair_evidence(self):
        fleet = self.fleets(outcomes={"fleet-a": ["failed"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.round()
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)
        b = fleet["fleet-b"]
        target = b.store.target(b.local().id, "fleet-a")
        self.assertEqual((target.state, target.verification["attempt"]), (TargetState.FAILED, 1))
        self.assertEqual(self.pins.opened, 0)

    def test_crash_between_lease_claim_and_adoption_replays_the_halt(self):
        from unittest.mock import patch
        fleet = self.fleets(outcomes={"fleet-a": ["failed"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.add("fleet-a")
        self.time += LEASE
        b = fleet["fleet-b"]
        with patch.object(b.rollouts, "rollout_for", side_effect=RuntimeError("crash")):
            with self.assertRaisesRegex(RuntimeError, "crash"):
                b.rollouts.coordinate()
        self.assertTrue(self.document()["lease"]["adopting"])
        b.rollouts.coordinate()
        self.assertNotIn("adopting", self.document()["lease"])
        self.assertEqual(b.local().state, S.HALTED)
        self.assertEqual(b.store.target(b.local().id, "fleet-a").state, TargetState.FAILED)

    def test_a_replaced_turn_before_admission_is_discarded(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        doc = self.document()
        stale = {**doc, "lease": {**doc["lease"], "expires": self.time}}
        result = a.rollouts.member_step(stale, *a.rollouts.trusted(stale), a.deploy.snapshot(a.db), {})
        self.assertEqual(result, {})
        self.assertEqual(self.submits("fleet-a"), [])

    def test_skipped_shared_vm_cannot_release_the_pipeline(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        a = self.fleets(shared=(*API, irc), owned={"fleet-b": ("irc",)}, selected=WITH_IRC)["fleet-a"]
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.offline.add("fleet-b")
        self.assertTrue(a.store.set_target(a.local().id, "shared:irc", TargetState.SKIPPED, TargetState.PENDING))
        self.assertEqual(a.rollouts.shared_verdict(a.local(), irc), Verdict.FAILED)
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)

    def test_returning_holder_obtains_shared_vm_attempt_from_host(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        fleet = self.fleets(shared=irc, owned={"fleet-b": ("irc",)}, selected=WITH_IRC)
        self.run_until(lambda: self.state() == S.SHARED.value)
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        b.rollouts.take_part()
        name = "shared:irc"
        key = b.store.target(b.local().id, name).deploy_key
        a.store.set_target(a.local().id, name, TargetState.STARTED, TargetState.PENDING, deploy_key=key)
        document = self.document()
        document["targets"][name] = TargetState.HEALTHY.value
        adopted = a.rollouts.rollout_for(document, adopt=True)
        a.rollouts.shared_verdict(adopted, irc[0])
        self.assertEqual(a.store.target(adopted.id, name).verification["attempt"], 1)

    def test_repaired_shared_drift_releases_an_unstarted_host(self):
        shared = ({"component": "irc", "kind": "vm", "host": "fleet-b"},
                  {"component": "api", "kind": "vm", "host": "fleet-c"})
        selected = {"components": {**WITH_IRC["components"],
                                   "api": {"repository": "https://github.com/example-oss/api", "commit": "f" * 40}}}
        fleet = self.fleets(shared=shared, owned={"fleet-b": ("irc",), "fleet-c": ("api",)}, selected=selected)
        self.offline.add("fleet-c")
        self.run_until(lambda: self.document() and self.document()["targets"]["shared:irc"] == "healthy")
        host = fleet["fleet-b"].deploy
        revision = host.running.pop("irc")
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.clear()
        self.round()
        self.assertEqual(self.submits("fleet-c"), [])
        host.running["irc"] = revision
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_a_failed_host_blocks_the_pipeline_even_when_the_pipeline_is_listed_first(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        self.fleets(shared=(*API, irc), owned={"fleet-b": ("irc",)}, outcomes={"fleet-b": ["failed"]},
                    selected=WITH_IRC)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.pins.opened, 0)

    def test_defer_during_deploy_admission_prevents_enqueue(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        submit = a.deploy.submit

        def defer_then_submit(*args, **kwargs):
            self.exchange.set_controls(SCOPE, {"defer": True})
            return submit(*args, **kwargs)

        a.deploy.submit = defer_then_submit
        a.rollouts.take_part()
        self.assertEqual(self.submits("fleet-a"), [])

    def test_remote_canary_rollback_blocks_compatibility_until_repaired(self):
        fleet = self.fleets(coordinator="fleet-b", standby=None, check_delay=2)
        self.run_until(lambda: self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        fleet["fleet-a"].deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.submits("fleet-b"), [])
        fleet["fleet-a"].deploy.running = dict(TARGET)
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_canary_silent_since_shared_confirmation_cannot_pass(self):
        self.fleets(coordinator="fleet-b", standby=None)
        self.run_until(lambda: self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        self.offline.add("fleet-a")
        for _ in range(4):
            self.round()
        self.assertEqual(self.state(), S.COMPAT.value)
        self.assertEqual(self.submits("fleet-b"), [])
        self.offline.clear()
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_local_canary_rollback_cannot_pass_as_a_compatible_old_fleet(self):
        fleet = self.fleets(check_delay=2)
        self.run_until(lambda: self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        fleet["fleet-a"].deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        for _ in range(5):
            self.round()
        self.assertEqual(self.submits("fleet-b"), [])
        fleet["fleet-a"].deploy.running = dict(TARGET)
        # Model the fresh verification supplied by the canary after restoring the selected revisions.
        a = fleet["fleet-a"]
        receipt = a.deploy.rows[a.store.target(a.local().id, "fleet-a").deploy_key]
        receipt["verification"] = {**receipt["verification"], "at": self.time}
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_rejected_wave_publication_repeats_compatibility_after_rollback(self):
        fleet = self.fleets(coordinator="fleet-b", standby=None)
        write = self.exchange.write_rollout

        def reject_wave(scope, document, version):
            if document["state"] == S.ROLLING.value:
                self.exchange.write_rollout = write
                fleet["fleet-a"].deploy.running = dict(PREVIOUS)
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = reject_wave
        self.run_until(lambda: self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.document()["haltedIn"], S.COMPAT.value)
        self.assertEqual(self.submits("fleet-b"), [])
        fleet["fleet-a"].deploy.running = dict(TARGET)
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_pending_peer_waits_for_the_canary_when_the_active_member_recovers(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b", "fleet-c")), shared=())
        self.offline.add("fleet-c")
        self.run_until(lambda: self.document() and self.document()["targets"]["fleet-b"] == "healthy")
        fleet["fleet-b"].deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.clear()
        fleet["fleet-a"].deploy.running = dict(PREVIOUS)
        fleet["fleet-b"].deploy.running = dict(TARGET)
        for _ in range(4):
            self.round()
        self.assertEqual(self.state(), S.HALTED.value)
        self.assertEqual(self.submits("fleet-c"), [])
        a = fleet["fleet-a"]
        a.deploy.running = dict(TARGET)
        receipt = a.deploy.rows[a.store.target(a.local().id, "fleet-a").deploy_key]
        receipt["verification"] = {**receipt["verification"], "at": self.time}
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_remote_drift_halts_pending_wave_until_observed_repair(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b", "fleet-c")), shared=())
        self.offline.add("fleet-c")
        self.run_until(lambda: self.document() and self.document()["targets"]["fleet-b"] == "healthy")
        fleet["fleet-b"].deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.clear()
        self.round()
        self.assertEqual(self.submits("fleet-c"), [])
        fleet["fleet-b"].deploy.running = dict(TARGET)
        self.run_until(lambda: self.state() == S.DONE.value)

    def assert_a_persistent_drift_changes_nothing(self, drifted):
        """drifted's done deploy runs other pins before its turn: its target fails on that drift, and every later
        fresh survey of the same drift leaves the rollout and each fleet's record of it as they were."""
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b", "fleet-c")), shared=())
        self.offline.add("fleet-c")
        own = fleet[drifted]
        own.deploy.submit(own.db, own.plan.id, DIGEST)
        own.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)

        def recorded():
            """The rollout document without its lease, and each fleet's own record of the drifted target but the
            canary's private latest observation of the drift, which only moves forward and is never relayed."""
            document = {key: value for key, value in self.document().items() if key != "lease"}
            return document, [{k: v for k, v in (f.store.target(f.local().id, drifted).verification or {}).items()
                               if k != "unhealthyAt"} for name, f in fleet.items() if name != "fleet-c"]

        def latest():
            return (own.store.target(own.local().id, drifted).verification or {}).get("unhealthyAt")

        self.round()
        before, seen = recorded(), latest()
        self.assertIn("driftAt", before[0]["failedAttempts"][drifted])
        for _ in range(5):  # a fresh survey of the same drift each tick
            self.round()
            self.assertEqual(recorded(), before)
            if drifted == "fleet-a":
                self.assertGreater(latest(), seen or 0)
                seen = latest()
            else:
                self.assertIsNone(latest(), "only a canary keeps it")

    def test_a_peer_failure_without_a_usable_verification_is_kept_and_never_raises(self):
        self.fleets(outcomes={"fleet-a": ["failed"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        write = self.exchange.write_status
        for shape in ("omitted", None, "text", ["list"]):
            with self.subTest(verification=shape):
                def reshaped(fleet, status, version, shape=shape):
                    status = copy.deepcopy(status)
                    run = ((status.get("targets") or {}).get("fleet-a") or {}).get("run")
                    if isinstance(run, dict):
                        if shape == "omitted":
                            run.pop("verification", None)
                        else:
                            run["verification"] = shape
                    return write(fleet, status, version)

                self.exchange.write_status = reshaped
                before = self.document()["failedAttempts"]
                for _ in range(3):  # the same failed attempt, again and again
                    self.round()
                self.assertEqual((self.state(), self.document()["failedAttempts"]), (S.HALTED.value, before))
                self.assertEqual(self.submits("fleet-b"), [])
        self.exchange.write_status = write

    def test_a_persistent_drift_of_a_later_wave_keeps_the_rollout_unchanged(self):
        self.assert_a_persistent_drift_changes_nothing("fleet-b")

    def test_a_persistent_drift_of_the_canary_keeps_the_rollout_unchanged(self):
        self.assert_a_persistent_drift_changes_nothing("fleet-a")

    def test_local_repair_releases_a_pending_peer_in_the_same_wave(self):
        fleet = self.fleets(waves=(("fleet-b",), ("fleet-a", "fleet-c")), shared=(),
                            outcomes={"fleet-a": ["failed", "done"]})
        self.run_until(lambda: self.state() == S.ROLLING.value)
        self.offline.add("fleet-c")
        self.run_until(lambda: self.state() == S.HALTED.value)
        a = fleet["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.run_until(lambda: self.state() == S.ROLLING.value)
        self.offline.clear()
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_fresh_remote_failures_count_without_snapshot_health_and_advance_the_failure_attempt(self):
        fleet = self.fleets(coordinator="fleet-b", standby=None, shared=(), outcomes={"fleet-a": ["failed", "failed"]})
        a = fleet["fleet-a"]
        a.deploy.snapshot = lambda db: {}
        self.run_until(lambda: self.state() == S.HALTED.value)
        _, key, _ = a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.round()
        self.assertEqual(self.document()["failedAttempts"]["fleet-a"], {"key": key, "attempt": 2})
        a.deploy.rows[key].update(state="done", verification={"healthy": True})
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)

    def test_rejected_replacement_keeps_serving_the_shared_rollout(self):
        from unittest.mock import patch
        a = self.fleets()["fleet-a"]
        self.round()
        old = a.local()
        plans = PlanStore(a.db, self.clock)
        selected = {**SELECTED, "settings": {"changed": True}}
        plan = plans.create(SCOPE, selected, {})
        plans.transition(plan, PlanState.READY, selected=selected)
        with patch.object(self.exchange, "write_rollout", return_value=False):
            a.rollouts.coordinate()
        self.assertEqual(a.local(), old)
        self.assertEqual(self.document()["key"], old.key)
        a.rollouts.coordinate()
        self.assertNotEqual(a.local().key, old.key)
        self.assertEqual(self.document()["key"], a.local().key)

    def test_reverting_to_a_retired_key_keeps_the_current_rollout_moving(self):
        from dataclasses import replace
        a = self.fleets()["fleet-a"]
        self.round()
        original = a.rollouts.settings
        a.rollouts.settings = replace(original, shared=())
        a.rollouts.coordinate()
        current = a.local()
        self.assertEqual(current.state, S.PLANNED)
        a.rollouts.settings = original
        a.rollouts.coordinate()
        self.assertEqual(a.local().key, current.key)
        self.assertEqual(self.state(), S.CANARY.value)

    def test_standby_rediscovers_the_failed_pipeline_pull_while_halted(self):
        self.fleets()
        self.run_until(lambda: self.pins.opened)
        self.pins.close(1)
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.round()
        self.pins.merge(1)
        self.pins.deployed = lambda *_: None
        self.round()
        self.assertEqual(self.document()["targets"]["shared:api"], TargetState.FAILED.value)
        self.pins.deployed = lambda *_: True
        self.run_until(lambda: self.state() != S.HALTED.value)
        self.assertEqual(self.pins.opened, 1)

    def test_an_observed_running_attempt_rules_out_older_successes(self):
        fleet = self.fleets(coordinator="fleet-b", standby=None, shared=(), outcomes={"fleet-a": ["failed"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        b = fleet["fleet-b"]
        rollout = b.local()
        target = b.store.target(rollout.id, "fleet-a")
        b.rollouts.record_run(rollout, target, {"key": target.deploy_key, "attempts": 3, "state": "running"})
        target = b.store.target(rollout.id, "fleet-a")
        self.assertFalse(b.rollouts.record_run(rollout, target, {"key": target.deploy_key, "attempts": 2,
                                                                "state": "done", "verification": {"healthy": True}}))
        self.assertEqual(b.store.target(rollout.id, "fleet-a").state, TargetState.FAILED)

    def test_only_the_holder_writes_and_a_stale_write_is_refused(self):
        self.fleets()
        self.round()
        read = self.exchange.read_rollout(SCOPE)
        self.assertEqual(read.document["lease"]["holder"], "fleet-a")
        self.fleet["fleet-b"].rollouts.coordinate()
        self.assertEqual(self.exchange.read_rollout(SCOPE).version, read.version, "the standby waits")
        self.assertTrue(self.exchange.write_rollout(SCOPE, read.document, read.version))
        self.assertFalse(self.exchange.write_rollout(SCOPE, read.document, read.version), "compare and swap")

    def test_the_standby_takes_over_after_expiry_and_finishes_without_repeating_the_shared_step(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.round()
        document = self.document()
        self.assertEqual(document["lease"]["holder"], "fleet-b")
        b = fleet["fleet-b"].local()
        self.assertEqual((b.state, b.role, b.shared), (S.SHARED, Role.MEMBER, API), "role and order stay as created")
        self.offline.discard("fleet-a")
        self.round()
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b", "the coordinator waits for the lease")
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.pins.opened, 1)
        self.assertEqual([len(f.deploy.submitted()) for f in fleet.values()], [1, 1, 1])


class CompatRequestTest(Rollout):
    """compat_check counts a check only when A made it after this fleet first saw the step, by A's check run
    numbers; in every state anything else is dropped, unpublished, and asked again."""

    def member(self, check_delay=0):
        b = self.fleets(check_delay=check_delay)["fleet-b"]
        self.shared_at = self.time - 5  # one shared deploy for the whole test
        return b

    def old_check(self, b, join=True):
        """A check A has pending since before the step was seen: (its run, join()), where join() makes the next
        check_now join it, once. With join, that starts now."""
        old, _ = b.deploy.check_now(b.db)
        real, joining = b.deploy.check_now, []

        def check_now(db):
            if joining:
                joining.clear()
                b.deploy.calls.append(("check-now", False))
                return old, f"result-{old}"
            return real(db)

        b.deploy.check_now = check_now
        if join:
            joining.append(True)
        return old, lambda: joining.append(True)

    def step(self, b, document, previous, tick=1):
        status = b.rollouts.compat_check(document, TargetState.PENDING.value, previous)
        self.time += tick
        return {"fleet": "fleet-b", "rollout": document["key"], **status}

    def asks(self, b):
        return b.deploy.calls.count(("check-now", False))

    def compat(self, key="k"):
        return {"state": S.COMPAT.value, "key": key, "sharedAt": self.shared_at}

    def deferred(self, key="k"):
        return {**self.compat(key), "state": S.DEFERRED.value, "deferredFrom": S.COMPAT.value}

    def test_a_status_from_before_the_upgrade_is_dropped_and_a_new_check_asked_for(self):
        for start in ("compat", "deferred"):
            for cached in (False, True):
                with self.subTest(start=start, cached=cached):
                    self.setUp()
                    b = self.member()
                    old, _ = b.deploy.check_now(b.db)
                    previous = {"fleet": "fleet-b", "rollout": "k", "checkRun": old,
                                "checkNow": {"at": self.time, "healthy": True} if cached else None}
                    if start == "deferred":
                        previous = self.step(b, self.deferred(), previous)
                        self.assertEqual((previous["checkRun"], previous["checkNow"]), (None, None))
                    status = self.step(b, self.compat(), previous)
                    self.assertNotEqual(status["checkRun"], old)
                    self.assertTrue(status["checkNow"]["healthy"], "a new check, which counts")
                    self.assertEqual(self.asks(b), 2)

    def test_a_kept_result_without_a_proven_ended_run_never_counts(self):
        healthy = {"at": None, "healthy": True}
        cases = {"no run": {"checkRun": None}, "run missing": {}, "run a bool": {"checkRun": True},
                 "run a string": {"checkRun": "1"}, "run still pending": "pending"}
        for start in ("compat", "deferred"):
            for name, kept in cases.items():
                with self.subTest(start=start, kept=name):
                    self.setUp()
                    b = self.member(check_delay=6)
                    previous = {"fleet": "fleet-b", "rollout": "k"}
                    if kept == "pending":
                        previous = self.step(b, self.compat(), {})  # a proven run, still pending
                        kept = {"checkRun": previous["checkRun"]}
                    previous = {**previous, **kept, "checkNow": {**healthy, "at": self.time}}
                    if start == "deferred":
                        previous = self.step(b, self.deferred(), previous)
                        self.assertIsNone(previous["checkNow"])
                    published = []
                    for _ in range(10):
                        previous = self.step(b, self.compat(), previous)
                        published.append(previous["checkNow"])
                    ended = [index for index, check in enumerate(published) if check is not None]
                    self.assertTrue(ended, "the run's own result is published once it ends")
                    self.assertTrue(all(check is None for check in published[:ended[0]]), "nothing before")
                    run = b.deploy.get(b.db, id=previous["checkRun"])
                    self.assertEqual((run["state"], published[-1]), ("done", run["verification"]))

    def kept(self, b, verification, state="done"):
        """A proven check run whose record A now says ended in state with verification: its run."""
        previous = self.step(b, self.compat(), {})
        row = next(row for row in b.deploy.rows.values() if row["id"] == previous["checkRun"])
        row.update(state=state, verification=verification)
        return previous["checkRun"]

    def test_a_published_result_is_always_taken_from_the_record(self):
        healthy = {"at": None, "healthy": True}
        later = {"at": None, "healthy": True, "revisions": {"subspace": "a" * 40}, "checks": []}
        for record, expected in (("failed", "failure"), ("done too early", "failure"), ("other content", "record")):
            with self.subTest(record=record):
                self.setUp()
                b = self.member()
                if record == "failed":
                    run = self.kept(b, {**healthy, "at": self.time}, state="failed")
                elif record == "done too early":
                    run = self.kept(b, {**healthy, "at": self.shared_at})  # no later than the shared deploy
                else:
                    run = self.kept(b, {**later, "at": self.time})
                published = {"fleet": "fleet-b", "rollout": "k", "checkRun": run,
                             "checkNow": {**healthy, "at": self.time, "revisions": {"subspace": "f" * 40}}}
                status = self.step(b, self.compat(), published)
                self.assertEqual(status["checkRun"], run)
                if expected == "failure":
                    self.assertIs(status["checkNow"]["healthy"], False, "a healthy copy never survives the record")
                else:
                    self.assertEqual(status["checkNow"]["revisions"], {"subspace": "a" * 40}, "the record's content")

    def test_a_published_failure_keeps_its_time_and_is_retried_after_the_freshness_interval(self):
        for ended in ("done unhealthy", "failed"):  # A's record: a done, unhealthy result, or a failed run
            with self.subTest(ended=ended):
                self.setUp()
                b = self.member()
                if ended == "failed":
                    run = self.kept(b, {"checks": []}, state="failed")
                    first = self.step(b, self.compat(), {"fleet": "fleet-b", "rollout": "k", "checkRun": run})
                else:
                    b.deploy.compatible = False
                    first = self.step(b, self.compat(), {})
                failed_at, previous = first["checkNow"]["at"], first
                self.assertIs(first["checkNow"]["healthy"], False)
                for _ in range(5):
                    previous = self.step(b, self.compat(), previous)
                    self.assertEqual((previous["checkRun"], previous["checkNow"]["healthy"],
                                      previous["checkNow"]["at"]), (first["checkRun"], False, failed_at))
                b.deploy.compatible = True
                self.time = failed_at + STALE + 1
                retried = self.step(b, self.compat(), previous)
                self.assertNotEqual(retried["checkRun"], first["checkRun"], "retried after the freshness interval")
                self.assertTrue(retried["checkNow"]["healthy"])

    def test_the_step_is_noted_inside_the_writer_transaction(self):
        b = self.member()
        seen = []
        real = b.deploy.last_check
        b.deploy.last_check = lambda db: seen.append(db.in_transaction) or real(db)
        self.step(b, self.compat(), {})
        self.assertEqual(seen, [True])

    def test_the_seen_row_never_moves_with_the_clock_and_is_replaced_for_another_rollout(self):
        b = self.member()
        previous = self.step(b, self.compat(), {})
        first = b.store.journal.status(f"rollout {SCOPE} compat seen")
        for tick in (-1000, 500, -50, 2000, 1):
            previous = self.step(b, self.compat(), previous, tick=tick)
            self.assertEqual(b.store.journal.status(f"rollout {SCOPE} compat seen"), first)
        b.deploy.check_now(b.db)
        self.step(b, self.compat("other"), {})
        second = b.store.journal.status(f"rollout {SCOPE} compat seen")
        self.assertEqual(second["rollout"], "other")
        self.assertGreater(second["run"], first["run"])

    def test_a_valid_check_survives_a_deferral_a_restart_and_the_resume_without_a_second_one(self):
        for pending in (True, False):
            with self.subTest(pending=pending):
                self.setUp()
                b = self.member(check_delay=4 if pending else 0)
                previous = self.step(b, self.compat(), {})
                run = previous["checkRun"]
                self.assertIsNotNone(run)
                previous = self.step(b, self.deferred(), previous)
                self.assertEqual(previous["checkRun"], run)
                b.rollouts = Rollouts(b.db, b.rollouts.settings, b.deploy, self.exchange, self.pins, self.clock)
                for _ in range(5):
                    previous = self.step(b, self.compat(), previous)
                self.assertEqual((previous["checkRun"], previous["checkNow"]["healthy"]), (run, True))
                self.assertEqual(self.asks(b), 1)

    def test_in_the_second_the_step_was_seen_an_old_check_never_counts_and_a_new_one_does(self):
        b = self.member()
        old, _ = self.old_check(b)
        previous = self.step(b, self.compat(), {}, tick=0)  # seen, and A joins the old check: not kept
        self.assertEqual((previous["checkRun"], previous["checkNow"]), (None, None))
        status = self.step(b, self.compat(), previous, tick=0)  # the same second
        self.assertNotEqual(status["checkRun"], old)
        self.assertTrue(status["checkNow"]["healthy"])

    def test_a_check_run_a_has_no_record_of_is_dropped_and_asked_again(self):
        b = self.member()
        self.step(b, self.compat(), {})
        status = self.step(b, self.compat(), {"fleet": "fleet-b", "rollout": "k", "checkRun": 999, "checkNow": None})
        self.assertNotEqual(status["checkRun"], 999)
        self.assertTrue(status["checkNow"]["healthy"])

    def test_a_retry_after_a_halt_in_the_step_discards_a_joined_older_check(self):
        b = self.member()
        b.deploy.compatible = False
        _, join = self.old_check(b, join=False)  # pending since before the step
        failed = self.step(b, self.compat(), {})
        self.assertIs(failed["checkNow"]["healthy"], False)
        b.deploy.compatible = True
        self.time += STALE + 1
        halted = {**self.compat(), "state": S.HALTED.value, "haltedIn": S.COMPAT.value}
        join()
        retried = self.step(b, halted, failed)  # the failed result expired; A joins the old pending check
        self.assertEqual((retried["checkRun"], retried["checkNow"]), (None, None))
        self.assertTrue(self.step(b, halted, retried)["checkNow"]["healthy"])


SECRET = "fixture refusal at https://deploy.example.com/secret token-0123"


class RefusalTest(Rollout):
    """A refused submit (SUB-DOC-11 §2): the target waits, its fleet publishes why as a closed code, and the
    coordinator reports it once it has lasted stale_seconds. It never passes, fails or halts anything itself."""

    def waits(self, refusing="fleet-b", code="refused", shared=(), waves=(("fleet-a",), ("fleet-b",), ("fleet-c",))):
        fleet = self.fleets(waves=waves, shared=shared)
        fleet[refusing].deploy.refuse = (code, SECRET)
        return fleet

    def waiting_lines(self, fleet):
        return [line for (line,) in fleet.db.execute("SELECT message FROM reports ORDER BY run")
                if " waiting: submit " in line]

    def entry(self, name, target=None):
        return self.exchange.read_status(name).document["targets"][target or name]

    def test_a_refused_submit_waits_and_is_reported_once_after_stale_seconds(self):
        fleet = self.waits()
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        self.round()
        since = self.entry("fleet-b")["refused"]["since"]
        self.assertEqual(self.entry("fleet-b"), {"state": "pending", "key": None, "run": None,
                                                  "refused": {"code": "refused", "since": since}})
        while self.time - since < STALE:  # a short wait is normal: nothing reported
            self.round()
            self.assertEqual(self.waiting_lines(a), [])
        for _ in range(40):
            self.round()
        lines = self.waiting_lines(a)
        self.assertEqual(len(lines), 1, "once per refusal")
        self.assertIn("waiting: submit refused on fleet-b", lines[0])
        self.assertIn("fleet-c untouched", lines[0])
        self.assertNotIn("example.com", lines[0])
        self.assertEqual((self.state(), self.document()["wave"], self.submits("fleet-c")), (S.ROLLING.value, 1, []))
        self.assertEqual(b.store.target(b.local().id, "fleet-b").state, TargetState.PENDING, "never STARTED")
        self.assertEqual(a.store.target(a.local().id, "fleet-b").state, TargetState.PENDING, "nor settled")
        b.deploy.refuse = None  # A admits it: the wait ends by itself
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(len(self.waiting_lines(a)), 1)
        self.assertEqual(b.rollouts.refusals(b.local()), {}, "cleared on admission")

    def test_a_refusal_that_clears_and_comes_back_is_reported_again_and_a_code_change_keeps_its_start(self):
        fleet = self.waits()
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        self.round()
        since = self.entry("fleet-b")["refused"]["since"]
        for index in range(40):  # A's best description flips; the refusal and its start time stay one
            b.deploy.refuse = ("busy" if index % 2 else "refused", SECRET)
            self.round()
            self.assertEqual(self.entry("fleet-b")["refused"]["since"], since)
            if self.time - since <= STALE:
                self.assertEqual(self.waiting_lines(a), [], "no code is reported before stale_seconds")
        lines = self.waiting_lines(a)
        self.assertEqual(len(lines), 2, "each code once: flapping between two gives two reports, never more")
        self.assertEqual({line.split("waiting: submit ")[1].split(" on ")[0] for line in lines}, {"busy", "refused"})
        rollout = b.local()
        b.rollouts.keep_refusals(rollout, {})  # as if it had cleared
        self.round()
        self.assertGreater(self.entry("fleet-b")["refused"]["since"], since, "a new refusal starts again")
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 3, "a new refusal is reported again")

    def test_a_wait_that_turns_into_one_needing_an_operator_is_reported_again_once(self):
        fleet = self.waits(code="waiting")
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 1)
        self.assertIn("wait for the active deploy", self.waiting_lines(a)[0])
        b.deploy.refuse = ("plan-mismatch", SECRET)
        self.round()
        self.round()
        lines = self.waiting_lines(a)
        self.assertEqual(len(lines), 2, "a new code after the first report is reported at once")
        self.assertIn("waiting: submit plan-mismatch on fleet-b", lines[1])
        self.assertIn("a new rollout or operator action", lines[1])
        for index in range(40):  # flapping between the two reported codes reports nothing more
            b.deploy.refuse = ("waiting" if index % 2 else "plan-mismatch", SECRET)
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 2)
        a.rollouts = Rollouts(a.db, a.rollouts.settings, a.deploy, self.exchange, self.pins, self.clock)
        a.store = a.rollouts.store
        for _ in range(10):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 2, "a restart repeats neither")

    def test_a_busy_wait_whose_active_deploy_is_then_held_is_reported_once_more(self):
        fleet = self.waits(code="busy")
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 1)
        b.deploy.refuse = ("active-held", SECRET)
        for _ in range(20):
            self.round()
        lines = self.waiting_lines(a)
        self.assertEqual(len(lines), 2)
        self.assertIn("release the hold on the active deploy", lines[1])

    def test_a_new_reason_under_the_same_code_replaces_the_text_and_keeps_the_start_and_the_report(self):
        fleet = self.waits(code="refused")
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        b.deploy.refuse = ("refused", "The fleet cannot apply this selection")
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        before = b.rollouts.refusals(b.local())["fleet-b"]
        self.assertEqual(len(self.waiting_lines(a)), 1)
        b.deploy.refuse = ("refused", "A deploy requires valid pinned components and settings")
        self.round()
        after = b.rollouts.refusals(b.local())["fleet-b"]
        self.assertEqual((after["code"], after["since"], after["detail"]),
                         ("refused", before["since"], "A deploy requires valid pinned components and settings"))
        self.assertEqual(self.entry("fleet-b")["refused"], {"code": "refused", "since": before["since"]})
        written, put = [], b.store.journal.set_status
        b.store.journal.set_status = lambda key, value: written.append(key) or put(key, value)
        for _ in range(10):  # the same text again writes nothing, and nothing is reported again
            self.round()
        b.store.journal.set_status = put
        self.assertNotIn(f"rollout {SCOPE} refused", written)
        self.assertEqual(len(self.waiting_lines(a)), 1, "reports stay one per code")

    def test_a_report_and_its_record_are_written_together_and_leave_the_rollout_row_alone(self):
        fleet = self.waits()
        a = fleet["fleet-a"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        before = a.local()
        put = a.store.journal.put_status

        def failing(key, value):
            if key.endswith("refusals reported"):
                raise sqlite3.OperationalError("fixture: the write fails between the report and its record")
            return put(key, value)

        a.store.journal.put_status = failing
        for _ in range(40):
            try:
                self.round()
            except sqlite3.OperationalError:
                self.time += 10
        self.assertEqual(self.waiting_lines(a), [], "the failed write left no report")
        self.assertIsNone(a.store.journal.status(f"rollout {SCOPE} refusals reported"), "nor its record")
        a.store.journal.put_status = put
        self.round()
        self.assertEqual(len(self.waiting_lines(a)), 1)
        self.assertEqual(a.local().report_run, before.report_run, "a wait is not a change of the rollout")

    def test_a_damaged_refusal_row_or_an_unknown_code_never_stops_the_fleet_publishing(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        for damage in ("row", "code"):
            with self.subTest(damage=damage):
                self.setUp()
                fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc, owned={"fleet-b": ("irc",)},
                                    selected=WITH_IRC)
                b = fleet["fleet-b"]
                b.deploy.refuse = lambda components: (("a-future-code" if damage == "code" else "busy", SECRET)
                                                      if components is None else None)
                self.run_until(lambda: self.state() == S.ROLLING.value)
                self.round()
                if damage == "row":
                    for bad in ("text", {"rollout": b.local().key, "targets": "text"},
                                {"rollout": b.local().key, "targets": {"fleet-b": {"code": "nope", "since": 1,
                                                                                   "detail": ""}}},
                                {"rollout": b.local().key, "targets": {"fleet-b": {"code": "busy", "since": -1,
                                                                                   "detail": ""}}},
                                {"rollout": b.local().key, "targets": {"fleet-b": {"code": ["busy"], "since": 1,
                                                                                   "detail": ""}}},
                                {"rollout": b.local().key, "targets": {"fleet-b": {"code": "busy", "since": 2**63,
                                                                                   "detail": ""}}}):
                        b.store.journal.set_status(f"rollout {SCOPE} refused", bad)
                        self.round()
                        status = self.exchange.read_status("fleet-b").document
                        self.assertEqual((status["health"]["ok"], status["targets"]["shared:irc"]["state"]),
                                         (True, "healthy"), "its health and other targets are still published")
                        published_status(status)  # and it is publishable
                self.round()
                status = self.exchange.read_status("fleet-b").document
                self.assertEqual(status["health"]["ok"], True)
                self.assertEqual(status["targets"]["shared:irc"]["state"], "healthy")
                self.assertEqual(status["targets"]["fleet-b"]["refused"]["code"],
                                 "refused" if damage == "code" else "busy", "an unknown code is published as refused")
                published_status(status)

    def test_every_code_names_a_next_step_and_is_publishable(self):
        self.assertEqual(set(REFUSALS), {"waiting", "plan-mismatch", "release-held", "active-held", "busy", "refused"})
        self.assertTrue(all(isinstance(step, str) and step for step in REFUSALS.values()))
        self.assertEqual(REFUSALS["refused"], "read the refusal in that fleet's Engineer journal")
        for code in REFUSALS:
            status = {"targets": {"fleet-a": {"state": "pending", "refused": {"code": code, "since": 1}}}}
            self.assertEqual(published_status(status), status)

    def test_a_restart_keeps_the_start_time_and_reports_nothing_again(self):
        fleet = self.waits()
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        self.round()
        since = self.entry("fleet-b")["refused"]["since"]
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 1)
        for member in (a, b):  # both processes restart on their own journals
            member.rollouts = Rollouts(member.db, member.rollouts.settings, member.deploy, self.exchange, self.pins,
                                       self.clock)
            member.store = member.rollouts.store
        for _ in range(10):
            self.round()
        self.assertEqual(self.entry("fleet-b")["refused"]["since"], since)
        self.assertEqual(len(self.waiting_lines(a)), 1, "a restart repeats nothing")

    def test_a_standby_that_takes_over_reports_the_wait_at_most_once_more(self):
        fleet = self.waits(refusing="fleet-c", waves=(("fleet-a",), ("fleet-c",), ("fleet-b",)))
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(a)), 1)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b")
        for _ in range(40):
            self.round()
        self.assertEqual(len(self.waiting_lines(b)), 1, "one more report, from the new holder, and no more")
        self.assertEqual((self.state(), self.document()["wave"], self.submits("fleet-b")), (S.ROLLING.value, 1, []))

    def test_a_lost_turn_is_not_a_refusal(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        authorise = self.exchange.authorise_turn
        self.exchange.authorise_turn = lambda scope, document: (  # fleet-b's turn is lost before A is asked
            document["state"] != S.ROLLING.value and authorise(scope, document))
        self.run_until(lambda: self.state() == S.ROLLING.value)
        for _ in range(40):
            self.round()
        self.assertNotIn("targets", self.exchange.read_status("fleet-b").document, "published as before")
        self.assertEqual(b.rollouts.refusals(b.local()), {})
        self.assertEqual((self.waiting_lines(a), self.submits("fleet-b")), ([], []))
        self.exchange.authorise_turn = authorise
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_the_published_documents_never_carry_a_text(self):
        fleet = self.waits()
        b = fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        kept = b.rollouts.refusals(b.local())["fleet-b"]
        self.assertEqual(kept["code"], "refused")
        self.assertIn("<redacted>", kept["detail"], "A's text is kept locally, bounded and redacted")
        self.assertNotIn("example.com", kept["detail"])
        published = json.dumps([self.exchange.files[path][0] for path in sorted(self.exchange.files)])
        for fragment in ("fixture refusal", "example.com", "token-0123", "redacted"):
            self.assertNotIn(fragment, published)

    def test_a_refused_canary_waits_and_never_fails_or_passes(self):
        fleet = self.waits(refusing="fleet-a")
        a = fleet["fleet-a"]
        for _ in range(50):
            self.round()
            self.assertIn(self.state(), (None, S.CANARY.value))
        self.assertEqual(a.store.target(a.local().id, "fleet-a").state, TargetState.PENDING)
        self.assertEqual([len(self.submits(name)) for name in ("fleet-b", "fleet-c")], [0, 0])
        self.assertEqual(len(self.waiting_lines(a)), 1)
        status = self.exchange.read_status("fleet-a").document
        rollouts = a.rollouts
        self.assertIs(rollouts.fleet_verdict(a.local(), "fleet-a"), Verdict.WAITING)
        # With receipt=True a pending canary's refusal reads as its old empty status did: as no evidence.
        receipt = rollouts.fleet_verdict(a.local(), "fleet-a", receipt=True)
        self.exchange.files["fleets/fleet-a.json"] = (
            {key: value for key, value in status.items() if key not in ("rollout", "targets")},
            self.exchange.files["fleets/fleet-a.json"][1])
        self.assertIs(rollouts.fleet_verdict(a.local(), "fleet-a", receipt=True), receipt)
        a.deploy.refuse = None
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_a_refused_fleet_already_running_its_pins_is_never_marked_healthy_from_its_survey(self):
        fleet = self.waits(waves=(("fleet-a",), ("fleet-b",)))
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.ROLLING.value)
        self.round()
        status = self.exchange.read_status("fleet-b")
        running = {**status.document, "components": {name: {"running": commit} for name, commit in TARGET.items()},
                   "health": {"at": self.time, "ok": True}, "at": self.time}
        self.assertIn("refused", running["targets"]["fleet-b"])
        self.assertTrue(self.exchange.write_status("fleet-b", running, status.version))
        self.assertIs(a.rollouts.settle(a.local(), "fleet-b", "fleet-b"), TargetState.PENDING)
        self.assertIs(a.rollouts.fleet_verdict(a.local(), "fleet-b"), Verdict.WAITING)
        self.assertEqual(a.store.target(a.local().id, "fleet-b").state, TargetState.PENDING)

    def test_an_older_member_that_publishes_no_targets_still_waits_with_nothing_reported(self):
        fleet = self.waits()
        a = fleet["fleet-a"]
        write = self.exchange.write_status

        def older(name, status, version):  # an older member: a refused submit returned an empty step
            if name == "fleet-b" and "refused" in ((status.get("targets") or {}).get("fleet-b") or {}):
                status = {key: value for key, value in status.items() if key in ("fleet", "at", "components", "health")}
            return write(name, status, version)

        self.exchange.write_status = older
        self.run_until(lambda: self.state() == S.ROLLING.value and self.document()["wave"] == 1)
        for _ in range(40):
            self.round()
        self.assertEqual((self.state(), self.document()["wave"], self.waiting_lines(a)), (S.ROLLING.value, 1, []))
        self.assertEqual(a.store.target(a.local().id, "fleet-b").state, TargetState.PENDING)

    def test_a_host_whose_shared_submit_is_refused_waits_in_the_shared_step_with_its_own_target_unchanged(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=irc, owned={"fleet-b": ("irc",)},
                            selected=WITH_IRC)
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        b.deploy.refuse = ("busy", SECRET)
        self.run_until(lambda: self.state() == S.SHARED.value)
        for _ in range(40):
            self.round()
            self.assertEqual(self.state(), S.SHARED.value)
        targets = self.exchange.read_status("fleet-b").document["targets"]
        self.assertEqual(targets["shared:irc"]["refused"]["code"], "busy")
        self.assertEqual((targets["fleet-b"]["state"], targets["fleet-b"]["key"]), ("pending", None))
        self.assertEqual({t.name: t.state for t in a.store.targets(a.local().id)},
                         {"fleet-a": TargetState.HEALTHY, "fleet-b": TargetState.PENDING,
                          "shared:irc": TargetState.PENDING})
        self.assertEqual(len(self.waiting_lines(a)), 1)
        self.assertIn("waiting: submit busy on shared:irc", self.waiting_lines(a)[0])
        b.deploy.refuse = None
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_each_steps_verdicts_are_those_of_an_older_member_that_publishes_nothing_on_a_refusal(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-b"},)
        cases = {"canary": ("fleet-a", (), SELECTED), "rolling": ("fleet-b", (), SELECTED),
                 "shared host": ("fleet-b", irc, WITH_IRC)}
        for case, (refusing, shared, selected) in cases.items():
            seen = []
            for older in (False, True):
                with self.subTest(case=case, older=older):
                    self.setUp()
                    fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",), ("fleet-c",)), shared=shared,
                                        owned={"fleet-b": ("irc",)} if shared else None, selected=selected)
                    fleet[refusing].deploy.refuse = ("busy", SECRET)
                    write = self.exchange.write_status

                    def published(name, status, version, older=older):
                        targets = status.get("targets") or {}
                        if older and any("refused" in entry for entry in targets.values()):
                            status = {key: status[key] for key in ("fleet", "at", "components", "health")}
                        return write(name, status, version)

                    self.exchange.write_status = published
                    a, rounds = fleet["fleet-a"], []
                    for _ in range(50):
                        self.round()
                        rollout = a.local() if a.store.rollouts("ORDER BY id DESC LIMIT 1") else None
                        rounds.append(None if rollout is None else (
                            rollout.state, rollout.wave, rollout.halted_in,
                            tuple((t.name, t.state, t.deploy_key) for t in a.store.targets(rollout.id)),
                            a.rollouts.verdict(rollout, rollout.state) if rollout.state not in FINAL else None,
                            tuple(len(self.submits(name)) for name in self.fleet)))
                    seen.append(rounds)
            with self.subTest(case=case):
                self.assertEqual(seen[0], seen[1], "the coordinator decides as before for a single target")
                self.assertNotIn(S.HALTED, {r[0] for r in seen[0] if r})

    def test_after_a_refusal_no_other_target_is_submitted_in_that_tick(self):
        shared = tuple({"component": name, "kind": "vm", "host": "fleet-b"} for name in ("hub", "irc"))
        selected = {"components": {**WITH_IRC["components"],
                                   "hub": {"repository": "https://github.com/example-oss/hub", "commit": "d" * 40}}}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=shared, owned={"fleet-b": ("hub", "irc")},
                            selected=selected)
        b = fleet["fleet-b"]
        b.deploy.refuse = lambda components: ("busy", SECRET) if components == ["hub"] else None
        self.run_until(lambda: self.state() == S.SHARED.value)
        for _ in range(10):
            self.round()
        self.assertEqual(b.deploy.components, [], "the first is refused, so the second is not submitted either")
        targets = self.exchange.read_status("fleet-b").document["targets"]
        self.assertEqual(targets["shared:hub"]["refused"]["code"], "busy")
        self.assertEqual((targets["shared:irc"]["state"], "refused" in targets["shared:irc"]), ("pending", False),
                         "the second is still published")
        b.deploy.refuse = None
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(sorted(map(tuple, b.deploy.components[:2])), [("hub",), ("irc",)])

    def test_a_refusal_of_a_rollout_that_ends_or_is_replaced_is_no_longer_kept(self):
        for end in ("abandoned", "replaced"):
            with self.subTest(end=end):
                self.setUp()
                fleet = self.waits(waves=(("fleet-a",), ("fleet-b",)))
                a, b = fleet["fleet-a"], fleet["fleet-b"]
                self.run_until(lambda: self.state() == S.ROLLING.value)
                self.round()
                first = b.local()
                self.assertIn("fleet-b", b.rollouts.refusals(first))
                if end == "abandoned":
                    self.assertTrue(b.store.transition(first, S.ABANDONED))
                else:
                    selected = {**SELECTED, "settings": {"changed": True}}
                    for member in fleet.values():
                        plan = member.rollouts.plans.create(SCOPE, selected, {})
                        member.rollouts.plans.transition(plan, PlanState.READY, selected=selected)
                for _ in range(3):
                    self.round()
                if end == "replaced":
                    self.assertNotEqual(self.document()["key"], first.key)
                kept = b.store.journal.status(f"rollout {SCOPE} refused")
                self.assertNotEqual((kept or {}).get("rollout"), first.key, "no old refusal reads as current")
                self.assertEqual(b.rollouts.refusals(first), {})

    def test_a_healthy_label_without_a_key_on_a_refused_fleet_is_no_evidence(self):
        for survey in ("old pins", "the plan's pins"):
            with self.subTest(survey=survey):
                self.setUp()
                fleet = self.fleets(waves=(("fleet-a",), ("fleet-b", "fleet-c")), shared=())
                a, b, c = fleet["fleet-a"], fleet["fleet-b"], fleet["fleet-c"]
                for member in (b, c):
                    member.deploy.refuse = ("refused", SECRET)
                self.run_until(lambda: self.state() == S.ROLLING.value)
                self.round()
                # The coordinator holds fleet-b HEALTHY without a key, as a takeover import can.
                a.db.execute("UPDATE rollout_targets SET state='healthy', deploy_key=NULL, verification=? "
                             "WHERE rollout=? AND target='fleet-b'",
                             (json.dumps({"healthy": True, "at": self.time, "attempt": 1}), a.local().id))
                a.db.commit()
                if survey == "the plan's pins":  # its survey shows the plan's pins and good health
                    write = self.exchange.write_status

                    def surveyed(name, status, version, write=write):
                        if name == "fleet-b":
                            status = {**status, "health": {"at": self.time, "ok": True},
                                      "components": {key: {"running": commit} for key, commit in TARGET.items()}}
                        return write(name, status, version)

                    self.exchange.write_status = surveyed
                for _ in range(10):
                    self.round()
                    self.assertIn("refused", self.exchange.read_status("fleet-b").document["targets"]["fleet-b"])
                    self.assertIs(a.rollouts.fleet_verdict(a.local(), "fleet-b"), Verdict.WAITING)
                    self.assertEqual((self.state(), self.document()["wave"]), (S.ROLLING.value, 1))

    def test_a_hosted_component_that_failed_halts_the_shared_step_while_another_is_refused(self):
        # fleet-b hosts both and is not the coordinator (fleet-a): the coordinator sees them only in b's status.
        shared = tuple({"component": name, "kind": "vm", "host": "fleet-b"} for name in ("hub", "irc"))
        selected = {"components": {**WITH_IRC["components"],
                                   "hub": {"repository": "https://github.com/example-oss/hub", "commit": "d" * 40}}}
        for hub, older in (("failed", False), ("failed", True), ("done", False)):
            with self.subTest(hub=hub, older=older):
                self.setUp()
                fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=shared, coordinator="fleet-a",
                                    owned={"fleet-b": ("hub", "irc")}, selected=selected,
                                    outcomes={"fleet-b": [hub]})
                b = fleet["fleet-b"]
                b.deploy.refuse = lambda components: ("busy", SECRET) if components == ["irc"] else None
                if older:  # a member that publishes as main does: nothing at all on a refusal
                    write = self.exchange.write_status

                    def published(name, status, version, write=write):
                        if any("refused" in entry for entry in (status.get("targets") or {}).values()):
                            status = {key: status[key] for key in ("fleet", "at", "components", "health")}
                        return write(name, status, version)

                    self.exchange.write_status = published
                self.run_until(lambda: self.state() == S.SHARED.value)
                for _ in range(30):
                    self.round()
                self.assertEqual(b.deploy.components, [["hub"]], "irc is never submitted")
                if hub == "failed" and not older:
                    self.assertEqual((self.state(), self.document()["haltedIn"]), (S.HALTED.value, S.SHARED.value))
                    self.assertEqual(self.document()["targets"]["shared:hub"], TargetState.FAILED.value)
                else:  # a healthy hub and a refused irc wait; an older member's refusal hid hub's failure
                    self.assertEqual(self.state(), S.SHARED.value)
                    self.assertEqual(self.document()["targets"]["shared:irc"], TargetState.PENDING.value)

    def test_a_refusal_record_left_for_a_target_without_a_turn_is_cleared_and_never_published(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        b = fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        b.rollouts.keep_refusals(b.local(), {"fleet-b": {"code": "refused", "since": self.time, "detail": "left"}})
        self.round()
        self.assertEqual(b.rollouts.refusals(b.local()), {})
        self.assertNotIn("refused", self.exchange.read_status("fleet-b").document["targets"]["fleet-b"])


class InvalidMidTick(MemoryExchange):
    """The test's exchange, whose controls read as usable the first `usable` times in a tick, then INVALID."""

    def __init__(self, shared, usable):
        super().__init__()
        self.files, self.usable, self.served = shared.files, usable, False

    def read_controls(self, scope):
        self.usable -= 1
        if self.usable >= 0:
            return super().read_controls(scope)
        self.served = True
        return Read(INVALID, 1)


class ControlsTest(Rollout):
    def test_controls_turning_invalid_part_way_through_a_tick_stop_it_without_a_rollout_write(self):
        self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        stopped = 0
        for usable in range(1, 8):
            for name, fleet in self.fleet.items():
                with self.subTest(usable=usable, fleet=name):
                    broken = InvalidMidTick(self.exchange, usable)
                    fleet.rollouts.exchange = broken
                    try:
                        ticked = fleet.rollouts.tick()
                    finally:
                        fleet.rollouts.exchange = self.exchange
                    if broken.served:
                        stopped += 1
                        self.assertIs(ticked, False)
                        self.assertNotIn(f"rollouts/{SCOPE}.json", broken.writes)
        self.assertGreater(stopped, 0, "some tick met INVALID controls after its first check")


class TrustTest(Rollout):
    def forged(self, target_digest, waves=WAVES, key=None, **fields):
        document = {"key": key or rollout_key(SCOPE, target_digest, waves, API), "scope": SCOPE,
                    "targetDigest": target_digest, "waves": [list(w) for w in waves], "shared": list(API),
                    "state": S.ROLLING.value, "wave": 1, "haltedIn": None, "deferredFrom": None, "sharedAt": 1,
                    "targets": {}, "lease": {"holder": "fleet-z", "expires": self.time + LEASE}, **fields}
        self.assertTrue(self.exchange.write_rollout(SCOPE, document, self.exchange.read_rollout(SCOPE).version))

    def test_a_document_for_a_target_this_fleet_has_not_made_ready_in_that_scope_is_ignored(self):
        fleet = self.fleets(coordinator="fleet-z", standby=None)
        other = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace", "commit": "c" * 40}}}
        plans = PlanStore(fleet["fleet-b"].db, self.clock)
        elsewhere = plans.create("other-scope", other, {})
        plans.transition(elsewhere, PlanState.READY, selected=other)  # ready, but for another scope
        for document, fields in (((digest(other),), {}), ((DIGEST, WAVES, "f" * 64), {}),
                                 ((DIGEST,), {"wave": 7}), ((DIGEST,), {"targets": None}),
                                 ((DIGEST,), {"haltedIn": "anywhere"}), ((DIGEST,), {"sharedAt": "soon"})):
            with self.subTest(document=document, fields=fields):
                self.forged(*document, **fields)
                self.round()
                self.assertEqual(self.submits("fleet-b"), [])
                self.assertNotIn("rollout", self.exchange.read_status("fleet-b").document)

    def test_a_stale_missing_or_misattributed_status_blocks_progress(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.offline.add("fleet-c")
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        self.round()
        b = self.exchange.read_status("fleet-b").document
        self.assertGreater(b["checkNow"]["at"], self.document()["sharedAt"])
        self.exchange.write_status("fleet-c", b, self.exchange.read_status("fleet-c").version)  # fleet-b's, misfiled
        for _ in range(2):  # within its freshness: refused because it is another fleet's
            self.round()
        self.assertEqual(self.state(), S.COMPAT.value)
        for _ in range(STALE // 10 + 3):
            self.round()
        self.assertEqual(self.state(), S.COMPAT.value)
        self.assertEqual(self.document()["targets"]["fleet-c"], TargetState.PENDING.value)
        self.offline.discard("fleet-c")
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual([len(f.deploy.submitted()) for f in fleet.values()], [1, 1, 1])

    def test_a_status_older_than_stale_seconds_verifies_nothing(self):
        self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.COMPAT.value)
        self.offline.add("fleet-a")  # the coordinator misses the fleets' checks
        self.round()
        self.round()
        self.offline.update({"fleet-b", "fleet-c"})
        self.time += STALE
        self.offline.discard("fleet-a")
        self.round()
        self.assertEqual(self.state(), S.COMPAT.value)
        self.offline.clear()
        self.run_until(lambda: self.state() != S.COMPAT.value)

    def test_a_delayed_result_from_an_earlier_attempt_never_passes_after_a_retry(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(), coordinator="fleet-b", standby=None,
                            outcomes={"fleet-a": ["restored", "running"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        a = fleet["fleet-a"]
        _, key, _ = a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)  # attempt 2, still running
        self.round()
        self.offline.add("fleet-a")
        status = self.exchange.read_status("fleet-a")
        delayed = {**status.document, "at": self.time, "targets": {"fleet-a": {
            "state": "started", "key": key, "run": {"key": key, "state": "done", "attempts": 1, "decision": None,
                                                     "verification": {"healthy": True}}}}}
        self.exchange.write_status("fleet-a", delayed, status.version)
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)
        self.offline.discard("fleet-a")
        a.deploy.advance()  # attempt 2 ends healthy
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.submits("fleet-b"), [("submit", False)])


class FinalTest(Rollout):
    def test_local_abandonment_stops_a_pending_shared_vm_deployment(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-a"},)
        a = self.fleets(shared=irc, owned={"fleet-a": ("irc",)}, selected=WITH_IRC)["fleet-a"]
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.assertTrue(a.store.transition(a.local(), S.ABANDONED))
        self.round()
        self.assertEqual(a.deploy.components, [None])

    def test_a_lost_done_write_is_repaired_after_lease_expiry(self):
        self.check_lost_done(expire=True)

    def test_a_lost_done_write_is_repaired_without_another_deploy(self):
        self.check_lost_done(expire=False)

    def check_lost_done(self, expire):
        fleet = self.fleets(shared=[], standby=None)
        write = self.exchange.write_rollout

        def lose_done(scope, document, version):
            if document["state"] == S.DONE.value:
                self.exchange.write_rollout = write
                if expire:
                    self.time += LEASE + 1
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = lose_done
        self.run_until(lambda: self.state() == S.DONE.value)
        for name in fleet:
            self.assertEqual(self.submits(name), [("submit", False)])
        self.quiet()

    def test_standby_can_verify_a_finished_holder_after_lost_publication(self):
        fleet = self.fleets(waves=(("fleet-b",), ("fleet-a",)), shared=())
        write = self.exchange.write_rollout

        def lose_done(scope, document, version):
            if document["state"] == S.DONE.value:
                self.exchange.write_rollout = write
                self.time += LEASE
                fleet["fleet-b"].rollouts.coordinate()
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = lose_done
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")
        self.assertEqual(self.submits("fleet-a"), [("submit", False)])

    def test_terminal_holder_can_replace_a_lapsed_standby_with_a_new_plan(self):
        fleet = self.fleets(waves=(("fleet-b",), ("fleet-a",)), shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        write = self.exchange.write_rollout

        def lose_done(scope, document, version):
            if document["state"] == S.DONE.value:
                self.exchange.write_rollout = write
                self.time += LEASE
                b.rollouts.coordinate()
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = lose_done
        self.run_until(lambda: self.document() and self.document()["lease"]["holder"] == "fleet-b")
        # Simulate the legacy terminal holder. Current writers wait for the shared result.
        self.assertEqual(a.local().state, S.ROLLING)
        self.assertTrue(a.store.transition(a.local(), S.DONE))
        first = a.local()
        self.assertEqual(first.state, S.DONE)
        self.time += LEASE
        selected = {**SELECTED, "settings": {"changed": True}}
        plan = a.rollouts.plans.create(SCOPE, selected, {})
        a.rollouts.plans.transition(plan, PlanState.READY, selected=selected)
        a.rollouts.coordinate()
        self.assertEqual(a.local().plan, plan.id)
        self.assertEqual(a.store.get(first.id), first)

    def test_local_completion_cannot_overwrite_a_standby_halt_on_drift(self):
        fleet = self.fleets(waves=(("fleet-b",), ("fleet-a",)), shared=())
        write = self.exchange.write_rollout

        def lose_done(scope, document, version):
            if document["state"] == S.DONE.value:
                self.exchange.write_rollout = write
                fleet["fleet-a"].deploy.running = dict(PREVIOUS)
                self.time += LEASE
                fleet["fleet-b"].rollouts.coordinate()
                return False
            return write(scope, document, version)

        self.exchange.write_rollout = lose_done
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.time += LEASE
        fleet["fleet-a"].rollouts.tick()
        fleet["fleet-a"].rollouts.tick()
        self.assertEqual(self.state(), S.HALTED.value)
        fleet["fleet-a"].deploy.running = dict(TARGET)
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_only_recent_observations_can_skip_work(self):
        coordinator = self.fleets()["fleet-a"].rollouts
        self.assertTrue(coordinator.recent(self.time))
        for at in (None, self.time + 1, self.time - STALE - 1):
            self.assertFalse(coordinator.recent(at))


    def test_a_final_rollout_is_never_reopened_or_rewritten(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        a = fleet["fleet-a"]
        self.assertTrue(a.store.transition(a.local(), S.ABANDONED))
        self.round()
        self.assertEqual(self.state(), S.ABANDONED.value)
        self.time += LEASE
        self.quiet(5)
        del self.exchange.files[f"rollouts/{SCOPE}.json"]
        for _ in range(5):
            self.round()
        self.assertIsNone(self.document(), "the same key is not started again")
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")), ([], []))


class Answers(Rollout):
    """Helpers for rollout writes whose answer is lost; no tests of its own."""

    def lose(self, count=1, when=lambda document, version: True):
        """The next count rollout writes that when() selects are applied, then answer Unavailable."""
        write, lost = self.exchange.write_rollout, []

        def lossy(scope, document, version):
            if len(lost) < count and when(document, version):
                applied = write(scope, document, version)
                lost.append(applied)
                if applied:
                    raise Unavailable("rollout exchange: the push outcome is unknown")
                return False
            return write(scope, document, version)
        self.exchange.write_rollout = lossy
        return lost

    def steps(self, name="fleet-a"):
        return [message.split(";")[0].split(f"{SCOPE} ", 1)[1]
                for (message,) in self.fleet[name].db.execute("SELECT message FROM reports ORDER BY run")]

    def roles(self, name="fleet-a"):
        return [(row.role, row.state) for row in self.fleet[name].store.rollouts("ORDER BY id")]

    def finish(self):
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)

    def acknowledged(self, defer=False):
        """What the same rollout reports when every answer arrives."""
        self.setUp()
        self.fleets()
        if defer:
            self.exchange.set_controls(SCOPE, {"defer": True})
            self.run_until(lambda: self.state() == S.DEFERRED.value)
            self.quiet(3)
            self.exchange.set_controls(SCOPE, {"defer": False})
        self.finish()
        return self.steps(), self.roles(), [self.roles(name) for name in ("fleet-b", "fleet-c")]

class FirstAcknowledgementTest(Answers):
    """The exchange applies the coordinator's first rollout document but its answer is lost (Unavailable)."""

    def test_a_lost_first_acknowledgement_leaves_the_coordinator_as_if_it_had_arrived(self):
        expected = self.acknowledged()
        self.assertEqual(expected[0][0], "canary started")
        for case in ("once", "restart", "twice"):
            with self.subTest(case):
                self.setUp()
                fleet = self.fleets()
                lost = self.lose(when=lambda document, version: version is None)
                self.round()
                self.assertEqual((lost[0], self.roles()), (True, []), "applied, unanswered, nothing local yet")
                if case == "twice":  # the next tick is cut off too, after the row was taken up, before its status
                    write = self.exchange.write_status

                    def unanswered(name, status, version, write=write):
                        self.exchange.write_status = write
                        write(name, status, version)
                        raise Unavailable("rollout exchange: the push outcome is unknown")
                    self.exchange.write_status = unanswered
                    self.round()
                    self.assertEqual(self.roles(), [(Role.COORDINATOR, S.CANARY)])
                if case in ("restart", "twice"):
                    a = fleet["fleet-a"]
                    a.rollouts = Rollouts(a.db, a.rollouts.settings, a.deploy, self.exchange, self.pins, self.clock)
                    a.store = a.rollouts.store
                self.finish()
                self.assertEqual((self.steps(), self.roles(),
                                  [self.roles(name) for name in ("fleet-b", "fleet-c")]), expected)
                self.assertEqual(self.steps().count("canary started"), 1)

    def test_a_lost_first_acknowledgement_of_a_deferred_rollout_reports_the_defer_and_the_resume_once(self):
        expected = self.acknowledged(defer=True)
        self.assertEqual(expected[0][:3], ["deferred", "resumed", "canary started"])
        self.setUp()
        self.fleets()
        self.exchange.set_controls(SCOPE, {"defer": True})
        self.lose(when=lambda document, version: version is None)
        self.round()
        self.run_until(lambda: self.roles() == [(Role.COORDINATOR, S.DEFERRED)])
        self.quiet(3)
        self.assertEqual(self.steps(), ["deferred"])
        self.exchange.set_controls(SCOPE, {"defer": False})
        self.finish()
        self.assertEqual(self.steps(), expected[0])
        self.assertEqual(self.roles(), expected[1])

    def replaced(self, lose):
        """fleet-a publishes a rollout, then a replacement for a new ready plan; lose() its first answer if asked."""
        self.setUp()
        a = self.fleets()["fleet-a"]
        self.round()
        old = self.document()["key"]
        plans = PlanStore(a.db, self.clock)
        selected = {**SELECTED, "settings": {"changed": True}}
        plan = plans.create(SCOPE, selected, {})
        plans.transition(plan, PlanState.READY, selected=selected)
        if lose:
            self.lose(when=lambda document, version: document["key"] != old)
        for _ in range(4):
            self.round()
        self.assertNotEqual(self.document()["key"], old)
        return self.steps(), self.roles(), self.state()

    def test_a_lost_acknowledgement_of_a_replacement_leaves_its_coordinator_row(self):
        expected = self.replaced(lose=False)
        self.assertEqual(expected[1][-1][0], Role.COORDINATOR)
        self.assertEqual(self.replaced(lose=True), expected)

    def test_a_refused_first_write_changes_nothing(self):
        expected = self.acknowledged()
        self.setUp()
        self.fleets()
        write = self.exchange.write_rollout
        refused = []

        def refuse(scope, document, version):
            if not refused:
                refused.append(document["key"])
                return False  # not applied: the document is still absent
            return write(scope, document, version)
        self.exchange.write_rollout = refuse
        self.round()
        self.assertEqual((self.document(), self.roles(), self.steps()), (None, [], []))
        self.finish()
        self.assertEqual(self.steps(), expected[0])
        self.assertEqual(self.roles(), expected[1])

    def test_a_lease_alone_never_gives_the_coordinator_role(self):
        # The exchange answered False although it applied the write: the intent was released as for any refusal,
        # so the document is followed like one this fleet did not publish.
        self.fleets()
        write, lost = self.exchange.write_rollout, []

        def misreported(scope, document, version):
            if not lost:
                lost.append(write(scope, document, version))
                return False
            return write(scope, document, version)
        self.exchange.write_rollout = misreported
        for _ in range(4):
            self.round()
        self.assertEqual(self.document()["lease"]["holder"], "fleet-a")
        self.assertEqual([role for role, _ in self.roles()], [Role.MEMBER])
        self.assertNotIn("canary started", self.steps())

    def test_another_holders_document_is_followed_as_a_member(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        document = self.document()
        a = fleet["fleet-a"]
        a.db.execute("DELETE FROM rollout_targets")
        a.db.execute("DELETE FROM rollouts")
        a.db.commit()  # a returning coordinator that kept only its intent, under the standby's lease
        read = self.exchange.read_rollout(SCOPE)
        self.exchange.write_rollout(SCOPE, {**document, "lease": {"holder": "fleet-b", "expires": self.time + LEASE}},
                                    read.version)
        reports = len(self.steps())
        a.rollouts.take_part()
        self.assertEqual([role for role, _ in self.roles()], [Role.MEMBER])
        self.assertEqual(len(self.steps()), reports)
        for name in ("fleet-b", "fleet-c"):
            self.assertEqual({role for role, _ in self.roles(name)}, {Role.MEMBER})


class Crash(Exception):
    """The process stops part-way through a tick."""


class LostAnswerTest(Answers):
    """A rollout write whose answer never arrives (Unavailable), whether or not the exchange applied it, reports each
    step exactly as when every answer arrives, also across a restart before the next tick."""

    def halted(self):
        self.run_until(lambda: self.state() == S.HALTED.value)
        a = self.fleet["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.finish()

    def deferred(self):
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        self.exchange.set_controls(SCOPE, {"defer": True})
        self.run_until(lambda: self.state() == S.DEFERRED.value)
        for _ in range(3):
            self.round()
        self.exchange.set_controls(SCOPE, {"defer": False})
        self.finish()

    SCENARIOS = {  # name: (outcomes, script, (published state before, state written) of the write whose answer is lost)
        "first publication": (None, "finish", (None, "canary")),
        "ordinary step": (None, "finish", ("canary", "canary-verify")),
        "halt": (["restored", "done"], "halted", ("canary", "halted")),
        "resume after repair": (["restored", "done"], "halted", ("halted", None)),
        "defer": (None, "deferred", ("canary-verify", "deferred")),
        "resume": (None, "deferred", ("deferred", None)),
        "done": (None, "finish", (None, "done")),
    }

    def run_scenario(self, name, applied=None, restart=False, crash=False):
        outcomes, script, (before, written) = self.SCENARIOS[name]
        self.setUp()
        fleet = self.fleets(outcomes={"fleet-a": outcomes} if outcomes else None)
        a, write, lost = fleet["fleet-a"], self.exchange.write_rollout, []

        def lossy(scope, document, version):
            published = (self.exchange.read_rollout(SCOPE).document or {}).get("state")
            moved = document["state"] != published and (before is None or published == before)
            if (applied is not None and not lost and moved
                    and (written is None or document["state"] == written)):
                lost.append(write(scope, document, version) if applied else False)
                raise Unavailable("rollout exchange: the push outcome is unknown")
            return write(scope, document, version)
        self.exchange.write_rollout = lossy
        if crash:
            report_all, crashed = a.store.report_all, []

            def stop(*args):
                if not crashed and a.store.journal.status(a.rollouts.owed_key()) is not None:
                    crashed.append(True)
                    raise Crash()
                return report_all(*args)
            a.store.report_all = stop
        round_, restarted = self.round, []

        def round():
            try:
                round_()
            except Crash:
                self.time += 10
            if (lost or (crash and crashed)) and restart and not restarted:
                restarted.append(True)
                a.rollouts = Rollouts(a.db, a.rollouts.settings, a.deploy, self.exchange, self.pins, self.clock)
                a.store = a.rollouts.store
        self.round = round
        getattr(self, script)()
        for _ in range(3):  # the ticks that settle a lost answer once the document shows the step
            self.round()
        if applied is not None:
            self.assertEqual(lost, [applied], name)
        if crash:
            self.assertEqual((crashed, restarted), ([True], [True]), name)
        return self.steps(), [role for role, _ in self.roles()]

    EXPECTED = {}

    def expected(self, name):
        """The scenario with every answer arriving, run once for every test that compares with it."""
        if name not in self.EXPECTED:
            self.EXPECTED[name] = self.run_scenario(name)
        return self.EXPECTED[name]

    def test_each_step_is_reported_once_when_its_answer_is_lost(self):
        for name in self.SCENARIOS:
            expected = self.expected(name)
            for applied in (True, False):
                for restart in (False, True):
                    with self.subTest(name, applied=applied, restart=restart):
                        self.assertEqual(self.run_scenario(name, applied, restart), expected)

    def test_a_crash_between_a_confirmed_write_and_its_report_reports_it_once_after_the_restart(self):
        for name in ("first publication", "ordinary step", "halt"):
            with self.subTest(name):
                expected = self.expected(name)
                self.assertEqual(self.run_scenario(name, restart=True, crash=True), expected)

    def test_a_halt_whose_answer_was_lost_is_reported_once_by_its_writer_after_a_takeover(self):
        fleet, write, lost = self.fleets(outcomes={"fleet-a": ["restored", "done"]}), self.exchange.write_rollout, []

        def lossy(scope, document, version):
            if not lost and document["state"] == S.HALTED.value and self.state() != S.HALTED.value:
                lost.append(write(scope, document, version))
                raise Unavailable("rollout exchange: the push outcome is unknown")
            return write(scope, document, version)
        self.exchange.write_rollout = lossy
        self.run_until(lambda: lost)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b")
        self.round()
        self.assertEqual((self.state(), self.steps("fleet-b")), (S.HALTED.value, []), "a takeover reports nothing")
        self.offline.clear()
        for _ in range(3):
            self.round()
        self.assertEqual(self.steps(), ["canary started", "canary halted on fleet-a"])
        self.assertEqual(self.steps("fleet-b"), [])

    def test_a_damaged_owed_row_owes_nothing_and_never_stops_the_coordinator(self):
        expected = self.expected("ordinary step")
        for case, damage in {
                "empty": lambda d: {},
                "not an object": lambda d: ["canary"],
                "no key": lambda d: {"state": d["state"], "wave": d["wave"], "plan": None, "steps": []},
                "a step of four": lambda d: {**d, "steps": [["canary", "canary-verify", "x", "y"]]},
                "steps not a list": lambda d: {**d, "steps": "canary"},
                "an unknown state": lambda d: {**d, "state": "later"},
                "an object for a state": lambda d: {**d, "state": {}},
                "a list for a step state": lambda d: {**d, "steps": [[["canary"], "canary-verify", "x", "y", None]]},
                "an unknown step state": lambda d: {**d, "steps": [["canary", "later", "x", "y", None]]},
                "a boolean wave": lambda d: {**d, "wave": False},
                "a text plan": lambda d: {**d, "plan": "1"},
                "a number for a text": lambda d: {**d, "steps": [["canary", "canary-verify", 7, "y", None]]},
                "not the published document": lambda d: {**d, "key": "f" * 64, "steps": "x"}}.items():
            with self.subTest(case):
                self.setUp()
                a = self.fleets()["fleet-a"]
                self.round()
                document = self.document()
                matching = {"key": document["key"], "state": document["state"], "wave": document["wave"],
                            "plan": None, "steps": [["planned", "canary", "canary started", "verify", None]]}
                a.store.journal.set_status(a.rollouts.owed_key(), damage(matching))
                reported = self.steps()
                self.assertTrue(a.rollouts.tick(), case)
                self.assertIsNone(a.store.journal.status(a.rollouts.owed_key()), case)
                self.assertEqual(self.steps()[:len(reported)], reported)
                self.finish()
                for _ in range(3):
                    self.round()
                self.assertEqual((self.steps(), [role for role, _ in self.roles()]), expected, case)

    def test_a_refused_write_releases_its_intent_and_reports_nothing(self):
        a = self.fleets()["fleet-a"]
        with patch.object(self.exchange, "write_rollout", return_value=False):
            self.round()
        self.assertEqual((self.document(), self.roles(), self.steps()), (None, [], []))
        self.assertEqual(a.store.journal.status(a.rollouts.owed_key()), None)
        self.assertEqual(a.db.execute("SELECT count(*) FROM rollout_intents").fetchone()[0], 0)


class GateTest(unittest.TestCase):
    def target(self, state, attempt=None, key="k"):
        return Target("fleet-a", state, key, None if attempt is None else {"attempt": attempt}, None, 0)

    def test_a_keyed_target_is_owned_only_by_its_members_healthy_receipt_for_one_key_and_attempt(self):
        healthy = {"key": "k", "state": "done", "attempts": 1, "verification": {"healthy": True, "at": 1}}
        recorded = Target("fleet-a", TargetState.HEALTHY, "k", {"attempt": 1}, None, 0)
        legacy = Target("fleet-a", TargetState.HEALTHY, None, None, None, 0)
        self.assertTrue(owned(recorded, {"key": "k"}, healthy))
        self.assertTrue(owned(legacy, {"key": "k"}, healthy), "a key only the member names binds to its receipt")
        self.assertFalse(owned(legacy, {"key": "k"}, None), "a withheld run is no receipt")
        self.assertFalse(owned(recorded, {"key": "other"}, {**healthy, "key": "other"}), "two keys that differ")
        self.assertFalse(owned(recorded, {"key": "k"}, {**healthy, "attempts": 2}), "another attempt")
        self.assertFalse(owned(recorded, {"key": "k"}, {**healthy, "verification": {"healthy": False}}))
        self.assertFalse(owned(legacy, {}, healthy), "nothing names a key: not this check's to pass")

    def test_only_healthy_evidence_between_the_drift_and_an_observation_reports_a_new_drift(self):
        failed = Target("fleet-a", TargetState.FAILED, "k", {"attempt": 1, "driftAt": 100, "recovered": 150}, None, 0)
        drift_at = Rollouts.drift_at
        self.assertEqual(drift_at(failed, True, 200), 200, "drift, recovery, drift again")
        self.assertEqual(drift_at(failed, True, 140), 100, "an observation older than the recovery is no new drift")
        self.assertEqual(drift_at(failed, True, 150), 100)
        self.assertEqual(drift_at(failed, True, 200, verified=250), 200, "the recovery alone still counts")
        quiet = replace(failed, verification={"attempt": 1, "driftAt": 100})
        self.assertEqual(drift_at(quiet, True, 200), 100, "no healthy evidence: the same drift")
        self.assertEqual(drift_at(quiet, True, 200, verified=180), 200, "a proof after the drift")
        self.assertEqual(drift_at(quiet, True, 170, verified=180), 100, "a proof after this observation")
        self.assertEqual(drift_at(quiet, True, 200, verified=90), 100, "a receipt before the drift")
        self.assertEqual(drift_at(quiet, False, 200), 200, "a later wave keeps its observed time")

    def test_the_gate(self):
        self.assertIs(gate({"state": "done", "verification": {"healthy": True}}), TargetState.HEALTHY)
        for run in ({"state": "done", "verification": {"healthy": False}}, {"state": "restored"}, {"state": "failed"},
                    {"state": "superseded"}, {"state": "held", "decision": {"identifier": "D-1"}}):
            self.assertIs(gate(run), TargetState.FAILED)
        for run in (None, {"state": "applying"}, {"state": "held"}, {"state": "deferred"}):
            self.assertIsNone(gate(run))

    def test_only_the_latest_attempt_for_the_recorded_key_settles_a_target(self):
        done = {"key": "k", "state": "done", "attempts": 2, "verification": {"healthy": True}}
        self.assertIs(accepted(self.target(TargetState.STARTED), done), TargetState.HEALTHY)
        self.assertIs(accepted(self.target(TargetState.FAILED, attempt=1), done), TargetState.HEALTHY)
        self.assertIsNone(accepted(self.target(TargetState.FAILED, attempt=2), done), "the failed attempt itself")
        self.assertIsNone(accepted(self.target(TargetState.FAILED, attempt=3), done), "an earlier attempt")
        self.assertIsNone(accepted(self.target(TargetState.STARTED, key="other"), done), "another deploy")
        self.assertIsNone(accepted(self.target(TargetState.STARTED), {**done, "attempts": None}))


if __name__ == "__main__":
    unittest.main()
