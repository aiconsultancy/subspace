"""Resume a published deployment over real inventory, local repositories and a fixture forge."""

from dataclasses import replace
from io import BytesIO
import json
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit

import engineer_update_deploy_test as fixtures
from engineer_inventory import RunningRevision, running_revision
from engineer_inventory_fixture import GitTagCatalogue, Runner, installed_paths, local_producers, url
from engineer_observe import Observation, Observed
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_source_cache import UPDATE_STORE, SourceCache
import engineer_update_deploy as deploy
from engineer_update_deploy import Checkpoint, Pending
from engineer_forge import RECONCILIATION_SECONDS
from engineer_update_fixture import TAG_PATTERN, git, tag
from engineer_update_runner import NAMES, UpdateInputs, collect_snapshot, host_for
from engineer_updates import HELD, Outcome, PlanState, done, show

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

    def observed_production(self, running=None, *, dirty=False, payload=True, scoped=False):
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
        schemes = ("file", "https") if scoped else ("file",)
        credentials = ((f"url.{url(self.deployment)}.insteadOf", self.repository),) if scoped else ()
        host = host_for(config, observed, schemes=schemes, process=observed.process, credentials=credentials)
        snapshot, failure = collect_snapshot(config, host, plans=fixtures.PlanStore.reader(self.db))
        self.assertIsNone(failure)

        def forge(repository):
            self.assertEqual(repository, self.repository)
            return fixtures.Forge(REPO, fixtures.TOKEN, opener=self.github.open)

        publication = SimpleNamespace(repositories={REPO}) if scoped else None
        production = self.production(forge, publication=publication)
        if scoped:
            production.cache = SourceCache(production.cache.root, self.transport, schemes, credentials, temporary=True)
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

    def revert_merge(self, merged):
        with self.forge.worktree(REPO, "main") as work:
            git("revert", "--no-edit", merged, cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            return git("rev-parse", "HEAD", cwd=work)

    def assert_replacement_advances(self, plan, old, target, tip):
        result = self.run_production()
        if result["plan"] == plan:
            result = self.run_production()  # A separate check may advance B after recording withdrawal of A.
        self.assertNotEqual(result["plan"], plan, "the published plan must give way to the replacement")
        self.assertEqual(result["state"], "waiting")
        store = fixtures.PlanStore(self.db)
        self.assertIs(store.get(plan).state, PlanState.SUPERSEDED)
        self.assertIsNone(store.get(plan).selected)
        self.assertEqual(self.deploy(plan).external, old)
        replacement = store.get(result["plan"])
        self.assertEqual(replacement.target["subspace"]["commit"], target)
        self.assertEqual(replacement.base["deployment"]["commit"], tip)
        new = self.deploy(replacement.id).external
        self.assertEqual(git("rev-parse", f"{new['head']}^", cwd=self.deployment), tip)
        self.assertEqual(len(self.forge.pulls(REPO)), 2, "only the newer release was published")

    def legacy_publication(self):
        """Publish with the former digest writer, but exercise the real preparation and journal."""
        current_generation = deploy.publication_generation
        generations = []

        def legacy(plan, selected):
            generations.append(current_generation(plan, selected))
            move = deploy.move_for(plan, selected)
            settings = deploy.settings_for(selected)
            return digest([REPO, plan.base["deployment"]["commit"], [list(pin) for pin in move],
                           sorted([list(path), value] for path, value in settings.items())])

        with patch.object(deploy, "publication_generation", side_effect=legacy):
            plan, old = self.published()
        [current] = generations
        self.assertNotEqual(old["inputs"], current)
        return plan, old, current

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
        self.clock.now = self.deploy(plan).due  # Batch D backs off a merge without passing checks.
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

    def test_a_refresh_interrupted_before_deploy_retires_the_old_publication_authority(self):
        plan, old = self.published()
        installed = self.fx.releases["1.0.1"]
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=installed, release=tag("1.0.1"))
        new_base = self.fx.commit_files(self.deployment, {"pins.json": json.dumps(pins)}, "fixture: hand-deployed pair")
        self.running = (installed, self.fx.st1)
        interrupted = self.observed_production()

        with patch.object(interrupted, "deploy", side_effect=SystemExit("stop before deployment preparation")):
            with self.assertRaisesRegex(SystemExit, "stop before deployment preparation"):
                self.run_production(interrupted)
        self.assertEqual(fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"], new_base)
        self.assertIs(self.deploy(plan).state, StepState.RUNNING)
        self.assertEqual(self.deploy(plan).external, old, "the former PR still exists as journal history")
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

        self.assertEqual(self.run_production(), {"plan": plan, "state": "waiting"})
        self.assert_replaced_publication(plan, old)
        new = self.deploy(plan).external
        self.assertEqual(git("rev-parse", f"{new['head']}^", cwd=self.deployment), new_base)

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
        self.assertEqual(self.deploy(plan).due, self.clock.now + 3600, "the operator block remains recheckable")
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

    def test_a_queued_replacement_cannot_publish_from_the_held_plans_pre_merge_base(self):
        plan, old = self.published()
        candidate = self.fx.newer_release()
        self.assertEqual(self.run_production(), {"plan": plan, "state": "waiting"})
        store = fixtures.PlanStore(self.db)
        [queued] = store.queued("fleet")
        self.assertEqual(queued.target["subspace"]["commit"], candidate)
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")

        self.pair = Outcome(StepState.FAILED)
        for advance in (0, 3600, 6 * 3600):
            self.clock.now += advance
            self.assertEqual(self.run_production(), {"plan": plan, "state": "failed"})
        self.assertEqual(store.step(plan, "pair-test").due, HELD)
        self.assertEqual(self.run_production(), {"plan": plan, "state": "superseded"})
        self.assertIs(store.get(queued.id).state, PlanState.QUEUED)
        self.assertIsNone(store.step(queued.id, "deploy-repo"))
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

        self.pair = done()
        after = self.observed_production((self.candidate, self.fx.st2))
        self.assertEqual(self.run_production(after), {"plan": queued.id, "state": "waiting"})
        self.assertEqual(store.get(queued.id).base["deployment"]["commit"], merged)
        new = self.deploy(queued.id).external
        self.assertEqual(git("rev-parse", f"{new['head']}^", cwd=self.deployment), merged)

    def test_a_reverted_merge_cannot_be_selected_after_the_pair_test_waited(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.pair = Outcome(StepState.WAITING)
        self.assertEqual(self.run_production(), {"plan": plan, "state": "waiting"})
        self.assertIs(self.deploy(plan).state, StepState.DONE)
        stale = self.observed_production()
        with self.forge.worktree(REPO, "main") as work:
            git("revert", "--no-edit", merged, cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            reverted = git("rev-parse", "HEAD", cwd=work)

        self.pair = done()
        deferred = self.run_production(stale)
        self.assertEqual((deferred["plan"], deferred["state"]), (plan, "waiting"))
        self.assertIn("refresh the surveyed deployment default HEAD", deferred["action"])
        self.assertIsNone(show(self.db, plan)["selected"])
        fresh = self.observed_production()
        resolve, discovery = fresh.resolve, []

        def capture_base(base):
            discovery.append(base["deployment"]["commit"])
            return resolve(base)

        fresh.resolve = capture_base
        self.assertEqual(self.run_production(fresh), {"plan": plan, "state": "blocked"})
        self.assertEqual(discovery, [fresh.snapshot.deployment_head])
        self.assertIn("no longer has the tested pins", self.deploy(plan).result["action"])
        self.assertIsNone(show(self.db, plan)["selected"])

        candidate = self.fx.newer_release()
        replacement = self.run_production()
        self.assertNotEqual(replacement["plan"], plan)
        self.assertEqual(replacement["state"], "waiting")
        store = fixtures.PlanStore(self.db)
        self.assertIs(store.get(plan).state, PlanState.SUPERSEDED)
        self.assertIsNone(store.get(plan).selected)
        self.assertEqual(self.deploy(plan).external, old)
        newer = store.get(replacement["plan"])
        self.assertEqual(newer.target["subspace"]["commit"], candidate)
        self.assertEqual(newer.base["deployment"]["commit"], reverted)
        self.assertEqual(len(self.forge.pulls(REPO)), 2, "only the newer release was published")

    def test_removing_the_tested_helper_cannot_select_the_merge_even_with_its_pins(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        pins = self.shown(merged, "pins.json")
        self.fx.commit_files(self.deployment, {fixtures.HELPER: None}, "fixture: withdraw the added helper")
        self.assertEqual(self.shown("main", "pins.json"), pins)

        self.assertEqual(self.run_production(), {"plan": plan, "state": "blocked"})
        self.assertTrue(self.deploy(plan).result["publicationObsolete"])
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_unrelated_later_changes_do_not_withdraw_a_tested_merge(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.fx.commit_files(self.deployment, {"README.md": "Fixture documentation\n"}, "fixture: unrelated documentation")

        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertEqual(show(self.db, plan)["selected"]["deployment"]["commit"], merged)

    def test_a_merge_removed_from_the_default_history_cannot_be_selected(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "merge")
        git("update-ref", "refs/heads/archived-merge", merged, cwd=self.deployment)
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)

        self.assertEqual(self.run_production(), {"plan": plan, "state": "blocked"})
        self.assertIn("no longer on the default branch", self.deploy(plan).result["action"])
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_a_reverted_merge_without_passing_ci_yields_to_the_newer_release(self):
        plan, old = self.published()
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.forge.find_number(REPO, old["pull"])["ci"], [])
        reverted = self.revert_merge(merged)

        self.assert_replacement_advances(plan, old, self.fx.newer_release(), reverted)

    def test_a_removed_merge_never_fetched_into_the_update_store_yields_to_the_newer_release(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "merge")
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)
        self.assertNotIn(merged, git("rev-list", "--all", cwd=self.deployment).splitlines())
        local = self.state / UPDATE_STORE
        self.assertNotEqual(subprocess.run(["git", "cat-file", "-e", f"{merged}^{{commit}}"], cwd=local,
                                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode, 0)

        self.assert_replacement_advances(plan, old, self.fx.newer_release(), base)

    def test_a_compatibility_change_before_the_first_post_revert_check_does_not_republish(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.revert_merge(self.forge.merge(REPO, old["pull"], "squash"))
        changed = self.observed_production()
        changed.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "stargate": {"exampleTimeout": 45}})
        changed.effective = lambda *_: done(selected={"settings": {"stargate.exampleTimeout": 45}})
        before = fixtures.PlanStore(self.db).get(plan).base
        self.assertFalse(changed.proves_base(self.repository, before))
        self.assertNotEqual(changed.fresh_base(self.repository), before)

        self.run_production(changed)
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1, "fresh fallback must not republish reverted A")
        self.assertEqual(self.deploy(plan).external, old)
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_an_identified_legacy_publication_is_upgraded_only_after_reconciliation(self):
        plan, old, current = self.legacy_publication()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        calls = len(self.github.calls)

        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertIn(("GET", f"/pulls/{old['pull']}"), self.github.calls[calls:])
        self.assertEqual(self.deploy(plan).external, {**old, "inputs": current})
        self.assertEqual(show(self.db, plan)["selected"]["deployment"]["commit"], merged)
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)

    def test_a_legacy_digest_cannot_upgrade_a_pr_with_an_unverified_head(self):
        plan, old, _ = self.legacy_publication()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", f"refs/heads/{old['branch']}", base, cwd=self.deployment)
        calls = len(self.github.calls)

        result = self.run_production()
        self.assertIn(result["state"], {"waiting", "failed", "blocked"})
        self.assertIn(("GET", f"/pulls/{old['pull']}"), self.github.calls[calls:])
        saved = self.deploy(plan).external
        self.assertEqual({**saved, "pending": None}, old)
        self.assertEqual(saved["pending"]["reconcile_passes"], 1)
        self.assertIsNone(show(self.db, plan)["selected"])
        self.assertNotIn("pair-test", [name for name, _ in self.calls])
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)

    def test_a_delayed_create_stays_unverified_when_the_head_lookup_is_empty(self):
        self.forge.lose_next_create = True
        plan, intent = self.published()
        self.assertIsNone(intent["pull"])
        [created] = self.forge.pulls(REPO)
        self.assertEqual(created["tested_head"], intent["pending"]["intended"])
        self.fx.commit_files(self.deployment, {"README.md": "Fixture documentation\n"}, "fixture: new tip")
        changed = self.observed_production()
        changed.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "stargate": {"exampleTimeout": 45}})
        changed.effective = lambda *_: done(selected={"settings": {"stargate.exampleTimeout": 45}})
        real_open = self.github.open
        delayed = []

        def eventually_visible(request, *, timeout):
            address = urlsplit(request.full_url)
            if (request.method == "GET" and address.path == f"/repos/{REPO}/pulls"
                    and parse_qs(address.query).get("head") == [f"example-org:{intent['branch']}"]):
                delayed.append(request.full_url)
                return BytesIO(b"[]")
            return real_open(request, timeout=timeout)

        self.clock.now += 61
        with patch.object(self.github, "open", side_effect=eventually_visible):
            result = self.run_production(changed)
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1, "an unconfirmed create may still appear")
        self.assertEqual(len(delayed), 1, "reconcile the original intent once before choosing a baseline")
        self.assertIn(result["state"], {"waiting", "failed", "blocked"})
        self.assertEqual(result["plan"], plan)
        self.assertNotIn("pair-test", [name for name, _ in self.calls])

    def test_a_persistently_unverified_publication_is_held_and_yields_to_fresh_work(self):
        plan, old = self.published()
        target = self.fx.newer_release()
        tip = self.fx.commit_files(self.deployment, {"README.md": "Fixture documentation\n"}, "fixture: new tip")
        real_open = self.github.open
        reads = []

        def unreadable(request, *, timeout):
            if urlsplit(request.full_url).path == f"/repos/{REPO}/pulls/{old['pull']}":
                reads.append(self.clock.now)
                raise URLError("fixture: cannot read the published pull request")
            return real_open(request, timeout=timeout)

        with patch.object(self.github, "open", side_effect=unreadable):
            for advance in (0, 60, 60, RECONCILIATION_SECONDS - 120):
                self.clock.now += advance
                self.assertEqual(self.run_production()["plan"], plan)
                self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)
            self.assertGreaterEqual(len(reads), 3)
            failed = self.deploy(plan)
            self.assertEqual(failed.due, HELD, "the durable reconciliation budget must hold unreadable publications")
            self.assertRegex(str(failed.result), r"(?i)pull request|publication")
            self.assertEqual({**failed.external, "pending": None}, old)
            self.assert_replacement_advances(plan, failed.external, target, tip)

    def test_a_lost_create_is_reconciled_without_republishing_after_the_merge(self):
        self.forge.lose_next_create = True
        plan, intent = self.published()
        self.assertIsNone(intent["pull"])
        [pull] = self.forge.pulls(REPO)
        self.assertEqual(intent["pending"]["intended"], pull["tested_head"])
        self.forge.run_ci(REPO, pull["number"])
        merged = self.forge.merge(REPO, pull["number"], "squash")
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=self.deployment)

        self.clock.now += 61
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertEqual(self.deploy(plan).external["pull"], pull["number"])
        self.assertEqual(show(self.db, plan)["selected"]["deployment"]["commit"], merged)
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)
        self.assertIsNone(self.forge.ref(REPO, pull["head"]))

    def test_an_intent_with_no_matching_pull_cannot_publish_from_the_recorded_base(self):
        self.drop_push = True
        first = self.run_production()
        self.assertEqual(first["state"], "waiting")
        plan = first["plan"]
        old = self.deploy(plan).external
        self.assertIsNotNone(Checkpoint.intent(old))
        self.assertEqual(self.forge.pulls(REPO), [])
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=self.candidate, release=tag("1.1.0"))
        self.fx.commit_files(self.deployment, {"pins.json": json.dumps(pins)}, "fixture: different desired pins")
        calls = len(self.github.calls)

        self.clock.now += 60
        with self.assertRaisesRegex(ValueError, "An installed component revision is not proved"):
            self.run_production()
        self.assertEqual(self.github.calls[calls:], [("GET", "/pulls")])
        saved = self.deploy(plan).external
        self.assertEqual((saved["pending"]["intended"], saved["pull"]), (old["pending"]["intended"], None))
        self.assertEqual(self.forge.pulls(REPO), [])

    def test_a_changed_deployment_remote_cannot_resume_the_old_publication(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        other = self.fx.remote("different-deployment.git")
        git("push", "--quiet", str(other), "main:main", cwd=self.deployment)
        self.repository = url(other)
        calls = list(self.github.calls)

        with self.assertRaisesRegex(ValueError, "An installed component revision is not proved"):
            self.run_production()
        self.assertEqual(self.github.calls, calls)
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_scoped_publication_resumes_with_its_own_remote(self):
        self.repository = fixtures.URL
        first = self.run_production(self.observed_production(scoped=True))
        self.assertEqual(first["state"], "waiting")
        plan = first["plan"]
        old = self.deploy(plan).external
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")

        self.assertEqual(self.run_production(self.observed_production(scoped=True)), {"plan": plan, "state": "ready"})
        self.assertEqual(show(self.db, plan)["selected"]["deployment"], {"repository": self.repository, "commit": merged})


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

    def test_an_intent_needs_its_input_digest_engineer_branch_base_and_exact_head(self):
        valid = Checkpoint("b" * 64, branch="engineer/pins-fixture", base="main", pending=Pending("a" * 40)).wire()
        self.assertIsNotNone(Checkpoint.intent(valid))
        self.assertIsNotNone(Checkpoint.for_generation(valid, "b" * 64))
        self.assertIsNone(Checkpoint.for_generation(valid, "c" * 64))
        for bad in ({"branch": "main"}, {"pending": {"intended": "HEAD"}}, {"base": None}, {"pull": False}, {"inputs": "legacy"}):
            with self.subTest(bad=bad):
                self.assertIsNone(Checkpoint.intent({**valid, **bad}))


if __name__ == "__main__":
    unittest.main()
