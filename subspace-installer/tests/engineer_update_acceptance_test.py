#!/usr/bin/env python3
"""The update planner over the update fixture's repositories: real release resolution, comparison and default
preservation, with the steps of unmerged pull requests (integration, deployment repository) and the pair test faked.
Local only: file:// remotes, a loopback Decisions API and a temporary journal."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
import importlib.util
import fcntl
import json
from pathlib import Path
import socket
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from engineer_decisions import DecisionsClient, Option, Question, recorded_options  # noqa: E402
from engineer_git import run as git_run  # noqa: E402
from engineer_plan_model import PlanState, StepState  # noqa: E402
from engineer_plans import PlanStore, digest  # noqa: E402
from engineer_releases import RecommendedStargate, Stream, release_candidates  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_update_deploy import DeploymentContext  # noqa: E402
from engineer_update_fixture import RUNTIME, TAG_PATTERN, FakeDecisionsAPI, UpdateFixture, load_runtime  # noqa: E402
from engineer_update_policy import Reason  # noqa: E402
import engineer_requests as requests  # noqa: E402
import engineer_updates as updates  # noqa: E402
from engineer_updates import Baseline, Decisions, Outcome, Steps, done  # noqa: E402
from engineer_inventory_fixture import GitTagCatalogue, url  # noqa: E402
from stargate_pin import release_pattern  # noqa: E402

SCOPE = "subspace+stargate"
PROJECT, ADMIN = "00000000-0000-4000-8000-0000000000aa", "00000000-0000-4000-8000-0000000000bb"
TABLES = ("update_plans", "plan_steps", "plan_decisions", "runs", "reports")
QUESTION = Question(Reason.OLD_BEHAVIOUR_UNAVAILABLE, "Example Fleet", "IRC sign-in uses a password.",
                    "v1.1.0 accepts certificate sign-in only.",
                    (Option("certificate", "Use certificate sign-in", "Pair test passed with a staged bundle."),
                     Option("keep-release", "Keep the current release", "The installed pair keeps running.")),
                    "certificate", "The fleet stays on v1.0.0.", (("irc", "auth"),))


class Clock:
    def __init__(self):
        self.now = 1_000_000

    def __call__(self):
        return self.now


class PlannerTestCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.fx = UpdateFixture(self.root / "repos")
        (self.root / "cache").mkdir(mode=0o700)
        self.cache = SourceCache(self.root / "cache", git_run, schemes=("file",))
        self.state = self.root / "state"
        self.state.mkdir()
        self.db = self.enterContext(closing(sqlite3.connect(self.state / "engineer.sqlite3")))
        self.clock = Clock()
        self.base = {"components": {"subspace": {"repository": url(self.fx.subspace_oss), "commit": self.fx.base},
                                    "stargate": {"repository": url(self.fx.stargate_oss), "commit": self.fx.st1}}}
        self.calls = []
        self.pair = done({"receipts": [{"name": "installer-plan", "exitCode": 0}]})

    def resolve(self, base):
        stream = Stream(url(self.fx.subspace_oss), release_pattern(TAG_PATTERN))
        catalogue = GitTagCatalogue(self.cache)
        newest = next(release_candidates(self.cache, stream, catalogue=catalogue), None)
        if newest is not None:
            return updates.release_target(self.cache, newest, RecommendedStargate(url(self.fx.stargate_oss)),
                                          catalogue=catalogue)

    def effective(self, base, target, answers):
        """The fixture installers' effective settings for the installed inputs, with changed defaults kept."""
        self.calls.append(("effective", dict(answers)))
        inputs = {"irc": {"auth": "password"}}
        def validate(entry):
            repository = Path(unquote(urlsplit(entry["repository"]).path))
            return load_runtime(repository, entry["commit"])["validate"]

        before = validate(base["components"]["subspace"])
        after = validate(target["subspace"])

        def candidate(trial):
            try:
                return after(trial, {}, check_files=False)
            except ValueError:
                return None

        return updates.kept_defaults(before(inputs, {}, check_files=False), candidate(inputs), inputs, candidate, {})

    def pair_test(self, selected):
        self.calls.append(("pair-test", selected))
        return self.pair

    def steps(self, **overrides):
        return Steps(**{"resolve": self.resolve, "compare": updates.compared(self.cache, self.save),
                        "effective": self.effective, "pair_test": self.pair_test, **overrides})

    def save(self, sha256, data):
        (self.state / sha256).write_bytes(data)

    def check(self, steps=None, decisions=None, *, db=None):
        return updates.check(self.db if db is None else db, steps or self.steps(), scope=SCOPE, baseline=Baseline.fixed(self.base),
                             state_dir=self.state,
                             decisions=decisions, clock=self.clock)

    def counts(self):
        return {table: self.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in TABLES}

    def reports(self):
        return [row[0] for row in self.db.execute("SELECT message FROM reports ORDER BY run")]

    def step(self, plan, name):
        return next(step for step in PlanStore(self.db).steps(plan) if step.name == name)


class CleanUpdateTests(PlannerTestCase):
    def test_ac1a_a_clean_oss_update_is_ready_without_a_prompt_and_a_rerun_changes_nothing(self):
        v110 = self.fx.clean_release()
        result = self.check()
        self.assertEqual(result["state"], "ready")
        shown = updates.show(self.db, result["plan"])
        self.assertEqual(shown["selected"], {"components": {
            "stargate": {"repository": url(self.fx.stargate_oss), "commit": self.fx.st2},
            "subspace": {"repository": url(self.fx.subspace_oss), "commit": v110}}})
        self.assertEqual(shown["targetDigest"], updates.target_digest(shown["selected"]))
        comparison = next(step for step in shown["steps"] if step["name"] == "compare")["result"]["comparison"]
        installer = [path["after"] for path in comparison["subspace"]["paths"] if "installer" in path["classes"]]
        self.assertEqual(installer, [RUNTIME])
        self.assertEqual(comparison["subspace"]["overlap"], [])
        self.assertEqual(shown["decisions"], [])
        self.assertEqual([step["name"] for step in shown["steps"]], ["resolve", "compare", "effective", "pair-test"])
        self.assertEqual(len(self.reports()), 1)
        self.assertIn("is ready; next: deploy it", self.reports()[0])
        before = self.counts()
        self.assertEqual(self.check()["state"], None)  # nothing in flight: the ready plan is final
        self.assertEqual(self.counts(), before)

    def test_a_changed_default_is_kept_as_an_explicit_setting(self):
        self.fx.default_change_release()
        result = self.check()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(updates.show(self.db, result["plan"])["selected"]["settings"],
                         {"stargate.exampleTimeout": 30})

    def test_without_a_release_nothing_is_planned(self):
        self.assertEqual(self.check(), {"plan": None, "state": None})
        self.assertEqual(self.counts()["update_plans"], 0)

    def test_a_held_lock_makes_the_run_busy(self):
        with open(self.state / updates.LOCK, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.check(), {"busy": True})
        self.assertEqual(self.db.execute("SELECT count(*) FROM sqlite_master WHERE name='update_plans'").fetchone(),
                         (0,))


