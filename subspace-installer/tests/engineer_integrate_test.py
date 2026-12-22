"""AC2 against fixture repositories, LocalForge and a scripted repair adapter."""

from contextlib import contextmanager
from dataclasses import replace
import difflib
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_checks import Check, CheckReceipt  # noqa: E402
from engineer_declare import declaration  # noqa: E402
from engineer_forge import CredentialUnavailable, ForgeError, Unconfirmed  # noqa: E402
from engineer_git import Result, run  # noqa: E402
from engineer_integrate import ForgePublication, Fork, IntegrationError, Integrator, StepRepair  # noqa: E402
from engineer_integration import IntegrationResult  # noqa: E402
from engineer_inventory import Host, incorporated  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_plans import PlanState, PlanStore, StepState, digest  # noqa: E402
from engineer_scratch import Scratch  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
from engineer_update_acceptance_test import QUESTION  # noqa: E402
from engineer_update_credentials import PublicationCredentials  # noqa: E402
from engineer_update_fixture import (CHECKS, LocalForge, LocalTransport, PORT, RESOLUTION, ScriptedModel, UpdateFixture,  # noqa: E402
                                     checks_file, run_check_locally)
from engineer_updates import HELD, Outcome as StepOutcome, Planner, Steps, done  # noqa: E402
from git_source import remote_key  # noqa: E402

STEP = "integrate:subspace"


@contextmanager
def check_workspace(source, scope):
    checkout = scope / "fixture"
    assert not (source / ".git").exists()
    shutil.copytree(source, checkout, symlinks=True)
    yield checkout


