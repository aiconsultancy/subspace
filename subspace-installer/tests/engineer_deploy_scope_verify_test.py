#!/usr/bin/env python3
"""Exercise the fleet-local scoped proof (engineer_deploy_scope_verify.py) with engineer_verify.verify fed synthetic,
read-only evidence: no journal, probe, deploy or other side effect."""

from copy import deepcopy
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_check import expected_checks  # noqa: E402
from engineer_deploy_executor import WriteSet  # noqa: E402
from engineer_deploy_scope_verify import Gathered, Plan, Proof, Reason, Request, Row, prove  # noqa: E402
from engineer_model import API_CHECK, GATEWAY_CHECK  # noqa: E402
from engineer_plans import digest  # noqa: E402
import engineer_verify  # noqa: E402

A, B = "a" * 40, "b" * 40
SCAN = SimpleNamespace(endpoints={API_CHECK: True, GATEWAY_CHECK: True})
DRIFT, REQUESTED, GATHERED, AT, NOW = 1050, 1100, 1120, 1150, 1200
EXPECTED = expected_checks(sites=())
ADMITTED = Request(1, 9, REQUESTED)  # check_now's pair and its requested time


def selection(*names, shared=()):
    return {"components": {name: {"repository": f"example/{name}", "commit": A} for name in (*names, *shared)}}


def inventory(running):
    return {"components": {name: {"status": "match", "runningRevision": {"commit": commit}}
                           for name, commit in running.items()}}


