#!/usr/bin/env python3
"""Exercise the fleet-local scoped proof (engineer_deploy_scope_verify.py) with engineer_verify.verify fed synthetic,
read-only evidence: no journal, probe, deploy or other side effect."""

from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import sys
from types import MappingProxyType, SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_check import expected_checks  # noqa: E402
import engineer_deploy_scope_verify as scope_verify  # noqa: E402
from engineer_deploy_scope_verify import Gathered, Held, Proof, Reason, Request, Row, prove  # noqa: E402
from engineer_deploys import deploy_key  # noqa: E402
from engineer_model import API_CHECK, GATEWAY_CHECK  # noqa: E402
from engineer_plan_model import PlanState  # noqa: E402
from engineer_plans import VALUE_LIMIT, Plan, digest  # noqa: E402
import engineer_verify  # noqa: E402

A, B = "a" * 40, "b" * 40
SCAN = SimpleNamespace(endpoints={API_CHECK: True, GATEWAY_CHECK: True})
DONE, DRIFT, REQUESTED, GATHERED, AT, NOW = 1000, 1050, 1100, 1120, 1150, 1200  # in this order
EXPECTED = expected_checks(sites=())
ADMITTED = Request(check=1, run=9, requested=REQUESTED)  # check_now's pair and the caller's record of its time
UNSET = object()  # a fixture default, so an explicit None reaches prove()


def pin(name, commit=A):
    return {"repository": f"https://github.com/example-oss/{name}", "commit": commit}


def selection(*names, deployment=False, settings=None, commit=A):
    selected = {"components": {name: pin(name, commit) for name in names}}
    if deployment:
        selected["deployment"] = pin("deployment")
    if settings is not None:
        selected["settings"] = settings
    return selected


def inventory(running):
    return {"components": {name: {"status": "match", "runningRevision": {"commit": commit}}
                           for name, commit in running.items()}}


def inputs(components, deployment=False, settings=()):
    """phase_inputs as the executor stores them when quiescing starts."""
    return {"entry": "0123456789abcdef",
            "writes": {"components": list(components), "deployment": deployment, "settings": list(settings)}}


def stored(result):
    """A result as the settlement stores it and a read decodes it."""
    return json.loads(json.dumps(result, sort_keys=True, separators=(",", ":")))


