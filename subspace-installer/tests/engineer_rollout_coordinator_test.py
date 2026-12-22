#!/usr/bin/env python3
"""Exercise the rollout coordinator end to end: fake fleets, each with its own journal and stream A, sharing one
in-memory exchange and pins pull request store (acceptance check 3 of SUB-175)."""

import copy
from dataclasses import replace
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploys import DeployRefused  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
from engineer_rollout_coordinator import Rollouts, Settings, Verdict, accepted, gate  # noqa: E402
from engineer_rollout_fakes import PREVIOUS, SCOPE, TARGET, FakeDeploy, FakePins, MemoryExchange  # noqa: E402
from engineer_rollout_exchange import INVALID, Read  # noqa: E402
from engineer_rollout_model import Role, RolloutState, TargetState  # noqa: E402
from engineer_rollouts import Target, rollout_key  # noqa: E402

S = RolloutState
SELECTED = {"components": {"subspace": {"repository": "example-oss/subspace", "commit": "a" * 40},
                           "stargate": {"repository": "example-oss/stargate", "commit": "b" * 40}}}
DIGEST = digest(SELECTED)
# A plan that also selects the shared vm component irc, as A requires before any fleet deploys it (derive_scope).
WITH_IRC = {"components": {**SELECTED["components"], "irc": {"repository": "example-oss/irc", "commit": "c" * 40}}}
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
        self.assertIsNone(fleet["fleet-b"].deploy.submit(None, 1, digest(WITH_IRC), components=["irc"]))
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
                        running={"fleet-b": {**PREVIOUS, "irc": "c" * 40}})["fleet-b"]
        from dataclasses import replace
        self.run_until(lambda: self.document() is not None)
        b.rollouts.settings = replace(b.rollouts.settings, shared=())
        b.rollouts.take_part()
        status = self.exchange.read_status("fleet-b").document
        self.assertEqual(status["rollout"], self.document()["key"])
        self.assertEqual(set(status["components"]), set(SELECTED["components"]))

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
                    self.assertIsNone(b.deploy.submit(db, b.plan.id, digest(selected), components=["irc"],
                                                      authorised=lambda: asked.append(True) or True))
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
                                   "api": {"repository": "example-oss/api", "commit": "f" * 40}}}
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
        other = {"components": {"subspace": {"repository": "example-oss/subspace", "commit": "c" * 40}}}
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