class Prove(unittest.TestCase):
    def setUp(self):
        self.use(selection("subspace"))

    def use(self, selected, writes=None):
        self.selected = selected
        self.plan = Plan(7, "ready", selected, digest(selected))
        self.receipt = {"id": 3, "key": "k" * 64, "plan": 7, "scope": "fleet", "state": "done",
                        "target": deepcopy(selected), "verification": {"at": 900, "healthy": True}}
        self.writes = writes or WriteSet(tuple(sorted(selected["components"])), False, ())

    def verification(self, running=None, target="pins", **probes):
        """engineer_verify.verify's result at AT on synthetic evidence; target "pins" asks for the write set's pins."""
        running = {name: A for name in self.writes.components} if running is None else running
        wanted = {name: A for name in self.writes.components} if target == "pins" else target
        return engineer_verify.verify(wanted, scan=SCAN, inventory=inventory(running), clock=lambda: AT,
                                      **{"sites": lambda: [], "migrations": lambda: (True, "applied"),
                                         "signin": lambda: True, "round_trip": lambda: True, **probes})

    def prove(self, verification=None, *, found=None, gathered=None, drift=DRIFT, max_age=300, now=NOW, **changes):
        verification = self.verification() if verification is None else verification
        found = Row(*ADMITTED, AT, verification) if found is None else found
        gathered = gathered or self.gathered()
        arguments = {"receipt": self.receipt, "plan": self.plan, "writes": self.writes,
                     "request": ADMITTED, "found": found, "expected": EXPECTED,
                     "gathered": gathered, "drift": drift, "max_age": max_age, "now": now, **changes}
        return prove(**arguments)

    def gathered(self, request=ADMITTED, time=GATHERED):
        """A trusted collector's times, gathered for request."""
        return Gathered(request, dict.fromkeys(EXPECTED, time), dict.fromkeys(self.writes.components, time))

    def test_a_new_good_proof_names_its_identity_and_leaves_the_receipt_as_it_was(self):
        before = deepcopy(self.receipt)
        proof = self.prove()
        self.assertEqual(proof, Proof(3, "k" * 64, 7, self.plan.digest, 1, 9, REQUESTED, AT, (("subspace", A),)))
        self.assertEqual(self.receipt, before)
        self.assertIsInstance(self.prove(drift=None), Proof, "no drift to answer")

    def test_sixty_five_local_pins_are_proved_from_the_result_itself(self):
        self.use(selection(*(f"c{index:02d}" for index in range(65))))
        verification = self.verification()
        self.assertNotIn("truncated", verification)
        proof = self.prove(verification)
        self.assertIsInstance(proof, Proof)
        self.assertEqual(len(proof.pins), 65)

    def test_a_shared_component_this_fleet_does_not_host_needs_no_pin(self):
        self.use(selection("subspace", shared=("irc",)), WriteSet(("subspace",), False, ()))
        verification = self.verification()
        self.assertNotIn("irc", verification["revisions"])
        self.assertEqual(self.prove(verification).pins, (("subspace", A),))

    def test_each_wrong_or_missing_local_pin_fails(self):
        self.use(selection("api", "subspace", "web"))
        for running, reason in (({"api": A, "subspace": B, "web": A}, Reason.PIN_MISMATCH),
                                ({"api": A, "web": A}, Reason.PIN_MISSING)):
            with self.subTest(running=running):
                # Asked without a target, the verifier finds nothing wrong: the pins come from the write set alone.
                verification = self.verification(running, target=None)
                self.assertIs(verification["healthy"], True)
                self.assertIs(self.prove(verification), reason)
        self.assertIs(self.prove(self.verification({"api": A, "subspace": B, "web": A})), Reason.UNHEALTHY)

    def test_a_reused_request_or_a_late_verifier_on_stale_evidence_fails(self):
        for drift in (REQUESTED, AT):
            with self.subTest(drift=drift):
                self.assertIs(self.prove(drift=drift), Reason.REUSED, "a check asked before the drift")
        pins = dict.fromkeys(self.writes.components, GATHERED)
        checks = dict.fromkeys(EXPECTED, GATHERED)
        stale = (Gathered(ADMITTED, checks, {**pins, "subspace": REQUESTED - 30}),  # gathered before the request
                 Gathered(ADMITTED, checks, {**pins, "subspace": REQUESTED}),  # not shown to be after it
                 Gathered(ADMITTED, {**checks, "migrations": REQUESTED}, pins),
                 Gathered(ADMITTED, {**checks, "api": DRIFT - 1}, pins),  # before the drift
                 Gathered(ADMITTED, checks, {**pins, "subspace": AT + 1}))  # after the result that used it
        for gathered in stale:
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(gathered=gathered), Reason.EVIDENCE_STALE, "the verifier's at is fresh")
        self.assertIs(self.prove(now=GATHERED + 301), Reason.EVIDENCE_STALE, "older than the caller's bound")
        self.assertIsInstance(self.prove(now=GATHERED + 300), Proof)
        missing = {name: time for name, time in checks.items() if name != "officer-round-trip"}
        for gathered in (Gathered(ADMITTED, missing, pins), Gathered(ADMITTED, checks, {}), (ADMITTED, checks, pins)):
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(gathered=gathered), Reason.EVIDENCE_MISSING)

    def test_unknown_or_cut_down_health_is_never_proof(self):
        self.assertIs(self.prove(self.verification(signin=lambda: None)), Reason.UNKNOWN)
        self.assertIs(self.prove(self.verification(migrations=lambda: (False, "pending"))), Reason.UNHEALTHY)
        receipts = [SimpleNamespace(name=f"site-check-{index:02d}-" + "n" * 40, outcome="exited", exit_code=0)
                    for index in range(64)]
        cut = self.verification(sites=lambda: receipts)
        self.assertTrue(cut["truncated"])
        expected = expected_checks(sites=[receipt.name for receipt in receipts])
        self.assertIs(self.prove(cut, expected=expected), Reason.UNKNOWN)

    def test_identity_plan_scope_and_request_mismatches_fail_closed(self):
        verification = self.verification()
        cases = [({"receipt": {**self.receipt, "state": "restored"}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "target": selection("other")}}, Reason.RECEIPT),
                 ({"receipt": {**self.receipt, "scope": "shared:irc"}}, Reason.RECEIPT),
                 ({"plan": self.plan._replace(state="superseded")}, Reason.PLAN),
                 ({"plan": self.plan._replace(selected=selection("other"))}, Reason.PLAN),
                 ({"writes": WriteSet(("other",), False, ())}, Reason.SCOPE),
                 ({"writes": WriteSet((), False, ())}, Reason.SCOPE),
                 ({"writes": ("subspace",)}, Reason.SCOPE),
                 ({"writes": WriteSet(("subspace",), True, ())}, Reason.UNCOVERED),
                 ({"writes": WriteSet(("subspace",), False, ("subspace.mode",))}, Reason.UNCOVERED),
                 ({"request": Request(2, 9, REQUESTED)}, Reason.REQUEST),
                 ({"request": Request(1, 9, REQUESTED + 1)}, Reason.REQUEST),
                 ({"found": Row(*ADMITTED, None, None)}, Reason.PENDING),
                 ({"found": Row(*ADMITTED, AT + 1, verification)},
                  Reason.STALE),
                 ({"found": Row(*ADMITTED, AT, {"at": AT})}, Reason.INVALID),
                 ({"now": AT - 1}, Reason.STALE)]
        for changes, reason in cases:
            with self.subTest(changes=changes):
                self.assertIs(self.prove(verification, **changes), reason)

    def test_the_stored_row_must_be_the_admitted_check_run_and_request(self):
        verification = self.verification()
        for found in (Row(1, None, REQUESTED, AT, verification), Row(1, 10, REQUESTED, AT, verification),
                      Row(True, 9, REQUESTED, AT, verification), Row(2, 9, REQUESTED, AT, verification),
                      {"id": 1, "requested": REQUESTED, "at": AT, "verification": verification}):
            with self.subTest(found=found):
                self.assertIs(self.prove(found=found), Reason.REQUEST, "a missing or other run is never proof")
        self.assertIs(self.prove(request=Request(1, 10, REQUESTED)), Reason.REQUEST)

    def test_gather_times_count_only_for_the_request_they_were_gathered_for(self):
        later = Request(2, 10, AT)  # a second check-now, admitted after the first settled
        cases = [(self.gathered(later, AT + 20), Reason.EVIDENCE_MISSING),  # fresh, but another request's
                 (self.gathered(ADMITTED._replace(run=10)), Reason.EVIDENCE_MISSING),
                 (self.gathered(ADMITTED._replace(requested=REQUESTED - 1)), Reason.EVIDENCE_MISSING),
                 (self.gathered(tuple(ADMITTED)), Reason.EVIDENCE_MISSING)]
        for gathered, reason in cases:
            with self.subTest(gathered=gathered.request):
                self.assertIs(self.prove(gathered=gathered), reason)
        # The later request is proved with its own row and its own collection, not the first one's.
        settled = engineer_verify.verify({"subspace": A}, scan=SCAN, inventory=inventory({"subspace": A}),
                                         clock=lambda: AT + 30, sites=lambda: [], migrations=lambda: (True, "ok"),
                                         signin=lambda: True, round_trip=lambda: True)
        arguments = {"request": later, "found": Row(*later, AT + 30, settled), "now": AT + 40}
        self.assertIs(self.prove(gathered=self.gathered(), **arguments), Reason.EVIDENCE_MISSING)
        proof = self.prove(gathered=self.gathered(later, AT + 20), **arguments)
        self.assertEqual((proof.check, proof.run, proof.requested, proof.at), (2, 10, AT, AT + 30))

    def test_the_callers_own_bounds_are_required(self):
        for changes in ({"max_age": None}, {"now": 1.5}, {"drift": -1}, {"expected": {"api"}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.prove(**changes)


if __name__ == "__main__":
    unittest.main()