class Prove(unittest.TestCase):
    def setUp(self):
        self.use(selection("subspace"))

    def use(self, selected, configured=None, shared=None, local=None, **frozen):
        """A done deploy of selected, admitted under settings configuring configured and sharing shared; its frozen
        write set holds local (by default what admission gives) and the frozen flags."""
        configured = {"subspace", *(selected["components"] if configured is None else configured)}
        shared = shared or {}
        self.config = {"stateDir": "/var/lib/example/engineer", "fleetConfig": "/etc/example/fleet.json",
                       "fleet": "fleet-a", "shared": shared, "components": {name: {} for name in sorted(configured)}}
        self.local = tuple(sorted(name for name in selected["components"] if name in configured
                                  and name not in shared)) if local is None else local
        self.held = Held(plan=7, digest=digest(selected))
        self.plan = Plan(id=7, scope="fleet", target={"subspace": "main"}, base={"subspace": A}, state=PlanState.READY,
                         selected=deepcopy(selected), version=4)
        self.receipt = {"id": 3, "key": deploy_key("fleet-a", "fleet", digest(selected)), "plan": 7, "scope": "fleet",
                        "state": "done", "target": deepcopy(selected), "phase_inputs": inputs(self.local, **frozen),
                        "phase": {"queued": 900, "quiescing": 910, "capturing": 920, "applying": 930,
                                  "migrating": 940, "verifying": 950, "resuming": 990, "done": DONE},
                        "verification": {"at": 900, "healthy": True}}

    def verification(self, running=None, target="pins", **probes):
        """The stored §3 result at AT on synthetic evidence; target "pins" asks for the local pins."""
        running = dict.fromkeys(self.local, A) if running is None else running
        wanted = dict.fromkeys(self.local, A) if target == "pins" else target
        return stored(engineer_verify.verify(wanted, scan=SCAN, inventory=inventory(running), clock=lambda: AT,
                                             **{"sites": lambda: [], "migrations": lambda: (True, "applied"),
                                                "signin": lambda: True, "round_trip": lambda: True, **probes}))

    def gathered(self, request=ADMITTED, time=GATHERED):
        """A trusted collector's times, gathered for request."""
        return Gathered(request=request, checks=dict.fromkeys(EXPECTED, time), pins=dict.fromkeys(self.local, time))

    def prove(self, verification=UNSET, *, found=UNSET, gathered=UNSET, drift=DRIFT, max_age=300, now=NOW, **changes):
        verification = self.verification() if verification is UNSET else verification
        arguments = {"receipt": self.receipt, "held": self.held, "plan": self.plan, "config": self.config,
                     "request": ADMITTED,
                     "expected": EXPECTED,
                     "found": Row(request=ADMITTED, at=AT, verification=verification) if found is UNSET else found,
                     "gathered": self.gathered() if gathered is UNSET else gathered,
                     "drift": drift, "max_age": max_age, "now": now, **changes}
        return prove(**arguments)

    def test_a_new_good_proof_names_its_identity_and_leaves_the_receipt_as_it_was(self):
        before = deepcopy(self.receipt)
        proof = self.prove()
        self.assertEqual(proof, Proof(deploy=3, key=self.receipt["key"], plan=7, digest=self.held.digest, check=1,
                                      run=9, requested=REQUESTED, at=AT, pins=(("subspace", A),)))
        self.assertEqual(self.receipt, before)
        self.assertIsInstance(self.prove(drift=None), Proof, "no drift to answer")

    def test_sixty_five_local_pins_are_proved_from_the_result_itself(self):
        self.use(selection(*(f"c{index:02d}" for index in range(65))))
        verification = self.verification()
        self.assertNotIn("truncated", verification)
        self.assertEqual(len(self.prove(verification).pins), 65)

    def test_shared_components_need_no_pin_but_each_local_pin_does(self):
        selected = selection("api", "irc", "subspace", "web")
        for configured, shared in ((("api", "subspace", "web"), {"irc": "fleet-b"}),  # hosted elsewhere
                                   (("api", "irc", "subspace", "web"), {"irc": "fleet-a"})):  # hosted here
            with self.subTest(shared=shared):
                self.use(selected, configured, shared)
                self.assertEqual(self.local, ("api", "subspace", "web"), "verify-only under the fleet scope")
                verification = self.verification()
                self.assertNotIn("irc", verification["revisions"])
                self.assertEqual([name for name, _ in self.prove(verification).pins], ["api", "subspace", "web"])
        for running, reason in (({"api": A, "subspace": B, "web": A}, Reason.PIN_MISMATCH),
                                ({"api": A, "web": A}, Reason.PIN_MISSING)):
            with self.subTest(running=running):
                # Asked without a target, the verifier finds nothing wrong: the pins come from the scope alone.
                verification = self.verification(running, target=None)
                self.assertIs(verification["healthy"], True)
                self.assertIs(self.prove(verification), reason)

    def test_the_frozen_scope_must_be_exactly_what_admission_gives(self):
        verification = self.verification()
        broken = [None, {}, {"writes": inputs(["subspace"])["writes"]}, {**inputs(["subspace"]), "writes": None},
                  {**inputs([]), "writes": {**inputs([])["writes"], "components": "subspace"}},  # not a list
                  inputs([]), inputs(["other"]), inputs(["subspace", "subspace"]),
                  {**inputs(["subspace"]), "writes": {**inputs(["subspace"])["writes"], "extra": True}}]
        for phase_inputs in broken:
            with self.subTest(phase_inputs=phase_inputs):
                self.receipt["phase_inputs"] = phase_inputs
                self.assertIs(self.prove(verification), Reason.SCOPE)
        shared = {"irc": "fleet-a"}  # hosted here, still verify-only
        cases = [(selection("api", "irc", "subspace"), ("api",), "a narrower set that drops an admitted local pin"),
                 (selection("api", "irc", "subspace"), ("api", "irc", "subspace"), "a hosted shared component written"),
                 (selection("api", "irc", "web"), ("api",), "web neither configured nor shared"),
                 (selection("api", "irc", "subspace"), ("subspace", "api"), "unsorted")]
        for selected, local, why in cases:
            with self.subTest(why):
                self.use(selected, configured=("api", "irc"), shared=shared, local=local)
                self.assertIs(self.prove(self.verification(target=None)), Reason.SCOPE)
        self.use(selection("api", "irc", "subspace"), configured=("api", "irc"), shared=shared)
        self.assertEqual(self.prove().pins, (("api", A), ("subspace", A)), "the same deploy, frozen as admitted")
        self.use(selection("subspace", commit="c" * 64))
        self.assertIs(self.prove(self.verification(target=None)), Reason.SCOPE,
                      "a 64-hex commit is no pin the admission accepts")
        self.use(selection("subspace"))
        self.config = {**self.config, "fleet": "fleet-b"}
        self.assertIs(self.prove(verification), Reason.SCOPE, "the key is not this fleet's under the admission")

    def test_malformed_stored_target_selection_or_row_time_is_a_reason(self):
        for target in (None, [], "x", {"components": {"subspace"}}, {1: "x", "a": "y"}):  # no JSON object
            with self.subTest(target=target):
                self.assertIs(self.prove(receipt={**self.receipt, "target": target}), Reason.RECEIPT)
                self.assertIs(self.prove(plan=replace(self.plan, selected=target)), Reason.PLAN)
        listed = {"components": {"subspace": {**pin("subspace"), "mirrors": ["a", "b"], "weights": {"1": 2}}}}
        twins = [{"components": {"subspace": {**pin("subspace"), "mirrors": ("a", "b"), "weights": {"1": 2}}}},
                 {"components": {"subspace": {**pin("subspace"), "mirrors": ["a", "b"], "weights": {1: 2}}}}]
        self.use(listed)
        self.assertIsInstance(self.prove(), Proof, "ordinary nested JSON")
        for twin in twins:  # encoding would coerce it to the stored selection, digest and all
            with self.subTest(twin=twin):
                self.assertEqual(digest(twin), self.held.digest)
                self.assertIs(self.prove(receipt={**self.receipt, "target": twin}), Reason.RECEIPT)
                self.assertIs(self.prove(plan=replace(self.plan, selected=twin)), Reason.PLAN)
        self.setUp()
        target = self.receipt["target"]
        for odd in ({**target, "ratio": float("nan")}, {**target, "limit": float("inf")},
                    {**target, "notes": "n" * VALUE_LIMIT}):  # past the plan store's limit
            with self.subTest(odd=str(odd)[:60]):
                held, plan = Held(7, digest(odd)), replace(self.plan, selected=odd)
                self.assertIs(self.prove(receipt={**self.receipt, "target": odd}, held=held, plan=plan),
                              Reason.RECEIPT)
        for value in ([], "x", None):  # the same non-object stored on both sides still names no target
            with self.subTest(value=value):
                self.assertIs(self.prove(receipt={**self.receipt, "target": value}, held=Held(7, digest(value)),
                                         plan=replace(self.plan, selected=value)), Reason.RECEIPT)
        receipt = dict(self.receipt)
        del receipt["target"]
        self.assertIs(self.prove(receipt=receipt), Reason.RECEIPT)
        verification = self.verification()
        self.assertIs(self.prove(found=Row(request=ADMITTED, at=float(AT), verification=verification)), Reason.STALE)

    def test_empty_settings_prove_and_a_cut_down_revision_map_never_does(self):
        self.use(selection("subspace", settings={}))
        self.assertIsInstance(self.prove(), Proof, "no setting written")
        surveyed = {"subspace": A, **{f"component-{index:03d}": A for index in range(120)}}  # one written, all seen
        verification = self.verification(surveyed)
        self.assertTrue(verification["truncated"], "the surveyed revision map crossed the byte limit")
        self.assertIs(self.prove(verification), Reason.UNKNOWN)

    def test_a_ready_row_of_another_plan_with_the_same_selection_never_proves(self):
        other = replace(self.plan, id=8)  # READY, same selection and digest, not the deploy's plan
        self.assertIs(self.prove(plan=other), Reason.PLAN)
        self.assertIs(self.prove(plan=other, held=Held(8, self.held.digest)), Reason.RECEIPT, "the receipt is 7's")

    def test_a_check_coalesced_onto_an_earlier_request_never_proves(self):
        for requested in (DONE - 10, DRIFT - 10):  # check_now returned a pending check asked earlier
            early = ADMITTED._replace(requested=requested)
            for verification in (None, self.verification()):
                with self.subTest(requested=requested, pending=verification is None):
                    found = Row(request=early, at=None if verification is None else AT, verification=verification)
                    self.assertIs(self.prove(request=early, found=found, gathered=self.gathered(early)),
                                  Reason.REUSED)

    def test_repository_or_settings_writes_never_prove_and_are_never_classified(self):
        verification = self.verification()
        nested = {"subspace.limits": {"workers": 4, "queues": [{"name": "default", "weight": 2}]}, "subspace.mode": "x"}
        targets = [(selection("subspace", deployment=True, settings=nested), {"deployment": True,
                                                                             "settings": sorted(nested)}),
                   (selection("subspace", deployment=True, settings=nested), {}),  # flags left out: still refused
                   (selection("subspace", settings=nested), {"settings": sorted(nested)}),
                   (selection("irc", deployment=True), {"deployment": True})]  # the repository only
        for selected, frozen in targets:
            with self.subTest(selected=selected, frozen=frozen), mock.patch.object(scope_verify, "write_set") as rules:
                self.use(selected, shared={"irc": "fleet-b"}, **frozen)
                self.assertIs(self.prove(verification), Reason.UNCOVERED)
                rules.assert_not_called()
        for frozen in ({"deployment": True}, {"settings": ["subspace.mode"]}):  # a component-only target
            with self.subTest(frozen=frozen):
                self.use(selection("subspace", settings={}), **frozen)
                self.assertIs(self.prove(verification), Reason.SCOPE)

    def test_a_named_site_check_needs_its_own_gather_time(self):
        receipts = [SimpleNamespace(name="web", outcome="exited", exit_code=0)]
        expected = expected_checks(sites=["web"])
        verification = self.verification(sites=lambda: receipts)
        gathered = Gathered(request=ADMITTED, checks=dict.fromkeys(expected, GATHERED),
                            pins=dict.fromkeys(self.local, GATHERED))
        self.assertIsInstance(self.prove(verification, expected=expected, gathered=gathered), Proof)
        missing = gathered._replace(checks={name: time for name, time in gathered.checks.items() if name != "site:web"})
        self.assertIs(self.prove(verification, expected=expected, gathered=missing), Reason.EVIDENCE_MISSING)

    def test_a_reused_request_or_stale_evidence_fails_whatever_the_verifiers_at(self):
        for drift in (REQUESTED, AT):
            with self.subTest(drift=drift):
                self.assertIs(self.prove(drift=drift), Reason.REUSED, "a check asked before the drift")
        pins, checks = dict.fromkeys(self.local, GATHERED), dict.fromkeys(EXPECTED, GATHERED)
        stale = [(checks, {"subspace": REQUESTED - 30}),  # gathered before the request
                 (checks, {"subspace": REQUESTED}), ({**checks, "migrations": REQUESTED}, pins),  # not after it
                 ({**checks, "api": DRIFT - 1}, pins), (checks, {"subspace": AT + 1})]  # after the result
        for times, pin_times in stale:
            with self.subTest(times=times, pins=pin_times):
                self.assertIs(self.prove(gathered=Gathered(request=ADMITTED, checks=times, pins=pin_times)),
                              Reason.EVIDENCE_STALE)
        self.assertIs(self.prove(now=GATHERED + 301), Reason.EVIDENCE_STALE, "older than the caller's bound")
        self.assertIsInstance(self.prove(now=GATHERED + 300), Proof)
        missing = {name: time for name, time in checks.items() if name != "officer-round-trip"}
        for gathered in (Gathered(request=ADMITTED, checks=missing, pins=pins), None,
                         Gathered(request=ADMITTED, checks=checks, pins={}),
                         Gathered(request=ADMITTED, checks=MappingProxyType(checks), pins=pins)):
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(gathered=gathered), Reason.EVIDENCE_MISSING)

    def test_a_re_proof_must_be_asked_after_the_deploy_completed(self):
        verification = self.verification()
        for phase in (None, [], {}, {"done": None}, {"done": "1000"}, {"done": True}, {"done": -1}, {"done": 1.5}):
            with self.subTest(phase=phase):
                self.assertIs(self.prove(verification, receipt={**self.receipt, "phase": phase}), Reason.RECEIPT)
        before = deepcopy(self.receipt)
        for done in (REQUESTED, REQUESTED + 1, AT):  # asked at or before completion, otherwise healthy and fresh
            with self.subTest(done=done):
                receipt = {**self.receipt, "phase": {**self.receipt["phase"], "done": done}}
                for drift in (None, DRIFT):
                    self.assertIs(self.prove(verification, receipt=receipt, drift=drift), Reason.REUSED)
        self.assertEqual(self.receipt, before)
        self.assertIsInstance(self.prove(verification, drift=None), Proof, "done, requested, gathered, at in order")

    def test_each_gather_time_is_capped_by_the_check_entry_that_used_it(self):
        verification = self.verification()
        for entry in verification["checks"]:
            if entry["name"] in ("api", "revisions"):
                entry["at"] = AT - 20  # sampled before the result's at
        self.assertIsInstance(self.prove(verification), Proof, "gathered before both entries")
        late = AT - 10
        for gathered in (Gathered(request=ADMITTED, checks={**dict.fromkeys(EXPECTED, GATHERED), "api": late},
                                  pins=dict.fromkeys(self.local, GATHERED)),
                         Gathered(request=ADMITTED, checks=dict.fromkeys(EXPECTED, GATHERED),
                                  pins=dict.fromkeys(self.local, late))):  # the revisions check used the pins
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(verification, gathered=gathered), Reason.EVIDENCE_STALE)

    def test_unknown_or_cut_down_health_is_never_proof(self):
        self.assertIs(self.prove(self.verification(signin=lambda: None)), Reason.UNKNOWN)
        self.assertIs(self.prove(self.verification(migrations=lambda: (False, "pending"))), Reason.UNHEALTHY)
        receipts = [SimpleNamespace(name=f"site-check-{index:02d}-" + "n" * 40, outcome="exited", exit_code=0)
                    for index in range(64)]
        cut = self.verification(sites=lambda: receipts)
        self.assertTrue(cut["truncated"])
        expected = expected_checks(sites=[receipt.name for receipt in receipts])
        self.assertIs(self.prove(cut, expected=expected), Reason.UNKNOWN)

    def test_stored_identity_and_plan_mismatches_fail_closed(self):
        verification = self.verification()
        cases = [({"receipt": {**self.receipt, "state": "restored"}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "target": selection("other")}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "scope": "shared:irc"}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "key": "K" * 64}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "id": "3"}}, Reason.RECEIPT),
                 ({"receipt": None}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "plan": True}, "held": Held(1, self.held.digest),
                   "plan": replace(self.plan, id=1)}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "plan": 8}}, Reason.RECEIPT),
                 ({"plan": replace(self.plan, state=PlanState.SUPERSEDED)}, Reason.PLAN),
                 ({"plan": replace(self.plan, state="ready")}, Reason.PLAN),  # not PlanState.READY itself
                 ({"plan": replace(self.plan, selected=selection("other"))}, Reason.PLAN),
                 ({"plan": None}, Reason.PLAN), ({"plan": replace(self.plan, id=True)}, Reason.PLAN),
                 ({"found": Row(request=ADMITTED, at=None, verification=None)}, Reason.PENDING),
                 ({"found": Row(request=ADMITTED, at=AT + 1, verification=verification)}, Reason.STALE),
                 ({"found": Row(request=ADMITTED, at=None, verification=verification)}, Reason.STALE),
                 ({"found": Row(request=ADMITTED, at=AT, verification={"at": AT})}, Reason.INVALID),
                 ({"now": AT - 1}, Reason.STALE)]
        for changes, reason in cases:
            with self.subTest(changes=changes):
                self.assertIs(self.prove(verification, **changes), reason)

    def test_the_stored_row_must_be_the_admitted_request(self):
        verification = self.verification()
        for request in (ADMITTED._replace(run=None), ADMITTED._replace(run=10), ADMITTED._replace(check=True),
                        ADMITTED._replace(check=2), tuple(ADMITTED)):
            with self.subTest(request=request):
                self.assertIs(self.prove(found=Row(request=request, at=AT, verification=verification)),
                              Reason.REQUEST, "a missing or other run is never proof")
        self.assertIs(self.prove(found=None), Reason.REQUEST, "no such row")
        self.assertIs(self.prove(request=ADMITTED._replace(run=10)), Reason.REQUEST)

    def test_gather_times_count_only_for_the_request_they_were_gathered_for(self):
        later = Request(check=2, run=10, requested=AT)  # a second check-now, admitted after the first settled
        for request in (later, ADMITTED._replace(run=10), ADMITTED._replace(requested=REQUESTED - 1),
                        ADMITTED._replace(check=True), tuple(ADMITTED)):
            with self.subTest(request=request):
                self.assertIs(self.prove(gathered=self.gathered(request, AT - 10)), Reason.EVIDENCE_MISSING)
        # The later request is proved with its own row and its own collection, not the first one's.
        settled = stored(engineer_verify.verify({"subspace": A}, scan=SCAN, inventory=inventory({"subspace": A}),
                                                clock=lambda: AT + 30, sites=lambda: [],
                                                migrations=lambda: (True, "ok"), signin=lambda: True,
                                                round_trip=lambda: True))
        arguments = {"request": later, "found": Row(request=later, at=AT + 30, verification=settled), "now": AT + 40}
        self.assertIs(self.prove(gathered=self.gathered(), **arguments), Reason.EVIDENCE_MISSING)
        proof = self.prove(gathered=self.gathered(later, AT + 20), **arguments)
        self.assertEqual((proof.check, proof.run, proof.requested, proof.at), (2, 10, AT, AT + 30))

    def test_a_result_past_any_stored_shape_is_refused_before_checked_reads_it(self):
        good = self.verification()
        entry = good["checks"][0]
        oversized = [{**good, "revisions": {**good["revisions"], **{f"c{index:03d}": A for index in range(100)}}},
                     {**good, "checks": good["checks"] + [entry] * 80},
                     {**good, "checks": [{**entry, "observed": "o" * 141}] + good["checks"][1:]},
                     {**good, "checks": [{**entry, "extra": 1}] + good["checks"][1:]},
                     {**good, "revisions": {"n" * 65: A}}, {**good, "revisions": {"subspace": "a" * 65}},
                     {**good, "checks": [{**entry, "name": "site:" + "s" * 65}] + good["checks"][1:]},
                     {**good, "extra": 1, "more": 2}]
        for verification in oversized:
            with self.subTest(verification=str(verification)[:60]), \
                    mock.patch.object(scope_verify, "checked", wraps=scope_verify.checked) as judged:
                self.assertIs(self.prove(verification), Reason.INVALID)
                judged.assert_not_called()
        # Within the shape bounds yet past RESULT_LIMIT, not cut down by the producer: checked() refuses it.
        heavy = {**good, "revisions": {**good["revisions"],
                                       **{f"component-{index:02d}-" + "n" * 50: A for index in range(80)}}}
        with mock.patch.object(scope_verify, "checked", wraps=scope_verify.checked) as judged:
            self.assertIs(self.prove(heavy), Reason.INVALID)
            judged.assert_called_once()

    def test_a_frozen_write_set_of_another_size_is_refused_before_it_is_decoded(self):
        writes = inputs(["subspace"])["writes"]
        for phase_inputs in ({**inputs([]), "writes": {**writes, "components": ["subspace"] * 1000}},
                             {**inputs([]), "writes": {**writes, "settings": ["subspace.mode"]}},
                             {**inputs([]), "writes": {**writes, "extra": []}}):
            with self.subTest(phase_inputs=str(phase_inputs)[:60]), \
                    mock.patch.object(scope_verify, "frozen", wraps=scope_verify.frozen) as decoded:
                self.assertIs(self.prove(receipt={**self.receipt, "phase_inputs": phase_inputs}), Reason.SCOPE)
                decoded.assert_not_called()

    def test_stored_records_are_plain_and_identities_are_checked_before_compared(self):
        self.assertIs(self.prove(receipt=MappingProxyType(self.receipt)), Reason.RECEIPT)
        self.assertIs(self.prove(receipt={**self.receipt, "phase": MappingProxyType(self.receipt["phase"])}),
                      Reason.RECEIPT)

        class Unequal:  # an identity that is not a Request is never compared
            def __eq__(self, other):
                raise AssertionError("compared")
            __hash__ = None
        verification = self.verification()
        self.assertIs(self.prove(found=Row(request=Unequal(), at=AT, verification=verification)), Reason.REQUEST)
        self.assertIs(self.prove(gathered=Gathered(request=Unequal(), checks={}, pins={})), Reason.EVIDENCE_MISSING)

    def test_the_callers_own_inputs_raise_when_malformed(self):
        cases = [{"max_age": None}, {"now": 1.5}, {"drift": -1}, {"expected": {"api"}},
                 {"expected": EXPECTED | {"Site Check"}}, {"expected": EXPECTED | {1}},
                 {"held": (7, "d" * 64)}, {"held": Held(7, "d" * 12)}, {"held": Held(True, self.held.digest)},
                 {"plan": (7, "ready", {}, "d" * 64)}, {"config": None}, {"config": {"fleet": "fleet-a"}},
                 {"config": {**self.config, "stateDir": "relative"}}, {"config": {**self.config, "fleet": None}},
                 {"config": {**self.config, "shared": ["irc"]}},
                 {"request": tuple(ADMITTED)}, {"request": ADMITTED._replace(run=True)},
                 {"found": {"id": 1, "run": 9, "requested": REQUESTED}}, {"gathered": (ADMITTED, {}, {})}]
        for changes in cases:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.prove(**changes)


if __name__ == "__main__":
    unittest.main()
