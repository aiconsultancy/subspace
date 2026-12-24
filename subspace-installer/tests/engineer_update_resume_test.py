"""Resume a published deployment over real inventory, local repositories and a fixture forge."""

from contextlib import contextmanager
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

import engineer_update_deploy_test as fixtures
from engineer_inventory import RunningRevision
from engineer_inventory_fixture import GitTagCatalogue, Runner, installed_paths, local_producers, url
from engineer_plan_history import changed_installation
from engineer_plan_model import StepState
from engineer_plans import digest
from engineer_source_cache import UPDATE_STORE, SourceCache, StoreUnavailable
import engineer_update_deploy as deploy
from engineer_update_deploy import DELIVERY_POLLS, Checkpoint
from engineer_forge import RECONCILIATION_SECONDS
from engineer_update_fixture import TAG_PATTERN, git, tag
from engineer_update_runner import NAMES, UpdateInputs, collect_snapshot, host_for
from engineer_updates import CONFIRM_DEPLOYMENT, HELD, Outcome, PlanState, done, show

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
            "fleet": {"irc": {"auth": "password"}}, "installedIsFixture": True, "fixtureSecrets": {}, "bun": str(self.root / "bun"),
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

    def assert_held(self, plan, reason, action, step="deploy-repo"):
        row = fixtures.PlanStore(self.db).step(plan, step)
        self.assertEqual((row.state, row.due, row.result["reason"]), (StepState.BLOCKED, HELD, reason))
        self.assertIn(action, row.result["action"])
        self.assertRegex(row.result["action"], r"reset the plan|reconcile the pull request")
        self.assertEqual(len(self.forge.pulls(REPO)), 1)
        self.assertIsNone(show(self.db, plan)["selected"])

    def revert_merge(self, merged):
        with self.forge.worktree(REPO, "main") as work:
            git("revert", "--no-edit", merged, cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
            return git("rev-parse", "HEAD", cwd=work)

    def assert_queued(self, target):
        store = fixtures.PlanStore(self.db)
        [queued] = store.queued("fleet")
        self.assertEqual(queued.target["subspace"]["commit"], target)
        self.assertIsNone(store.step(queued.id, "deploy-repo"))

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

    def test_changed_settings_leave_the_open_publication_observation_only(self):
        plan, old = self.published()
        before = fixtures.PlanStore(self.db).get(plan).base
        changed = self.observed_production()
        changed.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "stargate": {"exampleTimeout": 45}})
        changed.effective = lambda *_: done(selected={"settings": {"stargate.exampleTimeout": 45}})

        self.assertEqual(self.run_production(changed), {"plan": plan, "state": "waiting"})
        self.assertEqual(fixtures.PlanStore(self.db).get(plan).base, before)
        self.assertEqual(self.deploy(plan).external["pull"], old["pull"])
        self.clock.now += RECONCILIATION_SECONDS
        self.run_production(changed)
        self.assert_held(plan, "ReconciliationUnavailable", "no proved selection authority")

    def test_a_hand_deployed_pair_does_not_replace_an_open_publication(self):
        plan, old = self.published()
        installed = self.fx.releases["1.0.1"]
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=installed, release=tag("1.0.1"))
        self.fx.commit_files(self.deployment, {"pins.json": json.dumps(pins)}, "fixture: hand-deployed pair")

        self.assertEqual(self.run_production(self.observed_production((installed, self.fx.st1))),
                         {"plan": plan, "state": "waiting"})
        base = fixtures.PlanStore(self.db).get(plan).base
        self.assertEqual(base["components"]["subspace"]["commit"], self.fx.base)
        self.assertEqual(self.deploy(plan).external["pull"], old["pull"])
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_an_interruption_keeps_the_old_publication_without_rebinding(self):
        plan, old = self.published()
        installed = self.fx.releases["1.0.1"]
        pins = json.loads(self.shown("main", "pins.json"))
        pins["subspace"].update(commit=installed, release=tag("1.0.1"))
        self.fx.commit_files(self.deployment, {"pins.json": json.dumps(pins)}, "fixture: hand-deployed pair")
        self.running = (installed, self.fx.st1)
        interrupted = self.observed_production()
        recorded = fixtures.PlanStore(self.db).get(plan).base

        with patch.object(interrupted, "deploy", side_effect=SystemExit("stop before deployment preparation")):
            with self.assertRaisesRegex(SystemExit, "stop before deployment preparation"):
                self.run_production(interrupted)
        self.assertEqual(fixtures.PlanStore(self.db).get(plan).base, recorded)
        self.assertIs(self.deploy(plan).state, StepState.RUNNING)
        self.assertEqual(self.deploy(plan).external, old, "the former PR still exists as journal history")
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

        self.assertEqual(self.run_production(), {"plan": plan, "state": "waiting"})
        self.assertEqual(self.deploy(plan).external["pull"], old["pull"])
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_an_already_held_publication_has_a_way_out_without_takeover(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.github.verdicts[old["head"]] = "failure"
        for advance in (0, 3600, 6 * 3600):
            self.clock.now += advance
            self.assertEqual(self.run_production(), {"plan": plan, "state": "failed"})
        self.assertEqual(self.deploy(plan).due, HELD)
        self.revert_merge(self.forge.merge(REPO, old["pull"], "squash"))
        target = self.fx.newer_release()
        changed = self.observed_production()
        changed.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "stargate": {"exampleTimeout": 45}})
        result = self.run_production(changed)
        self.assertEqual((result["plan"], result["state"], result["reason"]), (plan, "blocked", "PublicationHeld"))
        self.assertIn("could not be verified; reconcile the pull request or reset the plan", result["action"])
        self.assertTrue(any("PublicationHeld" in message and "reset the plan" in message
                            for message, in self.db.execute("SELECT message FROM reports")))
        self.assert_queued(target)
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_a_closed_unmerged_publication_holds_without_takeover(self):
        plan, old = self.published()
        self.forge.update(REPO, old["pull"], state="closed")
        target = self.fx.newer_release()
        self.assertEqual(self.run_production()["plan"], plan)
        self.assert_held(plan, "PublicationClosed", "closed without merging")
        self.assert_queued(target)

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
        self.forge.merge(REPO, old["pull"], "squash")

        self.pair = Outcome(StepState.FAILED)
        for advance in (0, 3600, 6 * 3600):
            self.clock.now += advance
            self.assertEqual(self.run_production(), {"plan": plan, "state": "failed"})
        self.assertEqual(store.step(plan, "pair-test").due, HELD)
        self.assertEqual(self.run_production(), {"plan": plan, "state": "failed"})
        self.assertIs(store.get(queued.id).state, PlanState.QUEUED)
        self.assertIsNone(store.step(queued.id, "deploy-repo"))
        self.assertEqual(len(self.forge.pulls(REPO)), 1)


    def test_a_reverted_merge_cannot_be_selected_after_the_pair_test_waited(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.pair = Outcome(StepState.WAITING)
        self.assertEqual(self.run_production(), {"plan": plan, "state": "waiting"})
        self.assertIs(self.deploy(plan).state, StepState.DONE)
        stale = self.observed_production()
        self.revert_merge(merged)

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
        store = fixtures.PlanStore(self.db)
        self.clock.now = store.step(plan, CONFIRM_DEPLOYMENT).due
        self.assertEqual(self.run_production(fresh)["state"], "blocked")
        self.assertEqual(discovery, [fresh.snapshot.deployment_head])
        self.assert_held(plan, "PublicationWithdrawn", "no longer has the tested pins", CONFIRM_DEPLOYMENT)
        candidate = self.fx.newer_release()
        self.assertEqual(self.run_production()["plan"], plan)
        self.assert_queued(candidate)
        self.assertIs(store.get(plan).state, PlanState.SUPERSEDED)
        self.assertEqual(store.get(self.run_production()["plan"]).target["subspace"]["commit"], candidate)

    def test_removing_the_tested_helper_cannot_select_the_merge_even_with_its_pins(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        pins = self.shown(merged, "pins.json")
        self.fx.commit_files(self.deployment, {fixtures.HELPER: None}, "fixture: withdraw the added helper")
        self.assertEqual(self.shown("main", "pins.json"), pins)

        self.assertEqual(self.run_production()["state"], "blocked")
        self.assert_held(plan, "PublicationWithdrawn", "no longer has the tested pins")
        self.assertTrue(self.deploy(plan).result["publicationObsolete"])
        self.assertIsNone(show(self.db, plan)["selected"])
        # The default now matches the running pins again, so a fresh successor can be discovered.
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)
        self.fx.newer_release()
        real_step = fixtures.PlanStore.step

        def read(store, identifier, name):
            if identifier == plan and name == CONFIRM_DEPLOYMENT:
                raise json.JSONDecodeError("fixture", "", 0)
            return real_step(store, identifier, name)

        with patch.object(fixtures.PlanStore, "step", read):
            self.assertEqual(self.run_production()["state"], "superseded")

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

        self.assertEqual(self.run_production()["state"], "blocked")
        self.assert_held(plan, "PublicationWithdrawn", "no longer on the default branch")
        self.assertIn("no longer on the default branch", self.deploy(plan).result["action"])
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_a_reverted_merge_without_passing_ci_holds_without_takeover(self):
        plan, old = self.published()
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.forge.find_number(REPO, old["pull"])["ci"], [])
        self.revert_merge(merged)
        target = self.fx.newer_release()
        self.assertEqual(self.run_production()["plan"], plan)
        self.assert_held(plan, "PublicationWithdrawn", "no longer has the tested pins")
        self.assert_queued(target)

    def test_a_removed_merge_never_fetched_into_the_update_store_holds(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "merge")
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)
        self.assertNotIn(merged, git("rev-list", "--all", cwd=self.deployment).splitlines())
        local = self.state / UPDATE_STORE
        self.assertNotEqual(subprocess.run(["git", "cat-file", "-e", f"{merged}^{{commit}}"], cwd=local,
                                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode, 0)

        target = self.fx.newer_release()
        self.assertEqual(self.run_production()["plan"], plan)
        self.assert_held(plan, "PublicationWithdrawn", "no longer on the default branch")
        self.assert_queued(target)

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
        self.assert_held(plan, "PublicationWithdrawn", "no longer has the tested pins")
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1, "fresh fallback must not republish reverted A")
        self.assertEqual(self.deploy(plan).external, old)
        self.assertIsNone(show(self.db, plan)["selected"])

    def test_an_identified_legacy_publication_is_upgraded_only_after_reconciliation(self):
        plan, old, current = self.legacy_publication()
        self.assertEqual(self.run_production()["state"], "waiting")
        observed = self.deploy(plan)
        self.assertEqual((observed.external["pull"], observed.external["inputs"]), (old["pull"], old["inputs"]))
        self.assertEqual(observed.external["pending"]["reconcile_passes"], 1)
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        calls = len(self.github.calls)
        self.clock.now = observed.due

        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertEqual(self.github.calls[calls:].count(("GET", f"/pulls/{old['pull']}")), 1)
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
        self.clock.now += RECONCILIATION_SECONDS
        self.assertEqual(self.run_production()["state"], "blocked")
        self.assert_held(plan, "ReconciliationUnavailable", "deployment pull request")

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

    def test_a_persistently_unreadable_publication_waits_uncharged_then_continues(self):
        plan, old = self.published()
        target = self.fx.newer_release()
        self.fx.commit_files(self.deployment, {"README.md": "Fixture documentation\n"}, "fixture: new tip")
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
            # Until this change an unreadable publication was held once the hour ran out. An outage now waits
            # uncharged, without keeping the observation window, even a day later.
            for _ in range(2):
                self.clock.now += 24 * 3600
                self.assertEqual(self.run_production()["plan"], plan)
            waiting = self.deploy(plan)
            self.assertEqual((waiting.state, waiting.failures), (StepState.WAITING, 0))
            self.assertNotEqual(waiting.due, HELD)
            self.assertEqual({**waiting.external, "pending": None}, old)
            self.assert_queued(target)
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production()["plan"], plan)
        recovered = self.deploy(plan)
        self.assertEqual((recovered.state, recovered.failures, recovered.external["pull"]),
                         (StepState.WAITING, 0, old["pull"]))
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)

    def test_final_confirmation_waits_through_an_outage_without_retesting_the_pair(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        real_open = self.github.open
        pair_started = False
        production = self.observed_production()

        def pair(selected):
            nonlocal pair_started
            pair_started = True
            return self.pair_test(selected)

        def unavailable(request, *, timeout):
            if pair_started and urlsplit(request.full_url).path.endswith("/git/ref/heads/main"):
                raise URLError("fixture: cannot read the deployment default ref")
            return real_open(request, timeout=timeout)

        production.pair = pair
        store = fixtures.PlanStore(self.db)
        with patch.object(self.github, "open", side_effect=unavailable):
            self.assertEqual(self.run_production(production)["state"], "waiting")
            pair_receipt = store.step(plan, "pair-test")
            self.assertIs(pair_receipt.state, StepState.DONE)
            self.clock.now += 60
            self.assertEqual(self.run_production()["state"], "waiting")
            confirmation = store.step(plan, CONFIRM_DEPLOYMENT)
            # The outage is temporary: it does not keep the observation window, so it is never held for it.
            self.assertEqual((confirmation.external["pending"]["reconcile_started"], confirmation.failures), (None, 0))
            self.clock.now += RECONCILIATION_SECONDS + 24 * 3600
            self.assertEqual(self.run_production()["state"], "waiting")
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertEqual(store.step(plan, "pair-test"), pair_receipt)
        self.assertEqual(sum(name == "pair-test" for name, _ in self.calls), 1)

    def test_a_new_pair_receipt_resets_its_confirmation(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        production = self.observed_production()
        store = fixtures.PlanStore(self.db)
        real_open = self.github.open
        reached_pair = False

        def pair(selected):
            nonlocal reached_pair
            reached_pair = True
            return self.pair_test(selected)

        def unavailable(request, *, timeout):
            if reached_pair and urlsplit(request.full_url).path.endswith("/git/ref/heads/main"):
                raise URLError("fixture: final check delayed")
            return real_open(request, timeout=timeout)

        production.pair = pair
        self.pair = done({"receipt": "original"})
        with patch.object(self.github, "open", side_effect=unavailable):
            self.assertEqual(self.run_production(production)["state"], "waiting")
        previous = store.step(plan, CONFIRM_DEPLOYMENT)
        with store.write() as db:
            db.execute("UPDATE plan_steps SET state='pending' WHERE plan=? AND step='pair-test'", (plan,))
        self.pair = done({"receipt": "replacement"})
        self.clock.now += RECONCILIATION_SECONDS
        with patch.object(self.github, "open", side_effect=unavailable):
            self.assertEqual(self.run_production()["state"], "waiting")
        confirmation = store.step(plan, CONFIRM_DEPLOYMENT)
        self.assertNotEqual(confirmation.input_digest, previous.input_digest)
        # A temporary failure leaves no observation window open.
        self.assertEqual(confirmation.external["pending"]["reconcile_started"], None)
        self.assertEqual(confirmation.external["pending"]["reconcile_passes"], 0)
        self.assertEqual(store.step(plan, "pair-test").result, {"receipt": "replacement"})
        self.clock.now = confirmation.due
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        self.assertEqual(sum(name == "pair-test" for name, _ in self.calls), 2)

    def ready_then_reset_default(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        first = fixtures.PlanStore(self.db).get(plan)
        git("update-ref", "refs/heads/main", first.base["deployment"]["commit"], cwd=self.deployment)
        return first, merged

    def test_recheck_after_confirmation_before_ready(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        original = fixtures.PlanStore.transition

        def stop(store, current, state, *args, **kwargs):
            if state is PlanState.READY:
                raise SystemExit("before ready")
            return original(store, current, state, *args, **kwargs)

        with patch.object(fixtures.PlanStore, "transition", stop), self.assertRaises(SystemExit):
            self.run_production()
        for broken in ("{", "[]"):
            with self.db:
                self.db.execute("UPDATE plan_steps SET result=? WHERE plan=? AND step=?", (broken, plan, CONFIRM_DEPLOYMENT))
            self.assertEqual(self.run_production()["reason"], "PublicationIdentityUnproved")
        with self.db:
            self.db.execute("UPDATE plan_steps SET result=NULL WHERE plan=? AND step=?", (plan, CONFIRM_DEPLOYMENT))
        self.revert_merge(merged)
        self.assertNotEqual(self.run_production()["state"], "ready")
        self.assertFalse(fixtures.PlanStore(self.db).ready_for_scope("fleet"))

    def test_healthy_selection_does_not_park_a_later_release(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.run_production()["state"], "ready")
        store = fixtures.PlanStore(self.db)
        prior = store.get(plan)
        base = {**prior.base, "deployment": {**prior.base["deployment"], "commit": merged}}
        production = self.observed_production()
        with patch.object(production, "fresh_base", return_value=base):
            self.run_production(production)
            self.assertIsNone(store.active("fleet"))
            newer = self.fx.newer_release()
            result = self.run_production(production)
            self.assertEqual(store.get(result["plan"]).target["subspace"]["commit"], newer)
        self.assertIs(store.get(plan).state, PlanState.READY)

    def test_healthy_review_then_withdrawal_still_raises_a_hold(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.run_production()["state"], "ready")
        store = fixtures.PlanStore(self.db)
        prior = store.get(plan)
        production = self.observed_production()
        base = {**prior.base, "deployment": {**prior.base["deployment"], "commit": merged}}
        with patch.object(production, "fresh_base", return_value=base):
            self.run_production(production)
        git("update-ref", "refs/heads/main", prior.base["deployment"]["commit"], cwd=self.deployment)
        result = self.run_production()
        self.assert_held(result["plan"], "PublicationWithdrawn", "no longer on the default branch", CONFIRM_DEPLOYMENT)
        newer = self.fx.newer_release()
        self.run_production()
        next_plan = self.run_production()["plan"]
        self.assertEqual(store.get(next_plan).target["subspace"]["commit"], newer)

    def test_unchanged_selection_tracks_only_deployment_inputs(self):
        def objects(*args):
            result = subprocess.run(["git", *args], cwd=self.deployment, capture_output=True, text=True)
            return SimpleNamespace(ok=result.returncode == 0, returncode=result.returncode, stdout=result.stdout)

        selected = git("rev-parse", "refs/heads/main", cwd=self.deployment)
        for path, state in (("README.md", deploy.PublicationState.RECONCILED),
                            ("runbooks/ops.md", deploy.PublicationState.RECONCILED),
                            ("agent-kit/bin/subspace_token.mjs", deploy.PublicationState.WITHDRAWN),
                            ("scripts/update-pins.py", deploy.PublicationState.WITHDRAWN),
                            (deploy.PINS, deploy.PublicationState.WITHDRAWN)):
            self.fx.commit_files(self.deployment, {path: "changed\n"}, "fixture: change a path")
            tip = git("rev-parse", "refs/heads/main", cwd=self.deployment)
            self.assertEqual(deploy.selection_currentness(objects, selected, tip)[0], state)
            selected = tip

    def test_retest_after_a_held_review_uses_the_new_baseline(self):
        previous, _ = self.ready_then_reset_default()
        held = self.run_production()["plan"]
        self.assert_held(held, "PublicationWithdrawn", "no longer on the default branch", CONFIRM_DEPLOYMENT)
        production = self.observed_production()
        base = {**previous.base, "settingsDigest": "b" * 64}
        with patch.object(production, "fresh_base", return_value=base):
            self.assertEqual(self.run_production(production), {"plan": held, "state": "superseded"})
            next_plan = self.run_production(production)["plan"]
        self.assertEqual(fixtures.PlanStore(self.db).get(next_plan).target["subspace"]["retestOf"], previous.id)

    def test_incomplete_legacy_component_evidence_is_retired_and_reported(self):
        previous, _ = self.ready_then_reset_default()
        self.db.execute("UPDATE update_plans SET selected=? WHERE id=?",
                        (json.dumps({"deployment": previous.selected["deployment"]}), previous.id))
        self.db.commit()
        self.fx.newer_release()
        result = self.run_production()
        self.assertNotEqual(result["plan"], previous.id)
        self.assertIs(fixtures.PlanStore(self.db).get(previous.id).state, PlanState.SUPERSEDED)
        self.assertTrue(any("incomplete" in message for message, in self.db.execute("SELECT message FROM reports")))

    def test_unreadable_publication_cannot_strand_the_next_target(self):
        previous, _ = self.ready_then_reset_default()
        with self.db:
            self.db.execute("UPDATE plan_steps SET external=? WHERE plan=? AND step='deploy-repo'", ("{", previous.id))
        held = self.run_production()["plan"]
        self.assert_held(held, "PublicationIdentityUnproved", "Unreadable", CONFIRM_DEPLOYMENT)
        newer = self.fx.newer_release()
        self.assertEqual(self.run_production()["state"], "superseded")
        next_plan = self.run_production()["plan"]
        self.assertEqual(fixtures.PlanStore(self.db).get(next_plan).target["subspace"]["commit"], newer)

    def test_unidentified_publication_is_not_eligible_for_rollout(self):
        previous, _ = self.ready_then_reset_default()
        with self.db:
            self.db.execute("UPDATE plan_steps SET external=? WHERE plan=? AND step='deploy-repo'",
                            (json.dumps({"inputs": "f" * 64}), previous.id))
        held = self.run_production()["plan"]
        self.assertIs(fixtures.PlanStore(self.db).get(previous.id).state, PlanState.SUPERSEDED)
        self.assert_held(held, "PublicationIdentityUnproved", "Unreadable", CONFIRM_DEPLOYMENT)

    def test_missing_historical_commit_cannot_stop_discovery(self):
        previous, _ = self.ready_then_reset_default()
        del previous.base["components"]["subspace"]["commit"]
        with self.db:
            self.db.execute("UPDATE update_plans SET base=? WHERE id=?", (json.dumps(previous.base), previous.id))
        newer = self.fx.newer_release()
        store = fixtures.PlanStore(self.db)
        self.assertEqual(store.get(self.run_production()["plan"]).target["subspace"]["commit"], newer)
        self.assertIs(store.get(previous.id).state, PlanState.SUPERSEDED)

    def test_missing_deployment_base_commit_does_not_block_discovery(self):
        previous, _ = self.ready_then_reset_default()
        current = {**previous.base, "deployment": dict(previous.base["deployment"])}
        del previous.base["deployment"]["commit"]
        self.assertFalse(changed_installation(previous, current))
        with self.db:
            self.db.execute("UPDATE update_plans SET base=? WHERE id=?", (json.dumps(previous.base), previous.id))
        held = self.run_production()["plan"]
        self.assert_held(held, "PublicationIdentityUnproved", "Unreadable", CONFIRM_DEPLOYMENT)
        newer = self.fx.newer_release()
        self.assertEqual(self.run_production()["state"], "superseded")
        store = fixtures.PlanStore(self.db)
        self.assertEqual(store.get(self.run_production()["plan"]).target["subspace"]["commit"], newer)
        self.assertIs(store.get(previous.id).state, PlanState.SUPERSEDED)

    def test_unknown_historical_remote_is_unproved_even_if_identical(self):
        previous, _ = self.ready_then_reset_default()
        previous.base["deployment"]["repository"] = previous.selected["deployment"]["repository"] = "invalid"
        with self.db:
            self.db.execute("UPDATE update_plans SET base=?, selected=? WHERE id=?",
                            (json.dumps(previous.base), json.dumps(previous.selected), previous.id))
        held = self.run_production()["plan"]
        self.assert_held(held, "PublicationIdentityUnproved", "Unreadable", CONFIRM_DEPLOYMENT)
        self.assertIs(fixtures.PlanStore(self.db).get(previous.id).state, PlanState.SUPERSEDED)

    def test_wrong_publication_repository_retires_selection(self):
        previous, _ = self.ready_then_reset_default()
        altered = {**self.deploy(previous.id).external, "repository": "example/other"}
        with self.db:
            self.db.execute("UPDATE plan_steps SET external=? WHERE plan=? AND step='deploy-repo'",
                            (json.dumps(altered), previous.id))
        self.fx.newer_release()
        self.run_production()
        self.assertIs(fixtures.PlanStore(self.db).get(previous.id).state, PlanState.SUPERSEDED)

    def test_old_repository_is_not_eligible_for_rollout(self):
        previous, _ = self.ready_then_reset_default()
        production = self.observed_production()
        other = {**previous.base["deployment"], "repository": "https://github.com/example/other"}
        with patch.object(production, "fresh_base", return_value={**previous.base, "deployment": other}):
            replacement = self.run_production(production)["plan"]
        store = fixtures.PlanStore(self.db)
        self.assertIs(store.get(previous.id).state, PlanState.SUPERSEDED)
        self.assertEqual(store.get(replacement).target["subspace"]["retestOf"], previous.id)
        self.assertEqual(store.get(replacement).base["deployment"], other)

    def awaiting_rollout(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})
        return plan

    def test_partial_rollout_does_not_mask_drift(self):
        plan = self.awaiting_rollout()
        prior = fixtures.PlanStore(self.db).get(plan)
        partial = {**prior.base["components"], "subspace": prior.selected["components"]["subspace"]}
        base = {**prior.base, "components": partial}
        self.assertFalse(changed_installation(prior, base))
        for change in ({"settingsDigest": "new"}, {"forks": {"subspace": "another"}},
                       {"components": {**partial, "stargate": {**partial["stargate"], "commit": "f" * 40}}}):
            self.assertTrue(changed_installation(prior, {**base, **change}))

    def test_merged_ready_pair_discovers_without_preparing_against_old_pins(self):
        plan = self.awaiting_rollout()
        ready = {"plan": plan, "state": "ready", "rolling": True}
        self.assertEqual(self.run_production(), ready)
        fallback = self.observed_production()
        original = fixtures.PlanStore(self.db).get(plan).base["components"]
        with patch.object(fallback, "resolve", return_value=original):
            self.assertEqual(self.run_production(fallback), ready)
        store = fixtures.PlanStore(self.db)
        self.assertFalse(store.discoveries("fleet"))
        next_release = self.fx.newer_release()
        calls = list(self.calls)
        for _ in range(2):
            self.assertEqual(self.run_production(), ready)
            [(_, source, target)] = store.discoveries("fleet")
            self.assertEqual((source, target["subspace"]["commit"], store.queued("fleet")), (plan, next_release, []))
            self.assertEqual(self.calls, calls)
            self.assertEqual(len(self.forge.pulls(REPO)), 1)
        fresh = self.observed_production((self.candidate, self.fx.st2))
        with patch.object(fresh, "resolve", side_effect=OSError("catalogue offline")):
            result = self.run_production(fresh)
        self.assertFalse(store.discoveries("fleet"))
        self.assertEqual(result["state"], "waiting")
        new = store.get(result["plan"])
        self.assertEqual(new.base["components"]["subspace"]["commit"], self.candidate)
        self.assertEqual(new.target["subspace"]["commit"], next_release)

    def test_rolling_discovery_requires_original_running_pair_and_exact_merged_tip(self):
        plan = self.awaiting_rollout()
        self.fx.newer_release()
        with self.assertRaisesRegex(ValueError, "installed component revision"):
            self.run_production(self.observed_production(dirty=True))
        with self.forge.worktree(REPO, "main") as work:
            git("commit", "--allow-empty", "-m", "Unrelated change", cwd=work)
            git("push", "--quiet", "origin", "HEAD:main", cwd=work)
        with self.assertRaisesRegex(ValueError, "installed component revision"):
            self.run_production()
        store = fixtures.PlanStore(self.db)
        self.assertFalse(store.queued("fleet"))
        self.assertIs(store.get(plan).state, PlanState.READY)

    def test_installed_target_does_not_count_as_withdrawal(self):
        plan = self.awaiting_rollout()
        self.run_production(self.observed_production((self.candidate, self.fx.st2)))
        self.assertIs(fixtures.PlanStore(self.db).get(plan).state, PlanState.READY)

    def test_new_target_cannot_hide_a_withdrawn_ready_selection(self):
        previous, _ = self.ready_then_reset_default()
        self.fx.newer_release()
        self.run_production()
        self.assertIs(fixtures.PlanStore(self.db).get(previous.id).state, PlanState.SUPERSEDED)

    def test_operator_can_restore_access_without_resetting_a_fresh_plan(self):
        production = self.observed_production()
        with patch.object(production, "_publication_inputs", return_value=Outcome.blocked(
                {"action": "provide credentials"}, operator=True)):
            first = self.run_production(production)
        self.assertEqual(first["state"], "blocked")
        self.assertNotEqual(self.deploy(first["plan"]).due, HELD)
        self.clock.now = self.deploy(first["plan"]).due
        self.assertEqual(self.run_production()["state"], "waiting")
        self.assertEqual(len(self.forge.pulls(REPO)), 1)

    def test_ready_withdrawal_to_the_exact_original_base_holds_the_same_target(self):
        previous, merged = self.ready_then_reset_default()
        store = fixtures.PlanStore(self.db)
        self.assertFalse(store.withdraw_ready(replace(previous, version=previous.version - 1), "fixture stale version"))
        result = self.run_production()
        self.assertNotEqual(result["plan"], previous.id)
        self.assert_held(result["plan"], "PublicationWithdrawn", "no longer on the default branch", CONFIRM_DEPLOYMENT)
        self.assertIs(store.get(previous.id).state, PlanState.SUPERSEDED)
        self.assertEqual(store.get(previous.id).selected["deployment"]["commit"], merged)
        self.assertTrue(any("withdrawn" in message and "no longer on the default branch" in message
                            for message, in self.db.execute("SELECT message FROM reports")))
        for _ in range(3):
            self.assertEqual(self.run_production()["plan"], result["plan"])
            self.assertFalse(store.queued("fleet"))
            self.assertIs(store.get(result["plan"]).state, PlanState.BLOCKED)

    def test_an_unreadable_ready_tip_waits_for_the_successor_and_does_not_withdraw_ready(self):
        previous, _ = self.ready_then_reset_default()
        real_open = self.github.open

        def unavailable(request, *, timeout):
            if urlsplit(request.full_url).path.endswith("/git/ref/heads/main"):
                raise URLError("fixture: cannot read the deployment default ref")
            return real_open(request, timeout=timeout)

        with patch.object(self.github, "open", side_effect=unavailable):
            attempt = self.run_production()
            self.assertEqual(attempt["state"], "waiting")
            self.clock.now += RECONCILIATION_SECONDS
            self.assertEqual(self.run_production()["state"], "waiting")
            self.assertEqual(fixtures.PlanStore(self.db).get(previous.id), previous)
        # Once the tip reads again, the reset default branch is seen as it is: the earlier merge was withdrawn.
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production()["plan"], attempt["plan"])
        self.assert_held(attempt["plan"], "PublicationWithdrawn", "no longer on the default branch", CONFIRM_DEPLOYMENT)

    def test_a_newer_fetched_default_ref_does_not_prove_withdrawal(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)
        production = self.observed_production()
        history = production.deployment_history

        @contextmanager
        def restored_during_fetch(repository, branch):
            git("update-ref", "refs/heads/main", merged, cwd=self.deployment)
            try:
                with history(repository, branch) as witnessed:
                    yield witnessed
            finally:
                git("update-ref", "refs/heads/main", base, cwd=self.deployment)

        production.deployment_history = restored_during_fetch
        self.assertEqual(self.run_production(production)["state"], "waiting")
        self.assertIn("fetched deployment default ref does not match", self.deploy(plan).result["action"])
        # A lag, counted: it waits until DELIVERY_POLLS reads have lagged, then the window it keeps expires and is held.
        states = []
        for _ in range(DELIVERY_POLLS):
            self.clock.now += RECONCILIATION_SECONDS
            states.append(self.run_production(production)["state"])
        self.assertEqual(states, ["waiting"] * (DELIVERY_POLLS - 1) + ["blocked"])
        self.assertEqual(self.deploy(plan).external["pending"]["visibility_polls"], DELIVERY_POLLS)
        self.assert_held(plan, "ReconciliationUnavailable", "fetched deployment default ref does not match")

    def test_one_fetched_default_ref_mismatch_then_a_normal_read_continues(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        base = fixtures.PlanStore(self.db).get(plan).base["deployment"]["commit"]
        git("update-ref", "refs/heads/main", base, cwd=self.deployment)
        production = self.observed_production()
        history = production.deployment_history

        @contextmanager
        def restored_during_fetch(repository, branch):
            git("update-ref", "refs/heads/main", merged, cwd=self.deployment)
            try:
                with history(repository, branch) as witnessed:
                    yield witnessed
            finally:
                git("update-ref", "refs/heads/main", base, cwd=self.deployment)

        production.deployment_history = restored_during_fetch
        self.assertEqual(self.run_production(production)["state"], "waiting")
        git("update-ref", "refs/heads/main", merged, cwd=self.deployment)
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})

    def test_a_forge_access_failure_on_one_day_continues_the_next(self):
        plan, old = self.published()
        production = self.observed_production()
        with patch.object(production, "_publication_inputs",
                          return_value=Outcome(StepState.WAITING, {"error": "fixture: no token"}, retry_after=60)):
            self.assertEqual(self.run_production(production)["state"], "waiting")
        waiting = self.deploy(plan)
        self.assertEqual((waiting.state, waiting.failures), (StepState.WAITING, 0))
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production()["state"], "waiting")
        self.assertEqual((self.deploy(plan).failures, self.deploy(plan).external["pull"]), (0, old["pull"]))
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        self.clock.now += 24 * 3600
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})

    def test_a_transient_update_store_copy_failure_is_retried_without_charging_failure(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.forge.merge(REPO, old["pull"], "squash")
        production = self.observed_production()
        with patch.object(production, "deployment_history", side_effect=StoreUnavailable("fixture mirror copy failed")):
            self.assertEqual(self.run_production(production)["state"], "waiting")
        step = self.deploy(plan)
        self.assertIn("fixture mirror copy failed", step.result["action"])
        self.assertEqual((step.failures, step.due), (0, self.clock.now + 60))
        self.clock.now = step.due
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})

    def test_exact_merge_tree_allows_independent_hunks_in_the_same_non_pin_path(self):
        original = [f"fixture line {i}\n" for i in range(20)]
        self.fx.commit_files(self.deployment, {"README.md": "".join(original)}, "fixture: shared file base")
        plan, old = self.published()
        with self.forge.worktree(REPO, old["branch"]) as work:
            (Path(work) / "README.md").write_text("Tested edit\n" + "".join(original[1:]))
            git("add", "README.md", cwd=work)
            git("commit", "-m", "fixture: tested first hunk", cwd=work)
            git("push", "--quiet", "origin", f"HEAD:{old['branch']}", cwd=work)
            tested = git("rev-parse", "HEAD", cwd=work)
        store = fixtures.PlanStore(self.db, self.clock)
        inputs = self.deploy(plan).input_digest
        claim = store.start_step(plan, "deploy-repo", inputs)
        self.assertTrue(store.finish_step(plan, "deploy-repo", inputs, StepState.WAITING,
                                          external={**old, "head": tested}, claim=claim.token, charged=False))
        self.fx.commit_files(self.deployment, {"README.md": "".join(original[:-1]) + "Default-only edit\n"},
                             "fixture: independent last hunk")
        self.forge.run_ci(REPO, old["pull"])
        merged = self.forge.merge(REPO, old["pull"], "squash")
        self.assertNotEqual(self.shown(merged, "README.md"), self.shown(tested, "README.md"))
        self.assertEqual(self.run_production(), {"plan": plan, "state": "ready"})

    def lost_create_a_day_ago(self):
        """Production's guarded path: GitHub accepted the POST, but its reply and the lookup after it were lost; a day
        later the publication window has long expired."""
        self.forge.lose_next_create = True
        plan, intent = self.published()
        self.assertEqual((intent["pull"], intent["pending"]["create_attempted"]), (None, True))
        self.clock.now += 24 * 3600
        return plan

    def lookup_answers(self, answer):
        """The pull request lookup by head answered by answer(request), every other request as normal."""
        real_open = self.github.open

        def open_(request, *, timeout):
            if request.method == "GET" and urlsplit(request.full_url).path == f"/repos/{REPO}/pulls":
                return answer(request)
            return real_open(request, timeout=timeout)

        return patch.object(self.github, "open", side_effect=open_)

    def assert_adopted_once(self, plan):
        row = self.deploy(plan)
        self.assertEqual((row.failures, row.external["pull"]), (0, 1), row.result)
        self.assertNotEqual(row.due, HELD)
        self.assertEqual((self.github.calls.count(("POST", "/pulls")), self.push_count), (1, 1))

    def test_a_lost_create_is_looked_up_and_adopted_the_next_day_on_the_guarded_path(self):
        plan = self.lost_create_a_day_ago()
        self.run_production()
        self.assert_adopted_once(plan)

    def test_a_lost_create_waits_through_an_outage_and_is_adopted_the_day_after(self):
        plan = self.lost_create_a_day_ago()
        with patch.object(self.github, "open", side_effect=URLError("fixture outage")):
            self.run_production()
        row = self.deploy(plan)
        self.assertEqual((row.state, row.failures, row.external["pull"]), (StepState.WAITING, 0, None))
        self.assertNotEqual(row.due, HELD)
        self.clock.now += 24 * 3600
        self.run_production()
        self.assert_adopted_once(plan)

    def test_a_lost_create_whose_lookup_finds_nothing_the_next_day_is_held(self):
        plan = self.lost_create_a_day_ago()
        with self.lookup_answers(lambda request: BytesIO(b"[]")):
            self.assertEqual(self.run_production()["state"], "blocked")
        self.assert_held(plan, "ReconciliationUnavailable", "deployment pull request")
        self.assertEqual(self.github.calls.count(("POST", "/pulls")), 1)

    def test_a_run_killed_after_saving_its_observation_window_is_looked_up_the_next_day(self):
        self.forge.lose_next_create = True
        plan, _ = self.published()
        self.clock.now += 61  # Within the window: the observation is reserved and saved, then the run dies.
        with patch.object(deploy, "reconcile_publication", side_effect=SystemExit("killed during the read")), \
                self.assertRaises(SystemExit):
            self.run_production()
        saved = self.deploy(plan).external["pending"]
        self.assertEqual((saved["reconcile_started"], saved["reconcile_passes"]), (self.clock.now - 61, 2),
                         "the observation was reserved and saved before the read")
        self.clock.now += 24 * 3600
        self.run_production()
        self.assert_adopted_once(plan)

    def guarded_script(self):
        """The GitHub fixture's answers on the guarded path, as each daily run sets them."""
        real_open = self.github.open
        script = SimpleNamespace(ref=None, outage=False, numbered=None)

        def open_(request, *, timeout):
            path = urlsplit(request.full_url).path.removeprefix(f"/repos/{REPO}")
            if script.outage:
                raise URLError("fixture outage")
            if path.startswith("/git/ref/heads/engineer") and self.push_count and script.ref == "missing":
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            if path.startswith("/pulls/") and script.numbered == "timeout":
                raise URLError("fixture timeout")
            if path.startswith("/pulls/") and script.numbered == "missing":
                raise HTTPError(request.full_url, 404, "Not Found", None, None)
            return real_open(request, timeout=timeout)

        self.enterContext(patch.object(self.github, "open", side_effect=open_))
        return script

    def next_day(self):
        self.clock.now += 24 * 3600
        return self.run_production()

    def test_guarded_a_stale_read_then_an_outage_before_the_first_create_publish_on_a_later_day(self):
        script = self.guarded_script()
        script.ref = "missing"
        plan = self.run_production()["plan"]
        self.assertEqual(self.next_day()["state"], "waiting")
        script.ref, script.outage = None, True
        self.assertEqual(self.next_day()["state"], "waiting")
        script.outage = False
        self.next_day()
        self.assert_adopted_once(plan)

    def test_guarded_a_numbered_read_that_times_out_after_expiry_waits_then_follows(self):
        script = self.guarded_script()
        script.numbered = "missing"
        plan = self.run_production()["plan"]
        self.assertEqual(self.deploy(plan).external["pull"], 1)
        script.numbered = "timeout"
        self.assertEqual(self.next_day()["state"], "waiting")
        self.assertEqual(self.deploy(plan).failures, 0)
        script.numbered = None
        self.assertEqual(self.next_day()["state"], "waiting")
        self.assert_adopted_once(plan)
        self.assertIsNone(self.deploy(plan).external["pending"])

    def test_guarded_a_branch_that_stays_missing_ends_at_the_visibility_limit(self):
        script = self.guarded_script()
        script.ref = "missing"
        plan = self.run_production()["plan"]
        for _ in range(DELIVERY_POLLS + 2):
            if self.next_day()["state"] == "blocked":
                break
        row = self.deploy(plan)
        self.assertEqual(row.state, StepState.BLOCKED)
        self.assertIn("Restore the tested branch", row.result["action"])
        self.assertEqual((self.push_count, self.github.calls.count(("POST", "/pulls"))), (1, 0))

    def test_guarded_an_unconfirmed_repair_push_through_daily_outages_redelivers_within_its_limits(self):
        plan, old = self.published()
        self.forge.run_ci(REPO, old["pull"])
        self.github.verdicts[old["head"]] = "failure"
        self.repair = fixtures.add_notes
        self.drop_push = True
        self.run_production()
        pending = self.deploy(plan).external["pending"]
        self.assertEqual((pending["attempted"], pending["delivered"]), (True, False), "a repair push that never landed")
        pushes = self.push_count
        with patch.object(self.github, "open", side_effect=URLError("fixture outage")):
            for _ in range(3):
                self.assertEqual(self.next_day()["state"], "waiting")
        for _ in range(4):
            self.next_day()
        row = self.deploy(plan)
        self.assertNotEqual(row.state, StepState.BLOCKED, row.result)
        self.assertLessEqual(self.push_count - pushes, fixtures.engineer_update_deploy.MAX_REDELIVERIES)
        self.assertEqual((self.github.calls.count(("POST", "/pulls")), len(self.forge.pulls(REPO))), (1, 1))

    def test_guarded_a_saturated_visibility_count_after_an_outage_is_held_on_the_second_lagging_day(self):
        # Advisory from the review: an outage clears the window while visibility_polls is already at DELIVERY_POLLS.
        script = self.guarded_script()
        script.numbered = "missing"
        plan = self.run_production()["plan"]
        while self.deploy(plan).external["pending"]["visibility_polls"] < DELIVERY_POLLS:
            self.assertEqual(self.next_day()["state"], "waiting")
        script.numbered, script.outage = None, True
        self.assertEqual(self.next_day()["state"], "waiting")
        pending = self.deploy(plan).external["pending"]
        self.assertEqual((pending["visibility_polls"], pending["reconcile_started"]), (DELIVERY_POLLS, None))
        script.numbered, script.outage = "missing", False
        self.assertEqual(self.next_day()["state"], "waiting", "the first lagging day opens a window and keeps it")
        self.assertEqual(self.next_day()["state"], "blocked", "the second lagging day finds it expired and holds")
        self.assert_held(plan, "ReconciliationUnavailable", "deployment pull request")
        self.assertEqual((self.push_count, self.github.calls.count(("POST", "/pulls"))), (1, 1))

    def test_a_lost_create_is_reconciled_without_republishing_after_the_merge(self):
        self.assert_lost_create_reconciled_after_the_merge(61)

    def test_a_lost_create_is_reconciled_without_republishing_after_the_merge_a_day_later(self):
        # Reproduced by Jac's agent: a day later the observation window has expired, and the merged pull request must
        # still be found by one read-only look, never posted again.
        self.assert_lost_create_reconciled_after_the_merge(24 * 3600)

    def assert_lost_create_reconciled_after_the_merge(self, interval):
        self.forge.lose_next_create = True
        plan, intent = self.published()
        self.assertIsNone(intent["pull"])
        [pull] = self.forge.pulls(REPO)
        self.assertEqual(intent["pending"]["intended"], pull["tested_head"])
        self.forge.run_ci(REPO, pull["number"])
        merged = self.forge.merge(REPO, pull["number"], "squash")
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=self.deployment)

        self.clock.now += interval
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
        self.assertEqual(self.run_production()["state"], "blocked")
        self.assertEqual(self.github.calls[calls:], [])
        self.assertEqual(self.deploy(plan).due, HELD)
        self.assertEqual(self.deploy(plan).result["reason"], "DeploymentBaselineUnproved")
        self.assertIn("verify it or reset the plan", self.deploy(plan).result["action"])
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


if __name__ == "__main__":
    unittest.main()