class StepTests(PlannerTestCase):
    def test_changed_installation_rechecks_settings_even_during_discovery_outage(self):
        self.fx.clean_release()
        self.pair = Outcome(StepState.WAITING, {})
        plan = self.check()["plan"]
        self.base["settings"] = {"changed": True}
        self.pair = done({})

        def offline(base):
            raise OSError("offline")

        self.assertEqual(self.check(self.steps(resolve=offline)), {"plan": plan, "state": "ready"})
        self.assertEqual(PlanStore(self.db).get(plan).base, self.base)
        self.assertEqual(sum(name == "effective" for name, _ in self.calls), 2)

    def test_large_comparisons_are_saved_by_digest_before_step_settlement(self):
        from unittest.mock import patch
        self.fx.clean_release()
        record = {"base": "a", "candidate": "b", "fork": False, "changes": ["x" * 20000]}
        with patch.object(updates, "compare", return_value=record):
            result = self.check()
        self.assertEqual(result["state"], "ready")
        for item in self.step(result["plan"], "compare").result["comparison"].values():
            self.assertEqual(json.loads((self.state / item["detailSha256"]).read_bytes()), record)

    def test_a_newer_release_queues_behind_the_plan_in_flight_and_never_retargets_it(self):
        v110 = self.fx.clean_release()
        self.pair = Outcome(StepState.WAITING, {"receipts": []})
        first = self.check()
        self.assertEqual(first["state"], "waiting")
        self.fx.newer_release()
        self.assertEqual(self.check()["plan"], first["plan"])
        plans = PlanStore(self.db).unfinished()
        self.assertEqual([(plan.state, plan.target["subspace"]["commit"]) for plan in plans],
                         [(PlanState.WAITING, v110), (PlanState.QUEUED, self.fx.releases["1.2.0"])])
        self.pair = done({"receipts": []})
        self.assertEqual(self.check()["state"], "ready")
        self.assertEqual(PlanStore(self.db).get(plans[1].id).state, PlanState.PREPARING)
        self.assertEqual(self.check(), {"plan": plans[1].id, "state": "ready"})

    def test_a_step_left_running_by_a_restart_is_requeued_once_and_settled_by_its_own_claim(self):
        self.fx.clean_release()
        self.pair = Outcome(StepState.WAITING)
        plan = self.check()["plan"]
        store = PlanStore(self.db)
        pair = self.step(plan, "pair-test")
        stale = store.start_step(plan, "pair-test", pair.input_digest)
        self.assertIsNotNone(stale)
        self.pair = done({"receipts": []})
        self.assertEqual(self.check()["state"], "ready")
        self.assertFalse(store.finish_step(plan, "pair-test", pair.input_digest, StepState.FAILED,
                                           claim=stale.token, charged=True))
        self.assertEqual(self.step(plan, "pair-test").state, StepState.DONE)

    def test_a_held_blockage_does_not_freeze_a_new_release(self):
        self.fx.clean_release()
        self.pair = Outcome.blocked({"reason": "unavailable"}, operator=False)
        for advance in (0, 3600, 6 * 3600):
            self.clock.now += advance
            self.assertEqual(self.check()["state"], "blocked")
        self.fx.newer_release()
        self.pair = done({})
        self.assertEqual(self.check()["state"], "ready")

    def test_a_failed_step_backs_off_then_waits_for_new_inputs(self):
        self.fx.clean_release()
        self.pair = Outcome(StepState.FAILED, {"receipts": [{"exitCode": 1}]})
        plan = self.check()["plan"]
        self.assertEqual(PlanStore(self.db).get(plan).state, PlanState.FAILED)
        for advance, attempts in ((0, 1), (3600, 2), (6 * 3600, 3), (10 ** 7, 3)):
            with self.subTest(advance=advance):
                self.clock.now += advance
                self.assertEqual(self.check()["state"], "failed")
                self.assertEqual(self.step(plan, "pair-test").attempts, attempts)
        self.assertEqual(len(self.reports()), 1)  # failed once; unchanged since

        self.fx.newer_release()
        self.pair = done({})
        self.assertEqual(self.check()["state"], "ready")
        self.assertEqual(PlanStore(self.db).get(plan).state, PlanState.SUPERSEDED)

    def test_status_before_the_first_run_never_creates_tables(self):
        self.db.execute("PRAGMA query_only=ON")
        self.assertEqual(updates.status(self.db), {"plans": {}, "updates": [], "decisions": {"unanswered": 0, "answered": 0}})
        self.assertIsNone(updates.show(self.db, 1))

    def test_waiting_release_cannot_downgrade_a_newer_installation(self):
        self.fx.clean_release()
        self.pair = Outcome(StepState.WAITING, {})
        plan = self.check()["plan"]
        self.pair = done({})
        self.base["components"]["subspace"]["commit"] = self.fx.newer_release()
        self.base["components"]["stargate"]["commit"] = self.fx.st2
        self.assertEqual(self.check()["state"], "failed")
        self.assertIsNone(updates.show(self.db, plan)["selected"])

    def test_installed_private_commit_is_compared_in_the_fork_mirror(self):
        self.fx.clean_release()
        self.base["forks"] = {"subspace": url(self.fx.fork)}
        self.base["components"]["subspace"].update(repository=url(self.fx.fork), commit=self.fx.private,
                                                      incorporatedUpstream=self.fx.base)
        target = self.resolve(self.base)
        comparison = updates.compared(self.cache, self.save)(self.base, target)["subspace"]
        self.assertEqual((comparison["base"], comparison["fork"]), (self.fx.base, self.fx.private))

    def test_configuring_a_fork_withdraws_an_oss_ready_build(self):
        self.fx.clean_release()
        first = self.check()["plan"]
        self.base["forks"] = {"subspace": url(self.fx.fork)}
        result = self.check()
        self.assertEqual(result["state"], "blocked")
        self.assertNotEqual(first, result["plan"])
        self.assertEqual(self.check(), result)
        self.assertEqual(updates.show(self.db, first)["state"], "superseded")
        self.assertEqual(updates.status(self.db)["updates"], [{**result, "scope": SCOPE}])

    def test_fork_cannot_be_skipped(self):
        self.fx.clean_release()
        self.base["forks"] = {"subspace": url(self.fx.fork)}
        self.assertEqual(self.check()["state"], "blocked")
        self.assertFalse(any(name == "pair-test" for name, *_ in self.calls))

    def test_missing_repository_is_refused_before_effective_settings(self):
        self.refuse_partial_fork_selection({"commit": self.fx.private})

    def test_missing_commit_is_refused_before_effective_settings(self):
        self.refuse_partial_fork_selection({"repository": url(self.fx.fork)})

    def refuse_partial_fork_selection(self, revision):
        self.fx.clean_release()
        self.base["forks"] = {"subspace": url(self.fx.fork)}

        def integrate(plan, component, context):
            return done(selected={"components": {component: revision}})

        outcome = self.check(self.steps(integrate=integrate))
        self.assertEqual(outcome["state"], "blocked")
        step = self.step(outcome["plan"], "integrate:subspace")
        self.assertEqual(step.result, {"action": "Integration must select the fork repository and an exact commit for subspace"})
        self.assertFalse(any(name in {"effective", "pair-test"} for name, *_ in self.calls))

    def test_bad_previously_settled_fork_revision_blocks_with_an_effective_step_diagnostic(self):
        self.fx.clean_release()
        self.base["forks"] = {"subspace": url(self.fx.fork)}
        steps = self.steps(integrate=lambda *_: Outcome(StepState.WAITING))
        pending = self.check(steps)
        self.assertEqual(pending["state"], "waiting")
        plan, name = pending["plan"], "integrate:subspace"
        store = PlanStore(self.db)
        key = store.step(plan, name).input_digest
        claim = store.start_step(plan, name, key)
        self.assertTrue(store.finish_step(plan, name, key, StepState.DONE, claim=claim.token,
                                          selected={"components": {"subspace": {"repository": url(self.fx.fork)}}}, charged=False))
        self.assertEqual(self.check(steps), {"plan": plan, "state": "blocked"})
        effective = store.step(plan, "effective")
        self.assertEqual(effective.result, {"action": "Integration must select the fork repository and an exact commit for subspace"})
        self.assertFalse(any(name in {"effective", "pair-test"} for name, *_ in self.calls))

    def test_effective_candidate_ignores_non_integration_selections(self):
        self.fx.clean_release()
        self.base["forks"] = {"subspace": url(self.fx.fork)}
        target = self.resolve(self.base)
        store = PlanStore(self.db)
        plan = store.create(SCOPE, target, self.base)
        inputs = {name: digest(name) for name in ("integrate:subspace", "effective", "deploy-repo")}
        store.evaluate(plan.id, inputs)
        fork = {"repository": url(self.fx.fork), "commit": self.fx.private}
        staged = {"integrate:subspace": {"subspace": fork}, "effective": {"stargate": {"commit": "0" * 40}},
                  "deploy-repo": {"subspace": {"repository": "https://example.test/other", "commit": "1" * 40}}}
        for name, components in staged.items():
            key = inputs[name]
            claim = store.start_step(plan.id, name, key)
            self.assertTrue(store.finish_step(plan.id, name, key, StepState.DONE, claim=claim.token,
                                              selected={"components": components}, charged=False))
        planner = updates.Planner(self.db, self.steps())
        steps = {step.name: step for step in store.steps(plan.id)}
        self.assertEqual(planner.effective_candidate(plan, steps), {**target, "subspace": fork})

    def test_deployment_cannot_be_skipped(self):
        self.fx.clean_release()
        self.base["deployment"] = {"repository": "example-org/fleet-deployment"}
        self.assertEqual(self.check()["state"], "blocked")
        self.assertFalse(any(name == "pair-test" for name, *_ in self.calls))

    def test_fork_and_deployment_seams_give_the_selected_commits(self):
        v110 = self.fx.clean_release()
        merged = "f" * 40
        self.base = {**self.base, "forks": {"subspace": url(self.fx.fork)},
                     "deployment": {"repository": "example-org/fleet-deployment"}}

        def integrate(plan, component, context):
            self.calls.append(("integrate", component))
            self.assertEqual(context.name, f"integrate:{component}")
            return done(selected={"components": {component: {"repository": url(self.fx.fork), "commit": self.fx.private}},
                                  "settings": {"unrelated": True}})

        def deploy_repo(plan, selected, context):
            self.calls.append(("deploy-repo", selected))
            self.assertIsInstance(context, DeploymentContext)
            self.assertEqual((context.mode, context.may_select, context.may_create), ("execute", True, True))
            self.assertIsNone(context.external)
            return done(selected={"deployment": {"repository": "example-org/fleet-deployment", "commit": merged}})

        result = self.check(self.steps(integrate=integrate, deploy_repo=deploy_repo))
        self.assertEqual(result["state"], "ready")
        selected = updates.show(self.db, result["plan"])["selected"]
        self.assertEqual(selected["components"]["subspace"], {"repository": url(self.fx.fork),
                                                              "commit": self.fx.private})
        self.assertEqual(selected["deployment"], {"repository": "example-org/fleet-deployment", "commit": merged})
        self.assertNotIn("settings", selected)
        self.assertNotEqual(selected["components"]["subspace"]["commit"], v110)
        self.assertEqual(sum(name == "deploy-repo" for name, *_ in self.calls), 1)
        self.assertEqual(self.calls[-1], ("pair-test", selected))


