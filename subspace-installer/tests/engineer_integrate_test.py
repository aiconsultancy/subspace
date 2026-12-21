"""AC2 against fixture repositories, LocalForge and a scripted repair adapter."""

from contextlib import contextmanager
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
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_declare import declaration  # noqa: E402
from engineer_forge import Pull  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_integrate import Fork, IntegrationError, Integrator, StepRepair  # noqa: E402
from engineer_integration import IntegrationResult  # noqa: E402
from engineer_inventory import Host, incorporated  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_plans import PlanState, PlanStore, StepState, digest  # noqa: E402
from engineer_scratch import Scratch  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
from engineer_update_fixture import LocalForge, PORT, RESOLUTION, ScriptedModel, UpdateFixture  # noqa: E402


class LocalPublication:
    def __init__(self, forge, fork, mirror):
        self.forge, self.fork, self.mirror = forge, fork, mirror

    def publish(self, branch, commit, title, body):
        repo = self.fork.repository
        if self.forge.push_commit(self.mirror, repo, branch, commit) != commit:
            raise AssertionError("publication differed from the tested head")
        row = self.forge.find(repo, branch) or self.forge.create(repo, branch, self.fork.branch, title, body)
        return self.status(row["number"])

    def status(self, number):
        row = self.forge.find_number(self.fork.repository, number)
        return Pull(number, self.forge.ref(self.fork.repository, row["head"]), row["state"], row["merge_commit_sha"])

    def default_head(self):
        return self.forge.ref(self.fork.repository, self.fork.branch)


@contextmanager
def check_workspace(source, scope):
    checkout = scope / "fixture"
    assert not (source / ".git").exists()
    shutil.copytree(source, checkout, symlinks=True)
    yield checkout


def run_check(check, checkout):
    result = subprocess.run(check.run, cwd=checkout, capture_output=True, text=True, timeout=check.timeout_seconds)
    return CheckReceipt.of(check.name, Outcome("exited", result.returncode, 0), tail=(result.stdout + result.stderr)[-4096:])


