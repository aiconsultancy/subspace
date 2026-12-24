"""Phase gates and publication races for the rollout coordinator."""

from dataclasses import replace
import unittest

from engineer_rollout_coordinator_test import (API, LEASE, PREVIOUS, S, STALE, TARGET, WITH_IRC, Fleet, Rollout,
                                               SCOPE, SELECTED, PlanState, TargetState, Verdict, digest)
from engineer_rollout_exchange import Unavailable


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
                          "partial": {**check, "revisions": {"subspace": own["subspace"]}},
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

                    def changed(db, key=None, id=None, consumer=None, get=get, change=change):
                        row = get(db, key=key, id=id, consumer=consumer)
                        if row is not None and row.get("kind") == "deploy" and row.get("verification"):
                            change(row, self.time)
                        return row
                    a.deploy.get = changed
                for _ in range(15):
                    self.round()
                expected = S.HALTED if case.startswith("verified too long") or case == "no verification time" else S.CANARY_VERIFY
                self.assertEqual(self.state(), expected.value)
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

    def test_an_unselected_vm_component_is_excluded_before_the_rollout_is_keyed(self):
        irc = {"component": "irc", "kind": "vm", "host": "fleet-b"}
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=(irc,), owned={"fleet-b": ("irc",)})
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.document()["shared"], [])
        self.assertEqual(fleet["fleet-b"].deploy.components, [None])