class PhaseGateTest(Rollout):
    """Fleet-local canary and rolling gates, the exact owner pin of a shared vm component and the bound designation."""

    IRC_B = {"component": "irc", "kind": "vm", "host": "fleet-b"}

    def test_old_absent_and_null_shared_revisions_on_other_fleets_pass_and_a_failed_canary_is_recovered_once(self):
        # irc is selected and hosted by fleet-b, not the canary. The canary runs an old irc, fleet-c none.
        fleet = self.fleets(shared=(*API, self.IRC_B), owned={"fleet-b": ("irc",)}, selected=WITH_IRC,
                            outcomes={"fleet-a": ["restored", "done"]},
                            running={"fleet-a": {**PREVIOUS, "irc": "2" * 40}, "fleet-b": {**PREVIOUS, "irc": None}})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.document()["haltedIn"], S.CANARY.value)
        self.assertEqual((fleet["fleet-b"].deploy.calls, fleet["fleet-c"].deploy.calls, self.pins.opened), ([], [], 0))
        a = fleet["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, digest(WITH_IRC), retry=True)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.submits("fleet-a"), [("submit", False), ("submit", True)])
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")),
                         ([("submit", False), ("submit", False)], [("submit", False)]))
        self.assertEqual(fleet["fleet-b"].deploy.components, [["irc"], None])
        self.assertEqual(a.deploy.running["irc"], "2" * 40, "never given the shared component")
        self.assertNotIn("irc", fleet["fleet-c"].deploy.running)
        self.assertEqual(fleet["fleet-b"].deploy.running["irc"], WITH_IRC["components"]["irc"]["commit"])
        self.quiet()

    def test_a_canary_hosting_the_shared_component_passes_with_it_old_then_deploys_the_selected_commit(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-a"}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(irc,), owned={"fleet-a": ("irc",)},
                            selected=WITH_IRC, running={"fleet-a": {**PREVIOUS, "irc": "2" * 40}})
        a = fleet["fleet-a"].deploy
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.assertEqual((a.running["irc"], a.components), ("2" * 40, [None]), "the canary passed with irc old")
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual((a.running["irc"], a.components), (WITH_IRC["components"]["irc"]["commit"], [None, ["irc"]]))
        self.assertNotIn("irc", fleet["fleet-b"].deploy.running)

    def test_an_owner_run_and_snapshot_that_agree_on_another_commit_fail_the_shared_step(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(self.IRC_B,), owned={"fleet-b": ("irc",)},
                            selected=WITH_IRC)
        host = fleet["fleet-b"].deploy
        host.admitted = lambda db, plan, components: {"irc": "9" * 40}  # A deployed and observes another commit
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.document()["haltedIn"], S.SHARED.value)
        self.assertEqual(host.running["irc"], "9" * 40)
        self.quiet(5)  # A's healthy receipt for the wrong commit never releases the step
        self.assertEqual((self.submits("fleet-b"), host.calls.count(("check-now", False))), ([("submit", False)], 0))

    def test_a_shared_component_the_documents_alone_declares_is_neither_hosted_nor_left_out(self):
        # fleet-b's own designation has fleet-a host irc; the document says fleet-b. fleet-b never deploys it as its
        # hosted target, so the shared step cannot pass.
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(self.IRC_B,), owned={"fleet-b": ("irc",)},
                            selected=WITH_IRC)
        b = fleet["fleet-b"]
        b.rollouts.settings = replace(b.rollouts.settings, shared=({"component": "irc", "kind": "vm",
                                                                    "host": "fleet-a"},))
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.quiet(5)
        self.assertEqual((b.deploy.components, self.state()), ([], S.SHARED.value))
        self.assertEqual(self.document()["targets"]["shared:irc"], TargetState.PENDING.value)
        # Left out of no gate either: a canary whose own designation does not share irc must run the selected one.
        bound = self.fleets(waves=(("fleet-b",), ("fleet-a",)), shared=(self.IRC_B,), owned={"fleet-b": ("irc",)},
                            selected=WITH_IRC, coordinator="fleet-a", standby=None)["fleet-b"]
        bound.rollouts.settings = replace(bound.rollouts.settings, shared=())
        self.assertEqual(bound.rollouts.bound((self.IRC_B,)), ())
        self.assertEqual(bound.rollouts.bound(({**self.IRC_B, "host": "fleet-a"},)), ())

    def test_compatibility_passes_only_on_its_own_fresh_healthy_check_with_matching_revisions(self):
        # fleet-b does not host irc; its compatibility evidence is its own check, never the owner's revision.
        irc = {"component": "irc", "kind": "vm", "host": "fleet-a"}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(irc,), owned={"fleet-a": ("irc",)},
                            selected=WITH_IRC, check_delay=1000, running={"fleet-b": {**PREVIOUS, "irc": None}})
        self.run_until(lambda: self.state() == S.COMPAT.value)
        a = fleet["fleet-a"]
        rollout = a.store.get(a.local().id)
        own = {"subspace": PREVIOUS["subspace"], "stargate": PREVIOUS["stargate"]}

        def verdict(check):
            read = self.exchange.read_status("fleet-b")
            status = {**read.document, "at": self.time, "health": {"at": self.time, "ok": True},
                      "components": {name: {"running": commit} for name, commit in own.items()}, "checkNow": check}
            self.exchange.write_status("fleet-b", status, read.version)
            return a.rollouts.compat_verdict(rollout, "fleet-b")

        check = {"at": self.time, "healthy": True, "revisions": own}
        self.assertEqual(verdict(check), Verdict.PASSED)
        owner = WITH_IRC["components"]["irc"]["commit"]
        for case, bad in {"healthy false, no failing labels": {**check, "healthy": False, "checks": []},
                          "healthy unknown": {**check, "healthy": None},
                          "no revisions": {**check, "revisions": {}},
                          "the owner's revision": {**check, "revisions": {**own, "irc": owner}},
                          "a commit it does not run": {**check, "revisions": {**own, "subspace": "a" * 40}}}.items():
            with self.subTest(case):
                self.assertEqual(verdict(bad), Verdict.FAILED)
        for case, early in {"made before the shared step": {**check, "at": rollout.shared_at},
                            "made in the future": {**check, "at": self.time + 1000}, "none": None}.items():
            with self.subTest(case):
                self.assertEqual(verdict(early), Verdict.WAITING)

    def test_the_canary_is_deployed_even_when_it_already_runs_the_target(self):
        self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(), running={"fleet-a": TARGET, "fleet-b": TARGET})
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual((self.submits("fleet-a"), self.submits("fleet-b")), ([("submit", False)], []))

    def test_the_canary_waits_for_a_receipt_verified_in_the_past_and_observed_since(self):
        cases = {
            "verified in the future": lambda row, now: row["verification"].update(at=now + 1000),
            "no verification time": lambda row, now: row["verification"].pop("at"),
            "verified too long ago, observed fresh since": lambda row, now: row["verification"].update(
                at=now - STALE - 1),
            "no receipt revisions": lambda row, now: row["verification"].pop("revisions"),
            "a wrong receipt pin": lambda row, now: row["verification"]["revisions"].update(subspace="9" * 40),
            "a null receipt pin": lambda row, now: row["verification"]["revisions"].update(stargate=None),
            "a receipt pin missing": lambda row, now: row["verification"]["revisions"].pop("stargate"),
            "verified after the observation": None,
        }
        for case, change in cases.items():
            with self.subTest(case):
                self.setUp()
                a = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())["fleet-a"]
                if change is None:  # a sample taken before the deploy, still fresh, cannot stand in for it
                    sample = self.time
                    snapshot = a.deploy.snapshot
                    a.deploy.snapshot = lambda db: {**snapshot(db), "health": {"at": sample, "ok": True, "failing": []}}
                    a.deploy.clock = lambda: self.time + 1
                else:
                    get = a.deploy.get

                    def changed(db, key=None, id=None, get=get, change=change):
                        row = get(db, key=key, id=id)
                        if row is not None and row.get("kind") == "deploy" and row.get("verification"):
                            change(row, self.time)
                        return row
                    a.deploy.get = changed
                for _ in range(15):
                    self.round()
                self.assertEqual(self.state(), S.CANARY_VERIFY.value)
                self.assertEqual(self.submits("fleet-b"), [])
                self.assertEqual(a.deploy.running, TARGET, "the snapshot is fresh and correct throughout")

    def test_a_fresh_failing_observation_after_the_receipt_halts_the_canary_with_the_peer_untouched(self):
        for ok in (False, None):
            with self.subTest(ok=ok):
                self.setUp()
                a = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())["fleet-a"]
                snapshot = a.deploy.snapshot

                def failing(db, snapshot=snapshot, ok=ok):
                    status = snapshot(db)
                    if a.deploy.deploys():
                        status["health"] = {"at": self.time, "ok": ok, "failing": []}
                    return status
                a.deploy.snapshot = failing
                self.run_until(lambda: self.state() == S.HALTED.value)
                self.assertEqual(self.document()["haltedIn"], S.CANARY_VERIFY.value)
                self.assertEqual((self.submits("fleet-b"), self.submits("fleet-a")), ([], [("submit", False)]))

    def unbound_standby(self, shared, designation):
        """The coordinator stops once the rollout reaches its shared step; its standby, whose own designation is
        designation, takes over the lease. Every pins call from then on is recorded."""
        fleet = self.fleets(shared=shared, selected=WITH_IRC, owned={"fleet-c": ("irc",)})
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.assertEqual(self.pins.opened, 0)
        self.offline.add("fleet-a")
        b = fleet["fleet-b"]
        b.rollouts.settings = replace(b.rollouts.settings, shared=designation)
        calls = []
        for method in ("open_or_find", "merged", "deployed"):
            original = getattr(self.pins, method)

            def record(*args, method=method, original=original, **kwargs):
                calls.append(method)
                return original(*args, **kwargs)
            setattr(self.pins, method, record)
        self.time += LEASE
        for _ in range(8):
            self.round()
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")
        return fleet, calls

    def test_an_unbound_pipeline_item_keeps_every_pins_call_back_until_the_designation_binds_it(self):
        other = {"component": "irc", "kind": "pipeline"}
        for case, (shared, designation) in {"one unbound item": ((other,), ()),
                                            "a mixed list": ((*API, other), API)}.items():
            with self.subTest(case):
                self.setUp()
                fleet, calls = self.unbound_standby(shared, designation)
                self.assertEqual((calls, self.pins.opened, self.state()), ([], 0, S.SHARED.value))
                b = fleet["fleet-b"]
                b.rollouts.settings = replace(b.rollouts.settings, shared=shared)  # bound again: recovery proceeds
                self.run_until(lambda: self.pins.opened)
                self.assertEqual(self.pins.opened, 1)

    def test_an_unbound_vm_receipt_is_never_consumed(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-c"}
        fleet, calls = self.unbound_standby((irc,), ())
        host = fleet["fleet-c"]
        self.assertEqual(host.deploy.components, [["irc"]], "the host deployed under its own designation")
        b = fleet["fleet-b"]
        self.assertEqual(b.store.target(b.local().id, "shared:irc").state, TargetState.PENDING)
        self.assertEqual(self.state(), S.SHARED.value)

    def test_a_designated_vm_component_the_plan_does_not_select_stays_pending(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(irc,), owned={"fleet-b": ("irc",)})
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.quiet(5)
        a = fleet["fleet-a"]
        self.assertEqual((self.state(), a.store.target(a.local().id, "shared:irc").state),
                         (S.SHARED.value, TargetState.PENDING))
        self.assertEqual(fleet["fleet-b"].deploy.components, [])


class FinalTest(Rollout):
    def test_local_abandonment_stops_a_pending_shared_vm_deployment(self):
        irc = ({"component": "irc", "kind": "vm", "host": "fleet-a"},)
        a = self.fleets(shared=irc, owned={"fleet-a": ("irc",)}, selected=WITH_IRC)["fleet-a"]
        self.run_until(lambda: self.state() == S.SHARED.value)
        self.assertTrue(a.store.transition(a.local(), S.ABANDONED))
        self.round()
        self.assertEqual(a.deploy.components, [None])

    def test_a_lost_done_write_is_repaired_without_another_deploy(self):
        fleet = self.fleets(shared=[], standby=None)
        write = self.exchange.write_rollout

        def lose_done(scope, document, version):
            if document["state"] == S.DONE.value:
                self.exchange.write_rollout = write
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


class GateTest(unittest.TestCase):
    def target(self, state, attempt=None, key="k"):
        return Target("fleet-a", state, key, None if attempt is None else {"attempt": attempt}, None, 0)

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