class DecisionTests(PlannerTestCase):
    def setUp(self):
        super().setUp()
        self.fx.incompatible_release()

    def effective(self, base, target, answers):
        self.calls.append(("effective", dict(answers)))
        if QUESTION.key in answers:
            if answers[QUESTION.key] == "keep-release":
                return Outcome.blocked({"action": "keep the installed release"}, operator=False)
            bundle = "/etc/example/irc.pem"
            settings = {"irc.auth": answers[QUESTION.key], "irc.certificateBundle": bundle}
            return done(selected={"settings": settings})
        return done({"question": QUESTION})

    def test_ac3b_one_question_one_report_and_the_answer_resumes_the_same_plan(self):
        token = "fixture-agent-jwt"
        api = self.enterContext(FakeDecisionsAPI(token=token))
        decisions = Decisions(DecisionsClient(api.base_url, lambda: token), PROJECT, ADMIN,
                              ("Chief Engineer", "example-model"), lambda: "2026-12-21")
        first = self.check(decisions=decisions)
        self.assertEqual(first["state"], "deciding")
        self.assertEqual(len(api.created()), 1)
        self.assertEqual(api.created()[0]["body"]["tags"], [QUESTION.tag])
        self.assertEqual(len(self.reports()), 1)
        self.assertIn("is deciding; next: answer its decision", self.reports()[0])
        self.check(decisions=decisions)
        self.assertEqual((len(api.created()), len(self.reports())), (1, 1))
        compared = self.step(first["plan"], "compare")
        called = len(self.calls)
        api.answer("D-1", "certificate")
        second = self.check(decisions=decisions)
        self.assertEqual(second, {"plan": first["plan"], "state": "ready"})
        shown = updates.show(self.db, first["plan"])
        self.assertEqual(shown["selected"]["settings"],
                         {"irc.auth": "certificate", "irc.certificateBundle": "/etc/example/irc.pem"})
        self.assertEqual(shown["decisions"][0]["answer"], "certificate")
        self.assertEqual(PlanStore(self.db).decision(first["plan"], QUESTION.key).answered_by, "decisions:D-1")
        # Only the steps after the answer run again; the comparison is not repeated.
        self.assertEqual([call[0] for call in self.calls[called:]], ["effective", "pair-test"])
        self.assertEqual(self.step(first["plan"], "compare"), compared)
        self.assertEqual(len(api.created()), 1)

    def decisions_for(self, api, timeout=10):
        return Decisions(DecisionsClient(api.base_url, lambda: FakeDecisionsAPI.TOKEN, timeout=timeout), PROJECT,
                         ADMIN, ("Chief Engineer", "example-model"), lambda: "2026-12-21")

    def test_enrolled_recorder_is_required_even_when_the_server_normalises_the_agent_name(self):
        recorder = "00000000-0000-4000-8000-0000000000cc"
        for actor in (ADMIN, None, recorder):
            with self.subTest(actor=actor), FakeDecisionsAPI() as api:
                decisions = replace(self.decisions_for(api), recorder=recorder)
                route = api.route

                def enrolled(method, path, query, body):
                    code, row = route(method, path, query, body)
                    if method == "POST" and code == 201:
                        row.update(madeByAgentName="CHIEF ENGINEER", recordedByUserId=actor)
                    return code, row

                self.clock.now += 3600
                with patch.object(api, "route", enrolled):
                    plan = self.check(decisions=decisions)["plan"]
                    api.answer("D-1", "certificate")
                    self.clock.now += 3600
                    self.check(decisions=decisions)
                    answer = PlanStore(self.db).decision(plan, QUESTION.key).answer
                    self.assertEqual(answer, "certificate" if actor == recorder else None)

    def test_a_second_planner_during_the_create_request_cannot_propose_twice(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        entered, release = threading.Event(), threading.Event()

        class Gate:
            def wait(self, timeout):
                entered.set()
                return release.wait(timeout)

        api.create_gate = Gate()

        def run():
            with closing(sqlite3.connect(self.state / "engineer.sqlite3")) as other:
                return self.check(decisions=decisions, db=other)

        with ThreadPoolExecutor(max_workers=1) as pool:
            creating = pool.submit(run)
            try:
                self.assertTrue(entered.wait(10))
                self.assertEqual(self.check(decisions=decisions), {"busy": True})
            finally:
                release.set()
            first = creating.result()
        self.assertEqual(api.creates_arrived, 1)
        self.assertEqual(first["state"], "deciding")
        self.assertEqual(self.check(decisions=decisions), first)
        self.assertEqual(len(api.created()), 1)
        self.assertEqual(PlanStore(self.db).decision(first["plan"], QUESTION.key).identifier, "D-1")

    def closed_decision(self, status):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        plan = self.check(decisions=decisions)["plan"]
        next(iter(api.decisions.values())).update(status=status, version=2, selectedOptionId="certificate")
        for _ in range(2):
            self.clock.now += 3600
            self.assertEqual(self.check(decisions=decisions), {"plan": plan, "state": "blocked"})
            self.assertIsNone(PlanStore(self.db).decision(plan, QUESTION.key).answer)
            self.assertIn(f"{status}. Answer locally", self.step(plan, f"decide:{QUESTION.key}").result["action"])
        self.assertEqual(len(api.created()), 1)

        step = f"decide:{QUESTION.key}"
        self.assertTrue(PlanStore(self.db).answer(plan, QUESTION.key, "certificate", by="local:0:root", wake=step))
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")
        self.assertEqual(len(api.created()), 1)

    def test_rejected_decision_blocks_the_plan(self):
        self.closed_decision("rejected")

    def test_withdrawn_decision_blocks_the_plan(self):
        self.closed_decision("withdrawn")

    def test_superseded_decision_blocks_the_plan(self):
        self.closed_decision("superseded")

    def test_a_decision_read_at_an_older_version_is_never_taken_as_an_answer(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        first = self.check(decisions=decisions)
        decide = f"decide:{QUESTION.key}"
        self.assertEqual(self.step(first["plan"], decide).external["version"], 1)
        stored = next(iter(api.decisions.values()))
        stored.update(version=3)  # edited while still open
        self.assertEqual(self.check(decisions=decisions)["state"], "deciding")
        self.assertEqual(self.step(first["plan"], decide).external["version"], 3)
        stored.update(status="accepted", selectedOptionId="certificate", version=2)  # a stale read
        # Never an answer, and never parked: it waits on a slower schedule, however often it repeats.
        for _ in range(4):
            self.check(decisions=decisions)
            step = self.step(first["plan"], decide)
            self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
            self.assertIn("verify the decision", step.result["action"])
            self.assertEqual(step.due, self.clock.now + updates.INVALID_DECISION_RETRY)
            self.assertEqual(step.external["version"], 3)
            self.assertIsNone(PlanStore(self.db).decision(first["plan"], QUESTION.key).answer)
            self.clock.now += updates.INVALID_DECISION_RETRY
        # Once it reads as the Engineer's again, the answer is taken.
        stored.update(version=4)
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")
        self.assertEqual(PlanStore(self.db).decision(first["plan"], QUESTION.key).answer, "certificate")

    def test_a_refused_sign_in_proposes_nothing_and_a_local_answer_still_decides(self):
        # #571: while the service identity switch is off, the API refuses service-key sign-in with 401. The decide
        # step waits without proposing, failing or parking, and an administrator's local answer still decides.
        api = self.enterContext(FakeDecisionsAPI())
        decisions = Decisions(DecisionsClient(api.base_url, lambda: "example-refused-service-token"), PROJECT, ADMIN,
                              ("Chief Engineer", "example-model"), lambda: "2026-12-21")
        first = self.check(decisions=decisions)
        decide = f"decide:{QUESTION.key}"
        for _ in range(2):
            step = self.step(first["plan"], decide)
            self.assertEqual((step.state, step.failures), (StepState.WAITING, 0))
            self.assertIn("401", step.result["error"])
            self.check(decisions=decisions)
        self.assertEqual(api.created(), [])
        self.assertTrue(api.requests)
        self.assertEqual({request["status"] for request in api.requests}, {401})
        self.assertTrue(PlanStore(self.db).answer(first["plan"], QUESTION.key, "certificate", by="local:0:root",
                                                  wake=decide))
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")
        self.assertEqual(api.created(), [])

    def test_a_local_answer_wakes_a_step_waiting_on_an_unreadable_decision(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        first = self.check(decisions=decisions)
        decide = f"decide:{QUESTION.key}"
        next(iter(api.decisions.values())).update(status="accepted", selectedOptionId="unoffered", version=2)
        self.check(decisions=decisions)
        self.assertGreater(self.step(first["plan"], decide).due, self.clock.now)
        self.assertTrue(PlanStore(self.db).answer(first["plan"], QUESTION.key, "certificate", by="local:0:root",
                                                  wake=decide))
        self.assertEqual(self.step(first["plan"], decide).due, 0)
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")

    def test_the_plan_acts_on_the_answer_its_journal_records(self):
        # The production prepare/keep choice: its answer doesn't re-run the effective step, so the plan follows
        # exactly what decide settles.
        choice = Question(Reason.BEHAVIOUR_CHOICE, "Example Fleet", "Keep the current tested pair",
                          "Prepare the candidate (tested choices 0)",
                          (Option("prepare", "Prepare candidate", "Candidate pair checks passed."),
                           Option("keep", "Keep current", "Current pair checks passed.")),
                          "keep", "The current installation continues unchanged.", (("irc", "auth"),), tested_pair=True)

        def effective(base, target, answers):
            return done({"remaining": ["irc.auth"], "question": choice})

        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        steps = self.steps(effective=effective)
        first = self.check(steps=steps, decisions=decisions)
        self.assertEqual(first["state"], "deciding")
        api.answer("D-1", "prepare")
        real_poll = updates.poll

        def raced(*args, **kwargs):
            # Root answers keep locally while the API's prepare is in flight.
            PlanStore(self.db).answer(first["plan"], choice.key, "keep", by="local:0:root:sudo=example-admin")
            return real_poll(*args, **kwargs)

        with patch.object(updates, "poll", raced):
            result = self.check(steps=steps, decisions=decisions)
        decision = PlanStore(self.db).decision(first["plan"], choice.key)
        self.assertEqual((decision.answer, decision.answered_by), ("keep", "local:0:root:sudo=example-admin"))
        decide = self.step(first["plan"], f"decide:{choice.key}")
        self.assertEqual((decide.state, decide.result["answer"]), (StepState.BLOCKED, "keep"))
        self.assertEqual(result["state"], "blocked")
        self.assertNotIn("pair-test", [call[0] for call in self.calls])

    def test_the_first_poll_never_goes_back_from_the_version_the_lookup_found(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        body = updates.decision_body(QUESTION, project_id=PROJECT, assignee_id=ADMIN,
                                     agent=("Chief Engineer", "example-model"), decided_on="2026-12-21")
        status, found = api.route("POST", "/api/v1/decisions", {}, body)
        self.assertEqual(status, 201)
        found.update(version=3)  # what the tag search returns
        route = api.route

        def stale_detail(method, path, query, sent):
            if method == "GET" and path == f"/api/v1/decisions/{found['id']}":
                return 200, {**found, "status": "accepted", "selectedOptionId": "certificate", "version": 2}
            return route(method, path, query, sent)

        with patch.object(updates, "poll", side_effect=SystemExit("interrupted")), self.assertRaises(SystemExit):
            self.check(decisions=decisions)
        self.db.close()
        self.db = self.enterContext(closing(sqlite3.connect(self.state / "engineer.sqlite3")))
        self.clock.now += 60
        with patch.object(api, "route", stale_detail):
            first = self.check(decisions=decisions)
        decide = self.step(first["plan"], f"decide:{QUESTION.key}")
        self.assertEqual(decide.state, StepState.WAITING)
        self.assertIn("verify the decision", decide.result["action"])
        self.assertEqual(decide.external["version"], 3)
        self.assertIsNone(PlanStore(self.db).decision(first["plan"], QUESTION.key).answer)

    def test_a_failed_first_read_still_records_the_options_a_local_answer_needs(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        with patch.object(api, "route", lambda *_: (503, "unavailable")):
            first = self.check(decisions=decisions)
        decide = self.step(first["plan"], f"decide:{QUESTION.key}")
        self.assertEqual(decide.state, StepState.WAITING)
        self.assertEqual(recorded_options(decide), ("certificate", "keep-release"))

    def test_a_timed_out_create_is_only_looked_up_until_it_settles(self):
        api = self.enterContext(FakeDecisionsAPI())
        gate = threading.Event()
        api.create_gate = gate
        decisions = self.decisions_for(api, timeout=0.3)
        first = self.check(decisions=decisions)
        decide = f"decide:{QUESTION.key}"
        self.assertEqual(self.step(first["plan"], decide).external["creating"], self.clock.now)
        self.clock.now += 86400
        self.check(decisions=decisions)  # still committing: looked up, never sent again
        self.assertEqual(api.creates_arrived, 1)
        gate.set()
        for _ in range(250):
            if api.decisions:
                break
            threading.Event().wait(0.02)
        self.clock.now += 60
        self.assertEqual(self.check(decisions=decisions)["state"], "deciding")
        self.assertEqual(self.step(first["plan"], decide).external["decision"], next(iter(api.decisions)))
        self.assertEqual((api.creates_arrived, len(api.created())), (1, 1))

    def test_unscoped_legacy_attachment_is_rediscovered_only_at_the_configured_endpoint(self):
        first = self.enterContext(FakeDecisionsAPI())
        second = self.enterContext(FakeDecisionsAPI())
        self.check(decisions=self.decisions_for(first))
        with self.db:
            self.db.execute("DROP TABLE decision_proposals")
            self.db.execute("UPDATE plan_steps SET external=json_remove(external, '$.scope', '$.version') "
                            "WHERE step LIKE 'decide:%'")
        self.check(decisions=self.decisions_for(second))
        self.assertEqual(len(second.decisions), 1)
        first.answer("D-1", "certificate")
        self.assertEqual(self.check(decisions=self.decisions_for(first))["state"], "ready")
        self.assertEqual(sum(r["method"] == "POST" for r in first.requests), 1)

    def test_an_abandoned_retagged_plan_cannot_hide_the_current_legacy_answer(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        plan = self.check(decisions=decisions)["plan"]
        old = next(iter(api.decisions.values()))
        _, current = api.route("POST", "/api/v1/decisions", {}, api.created()[0]["body"])
        old["tags"] = []
        api.answer("D-2", "certificate")
        with self.db:
            self.db.execute("DROP TABLE decision_proposals")
            self.db.execute("INSERT INTO update_plans SELECT -1,scope,'{}',base,'abandoned',NULL,created,updated,0 "
                            "FROM update_plans WHERE id=?", (plan,))
            self.db.execute("INSERT INTO plan_decisions SELECT -1,key,standing,decision_id,identifier,NULL,NULL "
                            "FROM plan_decisions WHERE plan=?", (plan,))
            self.db.execute("UPDATE plan_decisions SET decision_id=?, identifier='D-2' WHERE plan=?",
                            (current["id"], plan))
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")
        self.assertEqual(PlanStore(self.db).decision(plan, QUESTION.key).answered_by, "decisions:D-2")

    def test_a_retagged_legacy_proposal_still_prevents_a_second_send(self):
        api = self.enterContext(FakeDecisionsAPI())
        self.check(decisions=self.decisions_for(api))
        with self.db:
            self.db.execute("DROP TABLE decision_proposals")
        next(iter(api.decisions.values()))["tags"] = []
        self.check(decisions=self.decisions_for(api))
        self.assertEqual(len(api.decisions), 1)

    def test_only_a_journalled_reask_allows_one_more_ambiguous_send(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        route = api.route
        step = "decide:" + QUESTION.key

        def uncertain(method, path, query, sent):
            return (500, {}) if method == "POST" else route(method, path, query, sent)

        with patch.object(api, "route", uncertain):
            plan = self.check(decisions=decisions)["plan"]
            attempt = self.step(plan, step).external["attempt"]
            store = PlanStore(self.db, self.clock)
            self.assertFalse(store.request_reask(plan, QUESTION.key, attempt, "local:0:root"))
            self.clock.now += 86400
            self.check(decisions=decisions)
            self.assertEqual(self.step(plan, step).result["reask"], attempt)
            self.assertFalse(store.request_reask(plan, QUESTION.key, "a" * 32, "local:0:root"))
            frame = {"op": "reask", "plan": plan, "key": QUESTION.key, "attempt": attempt}
            with patch.object(requests.updates, "UPDATE_ENABLED", True):
                enabled = importlib.util.module_from_spec(requests.__spec__)
                requests.__spec__.loader.exec_module(enabled)
                args = enabled.parser().parse_args(["reask", str(plan), QUESTION.key, attempt])
                self.assertIs(args.handler, enabled.send_reask)
            for uid, expected in ((1000, enabled.Reply.NOT_AUTHORISED), (0, enabled.Reply.REASKED),
                                  (0, enabled.Reply.REASKED)):
                client, server = socket.socketpair()
                with client, server, patch.object(enabled, "authorised_name", return_value="root"), \
                        patch.object(enabled.engineer_grant, "admission_lock"):
                    def exchange():
                        self.assertEqual(enabled.receive(client)["reply"], enabled.Reply.READY)
                        enabled.send(client, frame)
                        return enabled.receive(client)["reply"]

                    with ThreadPoolExecutor(max_workers=1) as pool:
                        response = pool.submit(exchange)
                        self.assertTrue(enabled.handle(server, store.journal, None, credentials=lambda _: uid))
                        self.assertEqual(response.result(), expected)
            with closing(sqlite3.connect(self.state / "engineer.sqlite3")) as restarted:
                self.check(decisions=decisions, db=restarted)
                self.clock.now += 86400
                self.check(decisions=decisions, db=restarted)
            self.assertFalse(store.request_reask(plan, QUESTION.key, attempt, "local:0:root"))
        self.assertEqual(sum(r["method"] == "POST" for r in api.requests), 2)
        self.assertEqual(self.db.execute("SELECT actor, consumed IS NOT NULL FROM decision_attempts WHERE requested IS NOT NULL").fetchall(),
                         [("local:0:root", 1)])

    def test_another_endpoint_attachment_allows_retry_until_a_malformed_match(self):
        first, second = self.enterContext(FakeDecisionsAPI()), self.enterContext(FakeDecisionsAPI())
        plan = self.check(decisions=self.decisions_for(first))["plan"]
        decisions = self.decisions_for(second)
        route = second.route
        step = "decide:" + QUESTION.key

        def uncertain(method, path, query, sent):
            return (500, {}) if method == "POST" else route(method, path, query, sent)

        with patch.object(second, "route", uncertain):
            self.check(decisions=decisions)
        self.clock.now += 86400
        self.check(decisions=decisions)
        attempt = self.step(plan, step).result["reask"]
        store = PlanStore(self.db, self.clock)
        self.assertTrue(store.request_reask(plan, QUESTION.key, attempt, "local:0:root"))
        with patch.object(decisions.client, "find", return_value={"tags": [QUESTION.tag]}):
            self.check(decisions=decisions)
        self.clock.now += 86400
        self.check(decisions=decisions)
        self.assertFalse(store.request_reask(plan, QUESTION.key, attempt, "local:0:root"))
        self.assertNotIn("reask", self.step(plan, step).result)
        self.assertEqual(sum(r["method"] == "POST" for r in second.requests), 1)

    def test_retry_candidate_survives_restart_before_its_first_read(self):
        from engineer_decisions import DecisionsUnavailable

        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        step = "decide:" + QUESTION.key
        route = api.route

        def uncertain(method, path, query, sent):
            return (500, {}) if method == "POST" else route(method, path, query, sent)

        with patch.object(api, "route", uncertain):
            plan = self.check(decisions=decisions)["plan"]
        self.clock.now += 86400
        self.check(decisions=decisions)
        attempt = self.step(plan, step).result["reask"]
        self.assertTrue(PlanStore(self.db, self.clock).request_reask(plan, QUESTION.key, attempt, "local:0:root"))
        with patch.object(decisions.client, "get", side_effect=DecisionsUnavailable("offline")):
            self.check(decisions=decisions)
        self.assertEqual(self.step(plan, step).external["version"], 1)
        api.answer("D-1", "certificate")
        self.clock.now += 86400
        with closing(sqlite3.connect(self.state / "engineer.sqlite3")) as restarted, \
                patch.object(decisions.client, "find", side_effect=AssertionError("expected direct poll")):
            self.assertEqual(self.check(decisions=decisions, db=restarted)["state"], "ready")
        self.assertEqual(sum(r["method"] == "POST" for r in api.requests), 2)

    def test_scoped_reask_yields_to_a_local_answer(self):
        first = self.enterContext(FakeDecisionsAPI())
        second = self.enterContext(FakeDecisionsAPI())
        step = "decide:" + QUESTION.key
        attempts = []
        for api in (first, second):
            route = api.route

            def uncertain(method, path, query, sent):
                return (500, {}) if method == "POST" else route(method, path, query, sent)

            with patch.object(api, "route", uncertain):
                plan = self.check(decisions=self.decisions_for(api))["plan"]
                attempts.append(self.step(plan, step).external["attempt"])
        self.assertNotEqual(*attempts)
        self.check(decisions=self.decisions_for(first))
        self.assertNotIn("reask", self.step(plan, step).result)
        self.clock.now += 86400
        self.check(decisions=self.decisions_for(first))
        self.assertEqual(self.step(plan, step).result["reask"], attempts[0])
        store = PlanStore(self.db, self.clock)
        self.assertTrue(store.request_reask(plan, QUESTION.key, attempts[0], "local:0:root"))
        self.assertTrue(store.answer(plan, QUESTION.key, "certificate", by="local:0:root", wake=step))
        self.check(decisions=self.decisions_for(first))
        for api in (first, second):
            self.assertEqual(sum(r["method"] == "POST" for r in api.requests), 1)

    def test_refused_reask_never_releases_the_original_uncertain_send(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        route = api.route
        statuses = iter([500, 409])

        def refuse(method, path, query, sent):
            return (next(statuses), {}) if method == "POST" else route(method, path, query, sent)

        with patch.object(api, "route", refuse):
            plan = self.check(decisions=decisions)["plan"]
            self.clock.now += 86400
            self.check(decisions=decisions)
            attempt = self.step(plan, "decide:" + QUESTION.key).result["reask"]
            self.assertTrue(PlanStore(self.db).request_reask(plan, QUESTION.key, attempt, "local:0:root"))
            self.check(decisions=decisions)
        self.clock.now += 86400
        self.check(decisions=decisions)
        self.assertEqual(sum(r["method"] == "POST" for r in api.requests), 2)
        self.assertFalse(api.created())
        self.assertNotIn("reask", self.step(plan, "decide:" + QUESTION.key).result)
        self.assertEqual(self.db.execute("SELECT refusal_status FROM decision_attempts WHERE consumed IS NULL").fetchone(), (409,))

    def test_switching_endpoints_cannot_erase_an_ambiguous_proposal(self):
        first = self.enterContext(FakeDecisionsAPI())
        second = self.enterContext(FakeDecisionsAPI())
        route = first.route

        def uncertain(method, path, query, sent):
            return (500, {}) if method == "POST" else route(method, path, query, sent)

        with patch.object(first, "route", uncertain):
            plan = self.check(decisions=self.decisions_for(first))["plan"]
        self.check(decisions=self.decisions_for(second))
        self.assertEqual(len(second.decisions), 1)
        self.check(decisions=replace(self.decisions_for(first), project_id=PROJECT.upper()))
        self.assertEqual(sum(r["method"] == "POST" for r in first.requests), 1)
        self.assertIsNone(PlanStore(self.db).decision(plan, QUESTION.key).answer)

    def test_a_definite_refusal_retries_without_losing_the_offer(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        route = api.route

        def refused(method, path, query, sent):
            return (409, "private text") if method == "POST" else route(method, path, query, sent)

        for kind, advice in (("decision-project-archived", "unarchive the project"),
                             ("decision-service-assignee-unavailable", "replace the service assignee"),
                             ("unknown", "check the project"), (None, "check the project")):
            api.conflict_header = f"urn:subspace:problem:{kind}" if kind else None
            with patch.object(api, "route", refused):
                first = self.check(decisions=decisions)
            step = self.step(first["plan"], f"decide:{QUESTION.key}")
            self.assertEqual(step.external, {})
            self.assertIn(advice, step.result["action"])
            self.assertNotIn("private text", str(step.result))
            self.clock.now += 60
        self.check(decisions=decisions)
        self.assertEqual(len(api.decisions), 1)

    def test_a_closed_poll_cannot_park_a_concurrent_local_answer(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        first = self.check(decisions=decisions)
        step = f"decide:{QUESTION.key}"

        def closed(*args, **kwargs):
            PlanStore(self.db).answer(first["plan"], QUESTION.key, "certificate", by="local:0:root", wake=step)
            return updates.Closed("withdrawn", 2)

        with patch.object(updates, "poll", closed):
            self.check(decisions=decisions)
        row = self.step(first["plan"], step)
        self.assertEqual((row.due, row.failures), (0, 0))
        self.assertEqual(self.check(decisions=decisions)["state"], "ready")

    def test_same_id_cannot_approve_an_edited_option(self):
        api = self.enterContext(FakeDecisionsAPI())
        decisions = self.decisions_for(api)
        first = self.check(decisions=decisions)
        item = next(iter(api.decisions.values()))
        option = item["choices"]["options"][0]
        original = option["label"]
        option["label"] = "Changed meaning"
        item.update(status="accepted", selectedOptionId="certificate", version=3)
        self.clock.now += 1000
        self.assertEqual(self.check(decisions=decisions)["state"], "deciding")
        option["label"] = original
        item["version"] = 2
        self.clock.now += 1000
        self.assertEqual(self.check(decisions=decisions)["state"], "deciding")
        self.assertIsNone(PlanStore(self.db).decision(first["plan"], QUESTION.key).answer)

    def test_without_a_decisions_identity_the_plan_waits_for_a_local_answer(self):
        result = self.check()
        self.assertEqual(result["state"], "deciding")
        decide = next(step for step in updates.show(self.db, result["plan"])["steps"]
                      if step["name"].startswith("decide:"))
        self.assertIn("Decisions identity", decide["result"]["action"])
        self.assertEqual(self.step(result["plan"], f"decide:{QUESTION.key}").failures, 0)
        PlanStore(self.db).answer(result["plan"], QUESTION.key, "certificate", by="local:0:root",
                                  wake=f"decide:{QUESTION.key}")
        self.assertEqual(self.check()["state"], "ready")

    def test_created_decision_without_display_identifier_is_attached_and_answered(self):
        with FakeDecisionsAPI() as api:
            client = DecisionsClient(api.base_url, lambda: "example-agent-token")
            decisions = Decisions(client, PROJECT, ADMIN, ("Chief Engineer", "example-model"), lambda: "2026-12-21")
            create = client.create

            def without_identifier(body, **kwargs):
                result = create(body, **kwargs)
                next(iter(api.decisions.values())).pop("identifier", None)
                return {key: value for key, value in result.items() if key != "identifier"}

            with patch.object(client, "create", side_effect=without_identifier):
                first = self.check(decisions=decisions)
            saved = PlanStore(self.db).decision(first["plan"], QUESTION.key)
            self.assertIsInstance(saved.decision_id, str)
            self.assertIsNone(saved.identifier)
            api.answer(saved.decision_id, "certificate")
            self.assertEqual(self.check(decisions=decisions)["state"], "ready")
            self.assertEqual(len(api.created()), 1)

    def test_prepare_keep_labels_do_not_make_an_unrelated_adapter_skip_evaluation(self):
        question = replace(QUESTION, reason=Reason.BEHAVIOUR_CHOICE, recommended="keep",
                           options=(Option("prepare", "Prepare", "Needs evaluation"),
                                    Option("keep", "Keep", "Installed pair")))
        answers_seen = []

        def custom(base, target, answers):
            answers_seen.append(dict(answers))
            if answers.get(question.key) == "prepare":
                return Outcome.blocked({"action": "adapter validation refused preparation"}, operator=False)
            return done({"question": question})

        steps = self.steps(effective=custom)
        first = self.check(steps=steps)
        self.assertEqual(first["state"], "deciding")
        PlanStore(self.db).answer(first["plan"], question.key, "prepare", by="local:0:root",
                                  wake=f"decide:{question.key}")
        self.assertEqual(self.check(steps=steps)["state"], "blocked")
        self.assertEqual(answers_seen, [{}, {question.key: "prepare"}])
        self.assertIsNone(updates.show(self.db, first["plan"])["selected"])


class ShowTests(PlannerTestCase):
    def test_status_lists_plans_in_flight_and_the_latest_ready_one(self):
        self.fx.clean_release()
        plan = self.check()["plan"]
        self.assertEqual(updates.status(self.db), {"plans": {"ready": 1},
                                                  "decisions": {"unanswered": 0, "answered": 0},
                                                  "updates": [{"plan": plan, "scope": SCOPE, "state": "ready"}]})
        self.assertIsNone(updates.show(self.db, plan + 1))
        self.assertEqual(updates.target_digest({"b": 1, "a": [2]}),
                         __import__("hashlib").sha256(b'{"a":[2],"b":1}').hexdigest())

    def test_the_show_command_reads_the_journal_without_changing_it(self):
        self.fx.clean_release()
        plan = self.check()["plan"]
        self.db.commit()
        from io import StringIO
        from contextlib import redirect_stdout
        with redirect_stdout(StringIO()) as output:
            updates.main([str(self.state / "engineer.sqlite3"), str(plan)])
        self.assertEqual(json.loads(output.getvalue())["state"], "ready")


if __name__ == "__main__":
    unittest.main()