class LocalWorker:
    """The integration-step contract with real journal claims, no service manager or model."""

    def __init__(self, plans, scratch):
        self.plans, self.scratch = plans, scratch
        self.claims, self.workspaces = [], []

    def step(self, plan_id, name, prepare, handoff):
        step = self.plans.step(plan_id, name)
        claim = self.plans.start_step(plan_id, name, step.input_digest)
        if claim is None:
            return None
        self.claims.append((plan_id, name))
        with TemporaryDirectory(dir=self.scratch) as root:
            attempt = SimpleNamespace(workspace=Path(root) / "source")
            self.workspaces.append(attempt.workspace)
            subprocess.run(prepare(attempt), cwd=attempt.workspace, capture_output=True, check=True, timeout=5)
            metadata = handoff(attempt)
        status = IntegrationResult.COMPLETED
        if self.plans.finish_step(plan_id, name, step.input_digest, StepState.DONE,
                                  {"status": status.value, "handoff": metadata}, claim=claim.token, charged=False):
            return status


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.fixture = UpdateFixture(self.root)
        cache = self.root / "cache"
        cache.mkdir(mode=0o700)
        self.cache = SourceCache(cache, run, schemes=("file",))
        self.scratch, self.state = self.root / "scratch", self.root / "state"
        self.scratch.mkdir(mode=0o700)
        self.state.mkdir(mode=0o700)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.plans = PlanStore(db)
        self.model = ScriptedModel(self.root / "model")
        self.worker = LocalWorker(self.plans, self.scratch)
        self.repaired = []
        self.forge = LocalForge(self.root / "forge", {self.fixture.fork.as_uri(): self.fixture.fork})

    def repair(self, files):
        self.model.script((files, "Preserved the fork rule."))

        def prepare(attempt, prompt):
            self.repaired.append(prompt)
            self.assertFalse((prompt.worktree / ".git").exists())
            shutil.copytree(prompt.worktree, attempt.workspace)
            return self.model.path, "run"

        def handoff(attempt, prompt):
            before = {name: (prompt.worktree / name).read_text().splitlines(keepends=True) for name in files}
            patch = "".join(line for name, value in files.items() for line in difflib.unified_diff(
                before[name], [] if value is None else (attempt.workspace / name).read_text().splitlines(keepends=True),
                f"a/{name}", "/dev/null" if value is None else f"b/{name}"))
            artifact = self.scratch / f"fixture-patch-{prompt.round}"
            artifact.write_text(patch)
            return {"artifact": artifact.name}

        def read_patch(prompt, metadata):
            return (self.scratch / metadata["artifact"]).read_bytes()

        return StepRepair(self.worker, prepare=prepare, handoff=handoff, read_patch=read_patch)

    def fork(self, candidate):
        return Fork("subspace", self.fixture.fork.as_uri(), "main", self.fixture.private, self.fixture.base, candidate)

    def publication(self, fork, integration):
        return ForgePublication(integration.forge, integration.mirror, fork, runner=integration.runner, plans=self.plans)

    def plan(self, fork, scope="example-fork"):
        return self.plans.create(scope, {"subspace": {"repository": self.fixture.subspace_oss.as_uri(), "commit": fork.upstream}},
                                 {"components": {"subspace": {"commit": fork.head, "incorporatedUpstream": fork.upstream_base}},
                                  "forks": {"subspace": {"repository": fork.repository, "branch": fork.branch}}})

    def phase(self, integration, plan, *, effective=lambda *_: done()):
        return self.advance(integration, plan, effective=effective)[1]

    def advance(self, integration, plan, *, effective=lambda *_: done()):
        def integrate(plan, component, context):
            fork = Fork.preflight(plan, component)
            return fork if isinstance(fork, StepOutcome) else integration(plan, fork, context)

        steps = Steps(lambda _: plan.target, lambda *_: {}, effective, lambda *_: done(), integrate=integrate)
        planner = Planner(self.plans.db, steps, clock=lambda: self.plans.now())
        outcome = planner.advance(self.plans.get(plan.id))
        return outcome, self.plans.step(plan.id, STEP).result

    def with_missing_app(self, integration):
        repo = "example-org/project"
        credentials = PublicationCredentials("app", [repo], self.root / "missing-app-files", mint=self.fail)
        integration.forge = credentials.forge(repo)
        return integration

    def test_real_fork_prepare_needs_no_app_material(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            ready = self.phase(self.with_missing_app(integration), plan)
            self.assertTrue(ready["testedHead"])
            self.assertEqual(self.plans.step(plan.id, STEP).state, StepState.WAITING)
        self.assertEqual(self.forge.pulls(), [])

    @contextmanager
    def integration(self, fork, repair, *, check_runner=run_check_locally, builtins=()):
        # A fake verifies the fixture scratch; no mounts or supervisor permissions are changed.
        verify = lambda path, _: Scratch(path, path.stat().st_dev, Path.stat)
        transport = LocalTransport(self.forge, fork.repository)

        def fixture_key(url):
            return remote_key(fork.repository if url == transport.push_url else url)

        with (self.cache.work_store(fork.repository, pins=[(self.fixture.subspace_oss.as_uri(), fork.upstream)]) as store,
              patch("engineer_integrate.installer_checks", return_value=builtins),
              patch("engineer_integrate.remote_key", side_effect=fixture_key)):
            integration = Integrator(self.plans, store, self.scratch, state_dir=self.state, check_workspace=check_workspace,
                                     check_runner=check_runner, repair=repair, verify_scratch=verify,
                                     forge=transport, runner=transport.runner)
            yield integration

    def test_conflicting_merge_repairs_once_then_passes_and_cleans_the_projection(self):
        self.fixture.conflicting_release()
        fork = self.fork(self.fixture.commit(self.fixture.subspace_oss, "example.md", "An upstream line. \n"))
        plan = self.plan(fork)
        repair = self.repair(RESOLUTION)
        with self.integration(fork, repair) as integration:
            prepared = self.phase(integration, plan)
            self.assertEqual(prepared.get("repairs"), 1, prepared)
            self.assertEqual(prepared["checks"], [{"run": 2, "failed": 0, "failures": []}])
            attestation = integration.mirror.objects("show", "-s", "--format=%B", prepared["testedHead"]).stdout
            self.assertIn(f"Upstream-Base: {fork.upstream_base}\n", attestation)
            self.assertIn(f"Upstream-Commit: {fork.upstream}\n", attestation)
            self.assertIn(f"Engineer-Pins: {fork.pins}\n", attestation)
            self.assertEqual(self.repaired[0].kind, "conflict")
            self.assertEqual(self.repaired[0].paths, ("policy/rules.py",))
        self.assertEqual(len(self.model.calls()), 1)
        self.assertFalse(self.repaired[0].worktree.parent.exists())
        self.assertEqual(self.worker.claims, [(plan.id, "integrate:subspace:repair-1")])
        self.assertFalse(self.worker.workspaces[0].parent.exists())

    def test_clean_merge_repairs_behaviour_and_follows_the_squash_without_retargeting(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = self.plan(fork)
        repair = self.repair(PORT)
        with self.integration(fork, repair) as integration:
            publication = self.publication(fork, integration)
            transport = publication.pull.forge
            prepared = self.phase(integration, plan)
            self.assertEqual(prepared.get("repairs"), 1, prepared)
            self.assertEqual([batch["failed"] for batch in prepared["checks"]], [1, 0])
            self.assertEqual(self.repaired[0].kind, "check")
            self.assertFalse((self.scratch / f"plan-{plan.id}-subspace-{fork.pins}").exists())
            published = self.phase(integration, plan)
            [row] = self.forge.pulls()
            self.assertEqual(row["base"], fork.branch)
            self.assertIn('    "api/route.py"\n', row["body"])
            now = self.plans.now()
            name = STEP
            for poll in range(10):
                self.plans.clock = lambda: now
                self.assertEqual(self.phase(integration, plan)["state"], "open")
                self.assertEqual(self.plans.step(plan.id, name).failures, 0)
                now += 60
            transport.fail_status = True
            self.assertIn("error", self.phase(integration, plan))
            step = self.plans.step(plan.id, name)
            self.assertEqual((step.attempts, step.failures, step.due), (13, 1, now + 3600))
            transport.fail_status = False
            self.assertEqual(self.phase(integration, plan), step.result)
        self.assertEqual(len(self.forge.pulls()), 1)
        self.assertEqual(self.forge.run_ci(fork.repository, published["number"])["conclusion"], "success")
        merged = self.forge.merge(fork.repository, published["number"], method="squash",
                                  message=f"Integrate fixture release\n\nUpstream-Commit: {fork.upstream}")
        # A due poll may start now.
        self.plans.clock = lambda: step.due
        with self.integration(fork, repair) as integration:
            merged_record = self.phase(integration, plan)
        self.assertEqual((merged_record["mergedCommit"], merged_record["incorporatedUpstream"],
                          merged_record["upstreamEvidence"]), (merged, fork.upstream, "trailer"))
        self.assertEqual(merged_record["firstFailure"], {"reason": "ForgeError"})
        self.assertEqual(self.plans.selection(plan.id)["components"]["subspace"]["commit"], merged)
        self.assertEqual(self.plans.step(plan.id, STEP).state, StepState.DONE)

        new_release = self.fixture.newer_release()
        next_fork = Fork(fork.component, fork.repository, fork.branch, merged, fork.upstream, new_release)
        next_plan = self.plan(next_fork, plan.scope)
        self.assertNotEqual(next_plan.id, plan.id)
        self.assertIs(next_plan.state, PlanState.QUEUED)
        self.assertEqual(next_plan.target["subspace"]["commit"], new_release)
        self.assertEqual(self.plans.selection(plan.id)["components"]["subspace"]["commit"], merged)
        self.assertEqual(self.plans.get(plan.id).target["subspace"]["commit"], fork.upstream)
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY))
        self.assertEqual(self.plans.promote(plan.scope).id, next_plan.id)
        with self.integration(next_fork, self.fail) as integration:
            prepared = self.phase(integration, next_plan)
            self.assertEqual([batch["failed"] for batch in prepared["checks"]], [0], prepared)
            parents = integration.mirror.objects("show", "-s", "--format=%P", prepared["testedHead"]).stdout.split()
            self.assertEqual(parents, [merged, new_release])

        pin = declaration("fixture", "deployment", fork.repository, merged)
        host = Host(run, frozenset(), self.cache, (), None)
        self.assertEqual(incorporated("subspace", pin, self.fixture.subspace_oss.as_uri(), host, []), fork.upstream_base)
        self.assertEqual(incorporated("subspace", pin, self.fixture.subspace_oss.as_uri(), host, [], plans=self.plans),
                         fork.upstream)
        before_merge = declaration("fixture", "deployment", fork.repository, fork.head)
        self.assertEqual(incorporated("subspace", before_merge, self.fixture.subspace_oss.as_uri(), host, [],
                                      plans=self.plans), fork.upstream_base)
        git("update-ref", "refs/heads/main", fork.upstream_base, cwd=self.fixture.subspace_oss)
        self.fixture.commit(self.fixture.subspace_oss, "README.md", "A replacement history.\n")
        self.assertEqual(incorporated("subspace", pin, self.fixture.subspace_oss.as_uri(), host, [], plans=self.plans),
                         fork.upstream_base)
        self.assertFalse(self.repaired[0].worktree.parent.exists())
        self.assertEqual(self.worker.claims, [(plan.id, "integrate:subspace:repair-1")])
        self.assertFalse(self.worker.workspaces[0].parent.exists())

    def test_refuses_unverified_storage_before_creating_an_integration_checkout(self):
        fork = self.fork(self.fixture.conflicting_release())
        with self.cache.work_store(fork.repository, pins=[(self.fixture.subspace_oss.as_uri(), fork.upstream)]) as store:
            # This fixture's state and scratch are ordinary directories on one filesystem.
            with self.assertRaisesRegex(ValueError, "size-capped tmpfs|dedicated tmpfs"):
                Integrator(self.plans, store, self.scratch, state_dir=self.state,
                           check_workspace=check_workspace, repair=self.fail, forge=LocalTransport(self.forge, fork.repository))
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assertEqual(self.forge.pulls(), [])

    def test_publication_checkpoint_survives_base_reset_merge_and_settings_answer(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)

        def effective(_base, _target, answers):
            if QUESTION.key in answers:
                return done(selected={"settings": {"irc.auth": answers[QUESTION.key]}})
            return done({"question": QUESTION})

        with self.integration(fork, self.fail) as integration:
            tested = self.phase(integration, plan, effective=effective)["testedHead"]
            published = self.phase(integration, plan, effective=effective)
            external = self.plans.step(plan.id, STEP).external
            old = self.plans.get(plan.id)
            self.plans.refresh_base(old, {**old.base, "settingsRevision": 1})
            waiting = self.phase(integration, plan, effective=effective)
            self.assertEqual((waiting["number"], waiting["testedHead"]), (published["number"], tested))
            self.assertEqual(self.plans.step(plan.id, STEP).external, external)
        merged = self.forge.merge(fork.repository, published["number"], method="squash")
        old = self.plans.get(plan.id)
        self.plans.refresh_base(old, {**old.base, "settingsRevision": 2})
        with self.integration(fork, self.fail) as integration:
            outcome, landed = self.advance(integration, plan, effective=effective)
            self.assertEqual(outcome[0], PlanState.DECIDING)  # No Decisions transport in this fixture.
            self.assertEqual(landed["mergedCommit"], merged)
            self.plans.answer(plan.id, QUESTION.key, "certificate", by="local:0:root", wake=f"decide:{QUESTION.key}")
            outcome, landed = self.advance(integration, plan, effective=effective)
            self.assertEqual(outcome[0], PlanState.READY)
            self.assertEqual(outcome[1]["settings"], {"irc.auth": "certificate"})
            self.assertEqual(outcome[1]["components"]["subspace"]["commit"], merged)
            self.assertEqual(landed["testedHead"], tested)
            self.assertEqual(self.plans.step(plan.id, STEP).external, external)
        self.assertEqual(len(self.forge.pulls()), 1)

    def test_publication_refusal_can_be_rechecked_without_exhausting_the_plan(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            publication = self.publication(fork, integration)
            prepared = self.phase(integration, plan)["testedHead"]
            now = self.plans.now()
            with patch.object(publication.forge, "push_environment",
                              side_effect=CredentialUnavailable("installation owner does not match")), \
                    patch.object(self.plans, "clock", side_effect=lambda: now):
                for _ in range(4):
                    _outcome, result = self.advance(integration, plan)
                    row = self.plans.step(plan.id, STEP)
                    self.assertEqual((row.state, row.failures, row.due), (StepState.BLOCKED, 0, now + 3600))
                    self.assertIn("Configure the scoped publication credential", result["action"])
                    self.assertEqual(result["testedHead"], prepared)
                    self.assertIsNone(row.external["integration"]["reconcile_started"])
                    now = row.due
            self.assertEqual(self.forge.pulls(), [])
            with patch.object(self.plans, "clock", return_value=now):
                self.assertEqual(self.phase(integration, plan)["number"], 1)
            self.assertEqual(self.plans.step(plan.id, STEP).failures, 0)

    def test_an_unconfirmed_fork_publication_waits_without_spending_a_failure(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            self.phase(integration, plan)
            publication = self.publication(fork, integration)
            with patch.object(publication.forge, "push_environment", side_effect=Unconfirmed("fixture lag")):
                self.phase(integration, plan)
            row = self.plans.step(plan.id, STEP)
            self.assertEqual((row.state, row.failures, row.due), (StepState.WAITING, 0, self.plans.now() + 60))

    def test_definite_fork_push_refusal_has_an_action(self):
        self.assert_persistent_fork_push_failure(ambiguous=False)

    def test_ambiguous_fork_push_failures_have_a_limit(self):
        self.assert_persistent_fork_push_failure(ambiguous=True)

    def assert_persistent_fork_push_failure(self, *, ambiguous):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            plan = self.plan(fork)
            self.phase(integration, plan)
            publication = self.publication(fork, integration)
            original = publication.runner
            attempts = []

            def refuse(argv, env, **kwargs):
                if "push" in argv:
                    attempts.append(argv)
                    return (Result(1, "", "unexpected disconnect") if ambiguous else
                            Result(1, "!\tfixture\t[remote rejected] (missing workflows permission)", ""))
                return original(argv, env, **kwargs)

            now = self.plans.now()
            with patch.object(integration, "runner", side_effect=refuse), patch.object(self.plans, "clock", side_effect=lambda: now):
                for _ in range(4):
                    self.phase(integration, plan)
                    row = self.plans.step(plan.id, STEP)
                    if row.state is StepState.BLOCKED:
                        break
                    self.assertEqual((row.state, row.failures), (StepState.WAITING, 0))
                    now = row.due
            self.assertEqual((row.state, row.failures, len(attempts)), (StepState.BLOCKED, 1, 3 if ambiguous else 1))
            action = row.result["action"]
            self.assertIn("guarded retries" if ambiguous else "missing workflows permission", action)
            self.assertEqual(row.external["integration"]["refused"], action)
            transport = self.publication(fork, integration).forge
            requests = list(transport.requests)
            with patch.object(integration, "runner", side_effect=self.fail), patch.object(self.plans, "clock", return_value=row.due):
                self.assertEqual(self.phase(integration, plan)["action"], action)
            self.assertEqual(transport.requests, requests)

    def test_create_number_is_saved_before_a_delayed_numbered_read(self):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            plan = self.plan(fork)
            self.phase(integration, plan)
            publication = self.publication(fork, integration)
            publication.forge.numbered_missing = True
            self.phase(integration, plan)
            row = self.plans.step(plan.id, STEP)
            saved = row.external["integration"]
            self.assertEqual((saved["phase"], saved["number"], row.state, row.failures), ("publish", 1, StepState.WAITING, 0))
            publication.forge.requests.clear()
            publication.forge.numbered_missing = False
            with patch.object(self.plans, "clock", return_value=row.due):
                self.phase(integration, plan)
            self.assertEqual(publication.forge.requests, [("GET", "/pulls/1")])
            self.assertEqual(self.plans.step(plan.id, STEP).external["integration"]["phase"], "follow")

    def test_create_number_is_retained_when_the_numbered_view_stays_wrong(self):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            plan = self.plan(fork)
            self.phase(integration, plan)
            publication = self.publication(fork, integration)
            publication.forge.numbered_missing = True
            self.phase(integration, plan)
            publication.forge.numbered_missing = False
            reply = publication.forge.reply

            def wrong_head(method, path, **kwargs):
                result = reply(method, path, **kwargs)
                if path == "/pulls/1":
                    result["head"]["sha"] = fork.head
                return result

            with patch.object(publication.forge, "reply", side_effect=wrong_head):
                for observation in range(5):
                    row = self.plans.step(plan.id, STEP)
                    self.assertEqual((row.state, row.failures, row.external["integration"]["number_polls"]),
                                     (StepState.WAITING, 0, observation))
                    with patch.object(self.plans, "clock", return_value=row.due):
                        self.phase(integration, plan)
            row = self.plans.step(plan.id, STEP)
            self.assertEqual((row.state, row.failures, row.external["integration"]["number"]), (StepState.BLOCKED, 1, 1))
            self.assertIn("Verify pull request #1", row.result["action"])
            self.assertEqual(row.external["integration"]["refused"], row.result["action"])
            self.assertEqual(publication.forge.requests.count(("POST", "/pulls")), 1)

    def test_numbered_wrong_head_and_moved_ref_refuse_without_waiting(self):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            plan = self.plan(fork)
            self.phase(integration, plan)
            publication = self.publication(fork, integration)
            publication.forge.numbered_missing = True
            self.phase(integration, plan)
            publication.forge.numbered_missing = False
            git("update-ref", f"refs/heads/{fork.integration_branch}", fork.head, cwd=self.forge.repositories[fork.repository])
            with patch.object(self.plans, "clock", return_value=self.plans.step(plan.id, STEP).due):
                self.phase(integration, plan)
            row = self.plans.step(plan.id, STEP)
            self.assertEqual((row.state, row.failures, row.external["integration"]["number"]), (StepState.BLOCKED, 1, 1))
            self.assertIn("the head changed", row.result["action"])
            self.assertEqual(row.external["integration"]["refused"], row.result["action"])

    def test_final_push_allowance_is_durable_and_a_lost_last_reply_is_reconciled(self):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            plan = self.plan(fork)
            tested = self.phase(integration, plan)["testedHead"]
            publication = self.publication(fork, integration)
            runner = publication.runner
            writes = []

            def lost_reply(argv, env, **kwargs):
                if "push" not in argv:
                    return runner(argv, env, **kwargs)
                writes.append(self.plans.step(plan.id, STEP).external["integration"]["push_attempts"])
                if len(writes) == 3:
                    self.assertTrue(runner(argv, env, **kwargs).ok)
                    raise SystemExit("last write landed before the worker stopped")
                return Result(128, "", "unexpected disconnect")

            now = self.plans.now()
            with patch.object(integration, "runner", side_effect=lost_reply), patch.object(self.plans, "clock", side_effect=lambda: now):
                for _ in range(2):
                    self.phase(integration, plan)
                    row = self.plans.step(plan.id, STEP)
                    self.assertEqual((row.state, row.failures), (StepState.WAITING, 0))
                    now = row.due
                with self.assertRaises(SystemExit):
                    self.phase(integration, plan)
                self.assertEqual(writes, [1, 2, 3])
                self.assertEqual(self.forge.ref(fork.repository, fork.integration_branch), tested)
                self.plans.recover_running(plan.id)
                self.phase(integration, plan)
            row = self.plans.step(plan.id, STEP)
            self.assertEqual((row.external["integration"]["phase"], row.failures, len(writes)), ("follow", 0, 3))
            self.assertEqual(len(self.forge.pulls()), 1)

    def test_unchanged_fork_selects_its_commit_during_a_stargate_update(self):
        fork = self.fork(self.fixture.base)
        prior = self.plan(fork, "unchanged-fixture")
        base = {**prior.base, "components": {**prior.base["components"], "stargate": {"commit": "a" * 40}}}
        target = {**prior.target, "stargate": {"repository": "https://example.test/oss/stargate", "commit": "b" * 40}}
        plan = self.plans.create("stargate-update", target, base)
        with self.integration(fork, self.fail) as integration:
            self.with_missing_app(integration)
            integration.forge.publication = self.fail
            (state, selected), report = self.advance(integration, plan)
        self.assertEqual(state, PlanState.READY)
        self.assertEqual(selected["components"]["subspace"]["commit"], fork.head)
        self.assertEqual(selected["components"]["stargate"]["commit"], "b" * 40)
        self.assertEqual(report, {"unchanged": True})
        self.assertFalse(self.forge.pulls())
        self.assertFalse(list(self.plans.incorporation_records("subspace", fork.repository)))

    def test_replacement_plan_reclaims_the_same_pinned_publication(self):
        fork = self.fork(self.fixture.newer_release())
        old = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            self.phase(integration, old)
            published = self.phase(integration, old)
        merged = self.forge.merge(fork.repository, published["number"], method="squash")
        with self.integration(fork, self.fail) as integration:
            (state, selected), _ = self.advance(integration, old)
            self.assertEqual(state, PlanState.READY)
            self.assertTrue(self.plans.transition(self.plans.get(old.id), state, selected))
            replacement_base = {**old.base, "settingsRevision": 1}
            self.plans.invalidate_ready(old.scope, replacement_base)
            target = {"subspace": {**old.target["subspace"], "replacesPlan": old.id}}
            replacement = self.plans.create(old.scope, target, replacement_base)
            (state, selected), landed = self.advance(integration, replacement)
            self.assertEqual(state, PlanState.READY)
            self.assertEqual(selected["components"]["subspace"]["commit"], merged)
            self.assertEqual(landed["number"], published["number"])
            self.assertEqual(self.plans.step(old.id, STEP).external, self.plans.step(replacement.id, STEP).external)
        self.assertEqual(len(self.forge.pulls()), 1)

    def test_symbolic_make_directory_requires_review(self):
        fork = self.fork(self.fixture.newer_release())
        with self.integration(fork, self.fail) as integration:
            mirror = integration.mirror.path
            link = git("hash-object", "-w", "--stdin", input=".", cwd=mirror)
            tree = git("mktree", input=f"120000 blob {link}\tbuild-root\n", cwd=mirror)
            head = git("commit-tree", tree, "-p", fork.head, "-m", "Fixture symlink", cwd=mirror)
            check = Check("verify", ("make", "-C", "build-root", "-f", "Rules"), 30)
            with self.assertRaisesRegex(IntegrationError, "symbolic make directory"):
                integration._repair_guard(replace(fork, head=head), (("fork", check),))
            python = Check("verify", ("python3", "build-root/verify.py"), 30)
            with self.assertRaisesRegex(IntegrationError, "symbolic check path"):
                integration._repair_guard(replace(fork, head=head), (("fork", python),))

    def test_changed_fork_pin_retires_old_owner_without_writing_the_old_publication(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            prepared = self.phase(integration, plan)
            published = self.phase(integration, plan)
            old_owner = self.plans.step(plan.id, STEP).external["integration"]["owner"]
            self.assertTrue(integration.mirror.objects("rev-parse", "--verify", old_owner).ok)
        head = self.fixture.commit(self.fixture.fork, "fork-note.txt", "Pinned fork moved.\n")
        new_fork = replace(fork, head=head)
        new_base = {**plan.base, "components": {"subspace": {"commit": head, "incorporatedUpstream": fork.upstream_base}}}
        self.plans.refresh_base(self.plans.get(plan.id), new_base)
        with self.integration(new_fork, self.fail) as integration:
            recent = self.phase(integration, plan)
            self.assertNotEqual(recent["testedHead"], prepared["testedHead"])
            self.assertFalse(integration.mirror.objects("rev-parse", "--verify", old_owner).ok)
        [pull] = self.forge.pulls()
        self.assertEqual(pull["number"], published["number"])
        self.assertEqual(self.forge.ref(fork.repository, fork.integration_branch), prepared["testedHead"])

        self.plans.refresh_base(self.plans.get(plan.id), plan.base)
        with self.integration(fork, self.fail) as integration:
            resumed = self.phase(integration, plan)
            self.assertEqual(resumed["number"], published["number"])
            self.assertEqual(resumed["testedHead"], prepared["testedHead"])
        self.assertEqual(len(self.forge.pulls()), 1)

    def changed_squash(self, omit):
        fork = self.fork(self.fixture.release("1.2.0", {"README.md": "Fixture release.\n", "NEWS.md": "An upstream change.\n"}))
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            self.phase(integration, plan)
            publication = self.phase(integration, plan)
        self.fixture.commit(self.fixture.fork, "parent-note.txt", "Changed after checks.\n")
        merged = self.forge.merge(fork.repository, publication["number"], method="squash", omit=omit,
                                  message=f"Integrate fixture release\n\nUpstream-Commit: {fork.upstream}")
        with self.integration(fork, self.fail) as integration:
            evidence = self.phase(integration, plan)
        self.assertFalse(evidence["testedTreeMatches"])
        self.assertEqual(evidence["retest"]["failed"], 0)
        if omit:
            self.assertEqual(self.plans.step(plan.id, STEP).state, StepState.BLOCKED)
            self.assertFalse(evidence["incorporationVerified"])
            self.assertIsNone(evidence["incorporatedUpstream"])
            self.assertFalse(list(self.plans.incorporation_records("subspace", fork.repository)))
            self.assertFalse(self.plans.selection(plan.id))
        else:
            self.assertTrue(evidence["incorporationVerified"])
            self.assertEqual(self.plans.selection(plan.id)["components"]["subspace"]["commit"], merged)

    def test_changed_squash_that_passes_checks_cannot_omit_an_upstream_file(self):
        self.changed_squash(("README.md",))

    def test_changed_squash_on_an_advanced_parent_is_accepted_when_clean_and_tested(self):
        self.changed_squash(())

    def test_repair_can_fix_installer_syntax_inputs_but_not_included_makefiles(self):
        first = {"install.sh": "#!/bin/bash\necho fork\n", "subspace-installer/install.sh": "#!/bin/bash\necho fork\n"}
        self.fixture.private = self.fixture.commit_files(self.fixture.fork, {
            **first, "Makefile": "include build/settings\n", "build/settings": "OPTION := fork\n"}, "Fork scripts")
        fork = self.fork(self.fixture.release("1.1.0", {
            path: "#!/bin/bash\necho upstream\n" for path in first}))
        plan = self.plan(fork)
        checks = tuple(Check(f"bash-syntax-{i}", ("bash", "-n", path), 30) for i, path in enumerate(first))
        with self.integration(fork, self.repair({**first, "build/settings": "OPTION := edited\n"}),
                              builtins=checks) as integration:
            prepared = self.phase(integration, plan)
        self.assertEqual(prepared["reason"], "The repair would change required check definitions")

        # A fresh fixture plan/branch with the guarded check definition untouched.
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork, "installer-syntax")
        with self.integration(fork, self.repair(first), builtins=checks) as integration:
            prepared = self.phase(integration, plan)
        self.assertEqual(prepared.get("repairPaths"), sorted(first), prepared)
        self.assertEqual(prepared["checks"], [{"run": 4, "failed": 0, "failures": []}])

    def test_owned_branch_recovers_even_before_prepare_result_is_durable(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            with patch.object(integration, "_prepare_checkout", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    self.phase(integration, plan)
            self.assertEqual(self.plans.step(plan.id, STEP).state, StepState.RUNNING)
            self.assertTrue(integration.mirror.objects("show-ref", "--verify", f"refs/heads/{fork.integration_branch}").ok)
            self.assertEqual(self.plans.recover_running(plan.id), 1)
            self.assertIn("testedHead", self.phase(integration, plan))

    def test_lost_scratch_after_checkout_does_not_strand_owner(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            def reboot(*args, **kwargs):
                shutil.rmtree(self.scratch / f"plan-{plan.id}-subspace-{fork.pins}")
                raise KeyboardInterrupt

            with patch.object(integration, "_prepare_checkout", side_effect=reboot):
                with self.assertRaises(KeyboardInterrupt):
                    self.phase(integration, plan)
            self.assertEqual(self.plans.recover_running(plan.id), 1)
            self.assertIn("testedHead", self.phase(integration, plan))

    def test_repair_cannot_replace_bare_shell_interpreter_argument(self):
        self.fixture.private = self.fixture.commit_files(self.fixture.fork, {
            "tools/verify": "bash validate\n", "validate": "exit 1\n",
            CHECKS: checks_file(("verify", ("bash", "tools/verify")))}, "Required verifier")
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.repair({"validate": "exit 0\n"})) as integration:
            result = self.phase(integration, plan)
        self.assertEqual(result["reason"], "The repair would change required check definitions")

    def test_invalid_checkout_is_reclaimed_and_the_owned_branch_can_retry(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        path = self.scratch / f"plan-{plan.id}-subspace-{fork.pins}"
        with self.integration(fork, self.fail) as integration:
            with patch.object(integration, "_git", return_value=Result(0, "refs/heads/unexpected", "")):
                blocked = self.phase(integration, plan)
            self.assertEqual(blocked["reason"], "The integration checkout does not name its owned branch")
            self.assertFalse(path.exists())
            self.assertNotIn(str(path), integration.mirror.objects("worktree", "list", "--porcelain").stdout)
            due = self.plans.step(plan.id, STEP).due
            self.plans.clock = lambda: due
            self.assertIn("testedHead", self.phase(integration, plan))

    def test_explicit_advance_leases_the_published_tip_without_reusing_plan_evidence(self):
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            publication = self.publication(fork, integration)
            self.phase(integration, plan)
            published = self.phase(integration, plan)
            previous = publication.pull.status(published["number"])
            mirror = integration.mirror.path
            ref = f"refs/heads/{fork.integration_branch}"

            git("update-ref", ref, fork.head, previous.commit, cwd=mirror)
            with self.assertRaises(ForgeError):
                publication.advance(previous, fork.head)
            self.assertEqual(publication.pull.status(previous.number), previous)

            tree = git("rev-parse", f"{previous.commit}^{{tree}}", cwd=mirror)
            candidate = git("commit-tree", tree, "-p", previous.commit, "-m", "Fixture follow-up", cwd=mirror)
            git("update-ref", ref, candidate, fork.head, cwd=mirror)
            with self.assertRaisesRegex(IntegrationError, "recorded publication"):
                publication.advance(replace(previous, commit=fork.head), candidate)
            advanced = publication.advance(previous, candidate)
            self.assertEqual((advanced.number, advanced.commit), (previous.number, candidate))
            self.assertEqual(publication.advance(previous, candidate), advanced)

            self.assertEqual(len(self.forge.pulls()), 1)
            self.assertEqual(self.phase(integration, plan)["reason"], "The pull request head changed after testing")
            self.assertFalse(self.plans.selection(plan.id))

    def test_failed_retest_does_not_repeat_the_same_repair(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = self.plan(fork)
        current = git("show", f"{fork.upstream}:api/route.py", cwd=self.fixture.subspace_oss)
        repair = self.repair({"api/route.py": current + "\n# fixture edit that does not port the rule\n"})
        with self.integration(fork, repair) as integration:
            result = self.phase(integration, plan)
            self.assertEqual((result["reason"], result["repairs"]), ("repair budget exhausted", 1))
            self.assertEqual([batch["failed"] for batch in result["checks"]], [1, 1])
        self.assertEqual(len(self.worker.claims), 1)
        self.assertFalse(self.worker.workspaces[0].parent.exists())
        self.assertEqual(self.forge.pulls(), [])

    def test_a_repair_cannot_change_pinned_check_definitions(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = self.plan(fork)
        with self.integration(fork, self.repair({CHECKS: '{"checks": []}\n', **PORT})) as integration:
            result = self.phase(integration, plan)
        self.assertEqual(result["reason"], "The repair would change required check definitions")
        self.assertEqual(result["checks"][0]["failures"], ["fork:local-rule"])
        self.assertFalse(self.forge.pulls())

    def test_check_repair_cannot_rewrite_an_extensionless_verifier(self):
        self.fixture.private = self.fixture.commit_files(self.fixture.fork, {
            "tools/verify": "exit 1\n", CHECKS: checks_file(("verify", ("bash", "tools/verify")))}, "Required verifier")
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.repair({"tools/verify": "exit 0\n"})) as integration:
            result = self.phase(integration, plan)
        self.assertEqual(result["reason"], "The repair would change required check definitions")
        self.assertEqual(result["checks"][0]["failures"], ["fork:verify"])
        step = self.plans.step(plan.id, STEP)
        self.assertIs(step.state, StepState.BLOCKED)
        self.assertGreater(step.due, self.plans.now())
        with self.integration(fork, self.fail) as integration:
            self.assertEqual(self.phase(integration, plan), result)
        self.assertEqual(self.plans.step(plan.id, STEP).attempts, 1)

    def test_a_text_repair_cannot_silently_stage_an_unresolved_binary(self):
        self.fixture.private = self.fixture.commit(self.fixture.fork, "fixture.bin", "fork\0")
        self.fixture.conflicting_release()
        fork = self.fork(self.fixture.commit(self.fixture.subspace_oss, "fixture.bin", "upstream\0"))
        plan = self.plan(fork)
        with self.integration(fork, self.repair(RESOLUTION)) as integration:
            result = self.phase(integration, plan)
        self.assertIn("fixture.bin", self.repaired[0].paths)
        self.assertEqual(result["reason"], "The repair did not explicitly resolve every conflict")
        self.assertFalse(result["checks"])

    def test_conflict_repair_can_preserve_an_intentional_deletion(self):
        path = "obsolete.txt"
        base = self.fixture.commit(self.fixture.subspace_oss, path, "Original document.\n")
        git("fetch", "--quiet", str(self.fixture.subspace_oss), base, cwd=self.fixture.fork)
        git("update-ref", "refs/heads/main", base, cwd=self.fixture.fork)
        head = self.fixture.commit(self.fixture.fork, path, "Fork changes to an obsolete document.\n")
        upstream = self.fixture.commit(self.fixture.subspace_oss, path, None)
        fork = Fork("subspace", self.fixture.fork.as_uri(), "main", head, base, upstream)
        plan = self.plan(fork)
        # This fork was rebuilt directly from upstream; use the two fixture checks as trusted built-ins.
        smoke = Check("fixture", ("test", "-f", "policy/rules.py"), 5)
        with self.integration(fork, self.repair({path: None}), builtins=(smoke,)) as integration:
            prepared = self.phase(integration, plan)
            self.assertEqual(prepared.get("repairPaths"), [path], prepared)
            self.assertFalse(integration.mirror.objects("cat-file", "-e", f"{prepared['testedHead']}:{path}").ok)

    def test_recorded_failure_retries_without_checking_untracked_files(self):
        self.fixture.private = self.fixture.commit(self.fixture.fork, ".gitignore", "generated.txt\n")
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        worktree = self.scratch / f"plan-{plan.id}-subspace-{fork.pins}"

        def absent_runner(check, checkout):
            (worktree / "generated.txt").write_text("Fixture output.\n")
            self.assertFalse((checkout / "generated.txt").exists())
            return CheckReceipt.of(check.name, Outcome("launchFailed", None, 0))

        with self.integration(fork, self.fail, check_runner=absent_runner) as integration:
            blocked = self.phase(integration, plan)
            self.assertEqual(blocked["reason"], "check environment")
            self.assertFalse(worktree.exists())
            self.plans.clock = lambda: 10**12
        with self.integration(fork, self.fail) as integration:
            prepared = self.phase(integration, plan)
            self.assertIn("testedHead", prepared)
            self.assertEqual(prepared["firstFailure"], {"reason": blocked["reason"], "checks": blocked["checks"]})
            self.assertFalse(worktree.exists())

    def test_empty_and_network_manifests_do_not_authorise_publication(self):
        upstream = self.fixture.newer_release()
        scenarios = (
            ('{"checks": []}', "No required integration checks are declared for this component"),
            ('{"checks": [{"name": "external", "run": ["fixture"], "timeoutSeconds": 1, "network": true}]}',
             "Required network checks cannot be run during offline integration"),
        )
        for index, (manifest, why) in enumerate(scenarios):
            with self.subTest(why=why):
                self.fixture.private = self.fixture.commit(self.fixture.fork, CHECKS, manifest)
                fork = self.fork(upstream)
                plan = self.plan(fork, f"example-fork-{index}")
                with self.integration(fork, self.fail, check_runner=self.fail) as integration:
                    result = self.phase(integration, plan)
                self.assertEqual(result["reason"], why)
                self.assertFalse(self.forge.pulls())

    def test_persistent_blocked_integration_uses_the_planner_budget_and_holds(self):
        self.fixture.private = self.fixture.commit(self.fixture.fork, CHECKS, '{"checks": []}')
        fork = self.fork(self.fixture.newer_release())
        plan = self.plan(fork)
        with self.integration(fork, self.fail) as integration:
            for failures in range(1, 4):
                self.phase(integration, plan)
                step = self.plans.step(plan.id, STEP)
                self.assertEqual((step.state, step.failures), (StepState.BLOCKED, failures))
                if step.due != HELD:
                    self.plans.clock = lambda due=step.due: due
            self.assertEqual(step.due, HELD)
            self.phase(integration, plan)
            self.assertEqual(self.plans.step(plan.id, STEP).attempts, 3)

    def test_repair_cannot_import_after_the_parent_claim_is_retired(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = self.plan(fork)
        repair = self.repair(PORT)

        def stale(plan, name, prompt):
            result = repair(plan, name, prompt)
            self.plans.evaluate(plan.id, {name: digest("replacement inputs")})
            return result

        with self.integration(fork, stale) as integration:
            self.assertIsNone(self.phase(integration, plan))
            original = git("show", f"{fork.upstream}:api/route.py", cwd=self.fixture.subspace_oss)
            recorded = integration.mirror.objects("show", f"refs/heads/{fork.integration_branch}:api/route.py").stdout
            self.assertEqual(recorded.rstrip("\n"), original)
        self.assertFalse(self.repaired[0].worktree.parent.exists())


if __name__ == "__main__":
    unittest.main()