class LocalWorker:
    """The integration-step contract with real journal claims, no service manager or model."""

    def __init__(self, plans, scratch):
        self.plans, self.scratch = plans, scratch
        self.claims, self.workspaces = [], []

    def step(self, plan_id, name, prepare, handoff):
        step = next(row for row in self.plans.steps(plan_id) if row.name == name)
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
                                  {"status": status.value, "handoff": metadata}, claim=claim):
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
            patch = "".join(line for name in files for line in difflib.unified_diff(
                before[name], (attempt.workspace / name).read_text().splitlines(keepends=True), f"a/{name}", f"b/{name}"))
            artifact = self.scratch / f"fixture-patch-{prompt.round}"
            artifact.write_text(patch)
            return {"artifact": artifact.name}

        def read_patch(prompt, metadata):
            return (self.scratch / metadata["artifact"]).read_bytes()

        return StepRepair(self.worker, prepare=prepare, handoff=handoff, read_patch=read_patch)

    def fork(self, candidate):
        return Fork("subspace", self.fixture.fork.as_uri(), "main", self.fixture.private, self.fixture.base, candidate)

    @contextmanager
    def integration(self, fork, repair, *, check_runner=run_check):
        # A fake verifies the fixture scratch; no mounts or supervisor permissions are changed.
        verify = lambda path, _: Scratch(path, path.stat().st_dev, Path.stat)
        with (self.cache.work_store(fork.repository, pins=[(self.fixture.subspace_oss.as_uri(), fork.upstream)]) as store,
              patch("engineer_integrate.default_checks", return_value=())):
            yield Integrator(self.plans, store, self.scratch, state_dir=self.state, check_workspace=check_workspace,
                             check_runner=check_runner, repair=repair, verify_scratch=verify)

    def test_conflicting_merge_repairs_once_then_passes_and_cleans_the_projection(self):
        fork = self.fork(self.fixture.conflicting_release())
        plan = fork.plan(self.plans, "example-fork")
        repair = self.repair(RESOLUTION)
        with self.integration(fork, repair) as integration:
            prepared = integration.prepare(plan, fork)
            self.assertEqual(prepared.get("repairs"), 1, prepared)
            self.assertEqual(prepared["checks"], [{"run": 2, "failed": 0, "failures": []}])
            self.assertEqual(integration.prepare(plan, fork), prepared)
            attestation = integration.mirror.objects("show", "-s", "--format=%B", prepared["testedHead"]).stdout
            self.assertIn(f"Upstream-Base: {fork.upstream_base}\n", attestation)
            self.assertIn(f"Upstream-Commit: {fork.upstream}\n", attestation)
            self.assertIn(f"Engineer-Plan: {plan.id}\n", attestation)
            self.assertEqual(self.repaired[0].kind, "conflict")
            self.assertEqual(self.repaired[0].paths, ("policy/rules.py",))
        self.assertEqual(len(self.model.calls()), 1)
        self.assertFalse(self.repaired[0].worktree.parent.exists())
        self.assertEqual(self.worker.claims, [(plan.id, "integrate:subspace:repair-1")])
        self.assertFalse(self.worker.workspaces[0].parent.exists())

    def test_clean_merge_repairs_behaviour_and_follows_the_squash_without_retargeting(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = fork.plan(self.plans, "example-fork")
        repair = self.repair(PORT)
        with self.integration(fork, repair) as integration:
            publication = LocalPublication(self.forge, fork, integration.mirror.path)
            prepared = integration.prepare(plan, fork)
            self.assertEqual(prepared.get("repairs"), 1, prepared)
            self.assertEqual([batch["failed"] for batch in prepared["checks"]], [1, 0])
            self.assertEqual(self.repaired[0].kind, "check")
            self.assertFalse((self.scratch / f"plan-{plan.id}-subspace").exists())
            published = integration.publish(plan, fork, publication)
            self.assertEqual(integration.publish(plan, fork, publication), published)
            self.assertEqual(integration.follow(plan, fork, publication)["state"], "open")
        self.assertEqual(len(self.forge.pulls()), 1)
        self.assertEqual(self.forge.run_ci(fork.repository, published["number"])["conclusion"], "success")
        merged = self.forge.merge(fork.repository, published["number"], method="squash",
                                  message=f"Integrate fixture release\n\nUpstream-Commit: {fork.upstream}")
        # A due poll may start now.
        self.plans.clock = lambda: 10**12
        with self.integration(fork, repair) as integration:
            merged_record = integration.follow(plan, fork, publication)
        self.assertEqual((merged_record["mergedCommit"], merged_record["incorporatedUpstream"],
                          merged_record["upstreamEvidence"]), (merged, fork.upstream, "trailer"))
        self.assertEqual(self.plans.get(plan.id).selected["subspace"]["commit"], merged)
        self.assertEqual(self.plans.steps(plan.id)[-1].state, StepState.DONE)

        new_release = self.fixture.newer_release()
        next_fork = Fork(fork.component, fork.repository, fork.branch, merged, fork.upstream, new_release)
        next_plan = next_fork.plan(self.plans, plan.scope)
        self.assertNotEqual(next_plan.id, plan.id)
        self.assertIs(next_plan.state, PlanState.QUEUED)
        self.assertEqual(next_plan.target["subspace"]["commit"], new_release)
        self.assertEqual(self.plans.get(plan.id).selected["subspace"]["commit"], merged)
        self.assertEqual(self.plans.get(plan.id).target["subspace"]["commit"], fork.upstream)
        self.assertTrue(self.plans.transition(self.plans.get(plan.id), PlanState.READY))
        self.assertEqual(self.plans.promote(plan.scope).id, next_plan.id)
        with self.integration(next_fork, self.fail) as integration:
            prepared = integration.prepare(self.plans.get(next_plan.id), next_fork)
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
        self.assertFalse(self.repaired[0].worktree.parent.exists())
        self.assertEqual(self.worker.claims, [(plan.id, "integrate:subspace:repair-1")])
        self.assertFalse(self.worker.workspaces[0].parent.exists())

    def test_refuses_unverified_storage_before_creating_an_integration_checkout(self):
        fork = self.fork(self.fixture.conflicting_release())
        with self.cache.work_store(fork.repository, pins=[(self.fixture.subspace_oss.as_uri(), fork.upstream)]) as store:
            # This fixture's state and scratch are ordinary directories on one filesystem.
            with self.assertRaisesRegex(ValueError, "size-capped tmpfs|dedicated tmpfs"):
                Integrator(self.plans, store, self.scratch, state_dir=self.state,
                           check_workspace=check_workspace, repair=self.fail)
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assertEqual(self.forge.pulls(), [])

    def test_failed_retest_does_not_repeat_the_same_repair(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = fork.plan(self.plans, "example-fork")
        current = git("show", f"{fork.upstream}:api/route.py", cwd=self.fixture.subspace_oss)
        repair = self.repair({"api/route.py": current + "\n# fixture edit that does not port the rule\n"})
        with self.integration(fork, repair) as integration:
            result = integration.prepare(plan, fork)
            self.assertEqual((result["reason"], result["repairs"]), ("repair budget exhausted", 1))
            self.assertEqual([batch["failed"] for batch in result["checks"]], [1, 1])
        self.assertEqual(len(self.worker.claims), 1)
        self.assertFalse(self.worker.workspaces[0].parent.exists())
        self.assertEqual(self.forge.pulls(), [])

    def test_repair_cannot_import_after_the_parent_claim_is_retired(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = fork.plan(self.plans, "example-fork")
        repair = self.repair(PORT)

        def stale(plan, name, prompt):
            result = repair(plan, name, prompt)
            self.plans.evaluate(plan.id, {name: digest("replacement inputs")})
            return result

        with self.integration(fork, stale) as integration:
            with self.assertRaisesRegex(IntegrationError, "step claim was retired"):
                integration.prepare(plan, fork)
            original = git("show", f"{fork.upstream}:api/route.py", cwd=self.fixture.subspace_oss)
            recorded = integration.mirror.objects("show", f"refs/heads/{fork.integration_branch}:api/route.py").stdout
            self.assertEqual(recorded.rstrip("\n"), original)
        self.assertFalse(self.repaired[0].worktree.parent.exists())


if __name__ == "__main__":
    unittest.main()
