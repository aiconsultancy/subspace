"""Resume a published deployment over real inventory, local repositories and a fixture forge."""

from dataclasses import replace
import json
import unittest

import engineer_update_deploy_test as fixtures
from engineer_inventory import RunningRevision, running_revision
from engineer_inventory_fixture import GitTagCatalogue, Runner, installed_paths, local_producers, url
from engineer_observe import Observation, Observed
from engineer_update_deploy import Checkpoint
from engineer_update_fixture import TAG_PATTERN, tag
from engineer_update_runner import NAMES, UpdateInputs, collect_snapshot, host_for
from engineer_updates import HELD, PlanState, done, show

REPO = fixtures.REPO


class ResumeTests(fixtures.ProductionDeployFixture):
    def setUp(self):
        super().setUp()
        installed_paths(self, self.fx)
        local_producers(self, self.fx)
        self.candidate, self.deployment = self.fx.clean_release(), self.deployment_remote()
        self.repository = url(self.deployment)
        self.running = (self.fx.base, self.fx.st1)
        self.inputs = UpdateInputs.from_json({
            "fleet": {"irc": {"auth": "password"}}, "fixtureSecrets": {}, "bun": str(self.root / "bun"),
            "bunDigest": "9" * 64, "bunCache": str(self.root / "bun-cache"),
            "tagPatterns": {"subspace": TAG_PATTERN, "stargate": "v*"},
        })

    def observed_production(self, running=None, *, dirty=False, payload=True):
        subspace, stargate = self.running if running is None else running
        gateway = "subspace-fleet-gateway-opencode.service"
        record = {"repo": url(self.fx.subspace_oss), "commit": subspace, "localChanges": dirty}
        self.fx.payload(record if payload else None, self.fx.root / "opt/subspace/bootstrap")
        self.fx.checkout("stargate", self.fx.stargate_oss, stargate)
        components = None if payload else {"subspace": {"containers": ["fixture"]}}
        config = self.fx.config(components=components, units=(gateway,))
        config.update(stateDir=str(self.state), deploymentRepositoryUrl=self.repository)
        containers = None if payload else {"fixture": f"running|fixture-image|{subspace}"}
        observed = Runner(self.fx.started({gateway: self.fx.gateway(stargate)}), containers=containers)
        host = host_for(config, observed, schemes=("file",), process=observed.process)
        snapshot, failure = collect_snapshot(config, host, plans=fixtures.PlanStore.reader(self.db))
        self.assertIsNone(failure)

        def forge(repository):
            self.assertEqual(repository, self.repository)
            return fixtures.Forge(REPO, fixtures.TOKEN, opener=self.github.open)

        production = self.production(forge)
        production.snapshot, production.catalogue = snapshot, GitTagCatalogue(self.cache)
        production.inputs = self.inputs
        production.effective, production.pair = self.effective, self.pair_test
        return production

    def run_production(self, production=None):
        return (production or self.observed_production()).run(self.db, self.repository, clock=self.clock)

    def published(self):
        first = self.run_production()
        self.assertEqual(first["state"], "waiting")
        plan = first["plan"]
        return plan, self.deploy(plan).external

    def assert_replaced_publication(self, plan, old):
        checkpoint = self.deploy(plan).external
        self.assertNotEqual(checkpoint["pull"], old["pull"])
        self.assertEqual(checkpoint["superseded"], [{"branch": old["branch"], "pull": old["pull"]}])
        self.assertEqual(len(self.forge.pulls(REPO)), 2)
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_running_pair_resumes_the_bound_merge_despite_new_desired_pins(self):
        plan, checkpoint = self.published()
        base = fixtures.PlanStore(self.db).get(plan).base
        merged = self.forge.merge(REPO, checkpoint["pull"], "squash")
        self.assertNotEqual(merged, checkpoint["head"])

        resumed = self.observed_production()
        self.assertEqual(resumed.snapshot.deployment_head, merged)
        self.assertEqual([(item["status"], item["desiredPin"]["commit"])
                          for item in (resumed.snapshot.report["components"][name] for name in NAMES)],
                         [("drift", self.candidate), ("drift", self.fx.st2)])
        gateway = resumed.snapshot.components["stargate"].observed_installation
        self.assertEqual(gateway, RunningRevision(self.fx.st1, None), "a trusted launch proves its SHA without an origin")
        self.assertEqual(self.run_production(resumed), {"plan": plan, "state": "blocked"})
        self.assertEqual(self.deploy(plan).result["checks"], "none")
        self.assertIsNone(show(self.db, plan)["selected"])
        self.assertNotIn("pair-test", [name for name, _ in self.calls])

        self.assertEqual(self.forge.run_ci(REPO, checkpoint["pull"])["conclusion"], "success")
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        selected = show(self.db, plan)["selected"]
        self.assertEqual(selected["deployment"], {"repository": self.repository, "commit": merged})
        self.assertEqual(self.calls[-1], ("pair-test", selected))
        self.assertEqual(fixtures.PlanStore(self.db).get(plan).base, base)
        self.assertEqual(self.deploy(plan).external, checkpoint)
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_a_fleet_already_running_the_target_supersedes_the_published_plan(self):
        plan, checkpoint = self.published()
        self.forge.run_ci(REPO, checkpoint["pull"])
        self.forge.merge(REPO, checkpoint["pull"], "squash")
        changed = self.observed_production((self.candidate, self.fx.st2))
        self.assertEqual([changed.snapshot.report["components"][name]["status"] for name in NAMES], ["match", "match"])
        calls = list(self.github.calls)

        self.assertEqual(self.run_production(changed), {"plan": plan, "state": "superseded"})
        self.assertEqual(self.github.calls, calls)
        self.assertEqual(self.deploy(plan).external, checkpoint)
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_changed_settings_fall_back_to_a_fresh_base_and_new_publication(self):
        plan, old = self.published()
        before = fixtures.PlanStore(self.db).get(plan).base
        changed = self.observed_production()
        changed.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "stargate": {"exampleTimeout": 45}})
        changed.effective = lambda *_: done(selected={"settings": {"stargate.exampleTimeout": 45}})

        self.assertEqual(self.run_production(changed), {"plan": plan, "state": "waiting"})
        self.assertNotEqual(fixtures.PlanStore(self.db).get(plan).base["settingsDigest"], before["settingsDigest"])
        self.assert_replaced_publication(plan, old)

    def test_a_hand_deployed_pair_refreshes_the_base_and_replaces_the_publication(self):
        plan, old = self.published()
        installed = self.fx.releases["1.0.1"]
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=installed, release=tag("1.0.1"))
        new_base = self.fx.commit_files(self.deployment, {"pins.json": json.dumps(pins)}, "fixture: hand-deployed pair")

        self.assertEqual(self.run_production(self.observed_production((installed, self.fx.st1))),
                         {"plan": plan, "state": "waiting"})
        base = fixtures.PlanStore(self.db).get(plan).base
        self.assertEqual((base["components"]["subspace"]["commit"], base["deployment"]["commit"]), (installed, new_base))
        self.assert_replaced_publication(plan, old)

    def assert_new_release_supersedes(self, plan, old):
        candidate = self.fx.newer_release()
        new = self.run_production()
        self.assertNotEqual(new["plan"], plan)
        self.assertEqual(new["state"], "waiting")
        store = fixtures.PlanStore(self.db)
        self.assertIs(store.get(plan).state, PlanState.SUPERSEDED)
        self.assertIsNone(store.get(plan).selected)
        self.assertEqual(self.deploy(plan).external, old)
        self.assertEqual(store.get(new["plan"]).target["subspace"]["commit"], candidate)

    def test_a_held_published_plan_is_superseded_by_a_newer_release(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.github.verdicts[old["head"]] = "failure"
        for advance in (0, 3600, 6 * 3600):
            self.clock.now += advance
            self.assertEqual(self.run_production(), {"plan": plan, "state": "failed"})
        self.assertEqual(self.deploy(plan).due, HELD)
        self.assert_new_release_supersedes(plan, old)

    def test_a_closed_unmerged_publication_is_superseded_when_a_newer_release_arrives(self):
        plan, old = self.published()
        self.forge.update(REPO, old["pull"], state="closed")
        self.assertEqual(self.run_production(), {"plan": plan, "state": "blocked"})
        self.assertEqual(self.deploy(plan).due, 0, "without a replacement the next check can observe a reopened PR")
        self.assertIsNone(show(self.db, plan)["selected"])
        self.assert_new_release_supersedes(plan, old)

    def test_missing_and_unclean_evidence_cannot_select_the_bound_merge(self):
        plan, checkpoint = self.published()
        self.forge.run_ci(REPO, checkpoint["pull"])
        self.forge.merge(REPO, checkpoint["pull"], "squash")
        missing = self.observed_production()
        missing.snapshot = missing.snapshot._replace(components={"subspace": missing.snapshot.components["subspace"]})
        dirty = self.observed_production(dirty=True)
        container_only = self.observed_production(payload=False)
        subspace = container_only.snapshot.components["subspace"]
        self.assertEqual(subspace.report["runningRevision"]["commit"], self.fx.base)
        self.assertIsNone(subspace.observed_installation)
        calls = list(self.github.calls)
        saved = show(self.db, plan)
        for label, production in (("missing", missing), ("dirty", dirty), ("container only", container_only)):
            with self.subTest(evidence=label):
                with self.assertRaisesRegex(ValueError, "An installed component revision is not proved"):
                    self.run_production(production)
                self.assertEqual(show(self.db, plan), saved)
                self.assertEqual(self.github.calls, calls)


class EvidenceTests(unittest.TestCase):
    def test_running_revision_requires_clean_consensus_and_known_origins_to_agree(self):
        repo, commit = "https://github.com/example/subspace", "a" * 40
        payload = Observation("payload", commit, False, repo + ".git")
        gateway = Observation("gateway", commit, False)
        self.assertEqual(running_revision(Observed((payload, gateway))), RunningRevision(commit, repo))
        self.assertEqual(running_revision(Observed((gateway,))), RunningRevision(commit, None))
        for evidence in (
            Observed(),
            Observed((payload, gateway), unavailable=("one target could not be read",)),
            Observed((payload, gateway._replace(commit="b" * 40))),
            Observed((payload, gateway._replace(local_changes=True))),
            Observed((payload, gateway._replace(local_changes=None))),
            Observed((payload, gateway._replace(repo="unknown origin"))),
            Observed((payload, gateway._replace(repo="https://github.com/example/other"))),
        ):
            with self.subTest(evidence=evidence):
                self.assertIsNone(running_revision(evidence))

    def test_only_a_positive_integer_pull_number_marks_a_checkpoint_published(self):
        self.assertTrue(Checkpoint.published({"pull": 2}))
        for invalid in (None, {}, {"pull": True}, {"pull": "3"}, {"pull": 0}, {"pull": -1}):
            with self.subTest(invalid=invalid):
                self.assertFalse(Checkpoint.published(invalid))


if __name__ == "__main__":
    unittest.main()
