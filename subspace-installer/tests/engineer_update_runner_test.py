"""Production update adapters with local release remotes and fixture check boundaries."""

from base64 import urlsafe_b64decode
from contextlib import closing, nullcontext, redirect_stderr, redirect_stdout
from dataclasses import dataclass, replace
from email.message import Message
import json
from io import BytesIO, StringIO
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_update_runner as runner  # noqa: E402
import github_app  # noqa: E402
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_declare import Declaration, State  # noqa: E402
from engineer_forge import CredentialUnavailable, Forge, ForgeError, HTTPFailure, NoAnswer, StaleHead, Unconfirmed  # noqa: E402
from engineer_git import GroupUncertain, run  # noqa: E402
from engineer_integrate import Integrator, failure as integration_failure  # noqa: E402
from engineer_inventory import InventorySnapshot, LocalReport, provenance, proved_revision  # noqa: E402
from engineer_inventory_fixture import GitTagCatalogue, git, github_fixture_cache  # noqa: E402
from engineer_releases import GitHubReleases  # noqa: E402
from engineer_model import DECISIONS_CERTIFICATE, DECISIONS_CREDENTIAL  # noqa: E402
from engineer_observe import Observation, Observed  # noqa: E402
from engineer_plan_model import StepState  # noqa: E402
from engineer_repository_lease import StoreNeedsReconciliation, intent_path  # noqa: E402
from engineer_scratch import Scratch  # noqa: E402
from engineer_source_cache import CacheBusy, SourceCache, Store, StoreUnavailable  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
from engineer_update_credentials import PUBLICATION_PERMISSIONS, PublicationCredentials, app_credentials  # noqa: E402
from engineer_update_deploy import DeployRepoStep, Run  # noqa: E402
from engineer_update_fixture import (FakeDecisionsAPI, LocalForge, LocalTransport, UpdateFixture, load_runtime,  # noqa: E402
                                     run_check as fixture_check, tag)
from engineer_updates import Outcome as PlannerOutcome, done  # noqa: E402
from git_source import remote_key  # noqa: E402


class ProductionTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.fixture = UpdateFixture(self.root / "repos")
        self.state, area, cache = (self.root / name for name in ("state", "scratch", "sources"))
        for path in (self.state, area, cache):
            path.mkdir(mode=0o700)
        self.scratch = Scratch(area, area.stat().st_dev, Path.stat)
        self.cache = SourceCache(cache, run, schemes=("file",))
        self.db_path = self.state / "engineer.sqlite3"
        self.db = self.enterContext(closing(sqlite3.connect(self.db_path)))
        self.calls = []
        self.inputs = runner.UpdateInputs.from_json({"fleet": {"irc": {"auth": "password"}},
            "fixtureSecrets": {"proxyKey": "fixture-only"}, "bun": str(self.root / "staged-bun"),
            "bunDigest": "9" * 64, "bunCache": str(self.root / "staged-cache")})

    def report(self, repo, commit, release, *, changes=False, oss=None):
        desired = Declaration("fixture", "deployment" if oss else "engineer", State.PIN, repo, commit, release)
        live = Observed((Observation("fixture gateway", commit, changes, repo),))
        installed = proved_revision(desired, "match", None, live)
        return LocalReport({"incorporatedUpstream": commit}, (desired, oss or repo), False,
                           provenance(desired, oss or repo), installed)

    def snapshot(self):
        # Deliberately omit the display JSON. Production builds from inventory's typed proofs.
        return InventorySnapshot({}, {
            "subspace": self.report(self.fixture.subspace_oss.as_uri(), self.fixture.base, tag("1.0.0")),
            "stargate": self.report(self.fixture.stargate_oss.as_uri(), self.fixture.st1, "v0.1.0")})

    def effective(self, mirror, commit, inputs, scratch, **kwargs):
        self.calls.append(("effective", commit))
        self.assertEqual(inputs.fixture_secrets, {"proxyKey": "fixture-only"})
        self.assertEqual(scratch, self.scratch)
        validate = load_runtime(mirror, commit)["validate"]
        try:
            return validate(inputs.config, inputs.fixture_secrets, check_files=False)
        except ValueError:
            return None

    def pair(self, sources, inputs, scratch, **kwargs):
        self.calls.append(("pair", sources.subspace, sources.stargate.ref))
        self.assertEqual(inputs.fixture_secrets, {"proxyKey": "fixture-only"})
        self.assertEqual(scratch, self.scratch.path)
        for mirror, commit in ((sources.subspace_mirror, sources.subspace), (sources.stargate_mirror, sources.stargate.ref)):
            self.assertEqual(git("cat-file", "-t", commit, cwd=mirror), "commit")
        return [CheckReceipt.of("installer-plan", Outcome("exited", 0, 0))]

    def production(self, *, snapshot=None, pair_runner=None, **kwargs):
        kwargs.setdefault("catalogue", GitTagCatalogue(self.cache))
        return runner.Production(self.cache, snapshot or self.snapshot(), self.inputs, self.scratch, self.state, "fixture-fleet",
                                 effective_runner=self.effective, pair_runner=pair_runner or self.pair,
                                 **kwargs)

    def test_resolve_does_not_read_an_unused_hold_or_latest_release(self):
        self.fixture.clean_release()
        upstream = "https://github.com/example/subspace.git"
        gateway = "https://github.com/example/stargate.git"
        self.cache = github_fixture_cache(self.root / "github-sources", {upstream: self.fixture.subspace_oss,
                                                                        gateway: self.fixture.stargate_oss})
        snapshot = InventorySnapshot({}, {
            "subspace": self.report(upstream, self.fixture.base, tag("1.0.0")),
            "stargate": self.report(gateway, self.fixture.st1, "v0.1.0")})
        requests = []

        active = json.dumps({"pinned": "v0.2.0", "holding": "v0.3.0", "until": "2099-12-31",
                             "reason": "Fixture hold pending compatibility checks."})
        for release, hold in (("1.2.0", active), ("1.3.0", "not JSON")):
            with self.subTest(release=release):
                candidate = self.fixture.release(release, {"subspace-installer/stargate-hold.json": hold})
                requests.clear()

                def open_catalogue(request, *, timeout):
                    requests.append(request.full_url)
                    if request.full_url.endswith("/releases/latest"):
                        raise OSError("fixture latest endpoint is down")
                    return BytesIO(json.dumps([{"tag_name": tag(release), "draft": False, "prerelease": False}]).encode())

                targets = self.production(snapshot=snapshot, catalogue=GitHubReleases(open_catalogue)).resolve({})
                self.assertEqual((targets["subspace"]["commit"], targets["stargate"]["commit"]), (candidate, self.fixture.st2))
                self.assertEqual(requests, ["https://api.github.com/repos/example/subspace/releases?per_page=100&page=1"])

    def test_independent_stargate_is_resolved_only_after_subspace_and_never_reads_runtime(self):
        upstream = "https://github.com/example/subspace.git"
        gateway = "https://github.com/example/stargate.git"
        candidate = self.fixture.release("1.2.0", {"subspace-installer/lib/runtime.py": "not Python here!"})
        self.cache = github_fixture_cache(self.root / "github-sources", {upstream: self.fixture.subspace_oss,
                                                                        gateway: self.fixture.stargate_oss})
        snapshot = InventorySnapshot({}, {
            "subspace": self.report(upstream, self.fixture.base, tag("1.0.0")),
            "stargate": self.report(gateway, self.fixture.st1, "v0.1.0", oss=gateway)})
        requests = []
        subspace_rows = []

        def open_catalogue(request, *, timeout):
            requests.append(request.full_url)
            if request.full_url == "https://api.github.com/repos/example/subspace/releases?per_page=100&page=1":
                return BytesIO(json.dumps(subspace_rows).encode())
            self.assertEqual(request.full_url, "https://api.github.com/repos/example/stargate/releases?per_page=100&page=1")
            return BytesIO(b'[{"tag_name":"v0.2.0","draft":false,"prerelease":false}]')

        production = self.production(snapshot=snapshot, catalogue=GitHubReleases(open_catalogue))
        self.assertIsNone(production.resolve({}), "an empty Subspace catalogue does not validate Stargate's missing pattern")
        self.assertEqual(len(requests), 1)
        subspace_rows.append({"tag_name": tag("1.2.0"), "draft": False, "prerelease": False})
        production.inputs = replace(self.inputs, tag_patterns={"stargate": "v*"})
        targets = production.resolve({})
        self.assertEqual((targets["subspace"]["commit"], targets["stargate"]["commit"]), (candidate, self.fixture.st2))
        self.assertEqual(requests[-2:], ["https://api.github.com/repos/example/subspace/releases?per_page=100&page=1",
                                        "https://api.github.com/repos/example/stargate/releases?per_page=100&page=1"])

    def test_installed_cli_reports_catalogue_reason_when_no_plan_exists(self):
        config_path = self.root / "fixture.json"
        config_path.write_text(json.dumps({"stateDir": str(self.state), "fleetConfig": str(self.root / "not-read.json"),
                                          "components": {"subspace": {}}, "fleet": "fixture-fleet"}))
        projection = runner.projection_path(config_path)
        projection.parent.mkdir()
        projection.write_text(json.dumps(self.inputs.wire()))
        snapshot = InventorySnapshot({}, {
            "subspace": self.report("https://github.com/example/subspace.git", self.fixture.base, tag("1.0.0")),
            "stargate": self.report("https://github.com/example/stargate.git", self.fixture.st1, "v0.1.0")})
        for body, reason in ((b'{"message":"A secondary rate limit: fixture private text"}', "rate limited"),
                             (b'{"message":"refused: fixture private text"}', "verify that the repository and its releases are public")):
            requests = []

            def https_open(handler, request):
                requests.append(request.full_url)
                headers = Message()
                headers["X-RateLimit-Remaining"] = "4"
                response = addinfourl(BytesIO(body), headers, request.full_url, 403)
                response.msg = "fixture response"
                return response

            with (self.subTest(reason=reason), patch.object(runner, "ENGINEER_CONFIG", config_path),
                  patch.object(runner, "ROOT", {0, os.geteuid()}), patch.object(runner, "installed_gate", return_value=True),
                  patch.object(runner, "bounded_scratch", return_value=self.scratch),
                  patch.object(runner, "host_for", return_value=SimpleNamespace(runner=run)),
                  patch.object(runner, "collect_snapshot", return_value=(snapshot, None)),
                  patch.object(runner, "source_cache", return_value=(self.cache, None)),
                  patch.object(HTTPSHandler, "https_open", https_open),
                  redirect_stderr(StringIO()) as output, self.assertRaises(SystemExit) as stopped):
                runner.main(["check", "--config", str(config_path)])
            self.assertEqual(stopped.exception.code, 1)
            self.assertIn(reason.lower(), output.getvalue().lower())
            self.assertNotIn("fixture private text", output.getvalue())
            self.assertEqual(requests, ["https://api.github.com/repos/example/subspace/releases?per_page=100&page=1"])

    def integrated_fork(self, upstream):
        """A fixture landing with a changed default the merged runtime won't accept explicitly."""
        with TemporaryDirectory(dir=self.root) as directory:
            checkout = Path(directory)
            git("clone", "--quiet", str(self.fixture.fork), str(checkout))
            git("fetch", "--quiet", str(self.fixture.subspace_oss), upstream, cwd=checkout)
            git("merge", "--quiet", "--no-ff", "--no-commit", "FETCH_HEAD", cwd=checkout)
            runtime = checkout / "subspace-installer/lib/runtime.py"
            runtime.write_text(runtime.read_text() + """

base_validate = validate
def validate(config, *args, **kwargs):
    if config.get('stargate', {}).get('exampleTimeout') == 30:
        raise Invalid('the integrated fork no longer accepts timeout 30')
    return base_validate(config, *args, **kwargs)
""")
            git("add", "subspace-installer/lib/runtime.py", cwd=checkout)
            git("commit", "--quiet", "-m", "Fixture integrated fork", cwd=checkout)
            git("push", "--quiet", "origin", "HEAD:main", cwd=checkout)
            return git("rev-parse", "HEAD", cwd=checkout)

    def exercise_fork_choice(self, answer, *, fail_candidate=False, legacy_key=False, changed_pair=False, config_only=False):
        upstream = self.fixture.default_change_release()
        integrated = self.integrated_fork(upstream)
        fork_repo = self.fixture.fork.as_uri()
        snapshot = self.snapshot()
        snapshot.components["subspace"] = self.report(fork_repo, self.fixture.private, "",
            oss=self.fixture.subspace_oss.as_uri())._replace(incorporated=self.fixture.base)
        self.inputs = replace(self.inputs, fork_branches={"subspace": "main"})
        fixture_inputs = json.dumps(self.inputs.wire(), sort_keys=True)
        attempts, pairs, posted = [], [], []

        def integrate(plan, fork, context):
            attempts.append(fork.component)
            self.assertEqual(context.name, f"integrate:{fork.component}")
            self.assertEqual(plan.target[fork.component]["commit"], upstream)
            if len(attempts) == 1:
                return PlannerOutcome(StepState.WAITING)
            return done(selected=fork.selected(integrated))

        def pair(sources, inputs, scratch, **kwargs):
            pairs.append((sources.subspace, sources.stargate.ref))
            posted.append(len(api.created()))
            receipts = self.pair(sources, inputs, scratch, **kwargs)
            if fail_candidate and sources.subspace == integrated:
                return [CheckReceipt.of("installer-plan", Outcome("exited", 1, 0))]
            return receipts

        with FakeDecisionsAPI() as api:
            decisions = runner.Decisions(runner.DecisionsClient(api.base_url, lambda: "fixture-only"),
                                        "fixture-project", "fixture-admin", ("Fixture Engineer", "fixture-model"),
                                        lambda: "2026-12-21")
            production = self.production(snapshot=snapshot, pair_runner=pair, integrate_step=lambda *_, **kw: integrate,
                                         forge_resolver=lambda repo: SimpleNamespace(repository=repo),
                                         check_group=os.getgid(), decisions=decisions)
            first = production.run(self.db)
            self.assertEqual(first["state"], "waiting")
            self.assertEqual((self.calls, pairs, api.created()), ([], [], []))

            question_type = runner.Question

            def legacy_question(*args, **kwargs):
                question = question_type(*args, **kwargs)
                return replace(question, proposed="Prepare the candidate with the listed settings changes")

            original = patch.object(runner, "Question", side_effect=legacy_question) if legacy_key else nullcontext()
            with original:
                deciding = production.run(self.db)
            plan = first["plan"]
            options = [(self.fixture.private, self.fixture.st1), (integrated, self.fixture.st2)]
            self.assertEqual(pairs, options)
            self.assertEqual(posted, [0, 0])
            if fail_candidate:
                self.assertEqual(deciding, {"plan": plan, "state": "blocked"})
                self.assertFalse(api.created())
                self.assertIsNone(runner.read_plan(self.db_path, plan)["selected"])
                return
            self.assertEqual(deciding, {"plan": plan, "state": "deciding"})
            [question] = api.created()
            self.assertEqual([option["id"] for option in question["body"]["choices"]["options"]], ["prepare", "keep"])
            shown = runner.read_plan(self.db_path, plan)
            self.assertEqual([step["name"] for step in shown["steps"][:4]],
                             ["resolve", "compare", "integrate:subspace", "effective"])
            self.assertNotIn(("effective", upstream), self.calls)
            self.assertIn(("effective", integrated), self.calls)

            api.answer("D-1", answer)
            if changed_pair or config_only:
                # The outstanding reply was for the old pair. A base refresh selects a different integration.
                if not config_only:
                    integrated = self.fixture.commit(self.fixture.fork, "new-fixture.md", "Replacement pair.\n")
                production.inputs = replace(self.inputs, fleet={**self.inputs.fleet, "fixtureRevision": 2})
                self.assertEqual(production.run(self.db), {"plan": plan, "state": "deciding"})
                shown = runner.read_plan(self.db_path, plan)
                self.assertIsNone(shown["selected"])
                self.assertEqual(pairs, [*options, options[0], (integrated, self.fixture.st2)])
                self.assertEqual(posted, [0, 0, 1, 1])
                self.assertEqual(len({tuple(item["body"]["tags"]) for item in api.created()}), 2)
                return
            final = production.run(self.db)
            shown = runner.read_plan(self.db_path, plan)
            self.assertEqual(shown["decisions"][0]["answer"], answer)
            self.assertEqual(attempts, ["subspace", "subspace"], "answer must not reset integration")
            self.assertEqual(len(api.created()), 1)
            if answer == "prepare":
                self.assertEqual(final, {"plan": plan, "state": "ready"})
                self.assertEqual(pairs, [*options, options[-1]])
                self.assertEqual(shown["selected"]["components"]["subspace"], {"repository": fork_repo, "commit": integrated})
            else:
                self.assertEqual(final, {"plan": plan, "state": "blocked"})
                self.assertIsNone(shown["selected"])
                self.assertEqual(pairs, options)
                self.assertNotIn("pair-test", [step["name"] for step in shown["steps"]])
            self.assertEqual(json.dumps(self.inputs.wire(), sort_keys=True), fixture_inputs)
            self.assertEqual(snapshot.components["subspace"].installed.commit, self.fixture.private)

    def test_ac2_ac3b_prepare_selects_the_integrated_pair_after_both_tests(self):
        self.exercise_fork_choice("prepare")

    def test_ac2_ac3b_keep_leaves_the_installed_pair_unchanged(self):
        self.exercise_fork_choice("keep")

    def test_ac3b_does_not_ask_if_the_integrated_candidate_fails_its_pair_test(self):
        self.exercise_fork_choice(None, fail_candidate=True)

    def test_pending_question_with_legacy_key_keeps_its_answer_without_asking_again(self):
        self.exercise_fork_choice("prepare", legacy_key=True)

    def test_pending_answer_does_not_cover_changed_settings_at_the_same_commits(self):
        self.exercise_fork_choice("prepare", config_only=True)

    def test_pending_legacy_answer_cannot_settle_a_rebuilt_pair(self):
        self.exercise_fork_choice("prepare", legacy_key=True, changed_pair=True)

    def test_ac1a_runs_real_production_steps_and_ac4_reads_the_saved_plan(self):
        candidate = self.fixture.clean_release()
        config_path = self.root / "engineer.json"
        config_path.write_text(json.dumps({"stateDir": str(self.state), "fleetConfig": str(self.root / "not-read.json"),
                                          "components": {"subspace": {}}, "fleet": "fixture-fleet"}))
        projection = runner.projection_path(config_path)
        projection.parent.mkdir()
        projection.write_text(json.dumps(self.inputs.wire()))
        production = runner.Production

        def fixture_production(*args, **kwargs):
            self.assertIsInstance(kwargs["catalogue"], GitHubReleases)
            kwargs["catalogue"] = GitTagCatalogue(self.cache)
            return production(*args, **kwargs, effective_runner=self.effective, pair_runner=self.pair)

        with (patch.object(runner, "ENGINEER_CONFIG", config_path), patch.object(runner, "ROOT", {0, os.geteuid()}),
              patch.object(runner, "installed_gate", return_value=True),
              patch.object(runner, "bounded_scratch", return_value=self.scratch),
              patch.object(runner, "host_for", return_value=SimpleNamespace(runner=run)),
              patch.object(runner, "collect_snapshot", return_value=(self.snapshot(), None)),
              patch.object(runner, "source_cache", return_value=(self.cache, None)),
              patch.object(runner, "Production", side_effect=fixture_production), redirect_stdout(StringIO()) as stdout):
            runner.main(("check", "--config", str(config_path)))
            first = json.loads(stdout.getvalue())
        self.assertEqual(first["state"], "ready", first)
        with (patch.object(runner, "ENGINEER_CONFIG", config_path), patch.object(runner, "ROOT", {0, os.geteuid()}),
              redirect_stdout(StringIO()) as stdout):
            runner.main(("show", str(first["plan"])))
            evidence = stdout.getvalue()
        shown = json.loads(evidence)
        self.assertEqual([step["name"] for step in shown["steps"]], ["resolve", "compare", "effective", "pair-test"])
        self.assertEqual(shown["selected"]["components"]["subspace"]["commit"], candidate)
        self.assertEqual(shown["selected"]["components"]["stargate"]["commit"], self.fixture.st2)
        self.assertEqual(shown["decisions"], [])
        self.assertEqual(shown["steps"][-1]["result"]["receipts"][0]["exitCode"], 0)
        self.assertEqual(self.calls, [("effective", self.fixture.base), ("effective", candidate),
                                     ("pair", candidate, self.fixture.st2)])
        self.assertEqual(self.production().run(self.db), {"plan": None, "state": None})
        self.assertEqual(runner.read_plan(self.db_path, first["plan"]), shown)
        output = Path(os.environ.get("EVIDENCE_DIR", str(self.root / "evidence")))
        output.mkdir(parents=True, exist_ok=True)
        (output / "update-runner-ac4-plan.json").write_text(evidence)

    def test_production_uses_one_path_for_each_publication_step(self):
        production = self.production()
        self.assertEqual(production.steps().integrate, production.integrate)
        self.assertEqual(production.steps().deploy_repo, production.deploy, "the one deploy-repo path")

    def test_ac1_real_fork_step_resolves_token_only_on_publication_and_resumes(self):
        candidate = self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        self.assertEqual((fx.mint, fx.transport.requests), ([], []))
        self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertEqual(fx.mint, [True])
        [pull] = fx.local.pulls()
        self.assertEqual(fx.read(plan)["external"]["integration"]["number"], pull["number"])
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        # The new default lacks the merge; only the recorded main branch proves the landing.
        git("update-ref", "refs/heads/another-default", self.fixture.private, cwd=self.fixture.fork)
        fx.transport.default_name = "another-default"
        self.assertEqual(fx.run(162), {"plan": plan, "state": "ready"})
        self.assertEqual(fx.mint, [True, True], "one mint per invocation that contacts the forge")
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"],
                         {"repository": fx.remote, "commit": merged})
        self.assertIn(("effective", merged), self.calls)
        self.assertNotIn(("effective", candidate), self.calls)

    def test_restart_after_unconfirmed_fork_publication_adopts_existing_pr(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "failed")
        checkpoint = fx.read(plan)["external"]["integration"]
        self.assertEqual((checkpoint["phase"], checkpoint["number"]), ("publish", None))
        self.assertEqual(fx.read(plan)["result"]["reason"], "Unconfirmed")
        [pull] = fx.local.pulls()
        head = fx.local.ref(fx.remote, pull["head"])
        [store] = self.state.glob("fork-*.git")
        lock = store / f"refs/heads/{pull['head']}.lock"
        lock.touch(mode=0o600)
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        git("update-ref", "-d", f"refs/heads/{pull['head']}", cwd=self.fixture.fork)
        fresh = self.root / "restarted-sources"
        fresh.mkdir(mode=0o700)
        with closing(sqlite3.connect(self.db_path)) as db:
            due = runner.PlanStore.reader(db).step(plan, "integrate:subspace").due
            self.assertEqual(fx.run(due, db=db, cache=fresh), {"plan": plan, "state": "waiting"})
            saved = fx.read(plan)["external"]["integration"]
            self.assertEqual((saved["phase"], saved["number"], saved["tested_head"]), ("follow", pull["number"], head))
            self.assertFalse(lock.exists())
            self.assertEqual(git("rev-parse", f"refs/heads/{pull['head']}", cwd=store), head)
            self.assertEqual(fx.run(due + 61, db=db, cache=fresh), {"plan": plan, "state": "ready"})
        self.assertIsNone(fx.local.ref(fx.remote, pull["head"]))
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], merged)

    def test_missing_fork_base_blocks_before_push(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        original_reply = fx.transport.reply

        def missing_base(method, path, **kwargs):
            if path == "/git/ref/heads/main":
                raise FileNotFoundError("main")
            return original_reply(method, path, **kwargs)

        with patch.object(fx.transport, "reply", side_effect=missing_base):
            self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("Restore the configured", fx.read(plan)["result"]["action"])
        self.assertEqual((fx.pushes, fx.local.pulls()), ([], []))

    def test_lost_create_is_adopted_before_checking_a_changed_default_or_live_head(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        fx.local.lose_next_create = True
        self.assertEqual(fx.run(101)["state"], "failed")
        self.assertEqual(fx.read(plan)["result"]["reason"], "Unconfirmed")
        [pull] = fx.local.pulls()
        merged = fx.local.merge(fx.remote, pull["number"], method="squash")
        unchanged = fx.local.ref(fx.remote, pull["head"])
        fx.transport.default_name = pull["head"]  # Both live-head and new-base admission would refuse.
        before = len(fx.transport.requests)
        fresh = self.root / "restarted-sources"
        fresh.mkdir(mode=0o700)
        with closing(sqlite3.connect(self.db_path)) as db:
            due = runner.PlanStore.reader(db).step(plan, "integrate:subspace").due
            self.assertEqual(fx.run(due, db=db, cache=fresh), {"plan": plan, "state": "waiting"})
            self.assertEqual(fx.read(plan)["external"]["integration"]["number"], pull["number"])
            self.assertEqual(fx.run(due + 61, db=db, cache=fresh), {"plan": plan, "state": "ready"})
        self.assertNotIn(("GET", ""), fx.transport.requests[before:])
        self.assertEqual(fx.local.ref(fx.remote, pull["head"]), unchanged)
        self.assertEqual(len(fx.pushes), 1)
        self.assertEqual(fx.transport.requests.count(("POST", "/pulls")), 1)
        self.assertEqual(runner.read_plan(self.db_path, plan)["selected"]["components"]["subspace"]["commit"], merged)

    def test_non_default_fork_base_blocks_before_push(self):
        self.fixture.clean_release()
        git("update-ref", "refs/heads/release/stable", self.fixture.private, cwd=self.fixture.fork)
        fx = self.fork_publication(branch="release/stable")
        plan = self.prepare_publication(fx)
        self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("current default branch", fx.read(plan)["result"]["action"])
        self.assertEqual((fx.pushes, fx.local.pulls()), ([], []))

    def test_conflicting_fork_blocks_without_forge_or_token(self):
        self.fixture.conflicting_release()
        fx = self.fork_publication()
        result = fx.run(100)
        self.assertEqual(result["state"], "blocked", fx.read(result["plan"]))
        self.assertIn("Provide a reviewed fork repair", fx.read(result["plan"])["result"]["reason"])
        self.assertEqual((fx.mint, fx.transport.requests, fx.pushes), ([], [], []))

    def test_change_in_fork_default_between_push_and_create_blocks_without_post(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        launch = fx.transport.runner

        def switch_default(argv, *args, **kwargs):
            result = launch(argv, *args, **kwargs)
            if "push" in argv:
                self.assertTrue(result.ok)
                fx.transport.default_name = "alternate"
            return result

        with patch.object(fx.transport, "runner", side_effect=switch_default):
            self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn("current default branch", fx.read(plan)["result"]["action"])
        self.assertEqual(len(fx.pushes), 1)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)

    def test_uncertain_fork_checkout_goes_to_quarantine_before_worktree_cleanup(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        invoke = fx.transport.runner
        uncertain = False

        def stuck(args, *rest, **kwargs):
            nonlocal uncertain
            self.assertFalse(uncertain, "no more Git may run after an uncertain checkout writer")
            if "merge-recursive" in args:
                uncertain = True
                raise GroupUncertain(123456)
            return invoke(args, *rest, **kwargs)

        with patch.object(fx.transport, "runner", side_effect=stuck):
            result = fx.run(100)
        self.assertEqual(result["state"], "waiting")
        self.assertIn("quarantined", fx.read(result["plan"])["result"]["reason"])
        [stamp] = self.state.glob("fork-*.git.lock")
        self.assertEqual(stamp.read_text(), "123456 \n")

    def test_uncertain_fork_mirror_fetch_with_a_successful_stamp_waits(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        invoke = fx.transport.runner
        mirror = self.cache.store_path(fx.remote, Store.INTEGRATION)

        def stuck(argv, *args, **kwargs):
            if f"--git-dir={mirror}" in argv and "fetch" in argv:
                raise GroupUncertain(123456)
            return invoke(argv, *args, **kwargs)

        with patch.object(fx.transport, "runner", side_effect=stuck):
            self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertEqual(Path(f"{mirror}.lock").read_text(), "123456 \n")
        self.assertFalse(intent_path(mirror).exists())
        self.assertIn("fresh cache", fx.read(plan)["result"]["reason"])
        self.assertEqual(fx.pushes, [])
        with patch("engineer_repository_lease.group_exists", return_value=True):
            self.assertEqual(fx.run(161)["state"], "waiting")
        self.assertIn("fresh cache", fx.read(plan)["result"]["reason"])

    def test_uncertain_fetch_waits_in_compare_effective_and_pair_steps(self):
        self.fixture.clean_release()
        for seam, stage in (("compare", "compare"), ("effective", "effective"), ("pair_test", "pair-test")):
            with self.subTest(stage=stage), closing(sqlite3.connect(":memory:")) as db:
                cache = self.root / seam
                cache.mkdir(mode=0o700)
                active, stamps = False, []

                def stuck(argv, *args, **kwargs):
                    if active and "fetch" in argv:
                        path = Path(next(arg.removeprefix("--git-dir=") for arg in argv if arg.startswith("--git-dir=")))
                        stamps.append(path)
                        raise GroupUncertain(123456)
                    return run(argv, *args, **kwargs)

                self.cache = SourceCache(cache, stuck, schemes=("file",), temporary=True)
                production = self.production()
                steps = production.steps()
                original = getattr(steps, seam)

                def target(*args):
                    nonlocal active
                    active = True
                    try:
                        return original(*args)
                    finally:
                        active = False

                with patch.object(production, "steps", return_value=replace(steps, **{seam: target})):
                    result = production.run(db, clock=lambda: 100)
                self.assertEqual(result["state"], "waiting")
                [stamp] = stamps
                self.assertEqual(Path(f"{stamp}.lock").read_text(), "123456 \n")
                self.assertFalse(intent_path(stamp).exists())
                step = next(row for row in runner.show(db, result["plan"])["steps"] if row["name"] == stage)
                self.assertIn("fresh cache", step["result"]["reason"])

    def test_head_moved_during_final_pr_lookup_does_not_post(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        self.prepare_publication(fx)
        reply = fx.transport.reply
        moved = []

        def move(method, path, *, query, data):
            if (method, path) == ("GET", "/pulls") and fx.pushes and not moved:
                branch = query["head"].split(":", 1)[1]
                git("update-ref", f"refs/heads/{branch}", self.fixture.private, cwd=self.fixture.fork)
                moved.append(branch)
            return reply(method, path, query=query, data=data)

        with patch.object(fx.transport, "reply", side_effect=move):
            self.assertEqual(fx.run(101)["state"], "failed")
        self.assertEqual(len(moved), 1)
        self.assertNotIn(("POST", "/pulls"), fx.transport.requests)

    def prepare_publication(self, fixture):
        first = fixture.run(100)
        self.assertEqual(first["state"], "waiting", fixture.read(first["plan"]))
        self.assertEqual(fixture.read(first["plan"])["external"]["integration"]["phase"], "publish")
        return first["plan"]

    def fork_publication(self, *, branch="main"):
        fork_repo = self.fixture.fork.as_uri()
        snapshot = self.snapshot()
        snapshot.components["subspace"] = self.report(fork_repo, self.fixture.private, "",
            oss=self.fixture.subspace_oss.as_uri())._replace(incorporated=self.fixture.base)
        self.inputs = replace(self.inputs, fork_branches={"subspace": branch})
        local = LocalForge(self.root / "forge", {fork_repo: self.fixture.fork})
        pushes, mint = [], []

        def token(*args, **kwargs):
            mint.append(True)
            return "fixture"

        transport = LocalTransport(local, fork_repo)

        def launch(argv, *args, **kwargs):
            if "push" in argv:
                pushes.append(argv[-1])
            return transport.runner(argv, *args, **kwargs)

        def integration_key(url):
            return remote_key(fork_repo if url == transport.push_url else url)

        def publication_key(url):
            return f"https://github.com/{transport.repository}" if url == fork_repo else remote_key(url)

        def checks(spec, worktree, *, private_copy):
            self.assertTrue(private_copy)
            return fixture_check(spec, worktree)

        def step(*args, **kwargs):
            return Integrator(*args, **kwargs, verify_scratch=lambda path, _: self.scratch)

        def production(cache):
            self.cache = SourceCache(cache, launch, schemes=("file",), temporary=True)
            publication = PublicationCredentials("app", [transport.repository], "/fixture", mint=token)
            return self.production(snapshot=snapshot, integrate_step=step, publication=publication,
                                   check_group=os.getgid(), check_runner=checks)

        def read(id):
            return next(step for step in runner.read_plan(self.db_path, id)["steps"] if step["name"] == "integrate:subspace")

        self.enterContext(patch("engineer_integrate.remote_key", side_effect=integration_key))
        self.enterContext(patch.object(runner, "remote_key", side_effect=publication_key))
        self.enterContext(patch("engineer_update_credentials.Forge",
                                side_effect=lambda repo, supply: Forge(repo, supply, opener=transport.open)))
        self.enterContext(patch("engineer_integrate.installer_checks", return_value=()))

        def advance(now, *, db=self.db, cache=self.root / "sources"):
            return production(cache).run(db, clock=lambda: now)

        return SimpleNamespace(run=advance, read=read, local=local, transport=transport, remote=fork_repo,
                               mint=mint, pushes=pushes)

    def test_persistent_fork_intent_requires_operator_action(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        [store] = self.state.glob("fork-*.git")
        marker = intent_path(store)
        marker.write_bytes(b"not a complete owner")
        self.assertEqual(fx.run(101)["state"], "blocked")
        self.assertIn(str(marker), fx.read(plan)["result"]["action"])
        self.assertEqual(fx.transport.requests, [])

    def test_temporary_source_intent_waits_for_a_fresh_cache(self):
        self.fixture.clean_release()
        fx = self.fork_publication()
        plan = self.prepare_publication(fx)
        marker = intent_path(self.cache.store_path(fx.remote, Store.INTEGRATION))
        marker.write_bytes(b"not a complete owner")
        self.assertEqual(fx.run(101)["state"], "waiting")
        self.assertIn("temporary source cache", fx.read(plan)["result"]["reason"])
        self.assertEqual(fx.transport.requests, [])

    def test_fork_step_reports_missing_branch_group_or_credentials_without_preparing(self):
        fork = self.fixture.fork.as_uri()
        base = {"forks": {"subspace": fork}, "components": {"subspace": {"commit": self.fixture.private,
                "incorporatedUpstream": self.fixture.base, "branch": None}}}
        plan = SimpleNamespace(base=base, target={"subspace": {"repository": self.fixture.subspace_oss.as_uri(),
                               "commit": self.fixture.clean_release()}})
        self.assertIn("forkBranches", self.production().integrate(plan, "subspace", None).result["action"])
        base["components"]["subspace"]["branch"] = "main"
        self.assertIn("check group", self.production().integrate(plan, "subspace", None).result["action"])
        def unscoped(_):
            raise CredentialUnavailable("fixture scope refused")

        for resolver in (None, unscoped):
            blocked = self.production(check_group=os.getgid(), forge_resolver=resolver).integrate(plan, "subspace", None)
            self.assertEqual(blocked.state, StepState.BLOCKED)
            self.assertIn("publication credential", blocked.result["action"])
        self.assertFalse(list(self.state.glob("fork-*.git")))

        production = self.production(check_group=os.getgid(), forge_resolver=lambda _: SimpleNamespace(repository=fork))
        for field, invalid in (("commit", "not-a-sha"), ("branch", "bad branch")):
            component = base["components"]["subspace"]
            with patch.dict(component, {field: invalid}):
                outcome = production.integrate(plan, "subspace", None)
            self.assertEqual((outcome.state, outcome.result), (StepState.FAILED, {"reason": "ForgeError"}))
        with patch.object(production, "fork_store", side_effect=StoreUnavailable("fixture: untrusted state")):
            blocked = production.integrate(plan, "subspace", None)
        self.assertEqual(blocked.state, StepState.BLOCKED)
        self.assertIn("protected writable fork store", blocked.result["action"])

        for fail_init in (True, False):
            def destination_git(argv, *args, **kwargs):
                path = Path(argv[2].removeprefix("--git-dir="))
                if path.parent == self.state and ("init" if fail_init else "fetch") in argv:
                    return SimpleNamespace(ok=False, returncode=1)
                return run(argv, *args, **kwargs)

            with patch.object(self.cache, "runner", side_effect=destination_git):
                blocked = production.integrate(plan, "subspace", None)
            self.assertEqual(blocked.state, StepState.BLOCKED)
            self.assertIn("protected writable fork store", blocked.result["action"])

    def test_base_refuses_a_dirty_revision_even_if_display_json_claims_a_match(self):
        snapshot = self.snapshot()
        local = self.report(self.fixture.stargate_oss.as_uri(), self.fixture.st1, "v0.1.0", changes=True)
        snapshot.components["stargate"] = local._replace(report={"status": "match"})
        with self.assertRaisesRegex(ValueError, "revision is not proved"):
            runner.base_from_inventory(snapshot, self.inputs)


class InputTests(unittest.TestCase):
    def test_update_entry_reports_persistent_quarantine_and_reuses_busy_shape(self):
        with TemporaryDirectory() as work:
            state = Path(work)
            refused = StoreNeedsReconciliation(state / "deployment.git")
            for error, expected in ((refused, {"state": "blocked", "action": str(refused)}),
                                    (CacheBusy("fixture"), {"busy": True})):
                with self.subTest(error=error), patch.multiple(runner, installed_gate=lambda: True,
                        check_inventory=lambda _: {"stateDir": str(state)}, read_object=lambda *_: {},
                        bounded_scratch=lambda *_: None, host_for=lambda *_a, **_k: None), \
                        patch.object(runner.UpdateInputs, "from_json"), \
                        patch.object(runner, "collect_snapshot", side_effect=error), redirect_stdout(StringIO()) as stdout:
                    runner.main(("check", "--config", str(runner.ENGINEER_CONFIG)))
                self.assertEqual(json.loads(stdout.getvalue()), expected)
    def deploy_failure(self, error):
        forge = Forge("example-org/fork", "fixture")
        pin = {"commit": "1" * 40}
        plan = SimpleNamespace(base={"deployment": {**pin, "repository": forge.repository}}, target={})
        step = DeployRepoStep(forge, self.fail, Path("/fixture"))
        context = SimpleNamespace(previous=None, save=self.fail)
        with patch.object(Run, "advance", side_effect=error):
            return step(plan, {"components": dict.fromkeys(("subspace", "stargate"), pin)}, context)

    def test_temporary_token_endpoint_failures_are_no_answer(self):
        from functools import partial

        url = "https://api.github.com/fixture"
        for error in (HTTPError(url, 429, "fixture", {}, None), HTTPError(url, 503, "fixture", {}, None),
                      URLError("fixture outage")):
            with self.subTest(error=error), patch.object(github_app, "private_read", return_value='{"installationId":1}'), \
                    patch.object(github_app, "app_jwt", return_value="fixture"):
                opener = SimpleNamespace(open=lambda *args, **kwargs: self.raise_error(error))
                credentials = PublicationCredentials("app", ["example-org/fork"], "/fixture",
                                                     mint=partial(github_app.installation_token, opener=opener))
                with self.assertRaises(NoAnswer) as raised:
                    credentials.forge("example-org/fork").default_branch()
                fork = integration_failure(raised.exception)
                self.assertEqual((fork.state, fork.retry_after), (StepState.WAITING, 60))
                self.assertEqual(self.deploy_failure(raised.exception).state, StepState.WAITING)

    def test_only_a_rate_limited_mint_403_waits(self):
        from functools import partial

        for headers, problem in (({"Retry-After": "60"}, NoAnswer), ({"X-RateLimit-Remaining": "0"}, NoAnswer),
                                 ({}, CredentialUnavailable)):
            calls = []

            def open_token(request, *, timeout):
                calls.append(request.get_method())
                if request.get_method() == "GET":
                    return BytesIO(b'{"account":{"login":"example-org"}}')
                raise HTTPError(request.full_url, 403, "fixture", headers, None)

            with self.subTest(headers=headers), patch.object(github_app, "private_read", return_value='{"installationId":1}'), \
                    patch.object(github_app, "app_jwt", return_value="fixture"):
                mint = partial(github_app.installation_token, opener=SimpleNamespace(open=open_token))
                credentials = PublicationCredentials("app", ["example-org/fork"], "/fixture", mint=mint)
                with self.assertRaises(problem):
                    credentials.forge("example-org/fork").default_branch()
                self.assertEqual(calls, ["GET", "POST"])

    @staticmethod
    def raise_error(error):
        raise error

    def test_a_lazy_mint_failure_is_reported_as_a_blocked_credential(self):
        attempts = []

        def mint(*args, **kwargs):
            attempts.append(True)
            raise github_app.GitHubAppError("fixture App is not installed")

        publication = PublicationCredentials("app", ["example-org/fork"], "/fixture", mint=mint)
        forge = publication.forge("example-org/fork")
        self.assertEqual(forge.repository, "example-org/fork")
        forge.publication("engineer/fixture", "main")
        self.assertFalse(attempts, "local preparation needs no token")
        with self.assertRaises(CredentialUnavailable) as raised:
            forge.push_environment()
        blocked = integration_failure(raised.exception)
        self.assertEqual(blocked.state, StepState.BLOCKED)
        self.assertIn("scoped fork publication credential", blocked.result["action"])

    def test_publication_failures_keep_the_steps_retry_contracts(self):
        for error, fork, deploy in (
                (CredentialUnavailable("fixture"), StepState.BLOCKED, StepState.BLOCKED),
                (Unconfirmed("fixture"), StepState.FAILED, StepState.WAITING),
                (StaleHead("fixture"), StepState.FAILED, StepState.FAILED),
                (HTTPFailure(403), StepState.FAILED, StepState.FAILED),
                (HTTPFailure(429), StepState.WAITING, StepState.FAILED),
                (HTTPFailure(503), StepState.WAITING, StepState.FAILED),
                (NoAnswer("fixture"), StepState.WAITING, StepState.WAITING)):
            with self.subTest(error=error):
                outcome = integration_failure(error)
                self.assertIs(outcome.state, fork)
                self.assertEqual(outcome.retry_after, 60 if fork is StepState.WAITING else 0)
                self.assertIs(self.deploy_failure(error).state, deploy)

    def test_token_supplier_does_not_hide_programming_errors(self):
        for bug in (TypeError, KeyError):
            def mint(*args, **kwargs):
                raise bug("fixture programming error")

            publication = PublicationCredentials("app", ["example-org/fork"], "/fixture", mint=mint)
            with self.subTest(bug=bug), self.assertRaises(bug):
                publication.forge("example-org/fork").push_environment()

    def test_producer_round_trips_one_validated_projection_and_pins_bun(self):
        root = Path(self.enterContext(TemporaryDirectory())).resolve()
        fixtures = root / "fixtures"
        fixtures.mkdir(mode=0o700)
        bun, cache = root / "bun", root / "cache"
        bun.write_bytes(b"fixture executable")
        cache.mkdir(mode=0o700)
        (fixtures / "fleet.json").write_text('{"irc":{"auth":"password"}}')
        (fixtures / "fixture-secrets.json").write_text('{"proxyKey":"fixture-only"}')
        options = fixtures / "options.json"
        options.write_text('{"tagPatterns":{"subspace":"v*"},"forkBranches":{"subspace":"release/main"}}')
        destination = runner.projection_path(root / "engineer.json")
        owners = frozenset({0, os.geteuid()})
        runner.produce_inputs(destination, fixtures=fixtures, bun=bun, bun_cache=cache, owners=owners)
        published = runner.read_object(destination, owners)
        self.assertEqual(published, runner.UpdateInputs.from_json(published).wire())
        self.assertEqual(published["bunDigest"], runner.file_digest(bun))
        self.assertEqual(published["forkBranches"], {"subspace": "release/main"})
        options.write_text('{"tagPatterns":{"subspace":"not-a-version"}}')
        with self.assertRaises(ValueError):
            runner.produce_inputs(destination, fixtures=fixtures, bun=bun, bun_cache=cache, owners=owners)
        self.assertEqual(runner.read_object(destination, owners), published)

    def test_disabled_gate_precedes_reading_the_projection_or_inventory(self):
        with (patch.object(runner, "installed_gate", return_value=False),
              patch.object(runner, "read_object", side_effect=self.fail),
              patch.object(runner, "collect_snapshot", side_effect=self.fail)):
            with self.assertRaisesRegex(ValueError, "disabled"):
                runner.check_installation(runner.ENGINEER_CONFIG)

    def test_decisions_use_only_the_separate_service_credential(self):
        self.assertIsNone(runner.configured_decisions({}))
        with FakeDecisionsAPI() as api, TemporaryDirectory() as directory:
            with patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": directory}):
                decisions = runner.configured_decisions({"decisions": {"baseUrl": api.base_url, "projectId": "fixture-project",
                    "assigneeId": "fixture-admin", "agentName": "Fixture Engineer", "agentModel": "fixture-model"}})
                with self.assertRaises(runner.DecisionsUnavailable):
                    decisions.client.find(decisions.project_id, "engineer-fixture")
                self.assertFalse(api.requests)
                key, certificate = (Path(directory) / name for name in (DECISIONS_CREDENTIAL, DECISIONS_CERTIFICATE))
                subprocess.run(("/usr/bin/openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-keyout", key,
                                "-out", certificate, "-subj", "/CN=Fixture"), check=True, capture_output=True)
                signer = decisions.client.credential
                first, second = (token.split(".") for token in (signer(), signer()))
                unpack = lambda text: json.loads(urlsafe_b64decode(text + "=" * (-len(text) % 4)))
                self.assertEqual(unpack(first[0])["typ"], "subspace-agent+jwt")
                claims, later = unpack(first[1]), unpack(second[1])
                self.assertEqual((claims["aud"], claims["exp"] - claims["iat"]), (api.base_url, 180))
                self.assertNotEqual(claims["jti"], later["jti"])
                self.assertIsNone(decisions.client.find(decisions.project_id, "engineer-fixture"))
                self.assertEqual(len(api.requests), 1)

    def test_publication_tokens_are_cached_per_owner_and_bound_to_explicit_repositories(self):
        calls = []

        def mint(directory, permissions, repositories, *, filenames, repository_owner):
            calls.append((directory, permissions, repositories, filenames, repository_owner))
            return "fixture-token"

        path = Path("/fixture-credentials")
        publication = PublicationCredentials("app", ["Example-Org/Fork", "example-org/gateway", "example-other/deployment"], path, mint=mint)
        repos = ("example-org/fork", "Example-Org/Fork", "example-other/deployment")
        forges = [publication.forge(repo) for repo in repos]
        self.assertEqual([forge.repository for forge in forges], list(repos))
        self.assertFalse(calls)
        for forge in forges:
            forge.push_environment()
        self.assertEqual(calls, [(path, PUBLICATION_PERMISSIONS, ["fork", "gateway"], app_credentials("example-org"), "example-org"),
                                 (path, PUBLICATION_PERMISSIONS, ["deployment"], app_credentials("example-other"), "example-other")])
        with self.assertRaisesRegex(ForgeError, "outside"):
            publication.forge("example-org/other")
        with self.assertRaisesRegex(ForgeError, "only one"):
            PublicationCredentials("token", ["example-org/fork", "example-other/deployment"], path)

    def test_app_mint_refuses_a_mismatched_installation_before_post(self):
        class FixtureApp:
            calls = []

            def open(self, request, timeout):
                self.calls.append((request.get_method(), request.full_url))
                return StringIO('{"account":{"login":"example-other"}}')

        opener = FixtureApp()
        with patch.object(github_app, "private_read", return_value=b'{"installationId":42}'), \
                patch.object(github_app, "app_jwt", return_value="synthetic-app-assertion"):
            with self.assertRaisesRegex(github_app.GitHubAppError, "owner does not match"):
                github_app.installation_token(Path("/fixture"), PUBLICATION_PERMISSIONS, ["fork"], opener,
                                              repository_owner="example-org")
        self.assertEqual(opener.calls, [("GET", "https://api.github.com/app/installations/42")])

    def test_detection_does_not_mint_publication_tokens(self):
        repo = "example-org/fork"
        base = {"forks": {"stargate": f"https://github.com/{repo}.git"}}
        publication = SimpleNamespace(repositories=[repo], forge=lambda name: self.fail("unexpected token request"))
        production = runner.Production(None, None, None, None, Path("/fixture-state"), "fixture-fleet", catalogue=GitHubReleases(),
                                       publication=publication)
        with patch.object(runner, "base_from_inventory", return_value=base), patch.object(runner, "check") as check:
            production.run(None)
            check.assert_called_once()

    def test_scoped_run_routes_fork_and_frozen_deployment_callbacks_to_distinct_forges(self):
        fork, deployment = "example-org/fork", "example-other/deployment"
        resources = {name: SimpleNamespace(repository=name) for name in (fork, deployment)}
        seen = []

        def integrate_step(*args, forge, **kwargs):
            def integrate(plan, fork, context):
                seen.append((fork.component, forge))
            return integrate

        @dataclass(frozen=True)
        class Deploy:
            forge: object

            def __call__(self, plan, selected, context):
                seen.append(("deployment", self.forge))
                self_repository = plan.base["deployment"]["repository"]
                return runner.Outcome(runner.StepState.DONE, {"selected": {"deployment": {"repository": self_repository}}})

        @dataclass(frozen=True)
        class FixturePlan:
            base: dict

        state = Path(self.enterContext(TemporaryDirectory())).resolve()
        cache = SimpleNamespace(persistent_work_store=lambda *args, **kwargs: nullcontext(SimpleNamespace(runner=None)))
        production = runner.Production(cache, None, None, SimpleNamespace(path=None),
                                       state, "fixture-fleet", integrate_step=integrate_step,
                                       deploy_step=lambda forge, *_: Deploy(forge), check_group=os.getgid(),
                                       publication=SimpleNamespace(repositories=set(resources), forge=resources.__getitem__),
                                       catalogue=GitHubReleases())
        fork_url, deploy_url = (f"https://github.com/{name}.git" for name in (fork, deployment))
        base = {"forks": {"stargate": fork_url}, "components": {"stargate": {"branch": "main", "commit": "a" * 40,
                                                                            "incorporatedUpstream": "b" * 40}},
                "deployment": {"repository": deploy_url, "commit": "d" * 40}}

        def check(db, steps, *, base, **_):
            plan = SimpleNamespace(base=base, target={"stargate": {"repository": "https://github.com/example/upstream.git",
                                                                  "commit": "c" * 40}})
            steps.integrate(plan, "stargate", SimpleNamespace(store=None))
            plan = FixturePlan(base)
            outcome = steps.deploy_repo(plan, {}, None)
            self.assertEqual(outcome.selected["deployment"]["repository"], deploy_url)

        with patch.object(runner, "base_from_inventory", return_value=base), patch.object(runner, "check", side_effect=check):
            production.run(None, deploy_url)
        self.assertEqual([(name, forge.repository) for name, forge in seen], [("stargate", fork), ("deployment", deployment)])
        self.assertEqual([forge for _, forge in seen], [resources[fork], resources[deployment]])


if __name__ == "__main__":
    unittest.main()
