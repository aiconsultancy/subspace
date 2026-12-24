#!/usr/bin/env python3
"""Exercise the fleet-local scoped proof (engineer_deploy_scope_verify.py) through the private reader
(engineer_deploy_proof_reader.py): rows are stored in a synthetic SQLite journal as the stores write them, read once,
and judged, with engineer_verify.verify fed synthetic, read-only evidence. No deploy, probe or other side effect."""

import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploy_recheck import Collected  # noqa: E402
from engineer_deploy_check import Outcome, expected_checks, settle  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
from engineer_deploy_proof_reader import Refusal, read  # noqa: E402
import engineer_deploy_recheck as rechecks  # noqa: E402
import engineer_deploy_scope_verify as scope_verify  # noqa: E402
from engineer_deploy_scope_verify import Gathered, Held, Proof, Reason, Request, prove  # noqa: E402
from engineer_deploy_status import check_now  # noqa: E402
from engineer_deploys import deploy_key  # noqa: E402
from engineer_journal import Journal  # noqa: E402
from engineer_model import API_CHECK, GATEWAY_CHECK  # noqa: E402
from engineer_plan_model import PlanState  # noqa: E402
from engineer_plans import VALUE_LIMIT, digest, encoded  # noqa: E402
import engineer_installed_pins as installed  # noqa: E402
from engineer_inventory import Host, InventorySnapshot  # noqa: E402
import engineer_verify  # noqa: E402

A, B = "a" * 40, "b" * 40
SCAN = SimpleNamespace(endpoints={API_CHECK: True, GATEWAY_CHECK: True})
DONE, DRIFT, REQUESTED, GATHERED, AT, NOW = 1000, 1050, 1100, 1120, 1150, 1200  # in this order
EXPECTED = expected_checks(sites=())
ADMITTED = Request(check=1, run=9, requested=REQUESTED)  # check_now's pair and the caller's record of its time
UNSET = object()  # a fixture default, so an explicit None reaches prove()
PHASE = {"queued": 900, "quiescing": 910, "capturing": 920, "applying": 930, "migrating": 940, "verifying": 950,
         "resuming": 990, "done": DONE}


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
    """A result as the settlement stores it."""
    return json.dumps(result, sort_keys=True, separators=(",", ":"))