class PublicationTest(Rollout):
    def test_publication_admits_one_snapshot_and_releases_it_before_exchange(self):
        a = self.fleets()["fleet-a"]
        ready, find, write = a.rollouts.still_ready, a.store.find, self.exchange.write_rollout
        events = []

        def observe(check, event):
            def wrapped(*args, **kwargs):
                events.append((event, a.db.in_transaction))
                return check(*args, **kwargs)
            return wrapped

        a.rollouts.still_ready = observe(ready, "plan")
        a.rollouts.store.find = observe(find, "version")
        self.exchange.write_rollout = observe(write, "exchange")
        a.rollouts.coordinate()
        end = events.index(("exchange", False)) + 1
        self.assertEqual(events[end - 3:end], [("plan", True), ("version", True), ("exchange", False)])

    def test_abandonment_before_shared_publication_stops_the_turn(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        publish = a.rollouts.publish_bound

        def abandon(plan, document, version, expected=None):
            self.assertEqual(document["state"], S.SHARED.value)
            self.assertTrue(a.store.transition(expected, S.ABANDONED))
            return publish(plan, document, version, expected)

        a.rollouts.publish_bound = abandon
        self.round()
        self.assertEqual(self.state(), S.CANARY_VERIFY.value)
        self.assertEqual(self.pins.opened, 0)

    def test_abandonment_during_the_final_gate_prevents_completion(self):
        a = self.fleets(waves=(("fleet-a",),), shared=(), standby=None)["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        verdict = a.rollouts.verdict

        def abandon(rollout, state):
            result = verdict(rollout, state)
            self.assertTrue(a.store.transition(rollout, S.ABANDONED))
            return result

        a.rollouts.verdict = abandon
        self.round()
        self.assertNotEqual(self.state(), S.DONE.value)
        self.assertEqual(a.local().state, S.ABANDONED)

    def test_lost_completion_acknowledgement_is_reconciled_after_withdrawal(self):
        a = self.fleets(waves=(("fleet-a",),), shared=(), standby=None)["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        write = self.exchange.write_rollout

        def lost(*args):
            self.assertTrue(write(*args))
            raise Unavailable("lost acknowledgement")

        self.exchange.write_rollout = lost
        self.round()
        self.assertEqual(self.state(), S.DONE.value)
        self.assertTrue(a.rollouts.plans.withdraw_ready(a.plan, "reverted"))
        self.exchange.write_rollout = write
        self.round()
        self.assertEqual(a.local().state, S.DONE)

    def test_a_rejected_first_publication_releases_its_key(self):
        a = self.fleets()["fleet-a"]
        write = self.exchange.write_rollout
        self.exchange.write_rollout = lambda *args: False
        a.rollouts.coordinate()
        self.assertIsNone(self.document())
        self.exchange.write_rollout = write
        plans = a.rollouts.plans
        self.assertTrue(plans.withdraw_ready(a.plan, "reverted"))
        replacement = plans.create(SCOPE, {"revision": "new"}, {})
        plans.transition(replacement, PlanState.READY, selected=SELECTED)
        a.rollouts.coordinate()
        self.assertEqual(a.local().plan, replacement.id)

    def test_withdrawal_during_coordinator_claim_allows_immediate_replacement(self):
        a = self.fleets()["fleet-a"]
        a.rollouts.coordinate()
        self.time += LEASE
        write = self.exchange.write_rollout

        def withdraw(*args):
            self.exchange.write_rollout = write
            plans = a.rollouts.plans
            self.assertTrue(plans.withdraw_ready(a.plan, "reverted"))
            plan = plans.create(SCOPE, {"revision": "new"}, {})
            plans.transition(plan, PlanState.READY, selected={**SELECTED, "settings": {"changed": True}})
            return write(*args)

        self.exchange.write_rollout = withdraw
        a.rollouts.coordinate()
        before = self.document()
        self.assertTrue(before["lease"]["adopting"])
        a.rollouts.coordinate()
        self.assertNotEqual(before["key"], self.document()["key"])

    def test_a_lease_claim_keeps_its_original_plan_through_withdrawal(self):
        fleet = self.fleets()
        b = fleet["fleet-b"]
        fleet["fleet-a"].rollouts.coordinate()
        self.time += LEASE
        write = self.exchange.write_rollout

        def withdraw(*args):
            plans = b.rollouts.plans
            self.assertTrue(plans.withdraw_ready(b.plan, "reverted"))
            replacement = plans.create(SCOPE, {"revision": "new"}, {})
            plans.transition(replacement, PlanState.READY, selected=SELECTED)
            return write(*args)

        self.exchange.write_rollout = withdraw
        b.rollouts.coordinate()
        self.assertEqual(b.store.intended(self.document()["key"]), b.plan.id)
        self.assertIsNone(b.rollouts.trusted(self.document()))

    def test_terminal_retry_needs_canary_proof_again(self):
        a = self.fleets(waves=(("fleet-a",),), shared=(), standby=None)["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        write = self.exchange.write_rollout
        self.exchange.write_rollout = lambda *args: False
        self.round()
        self.assertEqual(a.local().state, S.CANARY_VERIFY)
        self.exchange.write_rollout = write
        self.time += STALE + 1
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)

    def test_standby_halts_on_imported_canary_health_without_fresh_proof(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        a = fleet["fleet-a"]
        a.rollouts.take_part()
        read = self.exchange.read_rollout(SCOPE)
        doc = {**read.document, "targets": {**read.document["targets"], "fleet-a": "healthy"}}
        self.exchange.write_rollout(SCOPE, doc, read.version)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.state() == S.HALTED.value, limit=5)
        self.assertEqual(self.pins.opened, 0)

    def test_retired_repeat_cannot_hide_a_newer_eligible_replacement(self):
        a = self.fleets(standby=None)["fleet-a"]
        self.round()
        plans = a.rollouts.plans
        self.assertTrue(plans.withdraw_ready(a.plan, "reverted"))
        changed = plans.create(SCOPE, {"revision": "new"}, {})
        plans.transition(changed, PlanState.READY, selected={**SELECTED, "settings": {"changed": True}})
        repeat = plans.create(SCOPE, {"revision": "repeat"}, {})
        plans.transition(repeat, PlanState.READY, selected=SELECTED)
        a.rollouts.coordinate()
        self.assertEqual(a.local().plan, changed.id)
        a.rollouts.coordinate()
        self.assertEqual(a.local().plan, changed.id)

    def test_retired_replacement_key_does_not_starve_the_current_rollout(self):
        a = self.fleets(standby=None)["fleet-a"]
        self.round()
        plans = a.rollouts.plans

        def replace_plan(label, value):
            plan = plans.create(SCOPE, {"revision": label}, {})
            plans.transition(plan, PlanState.READY, selected={**SELECTED, "settings": {"changed": value}})
            a.rollouts.coordinate()
            return plans.get(plan.id)

        first = replace_plan("first", 1)
        self.assertTrue(plans.withdraw_ready(first, "reverted"))
        current = replace_plan("second", 2)
        self.assertEqual(self.state(), S.PLANNED.value)
        replace_plan("repeat", 1)
        self.assertEqual(a.local().plan, current.id)
        self.assertEqual(self.state(), S.CANARY.value)

    def test_a_missing_post_deploy_sample_cannot_hide_canary_expiry(self):
        a = self.fleets(standby=None)["fleet-a"]
        snapshot = a.deploy.snapshot
        a.deploy.snapshot = lambda db: {**snapshot(db), "health": {"at": None, "ok": False}}
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        self.time += STALE + 1
        self.round()
        self.assertEqual(self.state(), S.HALTED.value)
        self.assertFalse(self.submits("fleet-b"))

    def test_expired_canary_halts_even_when_the_observer_is_offline(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY_VERIFY.value)
        a.rollouts.take_part()
        self.time += STALE + 1
        a.rollouts.coordinate()
        self.assertEqual(self.state(), S.HALTED.value)
        self.assertFalse(self.submits("fleet-b"))

    def test_expired_withdrawn_rollout_allows_a_different_plan_after_a_rejected_write(self):
        a = self.fleets(standby=None)["fleet-a"]
        self.round()
        old = a.local()
        plans = a.rollouts.plans
        self.assertTrue(plans.withdraw_ready(a.plan, "reverted"))
        self.time += LEASE
        selected = {**SELECTED, "settings": {"changed": True}}
        plan = plans.create(SCOPE, selected, {})
        plans.transition(plan, PlanState.READY, selected=selected)
        write = self.exchange.write_rollout
        self.exchange.write_rollout = lambda *args: False
        a.rollouts.coordinate()
        self.assertEqual(a.local(), old)
        self.assertTrue(plans.withdraw_ready(plans.get(plan.id), "reverted"))
        replacement = plans.create(SCOPE, {"revision": "new"}, {})
        plans.transition(replacement, PlanState.READY, selected=selected)
        self.exchange.write_rollout = write
        a.rollouts.coordinate()
        self.assertNotEqual(self.document()["key"], old.key)
        self.assertEqual(a.local().plan, replacement.id)

    def test_a_skipped_canary_never_counts_as_verified(self):
        a = self.fleets()["fleet-a"]
        self.round()
        rollout = a.local()
        self.assertTrue(a.store.set_target(rollout.id, a.name, TargetState.SKIPPED, TargetState.PENDING))
        self.assertEqual(a.rollouts.verdict(rollout, S.CANARY_VERIFY), Verdict.FAILED)
        self.assertTrue(a.store.set_target(rollout.id, "fleet-b", TargetState.SKIPPED, TargetState.PENDING))
        self.assertEqual(a.rollouts.fleet_verdict(rollout, "fleet-b"), Verdict.PASSED)

    def test_withdrawal_during_status_collection_clears_the_evidence(self):
        a = self.fleets()["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        original = a.rollouts.member_step

        def withdraw(*args):
            result = original(*args)
            self.assertTrue(a.rollouts.plans.withdraw_ready(a.plan, "reverted"))
            return result

        a.rollouts.member_step = withdraw
        a.rollouts.take_part()
        status = self.exchange.read_status("fleet-a").document
        self.assertNotIn("targets", status)
        self.assertEqual(status["components"], {})
        self.assertIsNone(status["health"])

    def test_withdrawal_during_replacement_write_cannot_rebind_the_published_key(self):
        a = self.fleets()["fleet-a"]
        self.round()
        old = a.local()
        plans = a.rollouts.plans
        selected = {**SELECTED, "settings": {"changed": True}}
        plan = plans.create(SCOPE, selected, {})
        plans.transition(plan, PlanState.READY, selected=selected)
        write = self.exchange.write_rollout

        def withdraw(*args):
            self.assertTrue(plans.withdraw_ready(plans.get(plan.id), "reverted"))
            return write(*args)

        self.exchange.write_rollout = withdraw
        a.rollouts.coordinate()
        published = self.exchange.read_rollout(SCOPE)
        self.assertNotEqual(published.document["key"], old.key)
        self.exchange.write_rollout = write
        replacement = plans.create(SCOPE, {"revision": "new"}, {})
        plans.transition(replacement, PlanState.READY, selected=selected)
        self.round()
        self.assertEqual(self.exchange.read_rollout(SCOPE), published)
        self.assertFalse(self.submits("fleet-a"))
        self.assertEqual(a.local(), old)


if __name__ == "__main__":
    unittest.main()
