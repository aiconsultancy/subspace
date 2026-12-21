"""AC2 against fixture repositories, LocalForge and a scripted repair adapter."""

from contextlib import contextmanager
import difflib
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_declare import declaration  # noqa: E402
from engineer_forge import Pull  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_integrate import Fork, IntegrationError, Integrator, RepairResult  # noqa: E402
from engineer_inventory import Host, incorporated  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_plans import PlanState, PlanStore, StepState  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_update_fixture import (LocalForge, PORT, RESOLUTION, ScriptedModel, UpdateFixture, run_checks)  # noqa: E402


class LocalPublication:
    def __init__(self, forge, fork):
        self.forge, self.fork = forge, fork

    def publish(self, checkout, branch, commit, title, body):
        repo = self.fork.repository
        if self.forge.push(checkout, repo, branch) != commit:
            raise AssertionError("publication differed from the tested head")
        row = self.forge.find(repo, branch) or self.forge.create(repo, branch, self.fork.branch, title, body)
        return self.status(row["number"])

    def status(self, number):
        row = self.forge.find_number(self.fork.repository, number)
        return Pull(number, self.forge.ref(self.fork.repository, row["head"]), row["state"], row["merge_commit_sha"])

    def default_head(self):
        return self.forge.ref(self.fork.repository, self.fork.branch)


def checks(checkout):
    return [{"name": row["name"], "outcome": "exited", "exitCode": row["exit"], "tail": row["output"]}
            for row in run_checks(checkout)]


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
        self.repaired = []
        self.forge = LocalForge(self.root / "forge", {self.fixture.fork.as_uri(): self.fixture.fork})

    def repair(self, files):
        self.model.script((files, "Preserved the fork rule."))

        def apply(plan, step, prompt):
            self.repaired.append(prompt)
            self.assertTrue(step.startswith("integrate:"))
            self.assertFalse((prompt.worktree / ".git").exists())
            before = {name: (prompt.worktree / name).read_text().splitlines(keepends=True) for name in files}
            subprocess.run([self.model.path, "run"], cwd=prompt.worktree, check=True, capture_output=True, timeout=5)
            patch = "".join(line for name in files for line in difflib.unified_diff(
                before[name], (prompt.worktree / name).read_text().splitlines(keepends=True), f"a/{name}", f"b/{name}"))
            return RepairResult("patch", patch.encode())

        return apply

    def fork(self, candidate):
        return Fork("subspace", self.fixture.fork.as_uri(), "main", self.fixture.private, self.fixture.base, candidate)

    @contextmanager
    def integration(self, fork, repair, *, verify=None):
        # A fake verifies the fixture scratch; no mounts or supervisor permissions are changed.
        verify = verify or (lambda path, _: (path, path.stat().st_dev))
        with self.cache.work_store(fork.repository, pins=[(self.fixture.subspace_oss.as_uri(), fork.upstream)]) as store:
            yield Integrator(self.plans, store, self.scratch, state_dir=self.state, checks=checks,
                             repair=repair, verify_scratch=verify)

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

    def test_clean_merge_repairs_behaviour_and_follows_the_squash_without_retargeting(self):
        fork = self.fork(self.fixture.breaking_release())
        plan = fork.plan(self.plans, "example-fork")
        repair = self.repair(PORT)
        publication = LocalPublication(self.forge, fork)
        with self.integration(fork, repair) as integration:
            prepared = integration.prepare(plan, fork)
            self.assertEqual(prepared.get("repairs"), 1, prepared)
            self.assertEqual([batch["failed"] for batch in prepared["checks"]], [1, 0])
            self.assertEqual(self.repaired[0].kind, "check")
            published = integration.publish(plan, fork, publication)
            self.assertEqual(integration.publish(plan, fork, publication), published)
            self.assertEqual(integration.follow(plan, fork, publication, retest=self.fail)["state"], "open")
        self.assertEqual(len(self.forge.pulls()), 1)
        self.assertEqual(self.forge.run_ci(fork.repository, published["number"])["conclusion"], "success")
        merged = self.forge.merge(fork.repository, published["number"], method="squash",
                                  message=f"Integrate fixture release\n\nUpstream-Commit: {fork.upstream}")
        # A due poll may start now.
        self.plans.clock = lambda: 10**12
        with self.integration(fork, repair) as integration:
            merged_record = integration.follow(plan, fork, publication, retest=self.fail)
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

        pin = declaration("fixture", "deployment", fork.repository, merged)
        host = Host(run, frozenset(), self.cache, (), None)
        self.assertEqual(incorporated("subspace", pin, self.fixture.subspace_oss.as_uri(), host, []), fork.upstream_base)
        self.assertEqual(incorporated("subspace", pin, self.fixture.subspace_oss.as_uri(), host, [], plans=self.plans),
                         fork.upstream)
        before_merge = declaration("fixture", "deployment", fork.repository, fork.head)
        self.assertEqual(incorporated("subspace", before_merge, self.fixture.subspace_oss.as_uri(), host, [],
                                      plans=self.plans), fork.upstream_base)
        self.assertFalse(self.repaired[0].worktree.parent.exists())

    def test_refuses_unverified_storage_before_creating_an_integration_checkout(self):
        fork = self.fork(self.fixture.conflicting_release())

        def refuse(_path, _state):
            raise IntegrationError("unbounded integration filesystem")

        with self.assertRaisesRegex(IntegrationError, "unbounded"), self.integration(fork, self.fail, verify=refuse):
            self.fail("integration entered without a storage proof")
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assertEqual(self.forge.pulls(), [])


if __name__ == "__main__":
    unittest.main()