class Prove(unittest.TestCase):
    def setUp(self):
        self.use(selection("subspace"))

    def use(self, selected, configured=None, shared=None, local=None, **frozen):
        """A journal holding a done deploy 3 of plan 7's selected, admitted under settings configuring configured
        and sharing shared, its frozen write set local (by default what admission gives), and check 1 settled."""
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = sqlite3.connect(Path(folder.name) / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        Journal(self.db, lambda: 900)
        configured = {"subspace", *(selected["components"] if configured is None else configured)}
        shared = shared or {}
        self.config = {"stateDir": "/var/lib/example/engineer", "fleetConfig": "/etc/example/fleet.json",
                       "fleet": "fleet-a", "shared": shared, "components": {name: {} for name in sorted(configured)}}
        self.local = tuple(sorted(name for name in selected["components"] if name in configured
                                  and name not in shared)) if local is None else local
        self.held = Held(plan=7, digest=digest(selected))
        self.plan(7, selected)
        self.db.execute("INSERT INTO deploys (id, key, plan, trigger, scope, target, state, phase, phase_inputs, "
                        "created, updated) VALUES (3, ?, 7, 'plan', 'fleet', ?, 'done', ?, ?, 900, 1000)",
                        (deploy_key("fleet-a", "fleet", digest(selected),
                                    excluded=shared.keys() & selected["components"].keys()), encoded(selected), encoded(PHASE),
                         encoded(inputs(self.local, **frozen))))
        self.db.execute("INSERT INTO deploy_checks (id, requested, run, at, verification) VALUES (1, ?, 9, ?, ?)",
                        (REQUESTED, AT, stored(self.verification())))
        self.db.commit()

    def plan(self, plan_id, selected, state="ready"):
        self.db.execute("INSERT INTO update_plans (id, scope, target, base, state, selected, created, updated) "
                        "VALUES (?, 'subspace', ?, '{}', ?, ?, 900, 900)",
                        (plan_id, encoded({"subspace": f"main-{plan_id}"}), state, encoded(selected)))

    def verification(self, running=None, target="pins", at=AT, **probes):
        """The §3 result at at on synthetic evidence; target "pins" asks for the local pins."""
        running = dict.fromkeys(self.local, A) if running is None else running
        wanted = dict.fromkeys(self.local, A) if target == "pins" else target
        return engineer_verify.verify(wanted, scan=SCAN, inventory=inventory(running), clock=lambda: at,
                                      **{"sites": lambda: [], "migrations": lambda: (True, "applied"),
                                         "signin": lambda: True, "round_trip": lambda: True, **probes})

    def store(self, statement, *arguments):
        self.db.execute(statement, arguments)
        self.db.commit()

    def settle(self, result):
        self.store("UPDATE deploy_checks SET verification=? WHERE id=1", stored(result))

    def gathered(self, request=ADMITTED, time=GATHERED, expected=EXPECTED):
        """A trusted collector's times, gathered for request."""
        return Gathered(request=request, checks=dict.fromkeys(expected, time), pins=dict.fromkeys(self.local, time))

    def snapshot(self, deploy=3, plan=7, check=1):
        return read(self.db, deploy=deploy, plan=plan, check=check)

    def prove(self, *, snapshot=UNSET, gathered=UNSET, **changes):
        arguments = {"snapshot": self.snapshot() if snapshot is UNSET else snapshot, "held": self.held,
                     "config": self.config, "request": ADMITTED, "expected": EXPECTED,
                     "gathered": self.gathered() if gathered is UNSET else gathered,
                     "drift": DRIFT, "max_age": 300, "now": NOW, **changes}
        return prove(**arguments)

    def pending_batch(self):
        target = {**selection("subspace", deployment=True), "upgrade": True}
        self.use(target, deployment=True)
        self.store("UPDATE deploy_checks SET verification=NULL, at=NULL")
        repo = target["deployment"]["repository"]
        self.config["deploymentRepositoryUrl"] = repo
        entries = {name: {"repository": f"example-oss/{name}", "commit": A, "release": ""}
                   for name in ("subspace", "stargate")}
        selected = installed.selection(repo + ".git", A, entries, "d" * 64)
        return installed.decode(installed.record(selected))

    def recheck(self, receipt, collect=None, now=AT, observed=None, clock=None):
        def batch(_config, _pins, _clock, *, origins):
            return Collected(self.verification(_pins), dict.fromkeys(EXPECTED, AT), dict.fromkeys(_pins, AT))

        capture = mock.Mock(return_value=receipt)
        if receipt is False:
            self.addCleanup(capture.assert_not_called)
        return rechecks.settle_and_prove(
                self.db, deploy=3, held=self.held, config=self.config, request=ADMITTED, expected=EXPECTED,
                collect=collect or batch, drift=DRIFT, max_age=300, clock=clock or (lambda: now),
                capture=capture, observe=lambda: dict(receipt.components) if observed is None else observed)

    def collector(self, scan, sites=lambda: ()):
        return rechecks.FreshChecks(host=Host(None, (), None, (), None), scan=scan, migrations=lambda: (True, "applied"),
                                    sites=sites, signin=lambda: True, round_trip=lambda: True)

    def test_deployment_only_checks_the_installed_pair_and_finishes_after_probes(self):
        receipt = self.pending_batch()
        self.use(selection("api", deployment=True), shared={"api": "fleet-b"}, deployment=True)
        self.store("UPDATE deploy_checks SET verification=NULL, at=NULL")
        self.config["deploymentRepositoryUrl"] = receipt.repository
        sample = InventorySnapshot(inventory({"subspace": A, "stargate": A}), {})
        clock = mock.Mock(return_value=GATHERED)

        def sites():
            clock.return_value = AT
            return ()

        def collect(config, pins, _clock, *, origins):
            self.assertEqual(pins, {"subspace": A, "stargate": A})
            batch = self.collector(lambda: SCAN, sites)(config, pins, clock, origins=origins)
            self.assertEqual(batch.verification["at"], AT)
            self.assertEqual(batch.pins, dict.fromkeys(pins, GATHERED))
            return batch

        with mock.patch.object(rechecks, "installed_snapshot", return_value=sample):
            result = self.recheck(receipt, collect, clock=clock)
        self.assertIsInstance(result.verdict, Proof)

    def test_fresh_collection_uses_only_admitted_pins_and_preserves_negative_samples(self):
        for commit, verdict in ((A, Proof), (None, Reason.UNKNOWN)):
            with self.subTest(commit=commit):
                receipt = self.pending_batch()
                report = inventory({"subspace": A, "stargate": A})
                report["components"]["subspace"]["runningRevision"] = None
                sample = InventorySnapshot(report, {"subspace": SimpleNamespace(payload_commit=commit)})
                scan = mock.Mock(return_value=SCAN)
                collect = self.collector(scan)
                with mock.patch.object(rechecks, "installed_snapshot", side_effect=[OSError(), sample]) as survey:
                    self.assertIs(self.recheck(receipt, collect).outcome, Outcome.UNAVAILABLE)
                    scan.assert_not_called()
                    self.assertIsNone(self.snapshot().check.verification)
                    result = self.recheck(receipt, collect)
                    survey.assert_called_with(self.config, collect.host, receipt.components)
                    scan.assert_called_once_with()
                if verdict is Proof:
                    self.assertIsInstance(result.verdict, Proof)
                else:
                    self.assertIs(result.verdict, verdict)
                self.assertIsNotNone(self.snapshot().check.verification)

    def test_sibling_mismatch_does_not_spend_a_deployment_check(self):
        receipt = self.pending_batch()
        sample = InventorySnapshot(inventory({"subspace": A, "stargate": B}), {})
        with mock.patch.object(rechecks, "installed_snapshot", return_value=sample):
            result = self.recheck(receipt, self.collector(lambda: SCAN))
        self.assertIs(result.outcome, Reason.PIN_MISMATCH)
        self.assertIsNone(self.snapshot().check.verification)

    def test_recheck_uses_only_the_committing_collection_and_local_receipt(self):
        receipt = self.pending_batch()
        result = self.recheck(receipt).verdict
        self.assertIsInstance(result, Proof)
        self.assertEqual(result.deployment_commit, A)
        self.assertEqual(self.recheck(receipt), rechecks.Unsettled(Outcome.ALREADY))

    def test_recheck_rejects_missing_or_contradictory_materialisation(self):
        receipt = self.pending_batch()
        for local, reason in [(None, Reason.UNCOVERED), (receipt._replace(commit=B), Reason.PIN_MISMATCH),
                              (receipt._replace(components={}), Reason.EVIDENCE_MISSING)]:
            self.pending_batch()
            self.assertEqual(self.recheck(local).outcome, reason)
            self.assertIsNone(self.snapshot().check.verification)

    def test_same_second_and_stale_samples_can_retry_the_same_pending_request(self):
        receipt = self.pending_batch()
        self.assertIs(self.recheck(receipt, now=REQUESTED).outcome, Reason.EVIDENCE_STALE)
        self.assertIs(self.recheck(receipt, now=AT + 1).outcome, Reason.EVIDENCE_STALE)
        self.assertIsNone(self.snapshot().check.verification)
        self.assertIsInstance(self.recheck(receipt).verdict, Proof)

    def test_an_unreadable_receipt_settles_as_a_fixed_reason_without_its_text(self):
        self.pending_batch()
        why = "Cannot establish deployment receipt: /etc/example-private/receipt.json belongs to example-person"
        capture = mock.Mock(side_effect=ValueError(why))
        result = rechecks.settle_and_prove(
            self.db, deploy=3, held=self.held, config=self.config, request=ADMITTED, expected=EXPECTED,
            collect=mock.Mock(side_effect=AssertionError("no collection")), drift=DRIFT, max_age=300,
            clock=lambda: AT, capture=capture, observe=mock.Mock(side_effect=AssertionError("no observation")))
        self.assertEqual(result, rechecks.Unsettled(Reason.RECEIPT))
        capture.assert_called_once_with()
        self.assertIsNone(self.snapshot().check.verification)
        rows = [str(row) for table, in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")
                for row in self.db.execute(f"SELECT * FROM {table}")]
        self.assertFalse([row for row in rows for text in ("example-private", "example-person", "Cannot establish")
                          if text in row], "no part of the reason reaches the journal")

    def test_receipt_alone_cannot_cover_a_drifted_component(self):
        self.assertIs(self.recheck(self.pending_batch(), observed={}).outcome, Reason.EVIDENCE_MISSING)

    def test_other_half_of_the_installed_pair_must_match_even_for_one_selected_component(self):
        receipt = self.pending_batch()
        self.assertIs(self.recheck(receipt, observed={"subspace": receipt.components["subspace"]}).outcome, Reason.EVIDENCE_MISSING)
        self.assertIsNone(self.snapshot().check.verification)

    def test_drift_while_probing_rolls_back_the_settlement(self):
        receipt = self.pending_batch()

        def move(_config, _pins, _clock, *, origins):
            self.store("UPDATE deploys SET state='recovering' WHERE id=3")
            return Collected(self.verification(_pins), dict.fromkeys(EXPECTED, AT), dict.fromkeys(_pins, AT))

        self.assertEqual(self.recheck(receipt, move), rechecks.Unsettled(Outcome.STALE))
        self.assertIsNone(self.snapshot().check.verification)

    def test_stale_negative_check_cannot_consume_the_request(self):
        receipt = self.pending_batch()

        def failed(_config, _pins, _clock, *, origins):
            return Collected(self.verification(signin=lambda: False), dict.fromkeys(EXPECTED, REQUESTED),
                             dict.fromkeys(_pins, AT))

        self.assertIs(self.recheck(receipt, failed).outcome, Reason.EVIDENCE_STALE)
        self.assertIsNone(self.snapshot().check.verification)

    def test_disagreeing_observed_pair_does_not_consume_the_request(self):
        receipt = self.pending_batch()
        observed = {**receipt.components, "stargate": (pin("stargate")["repository"], B)}
        self.assertIs(self.recheck(receipt, observed=observed).outcome, Reason.PIN_MISMATCH)
        self.assertIsNone(self.snapshot().check.verification)

    def test_temp_tables_cannot_redirect_settlement(self):
        receipt = self.pending_batch()
        self.store("INSERT OR REPLACE INTO main.reports (run, message, state) VALUES (9, 'pending', 'queued')")
        self.store("CREATE TEMP TABLE reports AS SELECT * FROM main.reports")
        self.store("CREATE TEMP TABLE deploy_checks AS SELECT * FROM main.deploy_checks")
        self.assertIsInstance(self.recheck(receipt).verdict, Proof)
        self.assertEqual(self.db.execute("SELECT message FROM temp.reports").fetchone()[0], "pending")
        self.assertIn("healthy", self.db.execute("SELECT message FROM main.reports WHERE run=9").fetchone()[0])

    def test_json_boolean_changed_to_integer_cannot_pass_locked_admission(self):
        receipt = self.pending_batch()

        def move(_config, _pins, _clock, *, origins):
            self.store("UPDATE deploys SET target=json_set(target, '$.upgrade', 1) WHERE id=3")
            return Collected(self.verification(_pins), dict.fromkeys(EXPECTED, AT), dict.fromkeys(_pins, AT))

        self.assertEqual(self.recheck(receipt, move), rechecks.Unsettled(Outcome.STALE))
        self.assertIsNone(self.snapshot().check.verification)

    def test_wrong_deployment_cannot_spend_even_a_failed_check(self):
        receipt = self.pending_batch()

        def failed(_config, _pins, _clock, *, origins):
            return Collected(self.verification(signin=lambda: False), dict.fromkeys(EXPECTED, AT), dict.fromkeys(_pins, AT))

        self.assertIs(self.recheck(receipt._replace(commit=B), failed).outcome, Reason.PIN_MISMATCH)
        self.assertIsNone(self.snapshot().check.verification)
        self.assertIs(self.recheck(receipt, failed).verdict, Reason.UNHEALTHY)
        self.assertFalse(self.snapshot().check.verification["healthy"])

    def test_slow_observation_cannot_refresh_an_older_half_of_the_pair(self):
        receipt = self.pending_batch()
        clock = mock.Mock(return_value=GATHERED)

        def observe():
            clock.return_value = GATHERED + 301
            return dict(receipt.components)

        def collect(_config, _pins, _clock, *, origins):
            at = int(clock())
            return Collected(self.verification(at=at), dict.fromkeys(EXPECTED, at), dict.fromkeys(_pins, at))

        result = rechecks.settle_and_prove(
            self.db, deploy=3, held=self.held, config=self.config, request=ADMITTED, expected=EXPECTED,
            collect=collect, drift=DRIFT, max_age=300, clock=clock, capture=lambda: receipt, observe=observe)
        self.assertIs(result.outcome, Reason.EVIDENCE_STALE)
        self.assertIsNone(self.snapshot().check.verification)

    def test_bad_config_does_not_consume_a_pending_check(self):
        receipt = self.pending_batch()
        self.config.clear()
        with self.assertRaises(ValueError):
            self.recheck(receipt)
        self.assertIsNone(self.snapshot().check.verification)

    def test_changed_request_never_probed_or_consumed(self):
        for field in ("run", "requested"):
            receipt = self.pending_batch()
            self.store(f"UPDATE deploy_checks SET {field}={field}-1")
            probe = mock.Mock()
            self.assertEqual(self.recheck(False, probe).outcome, Reason.REQUEST)
            probe.assert_not_called()
            self.assertIsNone(self.snapshot().check.verification)

    def test_shared_component_is_outside_the_local_receipt_scope(self):
        receipt = self.pending_batch()
        self.use({**selection("subspace", "api", deployment=True), "upgrade": True},
                 shared={"api": "fleet-b"}, deployment=True)
        self.store("UPDATE deploy_checks SET verification=NULL, at=NULL")
        self.config["deploymentRepositoryUrl"] = receipt.repository
        self.assertIsInstance(self.recheck(receipt).verdict, Proof)

    def test_component_only_target_does_not_read_an_unrelated_receipt(self):
        self.store("UPDATE deploy_checks SET verification=NULL, at=NULL")
        self.config["deploymentRepositoryUrl"] = pin("deployment")["repository"]
        self.assertIsInstance(self.recheck(False).verdict, Proof)

    def test_identical_competitor_result_cannot_prove_the_deployment(self):
        receipt = self.pending_batch()

        def race(_config, _pins, _clock, *, origins):
            self.assertIs(settle(self.db, 1, self.verification, expected=EXPECTED, clock=lambda: AT), Outcome.SETTLED)
            return Collected(self.verification(_pins), dict.fromkeys(EXPECTED, AT), dict.fromkeys(_pins, AT))

        self.assertEqual(self.recheck(receipt, race), rechecks.Unsettled(Outcome.ALREADY))

    def test_merged_deployment_requires_a_fresh_local_sample_on_this_request(self):
        target = {**selection("subspace", deployment=True), "upgrade": True}
        self.use(target, deployment=True)
        repo = target["deployment"]["repository"]
        sample = scope_verify.InstalledDeployment(request=ADMITTED, repository=repo, commit=A, at=GATHERED,
                                                  components={n: (pin(n)["repository"], A) for n in installed.COMPONENTS})
        self.settle(self.verification(dict.fromkeys(installed.COMPONENTS, A)))
        gathered = self.gathered()._replace(deployment=sample, pins=dict.fromkeys(installed.COMPONENTS, GATHERED))
        self.assertIs(self.prove(gathered=gathered), Reason.SCOPE)
        self.config["deploymentRepositoryUrl"] = repo + ".git"
        alias = sample._replace(repository="git@github.com:example-oss/deployment.git")
        self.assertIsInstance(self.prove(gathered=gathered._replace(deployment=alias)), Proof)
        self.assertIs(self.prove(), Reason.UNCOVERED)
        self.assertEqual(self.prove(gathered=gathered).deployment_commit, A)
        for changes, reason in (({"request": ADMITTED._replace(run=8)}, Reason.EVIDENCE_MISSING),
                                ({"commit": B}, Reason.PIN_MISMATCH),
                                ({"repository": repo + "-other"}, Reason.PIN_MISMATCH),
                                ({"at": REQUESTED}, Reason.EVIDENCE_STALE),
                                ({"at": AT + 1}, Reason.EVIDENCE_STALE)):
            with self.subTest(changes):
                observed = gathered._replace(deployment=sample._replace(**changes))
                self.assertIs(self.prove(gathered=observed), reason)
        replay = gathered._replace(request=ADMITTED._replace(run=8))
        self.assertIs(self.prove(gathered=replay), Reason.EVIDENCE_MISSING)

    def test_a_new_good_proof_is_read_from_the_journal_and_names_its_identity(self):
        proof = self.prove()
        self.assertEqual(proof, Proof(deploy=3, key=deploy_key("fleet-a", "fleet", self.held.digest), plan=7,
                                      digest=self.held.digest, check=1, run=9, requested=REQUESTED, at=AT,
                                      pins=(("subspace", A),)))
        self.assertIsInstance(self.prove(drift=None), Proof, "no drift to answer")

    def test_sixty_five_local_pins_are_proved_from_the_result_itself(self):
        self.use(selection(*(f"c{index:02d}" for index in range(65))))
        self.assertEqual(len(self.prove().pins), 65)

    def test_shared_components_need_no_pin_but_each_local_pin_does(self):
        selected = selection("api", "irc", "subspace", "web")
        for configured, shared in ((("api", "subspace", "web"), {"irc": "fleet-b"}),  # hosted elsewhere
                                   (("api", "irc", "subspace", "web"), {"irc": "fleet-a"})):  # hosted here
            with self.subTest(shared=shared):
                self.use(selected, configured, shared)
                self.assertEqual(self.local, ("api", "subspace", "web"), "verify-only under the fleet scope")
                self.assertEqual([name for name, _ in self.prove().pins], ["api", "subspace", "web"])
        for running, reason in (({"api": A, "subspace": B, "web": A}, Reason.PIN_MISMATCH),
                                ({"api": A, "web": A}, Reason.PIN_MISSING)):
            with self.subTest(running=running):
                # Asked without a target, the verifier finds nothing wrong: the pins come from the scope alone.
                result = self.verification(running, target=None)
                self.assertIs(result["healthy"], True)
                self.settle(result)
                self.assertIs(self.prove(), reason)

    def test_the_frozen_scope_must_be_exactly_what_admission_gives(self):
        for phase_inputs in ({}, {"writes": inputs(["subspace"])["writes"]}, {**inputs(["subspace"]), "writes": None},
                             inputs([]), inputs(["other"]), inputs(["subspace", "subspace"])):
            with self.subTest(phase_inputs=phase_inputs):
                self.store("UPDATE deploys SET phase_inputs=? WHERE id=3", encoded(phase_inputs))
                self.assertIs(self.prove(), Reason.SCOPE)
        shared = {"irc": "fleet-a"}  # hosted here, still verify-only
        cases = [(selection("api", "irc", "subspace"), ("api",), "a narrower set that drops an admitted local pin"),
                 (selection("api", "irc", "subspace"), ("api", "irc", "subspace"), "a hosted shared component written"),
                 (selection("api", "irc", "web"), ("api",), "web neither configured nor shared"),
                 (selection("api", "irc", "subspace"), ("subspace", "api"), "unsorted")]
        for selected, local, why in cases:
            with self.subTest(why):
                self.use(selected, configured=("api", "irc"), shared=shared, local=local)
                self.assertIs(self.prove(), Reason.SCOPE)
        self.use(selection("api", "irc", "subspace"), configured=("api", "irc"), shared=shared)
        self.assertEqual(self.prove().pins, (("api", A), ("subspace", A)), "the same deploy, frozen as admitted")
        self.use(selection("subspace", commit="c" * 64))
        self.assertIs(self.prove(), Reason.SCOPE, "a 64-hex commit is no pin the admission accepts")
        self.use(selection("subspace"))
        self.config = {**self.config, "fleet": "fleet-b"}
        self.assertIs(self.prove(), Reason.SCOPE, "the key is not this fleet's under the admission")

    def test_rows_the_reader_refuses_never_prove(self):
        cases = [("UPDATE deploys SET target=? WHERE id=3", ('{"pad":"' + "x" * VALUE_LIMIT + '"}',), Reason.RECEIPT),
                 ("UPDATE deploys SET phase_inputs='null' WHERE id=3", (), Reason.RECEIPT),
                 ("UPDATE update_plans SET selected='[]' WHERE id=7", (), Reason.PLAN),
                 ("UPDATE update_plans SET state='prepared' WHERE id=7", (), Reason.PLAN),
                 ("UPDATE deploy_checks SET verification='{not json' WHERE id=1", (), Reason.INVALID),
                 ("UPDATE deploy_checks SET at=NULL WHERE id=1", (), Reason.INVALID),  # a result without its time
                 ("DELETE FROM deploy_checks WHERE id=1", (), Reason.REQUEST),
                 ("DELETE FROM deploys WHERE id=3", (), Reason.RECEIPT)]
        for statement, arguments, reason in cases:
            with self.subTest(statement=statement):
                self.setUp()
                self.store(statement, *arguments)
                self.assertIs(self.prove(), reason)
        self.setUp()
        self.store("PRAGMA user_version=1")
        self.assertIs(self.snapshot(), Refusal.UNAVAILABLE)
        self.assertIs(self.prove(), Reason.UNREADABLE)

    def test_a_check_requested_settled_read_and_proved_end_to_end(self):
        self.store("DELETE FROM deploy_checks")  # check_now coalesces onto a pending check: start with none
        run, check = check_now(self.db, clock=lambda: REQUESTED)
        verify = lambda: self.verification()  # noqa: E731 - the settlement's injected verification
        self.assertIs(settle(self.db, check, verify, expected=EXPECTED, clock=lambda: AT), Outcome.SETTLED)
        request = Request(check=check, run=run, requested=REQUESTED)
        proof = self.prove(snapshot=self.snapshot(check=check), request=request, gathered=self.gathered(request))
        self.assertEqual((proof.check, proof.run, proof.requested, proof.at, proof.pins),
                         (check, run, REQUESTED, AT, (("subspace", A),)))

    def test_a_target_or_selection_without_a_canonical_encoding_is_refused_before_admission(self):
        snapshot, real = self.snapshot(), scope_verify.digest
        for failing, reason in ((1, Reason.RECEIPT), (2, Reason.PLAN)):  # the target's digest, then the selection's
            calls = []

            def digest(value, failing=failing):
                calls.append(value)
                if len(calls) == failing:
                    raise RecursionError("deeper than the encoder recurses")
                return real(value)
            with self.subTest(reason=reason), mock.patch.object(scope_verify, "digest", digest), \
                    mock.patch.object(scope_verify, "write_set") as rules:
                self.assertIs(self.prove(snapshot=snapshot), reason)
                rules.assert_not_called()
        with mock.patch.object(scope_verify, "write_set", wraps=scope_verify.write_set) as rules:
            self.assertIsInstance(self.prove(snapshot=snapshot), Proof)
            self.assertEqual(rules.call_args.args[2], self.held.digest, "the target's own digest, computed once")

    def test_a_ready_row_of_another_plan_with_the_same_selection_never_proves(self):
        self.plan(8, selection("subspace"))
        self.db.commit()
        other = self.snapshot(plan=8)  # READY, same selection and digest, not the deploy's plan
        self.assertIs(self.prove(snapshot=other), Reason.PLAN)
        self.assertIs(self.prove(snapshot=other, held=Held(8, self.held.digest)), Reason.RECEIPT, "the deploy is 7's")

    def test_stored_identity_and_plan_mismatches_fail_closed(self):
        cases = [("UPDATE deploys SET state='restored' WHERE id=3", Reason.RECEIPT),
                 ("UPDATE deploys SET scope='shared:irc' WHERE id=3", Reason.RECEIPT),
                 ("UPDATE deploys SET plan=8 WHERE id=3", Reason.RECEIPT),
                 ("UPDATE deploys SET plan=NULL WHERE id=3", Reason.RECEIPT),
                 ("UPDATE deploys SET phase='{\"queued\":900}' WHERE id=3", Reason.RECEIPT),  # never done
                 ("UPDATE update_plans SET state='superseded' WHERE id=7", Reason.PLAN),
                 ("UPDATE update_plans SET selected=NULL WHERE id=7", Reason.PLAN),
                 ("UPDATE deploy_checks SET at=NULL, verification=NULL WHERE id=1", Reason.PENDING),
                 ("UPDATE deploy_checks SET at=1151 WHERE id=1", Reason.STALE),
                 ("UPDATE deploy_checks SET verification='{\"at\":1150}' WHERE id=1", Reason.INVALID)]
        for statement, reason in cases:
            with self.subTest(statement=statement):
                self.setUp()
                # Inject damaged data (including a dangling plan), then prove
                # the reader rejects it under the usual journal settings.
                self.db.execute("PRAGMA foreign_keys = OFF")
                self.store(statement)
                self.db.execute("PRAGMA foreign_keys = ON")
                self.assertIs(self.prove(), reason)
        self.setUp()
        self.store("UPDATE deploys SET target=? WHERE id=3", encoded(selection("other")))
        self.assertIs(self.prove(), Reason.RECEIPT, "another target")
        self.setUp()
        self.store("UPDATE update_plans SET selected=? WHERE id=7", encoded(selection("other")))
        self.assertIs(self.prove(), Reason.PLAN, "another selection")
        self.setUp()
        self.assertIs(self.prove(now=AT - 1), Reason.STALE, "a result from the future")

    def test_empty_settings_prove_and_a_cut_down_revision_map_never_does(self):
        self.use(selection("subspace", settings={}))
        self.assertIsInstance(self.prove(), Proof, "no setting written")
        surveyed = {"subspace": A, **{f"component-{index:03d}": A for index in range(120)}}  # one written, all seen
        result = self.verification(surveyed)
        self.assertTrue(result["truncated"], "the surveyed revision map crossed the byte limit")
        self.settle(result)
        self.assertIs(self.prove(), Reason.UNKNOWN)

    def test_unknown_unhealthy_or_cut_down_results_never_prove(self):
        for result, reason in ((self.verification(signin=lambda: None), Reason.UNKNOWN),
                               (self.verification(migrations=lambda: (False, "pending")), Reason.UNHEALTHY)):
            with self.subTest(reason=reason):
                self.settle(result)
                self.assertIs(self.prove(), reason)
        receipts = [SimpleNamespace(name=f"site-check-{index:02d}-" + "n" * 40, outcome="exited", exit_code=0)
                    for index in range(64)]
        cut = self.verification(sites=lambda: receipts)
        self.assertTrue(cut["truncated"])
        self.settle(cut)
        expected = expected_checks(sites=[receipt.name for receipt in receipts])
        self.assertIs(self.prove(expected=expected, gathered=self.gathered(expected=expected)), Reason.UNKNOWN)

    def test_a_check_coalesced_onto_an_earlier_request_never_proves(self):
        for requested in (DONE - 10, DRIFT - 10):  # check_now returned a pending check asked earlier
            early = ADMITTED._replace(requested=requested)
            for pending in (True, False):
                with self.subTest(requested=requested, pending=pending):
                    self.setUp()
                    self.store("UPDATE deploy_checks SET requested=? WHERE id=1", requested)
                    if pending:
                        self.store("UPDATE deploy_checks SET at=NULL, verification=NULL WHERE id=1")
                    self.assertIs(self.prove(request=early, gathered=self.gathered(early)), Reason.REUSED)

    def test_a_re_proof_must_be_asked_after_the_deploy_completed(self):
        for done in (REQUESTED, REQUESTED + 1, AT):  # asked at or before completion, otherwise healthy and fresh
            with self.subTest(done=done):
                self.store("UPDATE deploys SET phase=? WHERE id=3", encoded({**PHASE, "done": done}))
                for drift in (None, DRIFT):
                    self.assertIs(self.prove(drift=drift), Reason.REUSED)
        for drift in (REQUESTED, AT):
            with self.subTest(drift=drift):
                self.setUp()
                self.assertIs(self.prove(drift=drift), Reason.REUSED, "a check asked before the drift")

    def test_repository_or_settings_writes_never_prove_and_are_never_classified(self):
        nested = {"subspace.limits": {"workers": 4, "queues": [{"name": "default", "weight": 2}]}, "subspace.mode": "x"}
        targets = [(selection("subspace", deployment=True, settings=nested), {"deployment": True,
                                                                             "settings": sorted(nested)}),
                   (selection("subspace", deployment=True, settings=nested), {}),  # flags left out: still refused
                   (selection("subspace", settings=nested), {"settings": sorted(nested)}),
                   (selection("irc", deployment=True), {"deployment": True})]  # the repository only
        for selected, frozen in targets:
            with self.subTest(selected=selected, frozen=frozen), mock.patch.object(scope_verify, "write_set") as rules:
                self.use(selected, shared={"irc": "fleet-b"}, **frozen)
                self.assertIs(self.prove(), Reason.UNCOVERED)
                rules.assert_not_called()
        for frozen in ({"deployment": True}, {"settings": ["subspace.mode"]}):  # a component-only target
            with self.subTest(frozen=frozen):
                self.use(selection("subspace", settings={}), **frozen)
                self.assertIs(self.prove(), Reason.SCOPE)

    def test_fresh_evidence_is_gathered_after_the_request_and_before_each_check_used_it(self):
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
                         Gathered(request=ADMITTED, checks=checks, pins={})):
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(gathered=gathered), Reason.EVIDENCE_MISSING)
        result = self.verification()
        for entry in result["checks"]:
            if entry["name"] in ("api", "revisions"):
                entry["at"] = AT - 20  # sampled before the result's at
        self.settle(result)
        self.assertIsInstance(self.prove(), Proof, "gathered before both entries")
        late = AT - 10
        for gathered in (Gathered(request=ADMITTED, checks={**checks, "api": late}, pins=pins),
                         Gathered(request=ADMITTED, checks=checks, pins=dict.fromkeys(self.local, late))):
            with self.subTest(gathered=gathered):
                self.assertIs(self.prove(gathered=gathered), Reason.EVIDENCE_STALE)

    def test_a_named_site_check_needs_its_own_gather_time(self):
        expected = expected_checks(sites=["web"])
        self.settle(self.verification(sites=lambda: [SimpleNamespace(name="web", outcome="exited", exit_code=0)]))
        gathered = self.gathered(expected=expected)
        self.assertIsInstance(self.prove(expected=expected, gathered=gathered), Proof)
        missing = gathered._replace(checks={name: time for name, time in gathered.checks.items() if name != "site:web"})
        self.assertIs(self.prove(expected=expected, gathered=missing), Reason.EVIDENCE_MISSING)

    def test_the_check_and_its_evidence_must_be_the_admitted_request(self):
        for request in (ADMITTED._replace(run=10), ADMITTED._replace(check=2), ADMITTED._replace(requested=1101)):
            with self.subTest(request=request):
                self.assertIs(self.prove(request=request, gathered=self.gathered(request)), Reason.REQUEST)
        later = Request(check=2, run=10, requested=AT)  # a second check-now, admitted after the first settled
        for request in (later, ADMITTED._replace(run=10), ADMITTED._replace(check=True), tuple(ADMITTED)):
            with self.subTest(gathered_for=request):
                self.assertIs(self.prove(gathered=self.gathered(request, AT - 10)), Reason.EVIDENCE_MISSING)
        self.store("INSERT INTO deploy_checks (id, requested, run, at, verification) VALUES (2, ?, 10, ?, ?)",
                   AT, AT + 30, stored(self.verification(at=AT + 30)))
        arguments = {"snapshot": self.snapshot(check=2), "request": later, "now": AT + 40}
        self.assertIs(self.prove(**arguments), Reason.EVIDENCE_MISSING, "the first request's collection")
        proof = self.prove(gathered=self.gathered(later, AT + 20), **arguments)
        self.assertEqual((proof.check, proof.run, proof.requested, proof.at), (2, 10, AT, AT + 30))

    def test_the_callers_own_inputs_raise_when_malformed(self):
        cases = [{"max_age": None}, {"now": 1.5}, {"drift": -1}, {"expected": {"api"}},
                 {"expected": EXPECTED | {"Site Check"}}, {"held": (7, "d" * 64)}, {"held": Held(7, "d" * 12)},
                 {"held": Held(True, self.held.digest)}, {"config": None}, {"config": {"fleet": "fleet-a"}},
                 {"config": {**self.config, "fleet": None}}, {"request": tuple(ADMITTED)},
                 {"request": ADMITTED._replace(run=True)}, {"snapshot": tuple(self.snapshot())},
                 {"gathered": (ADMITTED, {}, {})}]
        for changes in cases:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.prove(**changes)
        self.assertIs(self.snapshot().deploy.state, DeployState.DONE)
        self.assertIs(self.snapshot().plan.state, PlanState.READY)


if __name__ == "__main__":
    unittest.main()
